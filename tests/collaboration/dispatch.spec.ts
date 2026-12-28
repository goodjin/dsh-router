/**
 * 派发工具 router_dispatch 测试（全自动注入）。
 *
 * brief 命名断言：
 *  - dispatch_composes_duty：初始指令 = 公共段（任务 + 根会话 + 报告链要点）+ 末尾个体段
 *    （角色名 + 职责正文），代码拼装、不依赖模型自觉。
 *  - dispatch_spawns_and_records：spawn 经 subagents.startActivation（provider、
 *    prompt、parent、maxDepth 3、delivery parent），成功后自动登记分工记录
 *    （关联 childId 会话、待处理标签、正文 = 公共段）。
 *  - dispatch_failure_edges：角色不存在/无调用方/无子代理服务 → 拒绝且不创建子会话；
 *    spawn 失败 → 不落记录；spawn 成功但记录失败 → 返回 childId + recordError 不抛。
 *  - dispatch_bad_args：空任务/非法方式 → INVALID_INPUT。
 *  - 两级模型（2026-11-24）：taskId 可选（省略即自动建任务，taskTitle 必填、parentTaskId 挂父任务）；
 *    continue 泛化到任意子会话（按 expectedChildId 找归属分工），追加要求自动拼进任务描述；
 *    归属不唯一时拒绝不猜。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

import { AUTO_CHILD_TITLE_MAX_CHARS, autoChildTitle, buildDispatchTool, composeDispatchInstruction, DISPATCH_LEVELS, LEVEL_FALLBACK_MARKER, type SubagentsFace } from '../../src/collaboration/dispatch.ts'
import type { ToolDefinition } from '../../src/collaboration/tools.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import { createRoleStore } from '../../src/collaboration/roles.ts'
import { tripBreaker, type BreakerTable } from '../../src/collaboration/circuit-breaker.ts'
import type { QuotaService } from '../../src/collaboration/quota.ts'
import type { ModelLevelEntry, ModelLevelsRead } from '../../src/collaboration/model-levels.ts'
import { createActiveDescendantGate } from '../../src/collaboration/active-descendants.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

/** 派发请求里的 agentOptions 窄形状：推理强度只在候选支持时才出现。 */
type AgentOptions = { provider: string; model: string; reasoningEffort?: string }

/**
 * 模型目录（2026-12-08 起为派发读目录的唯一来源）：`modelCatalog()` 返回
 * `{ groups, routableProviders, failures }`（见 model-catalog.ts 的契约）。
 * - `groups` 缺字段 / 非数组 / 模型数为 0 的提供方不进 groups；
 * - `routableProviders` 缺字段 → 读为不可用（problem='shape'）→ 派发拒绝；
 * - `resolveModelInfo` 缺席（旧版模型目录）→ 强度不传。
 */
interface CatalogGroup { id: string; name?: string; models: Array<{ id?: string; name?: string }> }
function modelCatalog(overrides: {
  groups?: CatalogGroup[]
  routableProviders?: string[]
  failures?: Array<{ id?: string; name?: string }>
  resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<unknown>
}): (() => import('../../src/collaboration/model-catalog.ts').ModelCatalogReaderFace) & (() => Partial<import('../../src/collaboration/reasoning-effort.ts').ModelCatalogFace>) {
  const groups = overrides.groups ?? []
  const routableProviders = overrides.routableProviders ?? []
  const failures = overrides.failures ?? []
  const face = {
    async modelCatalog(): Promise<unknown> {
      return { groups, routableProviders, failures }
    },
  } as Record<string, unknown> & import('../../src/collaboration/model-catalog.ts').ModelCatalogReaderFace & Partial<import('../../src/collaboration/reasoning-effort.ts').ModelCatalogFace>
  if (overrides.resolveModelInfo !== undefined) face.resolveModelInfo = overrides.resolveModelInfo
  return () => face
}

/** 目录：一个提供方 g1、两个模型 a/b；默认强度全支持。 */
function twoModelCatalog(): (() => import('../../src/collaboration/model-catalog.ts').ModelCatalogReaderFace) & (() => import('../../src/collaboration/reasoning-effort.ts').ModelCatalogFace) {
  return modelCatalog({
    groups: [{ id: 'g1', name: 'G1', models: [{ id: 'a' }, { id: 'b' }] }],
    routableProviders: ['g1'],
    resolveModelInfo: resolveEffortsFor(['medium']),
  })
}

/** 派发用的可路由目录：每个传入 (provider, model) 对都进 groups（routable），默认强度全支持。
 * medium 级别成员 = 目录里所有对（角色围栏不参与派发），所以这里给的对就是该测试期望的候选集。 */
const DEFAULT_CATALOG_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['g1', 'm1'], ['g1', 'm2'], ['g1', 'm3'], ['g1', 'm4'], ['g1', 'm5'],
]
function dispatchableCatalog(
  pairs: ReadonlyArray<readonly [string, string]> = DEFAULT_CATALOG_PAIRS,
): (() => import('../../src/collaboration/model-catalog.ts').ModelCatalogReaderFace) & (() => import('../../src/collaboration/reasoning-effort.ts').ModelCatalogFace) {
  const byProvider = new Map<string, string[]>()
  for (const [provider, model] of pairs) {
    const list = byProvider.get(provider) ?? []
    list.push(model)
    byProvider.set(provider, list)
  }
  const groups = [...byProvider].map(([id, models]) => ({ id, name: id.toUpperCase(), models: models.map((m) => ({ id: m })) }))
  return modelCatalog({
    groups,
    routableProviders: [...byProvider.keys()],
    resolveModelInfo: resolveEffortsFor(['medium']),
  })
}

/** resolveModelInfo 桩：返回支持给定强度 id 列表的元数据。 */
function resolveEffortsFor(ids: string[]): (provider: string, model: string, signal?: AbortSignal) => Promise<unknown> {
  return async () => ({ reasoning: { efforts: ids.map((id) => ({ id })) } })
}

/** 能力级别标签存储（modelLevels 依赖）：显式标签 + problems() 断言。 */
function modelLevelsStore(entries: Array<{ provider: string; model: string; level: 'high' | 'medium' | 'low' }>): { read(): Promise<ModelLevelsRead>; problems: () => Promise<unknown[]> } {
  const rows: ModelLevelEntry[] = entries.map((row) => ({ ...row, source: 'explicit' }))
  return {
    async read(): Promise<ModelLevelsRead> {
      return { entries: rows, path: 'test://model-levels.json' }
    },
    async problems() {
      return []
    },
  }
}

/** 派发用的可路由目录：一个提供方 g1、两个模型 a/b；默认强度全支持。 */

interface Started {
  provider: string
  label: string | undefined
  promptText: string
  parent: unknown
  maxDepth: number | undefined
  signal: unknown
  delivery: string
}

function fakeSubagents(childId = 'child-1'): { face: SubagentsFace; started: () => Started | undefined; lastSpec: () => unknown; failWith?: (e: Error) => void; setFail(e: Error | undefined): void } {
  let captured: Started | undefined
  let fail: Error | undefined
  let lastSpec: unknown
  const face: SubagentsFace = {
    async startActivation(spec) {
      if (fail !== undefined) throw fail
      lastSpec = spec
      // 宿主 0.2.2-rc.5 起是扁平形状；旧宿主读 request。这里两种都认，断言不偏向某一版。
      const flat = spec as { prompt?: Array<{ text: string }>; parent?: unknown; maxDepth?: number }
      const nested = spec.request as { prompt: Array<{ text: string }>; parent: unknown; maxDepth?: number } | undefined
      captured = {
        provider: spec.provider,
        label: spec.label,
        promptText: ((flat.prompt ?? nested!.prompt)[0] as { text: string }).text,
        parent: flat.parent ?? nested!.parent,
        maxDepth: flat.maxDepth ?? nested!.maxDepth,
        signal: spec.signal,
        delivery: spec.delivery,
      }
      return { childId }
    },
  }
  return { face, started: () => captured, lastSpec: () => lastSpec, setFail: (e) => { fail = e } }
}

async function makeDeps(): Promise<{ records: ReturnType<typeof createRecordStore>; roles: ReturnType<typeof createRoleStore>; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'router-dispatch-'))
  roots.push(dir)
  return { records: createRecordStore(dir), roles: createRoleStore(dir), dir }
}

const EXEC = { agent: { session: 'parent-session-1' } }

/** 建一条任务说明记录，返回其 taskId（分工必须引用已存在的任务记录）。 */
async function makeTask(records: ReturnType<typeof createRecordStore>): Promise<string> {
  const saved = await records.create('root-1', { kind: 'task', title: '登录改造', body: '目标' })
  return saved.record.taskId
}

/** 两级模型默认参数：不给 taskId → 自动建任务（taskTitle 必填）；角色是执行型 worker。 */
const BASE_ARGS = { rootSessionId: 'root-1', role: '执行者', task: '改造登录模块', mode: 'spawn', taskTitle: '改造登录模块' }

async function run(tool: ToolDefinition, args: unknown, exec: unknown = EXEC): Promise<unknown> {
  return tool.execute(args, exec)
}

describe('dispatch_composes_duty — 代码拼装初始指令（公共段 + 末尾个体段）', () => {
  it('不给 duty：输出就是公共段本身——任务 + taskId + 根会话 + 报告链要点，不带角色名与职责', () => {
    const text = composeDispatchInstruction({
      task: '改造登录模块',
      taskId: 'task-1',
      rootSessionId: 'root-1',
    })
    expect(text).toContain('task-1')
    expect(text).toContain('改造登录模块')
    expect(text).toContain('root-1')
    expect(text).toContain('报告')
    // 不给 duty 时不带角色名与职责正文（分工记录正文用它，内容与 B1 之前逐字节一致）。
    expect(text).not.toContain('执行者')
    expect(text).not.toContain('接受分工后独立完成具体工作。')
    expect(text).toContain('你的角色与职责')
  })

  it('不再有职责正文尾巴：初始指令只剩公共段（共享背景与职责都在系统提示词快照里）', () => {
    const input = { task: '改造登录模块', taskId: 'task-1', rootSessionId: 'root-1' }
    const text = composeDispatchInstruction(input)
    expect(text.startsWith('本次任务：')).toBe(true)
    expect(text).toContain('改造登录模块')
    expect(text).toContain('你的角色与职责在系统提示词')
    expect(text).not.toContain('## 你的角色与职责')
    // 纯函数：相同入参恒等输出
    expect(composeDispatchInstruction(input)).toBe(text)
  })
})

describe('dispatch_spawns_and_records — 创建子会话并登记分工记录', () => {
  it('spawn：给宿主的 spec 是扁平的（parent/prompt/maxDepth/agentOptions 在顶层），同时保留 request 兼容旧宿主', async () => {
    // 现场：宿主 0.2.2-rc.5 的 startActivation 第一件事就是读 spec.parent.id；
    // 只把 parent 放在 request 里会让它抛 TypeError（Cannot read properties of undefined (reading 'id')）。
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const subs = fakeSubagents()
    const tool = buildDispatchTool({ records, roles, subagents: subs.face, modelCatalog: dispatchableCatalog() })
    const result = await run(tool, { ...BASE_ARGS, taskTitle: '扁平契约' }, { agent: { id: 'parent-9', session: 'parent-9' } }) as { childId: string }
    expect(result.childId).toBe('child-1')
    const spec = subs.lastSpec() as Record<string, unknown>
    expect(spec['provider']).toBe('spawn')
    expect(spec['parent']).toBeDefined()
    expect(Array.isArray(spec['prompt'])).toBe(true)
    expect(spec['maxDepth']).toBe(3)
    expect(spec['delivery']).toBe('parent')
    // 兼容：旧宿主读的嵌套对象仍在
    expect(spec['request']).toBeDefined()
  })

  it('spawn：startActivation 收到 provider/prompt/parent/maxDepth/delivery；分工记录带 childId 会话与待处理标签', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents('child-9')
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { ok: boolean; childId: string; taskId: string; createdTask: boolean; recordId: string; model?: { provider: string; model: string }; level: { requested: string; used: string; source: string }; diagnostics?: Record<string, unknown> }
    expect(result.childId).toBe('child-9')
    const started = sub.started()!
    expect(started.provider).toBe('spawn')
    // 方案 B：初始指令不再附职责正文（职责只进子会话的系统提示词快照）。
    expect(started.promptText).toContain('改造登录模块')
    expect(started.promptText).not.toContain('你的角色：执行者。')
    expect(started.promptText).not.toContain('拆解并汇总。')
    expect(started.parent).toBe(EXEC.agent)
    expect(started.maxDepth).toBe(3)
    expect(started.delivery).toBe('parent')
    // 分工记录自动登记：关联 childId、工作标签待处理、正文 = 公共段（不带角色名与职责正文）。
    const list = await records.list('root-1', { taskId, kind: 'assignment' })
    expect(list).toHaveLength(1)
    const record = list[0]!
    expect(record.workLabel).toBe('待处理')
    expect(record.sessions).toEqual([{ sessionId: 'child-9', label: '执行者' }])
    expect(record.body).toContain('改造登录模块')
    expect(record.body).not.toContain('拆解并汇总。')
    expect(result.ok).toBe(true)
    expect(result.taskId).toBe(taskId)
    expect(result.recordId).toBe(record.id)
    expect(result).not.toHaveProperty('diagnostics')
    // 首次返回收短：正常派发只有核心字段，不带候选/熔断/目录/额度/正文明细。
    expect(Object.keys(result).sort()).toEqual(['childId', 'createdTask', 'level', 'model', 'ok', 'recordId', 'taskId'].sort())
    expect(result.level).toEqual({ requested: 'medium', used: 'medium', source: 'default' })
  })

  it('spawn：Router 显式深度 3 交给宿主 resolveMaxDepth(3)（全局默认 1 不封顶）；当前宿主原样返回 → 传 3', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    const seen: Array<number | undefined> = []
    const sub = fakeSubagents('child-depth-configured')
    ;(sub.face as { resolveMaxDepth?: (c?: number) => number | undefined }).resolveMaxDepth = (configured) => {
      seen.push(configured)
      return configured
    }
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await run(tool, { ...BASE_ARGS, taskId })
    expect(seen).toEqual([3])
    expect(sub.started()!.maxDepth).toBe(3)
  })

  it('spawn：防御——若宿主解析器返回不同合法值（如 1）→ 按实际返回传 1，不覆写回配置 3（当前宿主对显式值原样返回）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents('child-depth-host')
    ;(sub.face as { resolveMaxDepth?: (c?: number) => number | undefined }).resolveMaxDepth = () => 1
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await run(tool, { ...BASE_ARGS, taskId })
    expect(sub.started()!.maxDepth).toBe(1)
  })

  it('spawn：防御——宿主解析器返回 0 → 照传 0，不退回 3（当前宿主对显式值原样返回）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents('child-depth-zero')
    ;(sub.face as { resolveMaxDepth?: (c?: number) => number | undefined }).resolveMaxDepth = () => 0
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await run(tool, { ...BASE_ARGS, taskId })
    expect(sub.started()!.maxDepth).toBe(0)
  })

  it('spawn：工具行 config.maxDepth 可覆盖默认值（如 0）；宿主解析器收到该值并原样返回', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    const seen: Array<number | undefined> = []
    const sub = fakeSubagents('child-depth-config-zero')
    ;(sub.face as { resolveMaxDepth?: (c?: number) => number | undefined }).resolveMaxDepth = (configured) => {
      seen.push(configured)
      return configured
    }
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog(), maxDepth: 0 })
    await run(tool, { ...BASE_ARGS, taskId })
    expect(seen).toEqual([0])
    expect(sub.started()!.maxDepth).toBe(0)
  })

  it('spawn：宿主没配 resolveMaxDepth（旧接口缺席）→ 用 Router 配置上限 3，不放开无限制', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    // fakeSubagents 不带 resolveMaxDepth：仍显式把 Router 配置的 3 传给 startActivation。
    const sub = fakeSubagents('child-depth-fallback')
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await run(tool, { ...BASE_ARGS, taskId })
    expect(sub.started()!.maxDepth).toBe(3)
  })

  it('spawn：宿主 resolveMaxDepth 返回 undefined（宿主自管深度）→ 拒绝派发，不退回 3、不透传 spawn', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents('child-depth-undefined')
    ;(sub.face as { resolveMaxDepth?: (c?: number) => number | undefined }).resolveMaxDepth = () => undefined
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await expect(run(tool, { ...BASE_ARGS, taskId })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // 拒绝派发：startActivation 从未被调用，没有子会话产生。
    expect(sub.started()).toBeUndefined()
  })

  it('spawn：宿主 resolveMaxDepth 返回非安全数值（负数/小数/NaN/∞/-0）→ 拒绝派发', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, -0]) {
      const sub = fakeSubagents(`child-depth-bad-${String(bad)}`)
      ;(sub.face as { resolveMaxDepth?: (c?: number) => number | undefined }).resolveMaxDepth = () => bad
      const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
      await expect(run(tool, { ...BASE_ARGS, taskId })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      expect(sub.started()).toBeUndefined()
    }
  })

  it('spawn：宿主 resolveMaxDepth 抛错 → 拒绝派发（走既有回滚），不退回 3', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents('child-depth-throw')
    ;(sub.face as { resolveMaxDepth?: (c?: number) => number | undefined }).resolveMaxDepth = () => { throw new Error('host config boom') }
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await expect(run(tool, { ...BASE_ARGS, taskId })).rejects.toThrow('host config boom')
    // 抛错走既有回滚：startActivation 从未被调用。
    expect(sub.started()).toBeUndefined()
  })

  it('spawn：任何路径都不会把 undefined 的 maxDepth 传给本地 spawn', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    // 三种宿主形状：缺席用 Router 配置 3 / 新接口返回 1 / 新接口返回 0。maxDepth 恒为具体数值。
    const cases: Array<{ name: string; resolve?: (c?: number) => number | undefined; expect: number }> = [
      { name: 'absent', resolve: undefined, expect: 3 },
      { name: 'host-1', resolve: () => 1, expect: 1 },
      { name: 'host-0', resolve: () => 0, expect: 0 },
    ]
    for (const c of cases) {
      const taskId = await makeTask(records)
      const sub = fakeSubagents(`child-never-undef-${c.name}`)
      if (c.resolve !== undefined) (sub.face as { resolveMaxDepth?: (c?: number) => number | undefined }).resolveMaxDepth = c.resolve
      const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
      await run(tool, { ...BASE_ARGS, taskId })
      const started = sub.started()!
      expect(started.maxDepth).toBe(c.expect)
      expect(started.maxDepth).not.toBeUndefined()
    }
  })

  it('派发写分工记录时把父会话 id 写进会话项（可选字段 parentSessionId）；调用方无 id 时省略该字段', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents('child-with-parent')
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await run(tool, { ...BASE_ARGS, taskId }, { agent: { id: 'parent-session-9', session: 'parent-session-9' } })
    const withParent = await records.list('root-1', { taskId, kind: 'assignment' })
    expect(withParent[0]!.sessions).toEqual([
      { sessionId: 'child-with-parent', label: '执行者', parentSessionId: 'parent-session-9' },
    ])

    // 调用方 agent 没有 id（旧/测试形状）：省略可选字段，不写空串。
    const sub2 = fakeSubagents('child-no-parent-id')
    const tool2 = buildDispatchTool({ records, roles, subagents: sub2.face, modelCatalog: dispatchableCatalog() })
    await run(tool2, { ...BASE_ARGS, taskId }, { agent: { session: 'no-id' } })
    const withoutParent = await records.list('root-1', { taskId, kind: 'assignment' })
    const row = withoutParent.find((r) => r.sessions?.[0]?.sessionId === 'child-no-parent-id')!
    expect(row.sessions).toEqual([{ sessionId: 'child-no-parent-id', label: '执行者' }])
    expect('parentSessionId' in row.sessions![0]!).toBe(false)
  })

  it('mode 枚举只有 spawn / continue（fork 已撤掉）；工具描述说明背景靠任务说明、交接单与记录传递', async () => {
    const { records, roles } = await makeDeps()
    const tool = buildDispatchTool({ records, roles })
    const schema = tool.parameters as { properties?: { mode?: { enum?: unknown[]; description?: string } } }
    expect(schema.properties?.mode?.enum).toEqual(['spawn', 'continue'])
    expect(schema.properties?.mode?.description).not.toContain('fork')
    expect(schema.properties?.mode?.description).toContain('spawn')
    expect(schema.properties?.mode?.description).toContain('continue')
    expect(tool.description).not.toContain('fork')
    expect(schema.properties?.mode?.description).toContain('不继承对话历史')
    expect(tool.description).toContain('只在 spawn 生效')
  })

  it('fork 已撤掉：mode=fork 与未知 mode 都被拒，不创建子会话、不落记录', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '调研员', description: '只调研不改动。' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents()
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await expect(run(tool, { ...BASE_ARGS, taskId, role: '调研员', mode: 'fork' }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(run(tool, { ...BASE_ARGS, taskId, mode: 'teleport' }))
      .rejects.toThrow(/mode 必须是 spawn 或 continue$/)
    expect(sub.started()).toBeUndefined()
    expect(await records.list('root-1', { taskId, kind: 'assignment' })).toEqual([])
  })
})

describe('dispatch_signal — startActivation 必带真实 AbortSignal', () => {
  // 宿主 dsh-subagent.startActivation 内部 spec.signal.throwIfAborted() 非可选，
  // 传 undefined 即「Cannot read properties of undefined (reading 'throwIfAborted')」。
  it('exec.signal 存在时透传调用方 turn 的 signal', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents()
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    const controller = new AbortController()
    await run(tool, { ...BASE_ARGS, taskId }, { agent: EXEC.agent, signal: controller.signal })
    expect(sub.started()!.signal).toBe(controller.signal)
  })

  it('exec.signal 缺席时兜底插件级 AbortSignal（不再传 undefined）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents()
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await run(tool, { ...BASE_ARGS, taskId })
    expect(sub.started()!.signal).toBeInstanceOf(AbortSignal)
  })
})

describe('dispatch_failure_edges — 失败边界', () => {
  it('角色参数也可传角色 ID（按名解析不到时按 ID 解析）；分工记录标签仍记角色名', async () => {
    const { records, roles } = await makeDeps()
    const saved = await roles.save({ name: '执行者', description: '职责' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents('child-by-id')
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    const result = (await run(tool, { ...BASE_ARGS, taskId, role: saved.id })) as { childId: string }
    expect(result.childId).toBe('child-by-id')
    const list = await records.list('root-1', { taskId, kind: 'assignment' })
    expect(list[0]!.sessions).toEqual([{ sessionId: 'child-by-id', label: '执行者' }])
  })

  it('角色不存在 → NOT_FOUND，不创建子会话', async () => {
    const { records, roles } = await makeDeps()
    const sub = fakeSubagents()
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await expect(run(tool, { ...BASE_ARGS, role: '不存在' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(sub.started()).toBeUndefined()
    expect(await records.list('root-1')).toEqual([])
  })

  it('无调用方（exec.agent 缺席）→ 拒绝且不创建', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const sub = fakeSubagents()
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await expect(run(tool, BASE_ARGS, {})).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(sub.started()).toBeUndefined()
  })

  it('子代理服务缺席 → 明确报错', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const tool = buildDispatchTool({ records, roles, modelCatalog: dispatchableCatalog() })
    await expect(run(tool, BASE_ARGS)).rejects.toThrow(/subagents/)
  })

  it.each([
    { source: '自动新建', prebuilt: false },
    { source: '调用方预建', prebuilt: true },
  ])('spawn 启动失败（$source）→ 只清理本次自动新建的任务，不落分工记录', async ({ prebuilt }) => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const args = prebuilt ? { ...BASE_ARGS, taskId: await makeTask(records) } : BASE_ARGS
    const before = await records.list('root-1')
    const sub = fakeSubagents()
    const failure = new Error('activation limit')
    sub.setFail(failure)
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await expect(run(tool, args)).rejects.toBe(failure)
    expect(await records.list('root-1')).toEqual(before)
  })

  it('spawn 启动失败时任务清理也失败 → 只告警，原样抛出启动错误', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const sub = fakeSubagents()
    const failure = new Error('activation limit')
    sub.setFail(failure)
    const stubborn = { ...records, removeTask: async () => { throw new Error('删不掉') } }
    const tool = buildDispatchTool({ records: stubborn, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(run(tool, BASE_ARGS)).rejects.toBe(failure)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('discarding the task'), '删不掉')
    } finally {
      warn.mockRestore()
    }
  })

  it('spawn 成功但登记记录失败 → 返回 childId 与 recordError，不抛（子会话已存在不能丢）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const failingRecords = {
      ...records,
      async create(root: string, input: Parameters<typeof records.create>[1]) {
        if (input.kind === 'assignment') throw new Error('disk full')
        return records.create(root, input)
      },
    }
    const sub = fakeSubagents('child-77')
    const tool = buildDispatchTool({ records: failingRecords, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    const result = (await run(tool, BASE_ARGS)) as { ok: boolean; childId: string; diagnostics?: { recordError?: string } }
    expect(result.ok).toBe(true)
    expect(result.childId).toBe('child-77')
    expect(result.diagnostics?.recordError).toContain('disk full')
  })
})

describe('dispatch_bad_args — 参数校验', () => {
  it('空任务 / 非法方式 / 空 taskId → INVALID_INPUT', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const sub = fakeSubagents()
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    await expect(run(tool, { ...BASE_ARGS, task: '' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(run(tool, { ...BASE_ARGS, mode: 'teleport' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(run(tool, { ...BASE_ARGS, taskId: '' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(sub.started()).toBeUndefined()
  })
})

it('两级模型：省略 taskId → 自动建任务（taskTitle 必填；parentTaskId 挂主任务）并关联子会话；指令带新 taskId', async () => {
  const {records, roles} = await makeDeps()
  await roles.save({name:'执行者', description:'干活'})
  const main = await makeTask(records)
  const sub = fakeSubagents('child-new')
  const tool = buildDispatchTool({records,roles,subagents:sub.face,modelCatalog:dispatchableCatalog()})
  // 缺 taskTitle → 拒绝，什么都不写
  const {taskTitle: _omit, ...noTitle} = BASE_ARGS
  await expect(run(tool,{...noTitle, parentTaskId: main})).rejects.toThrow(/taskTitle/)
  expect(await records.list('root-1',{kind:'task'})).toHaveLength(1)
  // 给 parentTaskId → 新任务挂主任务下
  const result = (await run(tool,{...BASE_ARGS, taskTitle:'子任务A', parentTaskId: main})) as {childId:string; taskId:string; createdTask:boolean}
  expect(result.createdTask).toBe(true)
  expect(result.taskId).not.toBe(main)
  const tasks = await records.list('root-1',{kind:'task'})
  const created = tasks.find(t => t.taskId === result.taskId)!
  expect(created.parentRecordId).toBe(main)
  expect(created.title).toBe('子任务A')
  expect(created.body).toBe('改造登录模块')
  expect(created.workLabel).toBe('待处理')
  const assignments = await records.list('root-1',{taskId:result.taskId,kind:'assignment'})
  expect(assignments).toHaveLength(1)
  expect(assignments[0]!.sessions).toEqual([{sessionId:'child-new', label:'执行者'}])
  expect(sub.started()!.promptText).toContain(`本任务 taskId：${result.taskId}`)
  // 不给 parentTaskId → 根级任务也合法
  const r2 = (await run(tool,{...BASE_ARGS, taskTitle:'独立任务'})) as {createdTask:boolean}
  expect(r2.createdTask).toBe(true)
  expect((await records.list('root-1',{kind:'task'})).find(t => t.title==='独立任务')!.parentRecordId).toBeUndefined()
})

it('两级模型：给了不存在的 taskId → 拒绝且不建子会话；给了 taskId 就在该任务下派发（不新建任务）', async () => {
  const {records, roles} = await makeDeps()
  await roles.save({name:'执行者', description:'干活'})
  const sub = fakeSubagents('c1')
  const tool = buildDispatchTool({records,roles,subagents:sub.face,modelCatalog:dispatchableCatalog()})
  await expect(run(tool,{...BASE_ARGS, taskId:'11111111-1111-4111-8111-111111111111'})).rejects.toMatchObject({code:'NOT_FOUND'})
  expect(sub.started()).toBeUndefined()
  const main = await makeTask(records)
  const {taskTitle:_t, ...noTitle} = BASE_ARGS
  const result = (await run(tool,{...noTitle, taskId: main})) as {taskId:string; createdTask:boolean}
  expect(result.taskId).toBe(main)
  expect(result.createdTask).toBe(false)
  expect(await records.list('root-1',{kind:'task'})).toHaveLength(1)
  expect(await records.list('root-1',{taskId:main,kind:'assignment'})).toHaveLength(1)
})

it('两级模型 continue：按 expectedChildId 找归属任务，追加要求自动拼进任务描述后投递；回执为空/投递失败报错不换队', async () => {
  const {records, roles} = await makeDeps()
  await roles.save({name:'执行者', description:'负责组织团队'})
  const taskId = await makeTask(records)
  const sub = fakeSubagents('original')
  const startActivation = vi.fn(sub.face.startActivation)
  const sendMessage = vi.fn(async (..._args: unknown[]) => 'receipt')
  const tool = buildDispatchTool({records,roles,subagents:{startActivation,sendMessage},modelCatalog:dispatchableCatalog()})
  await run(tool,{...BASE_ARGS, taskId, taskTitle: undefined})
  const follow = {...BASE_ARGS, taskId, mode:'continue', expectedChildId:'original', task:'新增导出：验收 CSV 文件'}
  // 新建模式不许带 expectedChildId；continue 缺 expectedChildId 拒绝
  for (const mode of ['spawn']) await expect(run(tool,{...follow, mode})).rejects.toThrow(/expectedChildId/)
  await expect(run(tool,{...follow, expectedChildId: undefined})).rejects.toThrow(/expectedChildId/)
  // 未登记的子会话 → 拒绝，不投递
  await expect(run(tool,{...follow, expectedChildId:'ghost'})).rejects.toThrow(/没有登记子会话/)
  expect(sendMessage).not.toHaveBeenCalled()
  // 正常追加：投递 + 任务描述被追加
  await expect(run(tool,follow)).resolves.toMatchObject({childId:'original', taskId, messageId:'receipt'})
  expect(sendMessage).toHaveBeenCalledWith(EXEC.agent,'original',expect.arrayContaining([{type:'text',text:expect.stringContaining(follow.task)}]),expect.anything())
  const owned = await records.read('root-1', taskId, taskId)
  expect(owned.record.body).toContain('目标')
  expect(owned.record.body).toContain('[追加要求]')
  expect(owned.record.body).toContain(follow.task)
  // 回执为空 / 投递抛错 → 报错，不换队
  sendMessage.mockResolvedValueOnce('')
  await expect(run(tool,follow)).rejects.toThrow(/回执/)
  sendMessage.mockRejectedValueOnce(new Error('offline'))
  await expect(run(tool,follow)).rejects.toThrow(/交接/)
  expect(startActivation).toHaveBeenCalledTimes(1)
  expect(await records.list('root-1',{taskId,kind:'assignment'})).toHaveLength(1)
})

it('两级模型：不同任务各派子会话；同一子会话登记在多个分工下时 continue 拒绝（归属不唯一，不猜）', async () => {
  const { records, roles } = await makeDeps()
  await roles.save({ name: '执行者', description: '组织团队' })
  const first = await makeTask(records)
  const second = await makeTask(records)
  const startActivation = vi.fn().mockResolvedValueOnce({childId:'a'}).mockResolvedValueOnce({childId:'b'})
  const sendMessage = vi.fn()
  const tool = buildDispatchTool({records, roles, subagents:{startActivation, sendMessage}, modelCatalog: dispatchableCatalog()})
  const {taskTitle:_t, ...noTitle} = BASE_ARGS
  await run(tool,{...noTitle, taskId:first}); await run(tool,{...noTitle, taskId:second})
  // 把 'a' 再登记到另一个任务下 → 归属不唯一
  await records.create('root-1',{kind:'assignment',taskId:second,title:'冲突登记',body:'',sessions:[{label:'执行者',sessionId:'a'}]})
  await expect(run(tool,{...BASE_ARGS, mode:'continue', expectedChildId:'a', task:'追加'})).rejects.toThrow(/归属不唯一/)
  expect(startActivation).toHaveBeenCalledTimes(2); expect(sendMessage).not.toHaveBeenCalled()
})

describe('dispatch role models', () => {
  it('空目录（无 medium 候选）→ 拒绝派发，不留孤儿任务（序列为空即拒绝）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    let request: Record<string, unknown> | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      modelCatalog: modelCatalog({ groups: [], routableProviders: ['p1'], failures: [] }),
      subagents: {
        async startActivation(input) {
          request = input.request as Record<string, unknown>
          return { childId: 'child-empty' }
        },
      },
    })
    // 空目录（groups 为空但形状合法）→ 无 medium 候选 → 拒绝派发（建任务前拒绝，不留孤儿任务）。
    await expect(run(tool, { ...BASE_ARGS, taskId })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(request).toBeUndefined()
  })

  it('候选支持 medium 时才带推理强度：所有角色、所有候选起点一致（不按角色区分）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    await roles.save({
      name: '调研员',
      description: '只读调查',
    })
    const taskId = await makeTask(records)
    const seen: Array<Record<string, unknown>> = []
    const subagents = {
      async startActivation(input: { request?: { agentOptions?: Record<string, unknown> } | undefined; provider?: string; label?: string; agentOptions?: Record<string, unknown> }) {
        if (input.request?.agentOptions !== undefined) seen.push(input.request?.agentOptions)
        return { childId: `child-${seen.length}` }
      },
    }
    // 两个角色 × 两个不同随机起点，覆盖不同候选：强度都一样。
    for (const role of ['执行者', '调研员']) {
      for (const random of [0, 0.7]) {
        const tool = buildDispatchTool({ records, roles, subagents, random: () => random, modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2'], ['g1', 'm3'], ['g1', 'm4']]) })
        await run(tool, { ...BASE_ARGS, role, taskId })
      }
    }
    expect(seen).toHaveLength(4)
    for (const options of seen) {
      expect(options.reasoningEffort).toBe('medium')
      expect(Object.keys(options).sort()).toEqual(['model', 'provider', 'reasoningEffort'])
    }
    // 不同角色拿到的是各自角色的候选（强度不是把模型统一掉的副作用）。
    expect(seen.map((item) => item.provider)).toEqual(['g1', 'g1', 'g1', 'g1'])
  })

  it('随机起点为 0 时角色候选的第一项作为子会话初始模型；序列非空时 agentOptions 是 provider/model + 候选支持的强度，成功和 recordError 都带 model', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '只写职责',
    })
    const taskId = await makeTask(records)
    const runs = new Map<string, { parentSessionId: string; sequence: Array<{ provider: string; model: string }> }>()
    let request: { agentOptions?: Record<string, unknown>; prompt?: Array<{ text: string }>; parent?: unknown; maxDepth?: number } | undefined
    const subagents = {
      async startActivation(input: { request?: { agentOptions?: Record<string, unknown>; prompt: Array<{ text: string }> } | undefined; provider?: string }) {
        request = input.request ?? { agentOptions: (input as { agentOptions?: AgentOptions }).agentOptions, prompt: (input as { prompt?: unknown }).prompt as never, parent: (input as { parent?: unknown }).parent, maxDepth: (input as { maxDepth?: number }).maxDepth }
        return { childId: 'child-model' }
      },
    }
    const tool = buildDispatchTool({ records, roles, subagents, childModelRuns: runs as never, random: () => 0, modelCatalog: dispatchableCatalog([['deepseek', 'deepseek-chat'], ['openai', 'gpt-4.1']]) })
    const result = await run(tool, { ...BASE_ARGS, taskId }, { agent: { id: 'parent-9', session: 'other' } }) as { model?: { provider: string; model: string } }
    expect(Object.keys(request ?? {}).sort()).toEqual(['agentOptions', 'maxDepth', 'parent', 'prompt'])
    // 起点 0 → 候选第一项 = 子会话初始模型；后面的候选留给失败回退。
    // 强度不按角色与候选区分：一律 medium（用户要求）。
    // 洗牌：random=0 → j=0, 交换 [0] 和 [1] → [openai, deepseek]
    expect(request?.agentOptions).toEqual({ provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'medium' })
    expect(Object.keys(request!.agentOptions!)).toEqual(['provider', 'model', 'reasoningEffort'])
    // 方案 B：职责不进初始指令；模型围栏标记与模型名也不混进指令。
    expect(request?.prompt?.[0]?.text).not.toContain('dsh-router:models')
    expect(request?.prompt?.[0]?.text).not.toContain('openai')
    expect(request?.prompt?.[0]?.text).not.toContain('只写职责')
    expect(result.model).toEqual({ provider: 'openai', model: 'gpt-4.1' })
    expect(runs.get('child-model')?.parentSessionId).toBe('parent-9')
    expect(runs.get('child-model')?.sequence).toEqual([
      { provider: 'openai', model: 'gpt-4.1' },
      { provider: 'deepseek', model: 'deepseek-chat' },
    ])

    const failing = {
      ...records,
      async create(root: string, input: Parameters<typeof records.create>[1]) {
        if (input.kind === 'assignment') throw new Error('disk full')
        return records.create(root, input)
      },
    }
    const tool2 = buildDispatchTool({ records: failing, roles, subagents, childModelRuns: runs as never, random: () => 0, modelCatalog: dispatchableCatalog([['deepseek', 'deepseek-chat'], ['openai', 'gpt-4.1']]) })
    const errored = await run(tool2, { ...BASE_ARGS, taskId, task: '另一件' }, { agent: { id: 'parent-9' } }) as { ok: boolean; diagnostics?: { recordError?: string }; model?: { provider: string; model: string } }
    expect(errored.diagnostics?.recordError).toContain('disk full')
    // random=0 → 2 元素洗牌后 [openai, deepseek]，第一项 openai。
    expect(errored.model).toEqual({ provider: 'openai', model: 'gpt-4.1' })
  })

  it('随机洗牌：random=0.4 时确定性地产生某个排列；序列是候选集的全排列', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    const taskId = await makeTask(records)
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const subagents = {
      async startActivation(input: { request?: {  agentOptions?: AgentOptions  } | undefined; provider?: string; label?: string }) {
        agentOptions = input.request?.agentOptions ?? (input as { agentOptions?: AgentOptions }).agentOptions
        return { childId: 'child-rotated' }
      },
    }
    // random=0.4 → Fisher-Yates 确定性洗牌，序列是候选集的某个排列。
    const tool = buildDispatchTool({ records, roles, subagents, childModelRuns: runs as never, random: () => 0.4, modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2'], ['g1', 'm3']]) })
    const result = await run(tool, { ...BASE_ARGS, taskId }) as { model?: { provider: string; model: string } }
    // 洗牌后的序列包含所有候选（去重后集合一致）。
    const seq = runs.get('child-rotated')?.sequence ?? []
    expect(seq).toHaveLength(3)
    expect([...seq].map((r) => r.model).sort()).toEqual(['m1', 'm2', 'm3'])
    // 起点 = 洗牌后第一项；返回值与游标一致。
    expect(agentOptions?.model).toBe(seq[0]?.model)
    expect(result.model?.model).toBe(seq[0]?.model)
  })

  it('随机起点不同 → 顺序相应不同，但仍是同一集合的轮转', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    const taskId = await makeTask(records)
    const orders = new Set<string>()
    for (const [k, value] of [0.1, 0.4, 0.8].entries()) {
      const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
      let agentOptions: AgentOptions | undefined
      const tool = buildDispatchTool({
        records,
        roles,
        childModelRuns: runs as never,
        random: () => value,
        modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2'], ['g1', 'm3']]),
        subagents: {
          async startActivation(input: { request?: {  agentOptions?: AgentOptions  } | undefined; provider?: string; label?: string }) {
            agentOptions = input.request?.agentOptions ?? (input as { agentOptions?: AgentOptions }).agentOptions
            return { childId: `child-k${k}` }
        },
        },
      })
      await run(tool, { ...BASE_ARGS, taskId })
      const sequence = runs.get(`child-k${k}`)!.sequence
      expect(sequence).toHaveLength(3)
      expect([...sequence].map((item) => item.model).sort()).toEqual(['m1', 'm2', 'm3'])
      // 初始模型 = 旋转后的第一项。
      expect(agentOptions).toEqual({ provider: sequence[0]!.provider, model: sequence[0]!.model, reasoningEffort: 'medium' })
      orders.add(sequence.map((item) => item.model).join(','))
    }
    expect(orders.size).toBe(3)
  })

  it('不注入随机源时初始模型也是候选之一（默认 Math.random）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    const taskId = await makeTask(records)
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2'], ['g1', 'm3']]),
      roles,
      childModelRuns: runs as never,
      subagents: {
        async startActivation(input: { request?: {  agentOptions?: AgentOptions  } | undefined; provider?: string; label?: string }) {
          agentOptions = input.request?.agentOptions ?? (input as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-default-random' }
        },
      },
    })
    await run(tool, { ...BASE_ARGS, taskId })
    expect(['m1', 'm2', 'm3']).toContain(agentOptions!.model)
    const sequence = runs.get('child-default-random')!.sequence
    expect(sequence).toHaveLength(3)
    expect(sequence[0]!.model).toBe(agentOptions!.model)
  })

  it('派发可显式指定模型（provider + model 成对提供）：成对校验生效，指定模型为首项，回退链去重续接', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    let reads = 0
    const wrapped = {
      ...roles,
      async read(name: string) {
        reads += 1
        return roles.read(name)
      },
    }
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles: wrapped,
      childModelRuns: runs as never,
      random: () => 0,
      modelCatalog: dispatchableCatalog([['openai', 'gpt-4.1'], ['deepseek', 'deepseek-chat']]),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-override' }
        },
      },
    })
    // 只传 provider 报错。
    await expect(run(tool, { ...BASE_ARGS, provider: 'only-provider' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // 只传 model 报错。
    await expect(run(tool, { ...BASE_ARGS, model: 'only-model' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // 成对传参且模型可路由：成功派发，指定模型为首项，回退链去重续接。
    const result = await run(tool, { ...BASE_ARGS, provider: 'deepseek', model: 'deepseek-chat' }) as { model?: { provider: string; model: string } }
    expect(result.model).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(agentOptions).toEqual({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' })
    expect(runs.get('child-override')?.sequence).toEqual([
      { provider: 'deepseek', model: 'deepseek-chat' },
      { provider: 'openai', model: 'gpt-4.1' },
    ])
  })

  it('工具参数包含 provider/model；工具说明写明可显式指定模型', async () => {
    const { records, roles } = await makeDeps()
    const tool = buildDispatchTool({ records, roles, modelCatalog: dispatchableCatalog() })
    const properties = (tool.parameters as { properties: Record<string, unknown> }).properties
    expect(properties).toHaveProperty('provider')
    expect(properties).toHaveProperty('model')
    expect(tool.description).toContain('显式指定')
    expect(tool.description).toContain('provider+model')
  })

  it('continue 带 provider 或 model 时 INVALID_INPUT，不投递也不改任务正文', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const taskId = await makeTask(records)
    const before = (await records.read('root-1', taskId, taskId)).record.body
    await records.create('root-1', {
      kind: 'assignment',
      taskId,
      title: '已有分工',
      body: '分工',
      sessions: [{ sessionId: 'child-keep', label: '执行者' }],
    })
    const startActivation = vi.fn()
    const sendMessage = vi.fn()
    const tool = buildDispatchTool({ records, roles, subagents: { startActivation, sendMessage }, modelCatalog: dispatchableCatalog() })
    await expect(run(tool, { ...BASE_ARGS, mode: 'continue', expectedChildId: 'child-keep', provider: 'deepseek', task: '不要写入' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(run(tool, { ...BASE_ARGS, mode: 'continue', expectedChildId: 'child-keep', model: 'gpt', task: '不要写入' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(startActivation).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect((await records.read('root-1', taskId, taskId)).record.body).toBe(before)
  })

  it('startActivation 抛错不登记游标，也不改试剩余候选', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    const runs = new Map<string, unknown>()
    let calls = 0
    const tool = buildDispatchTool({
      records,
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2'], ['g1', 'm3']]),
      roles,
      childModelRuns: runs as never,
      subagents: {
        async startActivation() {
          calls += 1
          throw new Error('activation limit')
        },
      },
    })
    await expect(run(tool, BASE_ARGS)).rejects.toThrow(/activation limit/)
    expect(calls).toBe(1)
    expect(runs.size).toBe(0)
  })

  it('调用方没有 id 时游标里的 parentSessionId 是空串', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const taskId = await makeTask(records)
    const runs = new Map<string, { parentSessionId: string }>()
    const tool = buildDispatchTool({
      records,
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2'], ['g1', 'm3']]),
      roles,
      childModelRuns: runs as never,
      subagents: { async startActivation() { return { childId: 'child-noid' } } },
    })
    await run(tool, { ...BASE_ARGS, taskId })
    expect(runs.get('child-noid')?.parentSessionId).toBe('')
  })
})

describe('dispatch circuit breaker — 熔断中的候选被跳过，全熔断仍照常派', () => {
  async function setup(models: Array<{ provider: string; model: string }>) {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const taskId = await makeTask(records)
    const breakers: BreakerTable = new Map()
    let request: { agentOptions?: Record<string, unknown>; prompt?: unknown; parent?: unknown; maxDepth?: number } | undefined
    const subagents = {
      async startActivation(input: { request?: {  agentOptions?: Record<string, unknown>  } | undefined; provider?: string; label?: string }) {
        request = input.request ?? { agentOptions: (input as { agentOptions?: AgentOptions }).agentOptions, prompt: (input as { prompt?: unknown }).prompt as never, parent: (input as { parent?: unknown }).parent, maxDepth: (input as { maxDepth?: number }).maxDepth }
        return { childId: 'child-breaker' }
      },
    }
    const tool = buildDispatchTool({ records, roles, subagents, breakers, random: () => 0, modelCatalog: dispatchableCatalog(models.map(({ provider, model }) => [provider, model])) })
    return { records, taskId, breakers, tool, subagents, getRequest: () => request }
  }

  it('熔断期内的候选被跳过：起点模型在熔断时改用下一个候选', async () => {
    const h = await setup([
      { provider: 'g1', model: 'm1' },
      { provider: 'g1', model: 'm2' },
    ])
    tripBreaker(h.breakers, 'g1', 'm1', { code: 'AUTH' })
    const result = await run(h.tool, { ...BASE_ARGS, taskId: h.taskId }) as { diagnostics?: { breaker?: { skipped: Array<{ provider: string; model: string }>; allTripped: boolean; note: string } } }
    expect(h.getRequest()?.agentOptions).toMatchObject({ provider: 'g1', model: 'm2' })
    const breaker = result.diagnostics?.breaker as { skipped: Array<{ provider: string; model: string }>; allTripped: boolean; note: string }
    expect(breaker.skipped).toEqual([{ provider: 'g1', model: 'm1' }])
    expect(breaker.allTripped).toBe(false)
    expect(breaker.note).toContain('跳过')
  })

  it('全部候选都在熔断期：仍按轮转派出，并注明全部熔断', async () => {
    const h = await setup([
      { provider: 'g1', model: 'm1' },
      { provider: 'g1', model: 'm2' },
    ])
    tripBreaker(h.breakers, 'g1', 'm1', { code: 'AUTH' })
    tripBreaker(h.breakers, 'g1', 'm2', { code: 'AUTH' })
    const result = await run(h.tool, { ...BASE_ARGS, taskId: h.taskId }) as { diagnostics?: { breaker?: { skipped: Array<{ provider: string; model: string }>; allTripped: boolean; note: string } } }
    // 熔断只是优化，不堵死任务：照样派出去。
    // random=0 → 2 元素洗牌后 [m2, m1]；全部熔断时 filterTripped 返回原序列，第一项 m2。
    expect(h.getRequest()?.agentOptions).toMatchObject({ provider: 'g1', model: 'm2' })
    const breaker = result.diagnostics?.breaker as { skipped: Array<{ provider: string; model: string }>; allTripped: boolean; note: string }
    expect(breaker.allTripped).toBe(true)
    expect(breaker.skipped).toHaveLength(2)
    expect(breaker.note).toContain('全部候选处于熔断中，仍按回退链派出')
  })

  it('熔断到期后自动恢复：不再跳过该候选', async () => {
    const h = await setup([
      { provider: 'g1', model: 'm1' },
      { provider: 'g1', model: 'm2' },
    ])
    // 熔断已经过期（写入时刻在过去）：到期即恢复。
    tripBreaker(h.breakers, 'g1', 'm1', { code: 'AUTH' }, Date.now() - 60 * 60_000)
    const result = await run(h.tool, { ...BASE_ARGS, taskId: h.taskId }) as { diagnostics?: { breaker?: { skipped: Array<{ provider: string; model: string }>; allTripped: boolean; note: string } } }
    // random=0 → 2 元素洗牌后 [m2, m1]；m1 熔断已过期 → 不跳过，第一项 m2。
    expect(h.getRequest()?.agentOptions).toMatchObject({ provider: 'g1', model: 'm2' })
    expect(result).not.toHaveProperty('diagnostics')
  })

  it('没有候选被跳过时，返回值不带 breaker 字段', async () => {
    const h = await setup([{ provider: 'g1', model: 'm1' }])
    const result = await run(h.tool, { ...BASE_ARGS, taskId: h.taskId }) as { diagnostics?: { breaker?: { skipped: Array<{ provider: string; model: string }>; allTripped: boolean; note: string } } }
    expect(result).not.toHaveProperty('diagnostics')
  })
})

describe('推理强度按候选能力给（不强传一档模型不认的强度）', () => {
  async function dispatchWithCatalog(
    efforts: (provider: string, model: string) => string[] | undefined,
  ): Promise<AgentOptions | undefined> {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    const taskId = await makeTask(records)
    let agentOptions: AgentOptions | undefined
    // resolveModelInfo 缺席（旧版模型目录）→ 强度不传。
    const catalogWithoutInfo = modelCatalog({
      groups: [{ id: 'acp:acp-zcode', models: [{ id: 'GLM-5.3-Flash' }] }],
      routableProviders: ['acp:acp-zcode'],
      resolveModelInfo: resolveEffortsFor([]),
    })
    const catalogWithInfo = (effortIds: string[] | undefined) => modelCatalog({
      groups: [{ id: 'acp:acp-zcode', models: [{ id: 'GLM-5.3-Flash' }] }],
      routableProviders: ['acp:acp-zcode'],
      resolveModelInfo: resolveEffortsFor(effortIds ?? []),
    })
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      modelCatalog: efforts === undefined ? catalogWithoutInfo : catalogWithInfo(efforts('a', 'b') ?? []),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-effort' }
        },
      },
    })
    await run(tool, { ...BASE_ARGS, taskId })
    return agentOptions
  }

  it('候选支持 medium → 带 reasoningEffort: medium', async () => {
    const options = await dispatchWithCatalog((ids) => [...ids, 'medium'])
    expect(options).toEqual({ provider: 'acp:acp-zcode', model: 'GLM-5.3-Flash', reasoningEffort: 'medium' })
  })

  it('候选只有 low/high（无 medium）→ 取中间档 low（新行为：不固定 medium）', async () => {
    const options = await dispatchWithCatalog(() => ['low', 'high'])
    // pickMidReasoningEffort(['low','high']) = 'low'（2 元素，floor(1/2)=0）
    expect(options).toEqual({ provider: 'acp:acp-zcode', model: 'GLM-5.3-Flash', reasoningEffort: 'low' })
  })

  it('目录读不到（resolveModelInfo 抛错）→ 不出现 reasoningEffort 键', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    const taskId = await makeTask(records)
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      modelCatalog: modelCatalog({
        groups: [{ id: 'acp:acp-zcode', models: [{ id: 'GLM-5.3-Flash' }] }],
        routableProviders: ['acp:acp-zcode'],
        resolveModelInfo: async () => { throw new Error('catalog down') },
      }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-effort' }
        },
      },
    })
    await run(tool, { ...BASE_ARGS, taskId })
    expect(agentOptions).toEqual({ provider: 'acp:acp-zcode', model: 'GLM-5.3-Flash' })
  })

  it('没有宿主模型目录（resolveModelInfo 缺席）→ 不出现 reasoningEffort 键', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    const taskId = await makeTask(records)
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      // 目录有 listProviders/listModels（用于候选过滤），但没有 resolveModelInfo（强度判定走 unknown → 不传）。
      modelCatalog: modelCatalog({ groups: [{ id: 'g1', models: [{ id: 'm' }] }], routableProviders: ['g1'] }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-nollm' }
        },
      },
    })
    await run(tool, { ...BASE_ARGS, taskId })
    expect(agentOptions).toEqual({ provider: 'g1', model: 'm' })
  })
})


describe('dispatch quota filter — 派发前额度预判（W2）', () => {
  /**
   * 造一个最小额度服务：judge 按 `provider/model` 查表返回判定，缺表项 = unknown（读不到）。
   * dispatch 只用 judge 一个方法；其余面用 unknown cast（类型上满足 QuotaService）。
   */
  function quotaService(table: Record<string, 'sufficient' | 'unknown' | { insufficient: 'ratio' | 'balance' | 'uses'; observed: number }>): QuotaService {
    return {
      judge: async (provider: string, model: string) => {
        const verdict = table[`${provider}/${model}`]
        return verdict ?? 'unknown'
      },
    } as unknown as QuotaService
  }

  it('额度不足的候选不作为起点、不进回退链；返回值 quota.skipped 带原因与观测值', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    const taskId = await makeTask(records)
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      childModelRuns: runs as never,
      modelCatalog: dispatchableCatalog(),
      modelQuotas: quotaService({ 'g1/m1': { insufficient: 'ratio', observed: 0.02 } }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-quota' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string }; diagnostics?: { quota?: { skipped: Array<{ provider: string; model: string; reason: string; observed: number }>; note?: string } } }
    // 洗牌后 [m2,m3,m4,m5,m1]；额度过滤 m1 → [m2,m3,m4,m5]；再洗牌 → [m3,m4,m5,m2]，起点 m3。
    expect(agentOptions).toEqual({ provider: 'g1', model: 'm3', reasoningEffort: 'medium' })
    expect(result.model).toEqual({ provider: 'g1', model: 'm3' })
    // 回退链只剩 g1/m2、g1/m3、g1/m4、g1/m5（洗牌后顺序）：额度不足的 g1/m1 既不是起点也不进回退链。
    expect(runs.get('child-quota')?.sequence).toHaveLength(4)
    expect(result.diagnostics?.quota?.skipped).toEqual([{ provider: 'g1', model: 'm1', reason: 'ratio', observed: 0.02 }])
    expect(result.diagnostics?.quota?.note).toContain('跳过')
  })

  it('读不到额度（unknown）→ 照常参与，返回值无 quota 字段（行为与没有额度预判时一致）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    const taskId = await makeTask(records)
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      modelCatalog: dispatchableCatalog(),
      modelQuotas: quotaService({}),
      subagents: {
        async startActivation() {
          return { childId: 'child-unknown' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string }; quota?: unknown }
    // random=0 → 5 元素洗牌后 [m2,m3,m4,m5,m1]，起点 m2。
    expect(result.model).toEqual({ provider: 'g1', model: 'm2' })
    expect(result).not.toHaveProperty('diagnostics')
  })

  it('轻档角色候选全部额度不足 → 回退为不过滤照常派，quota.allSkipped=true', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    const taskId = await makeTask(records)
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      modelCatalog: dispatchableCatalog(),
      random: () => 0,
      modelQuotas: quotaService({
        'g1/m1': { insufficient: 'balance', observed: 30 },
        'g1/m2': { insufficient: 'uses', observed: 2 },
        'g1/m3': { insufficient: 'ratio', observed: 0.01 },
        'g1/m4': { insufficient: 'balance', observed: 50 },
        'g1/m5': { insufficient: 'uses', observed: 1 },
      }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-all-skipped' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string }; diagnostics?: { quota?: { allSkipped?: boolean; skipped?: unknown[]; note?: string } } }
    // 全部 5 个候选额度不足 → 忽略额度预判、照常派（不堵死任务）。起点 = 洗牌后第一项 m2。
    expect(agentOptions).toEqual({ provider: 'g1', model: 'm2', reasoningEffort: 'medium' })
    expect(result.model).toEqual({ provider: 'g1', model: 'm2' })
    expect(result.diagnostics?.quota?.allSkipped).toBe(true)
    expect(result.diagnostics?.quota?.skipped).toHaveLength(5)
    expect(result.diagnostics?.quota?.note).toContain('照常派')
  })

  it('熔断与额度互不影响：熔断中的候选只被熔断剔，额度不足的候选只被额度剔', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
    })
    const taskId = await makeTask(records)
    const breakers: BreakerTable = new Map()
    tripBreaker(breakers, 'g1', 'm1', { code: 'QUOTA' })
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2'], ['g1', 'm3']]),
      roles,
      random: () => 0,
      breakers,
      modelQuotas: quotaService({ 'g1/m2': { insufficient: 'balance', observed: 10 } }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-both' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as {
      model?: { provider: string; model: string }
      diagnostics?: {
        breaker?: { skipped: Array<{ provider: string; model: string }> }
        quota?: { skipped: Array<{ provider: string; model: string; reason: string; observed: number }> }
      }
    }
    // 起点 = g1/m3（洗牌后）；g1/m1 只进 breaker.skipped，g1/m2 只进 quota.skipped。
    // dispatchableCatalog 带 resolveEffortsFor(['medium']) → 强度 medium。
    expect(agentOptions).toEqual({ provider: 'g1', model: 'm3', reasoningEffort: 'medium' })
    expect(result.diagnostics?.breaker?.skipped).toEqual([{ provider: 'g1', model: 'm1' }])
    expect(result.diagnostics?.quota?.skipped).toEqual([{ provider: 'g1', model: 'm2', reason: 'balance', observed: 10 }])
  })
})

// d92c3002 P1-2/3/4、P2-12：目录与标签均由依赖注入，不绕到真实配置。
describe('review regressions: level dispatch', () => {
  async function fixture(pairs: Array<[string, string]>, entries: Array<{provider: string; model: string; level: 'high' | 'medium' | 'low'}> = [], insufficient: string[] = []) {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '测试职责' })
    const runs = new Map<string, import('../../src/collaboration/model-switch.ts').ChildModelRun>()
    const read = vi.fn(modelLevelsStore(entries).read)
    const startActivation = vi.fn(async () => ({ childId: 'review-child' }))
    const tool = buildDispatchTool({ records, roles, childModelRuns: runs, random: () => 0,
      modelCatalog: dispatchableCatalog(pairs), modelLevels: { read },
      modelQuotas: { judge: async (_p: string, m: string) => insufficient.includes(m) ? { insufficient: 'balance', observed: 0 } : 'sufficient' } as QuotaService,
      subagents: { startActivation },
    })
    return { tool, runs, read, startActivation, records }
  }

  it('P1-2 ghost不派，也不进回退链；只从目录退到中', async () => {
    const f = await fixture([['live', 'good']], [{ provider: 'not-installed', model: 'ghost', level: 'high' }])
    const result = await run(f.tool, { ...BASE_ARGS, level: 'high' })
    expect(result).toMatchObject({ model: { provider: 'live', model: 'good' } })
    expect(f.runs.get('review-child')?.sequence).toEqual([{ provider: 'live', model: 'good' }])
  })

  it('P1-2 隐藏、failures与missing均剔除；退让保留归因，未安装不报', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '测试' })
    const listProviders = vi.fn(() => [{ id: 'hidden' }, { id: 'live' }])
    const llm = { listProviders, resolveModelInfo: async () => ({}) }
    const tool = buildDispatchTool({ records, roles, llm: () => llm,
      modelCatalog: modelCatalog({ groups: [{ id: 'live', models: [{ id: 'good' }] }], routableProviders: ['live'], failures: [{ id: 'failed' }] }),
      modelLevels: modelLevelsStore(['hidden', 'failed', 'live', 'absent'].map((provider) => ({ provider, model: 'gone', level: 'high' }))),
      subagents: fakeSubagents().face,
    })
    const result = await run(tool, { ...BASE_ARGS, level: 'high' })
    expect(result).toMatchObject({ model: { provider: 'live', model: 'good' }, diagnostics: { levelFallback: { reason: 'no-routable', skipped: [
      { provider: 'hidden', model: 'gone', cause: 'provider-empty', reason: 'provider-empty' },
      { provider: 'failed', model: 'gone', cause: 'provider-empty', reason: 'provider-empty' },
      { provider: 'live', model: 'gone', cause: 'missing', reason: 'missing' },
    ] } } })
    expect((result as { diagnostics?: Record<string, unknown> }).diagnostics).not.toHaveProperty('catalog')
    expect(listProviders).toHaveBeenCalledTimes(1)
  })

  it('P1-2 两级目录均空则拒绝且不建任务、不派子会话', async () => {
    const f = await fixture([], [{ provider: 'absent', model: 'ghost', level: 'high' }])
    await expect(run(f.tool, { ...BASE_ARGS, level: 'high' })).rejects.toThrow('没有任何可路由')
    expect(f.startActivation).not.toHaveBeenCalled()
    expect(await f.records.list('root-1')).toEqual([])
  })

  // d92c3002 P1-1：目录读不到（problem）与目录能读但全部不可路由，要给出不同文案，
  // 且两种都在建任务之前拒绝（不留孤儿任务）。
  it('P1-1 目录读不到（缺席）→ 文案说明「目录为空/服务未就绪」而非级别选错，且不建任务', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '测试职责' })
    const startActivation = vi.fn(async () => ({ childId: 'review-child' }))
    // deps.modelCatalog 缺席 → readDispatchCatalog 返回 problem:'absent'
    const tool = buildDispatchTool({ records, roles, childModelRuns: new Map(), random: () => 0,
      modelLevels: modelLevelsStore([]), subagents: { startActivation },
    } as never)
    let message = ''
    try { await run(tool, { ...BASE_ARGS, level: 'high' }) } catch (error) { message = error instanceof Error ? error.message : String(error) }
    expect(message).toContain('模型目录为空或当前全部不可路由')
    expect(message).toContain('而非级别选错')
    expect(message).not.toContain('没有任何可路由的模型')
    expect(startActivation).not.toHaveBeenCalled()
    // 拒绝发生在建任务之前：root-1 下没有自动建的孤儿任务。
    expect(await records.list('root-1')).toEqual([])
  })

  it('P1-1 目录能读但形状不对（problem:shape）→ 同样归为「目录为空」并拒绝，不建任务', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '测试职责' })
    const startActivation = vi.fn(async () => ({ childId: 'review-child' }))
    // modelCatalog() 返回非对象（数组）→ parseModelCatalog problem:'shape'
    const tool = buildDispatchTool({ records, roles, childModelRuns: new Map(), random: () => 0,
      modelCatalog: modelCatalog({ groups: 'not-an-array', routableProviders: [] } as never), modelLevels: modelLevelsStore([]), subagents: { startActivation },
    } as never)
    let message = ''
    try { await run(tool, { ...BASE_ARGS, level: 'high' }) } catch (error) { message = error instanceof Error ? error.message : String(error) }
    expect(message).toContain('模型目录为空或当前全部不可路由')
    expect(startActivation).not.toHaveBeenCalled()
    expect(await records.list('root-1')).toEqual([])
  })

  it('P1-1 目录能读但全部不可路由 → 文案是「没有任何可路由的模型」，不建任务', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '测试职责' })
    const startActivation = vi.fn(async () => ({ childId: 'review-child' }))
    // 目录有组但 routableProviders 为空 → problem===undefined、全部不可路由
    const tool = buildDispatchTool({ records, roles, childModelRuns: new Map(), random: () => 0,
      modelCatalog: modelCatalog({ groups: [{ id: 'g1', models: [{ id: 'm1' }] }], routableProviders: [] }),
      modelLevels: modelLevelsStore([]), subagents: { startActivation },
    } as never)
    let message = ''
    try { await run(tool, { ...BASE_ARGS, level: 'high' }) } catch (error) { message = error instanceof Error ? error.message : String(error) }
    expect(message).toContain('没有任何可路由的模型')
    expect(message).not.toContain('宿主模型目录服务未就绪')
    expect(startActivation).not.toHaveBeenCalled()
    expect(await records.list('root-1')).toEqual([])
  })

  it('P1-2 预填离线候选不进入回退链', async () => {
    const f = await fixture([['acp:acp-zcode', 'GLM-5.3']])
    const result = await run(f.tool, { ...BASE_ARGS, level: 'high' })
    expect(f.runs.get('review-child')?.sequence).toEqual([{ provider: 'acp:acp-zcode', model: 'GLM-5.3' }])
    expect(result).toMatchObject({ diagnostics: { catalog: { skipped: [{ provider: 'acp:acp-zcode', model: 'glm-5.4', reason: 'missing' }] } } })
  })

  it.each(['low', 'medium'] as const)('P1-3 预填high显式%s后不留在high，标签只读一次', async (level) => {
    const f = await fixture([['acp:acp-zcode', 'GLM-5.3'], ['p', 'h']], [
      { provider: 'acp:acp-zcode', model: 'GLM-5.3', level }, { provider: 'p', model: 'h', level: 'high' },
    ])
    await run(f.tool, { ...BASE_ARGS, level: 'high' })
    expect(f.runs.get('review-child')?.sequence).toEqual([{ provider: 'p', model: 'h' }])
    expect(f.read).toHaveBeenCalledTimes(1)
  })

  it('P1-4 全high额度不足退medium，保留额度原因与观测值', async () => {
    const f = await fixture([['p', 'h'], ['p', 'm']], [{ provider: 'p', model: 'h', level: 'high' }], ['h'])
    const result = await run(f.tool, { ...BASE_ARGS, level: 'high' })
    expect(result).toMatchObject({ model: { model: 'm' }, level: { requested: 'high', used: 'medium' }, diagnostics: { levelFallback: {
      reason: 'no-quota-sufficient', skipped: [{ provider: 'p', model: 'h', cause: 'quota', reason: 'balance', observed: 0 }],
    } } })
    const diagnostics = (result as { diagnostics?: Record<string, unknown> }).diagnostics
    expect(diagnostics).not.toHaveProperty('quota')
    // N-5：退让时把 levelInfo.note 的人话说明带进 diagnostics（正常成功仍不带 diagnostics）
    expect(String(diagnostics?.levelNote)).toContain('退到「中」')
    expect(String(diagnostics?.levelNote)).toContain('额度不足')
  })

  it('P1-4 中档也不足时从中档忽略额度；不回high', async () => {
    const f = await fixture([['p', 'h'], ['p', 'm']], [{ provider: 'p', model: 'h', level: 'high' }], ['h', 'm'])
    expect(await run(f.tool, { ...BASE_ARGS, level: 'high' })).toMatchObject({ model: { model: 'm' }, level: { used: 'medium' }, diagnostics: { quota: { allSkipped: true, skipped: [{ model: 'm', reason: 'balance', observed: 0 }] } } })
  })

  it('P1-4 中档为空而high全不足，回原档忽略额度并说明', async () => {
    const f = await fixture([['p', 'h']], [{ provider: 'p', model: 'h', level: 'high' }], ['h'])
    const result = await run(f.tool, { ...BASE_ARGS, level: 'high' })
    expect(result).toMatchObject({ model: { model: 'h' }, level: { used: 'high' }, diagnostics: { quota: { allSkipped: true } } })
    expect(result).not.toHaveProperty('diagnostics.levelFallback')
  })

  it('P2-12 返回嵌套level且source来自洗牌后的实际模型，符合输出schema', async () => {
    const f = await fixture([['p', 'default'], ['p', 'explicit']], [{ provider: 'p', model: 'explicit', level: 'medium' }])
    const result = await run(f.tool, BASE_ARGS)
    expect(result).toMatchObject({ model: { model: 'explicit' }, level: { requested: 'medium', used: 'medium', source: 'explicit' } })
    // 递归验证本工具使用的 JSON schema 子集，尤其 additionalProperties:false。
    const check = (schema: any, value: any): void => {
      if (schema.type === 'object') {
        expect(value).toBeTypeOf('object')
        for (const key of schema.required ?? []) expect(value).toHaveProperty(key)
        for (const [key, item] of Object.entries(value)) {
          if (schema.additionalProperties === false) expect(schema.properties).toHaveProperty(key)
          if (schema.properties?.[key]) check(schema.properties[key], item)
        }
      } else if (schema.type === 'array') { expect(Array.isArray(value)).toBe(true); value.forEach((v: unknown) => check(schema.items, v)) }
      else if (schema.type) expect(typeof value).toBe(schema.type)
      if (schema.enum) expect(schema.enum).toContain(value)
    }
    check(f.tool.output!.schema, result)
  })
})

/**
 * 显式指定 provider/model 的边界覆盖（评审阻断项 B4 补齐）：
 *  - (a) 非法/不在目录的模型拒绝且无副作用；
 *  - (b) 显式模型即使处于熔断/额度不足/其 level 无其他候选也作为首项派出；
 *  - (c) 显式模型生效级别与请求 level 不同、请求 level 无候选时仍成功，回退链正确；
 *  - (d) 指定模型运行失败后沿 childModelRuns 回退链继续换候选；
 *  - (e) 不传 provider/model 时既有行为不变。
 */
describe('dispatch explicit model — B4 边界覆盖', () => {
  it('(a) 非法/不在目录的显式模型拒绝且无副作用：roles.read=0、无 task、runs 空、未调 startActivation', async () => {
    const { records, roles } = await makeDeps()
    let reads = 0
    const wrapped = {
      ...roles,
      async read(name: string) {
        reads += 1
        return roles.read(name)
      },
    }
    const runs = new Map<string, unknown>()
    const startActivation = vi.fn(async () => ({ childId: 'child-x' }))
    // 目录里只有 g1/m1；显式指定 g1/g2（不在目录）。
    const tool = buildDispatchTool({
      records,
      roles: wrapped,
      childModelRuns: runs as never,
      subagents: { startActivation },
      modelCatalog: dispatchableCatalog([['g1', 'm1']]),
    })
    await expect(run(tool, { ...BASE_ARGS, provider: 'g1', model: 'g2' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // 无副作用：读角色 0 次、无任务记录、回退游标为空、未创建子会话。
    expect(reads).toBe(0)
    expect(await records.list('root-1', { kind: 'task' })).toEqual([])
    expect(runs.size).toBe(0)
    expect(startActivation).not.toHaveBeenCalled()
  })

  it('(b) 显式模型处于熔断也作为首项正常派出，不返回错误', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const breakers: BreakerTable = new Map()
    // 显式指定的 g1/m1 处于熔断——用户显式选择优先，仅做目录可路由校验，不因熔断跳过。
    tripBreaker(breakers, 'g1', 'm1', { code: 'AUTH' })
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      breakers,
      random: () => 0,
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-tripped' }
        },
      },
      // 目录里 g1/m1（被熔断）与 g1/m2（回退候选）。
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2']]),
    })
    const result = (await run(tool, { ...BASE_ARGS, provider: 'g1', model: 'm1' })) as {
      model?: { provider: string; model: string }
      level: { requested: string; used: string; source: string }
      diagnostics?: { levelFallback?: unknown }
    }
    // 首项是显式指定的熔断模型，照常派出。
    expect(agentOptions).toMatchObject({ provider: 'g1', model: 'm1' })
    expect(result.model).toEqual({ provider: 'g1', model: 'm1' })
    // R1：level.used/source 按实际派出的首项（显式模型）生效级别算，不按请求 level。
    // g1/m1 无显式标签、目录无级别信息 → 默认 medium；请求也是 medium → source=default、无 fallback。
    expect(result.level.used).toBe('medium')
    expect(result.level.source).toBe('default')
    expect(result.diagnostics?.levelFallback).toBeUndefined()
  })

  it('(b-r2) 显式模型同时被熔断且额度不足：breaker/quota skipped 不含显式首项，照常派出', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const breakers: BreakerTable = new Map()
    // 显式指定的 g1/m1 同时被熔断 + 额度不足——它已作为首项照常派出，不能又被列为「跳过」。
    tripBreaker(breakers, 'g1', 'm1', { code: 'AUTH' })
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      breakers,
      random: () => 0,
      modelQuotas: {
        judge: async (provider: string, model: string) =>
          provider === 'g1' && model === 'm1' ? { insufficient: 'ratio', observed: 0.01 } : 'sufficient',
      } as never,
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-r2' }
        },
      },
      // 目录里 g1/m1（显式，被熔断+额度不足）与 g1/m2（回退候选）。
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2']]),
    })
    const result = (await run(tool, { ...BASE_ARGS, provider: 'g1', model: 'm1' })) as {
      model?: { provider: string; model: string }
      diagnostics?: {
        breaker?: { skipped: Array<{ provider: string; model: string }>; allTripped: boolean; note: string }
        quota?: { skipped: Array<{ provider: string; model: string }>; note: string }
      }
    }
    // 首项是显式模型，照常派出（不因熔断或额度跳过）。
    expect(agentOptions).toMatchObject({ provider: 'g1', model: 'm1' })
    expect(result.model).toEqual({ provider: 'g1', model: 'm1' })
    // 显式首项不出现在 breaker.skipped / quota.skipped 里（它已作为首项派出，不算被跳过）。
    expect(result.diagnostics?.breaker?.skipped ?? []).not.toContainEqual({ provider: 'g1', model: 'm1' })
    expect(result.diagnostics?.quota?.skipped ?? []).not.toContainEqual({ provider: 'g1', model: 'm1' })
  })

  it('(b2) 显式模型生效级别无其他候选（请求 medium 但显式模型只属 high）也成功，回退链仅显式首项', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    // 显式模型 g1/hi 生效级别为 high；请求用缺省 medium（该级别无候选）。
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      modelLevels: modelLevelsStore([{ provider: 'g1', model: 'hi', level: 'high' }]),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-onlyhi' }
        },
      },
      modelCatalog: dispatchableCatalog([['g1', 'hi']]),
    })
    const result = (await run(tool, { ...BASE_ARGS, provider: 'g1', model: 'hi' })) as {
      model?: { provider: string; model: string }
    }
    // 不因 medium 无候选而拒绝，显式 high 模型作为首项（也是唯一项）派出。
    expect(agentOptions).toMatchObject({ provider: 'g1', model: 'hi' })
    expect(result.model).toEqual({ provider: 'g1', model: 'hi' })
    expect(runs.get('child-onlyhi')?.sequence).toEqual([{ provider: 'g1', model: 'hi' }])
  })

  it('(c) 显式模型生效级别 high、请求 medium 无候选时仍成功，回退链去重续接既有 level 候选', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    // 显式 high 模型 g1/hi；medium 级另有 g1/md（回退候选）。
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      modelLevels: modelLevelsStore([
        { provider: 'g1', model: 'hi', level: 'high' },
        { provider: 'g1', model: 'md', level: 'medium' },
      ]),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-difflevel' }
        },
      },
      modelCatalog: dispatchableCatalog([['g1', 'hi'], ['g1', 'md']]),
    })
    const result = (await run(tool, { ...BASE_ARGS, provider: 'g1', model: 'hi' })) as {
      model?: { provider: string; model: string }
    }
    // 首项显式模型，回退链去重后续接 medium 候选 g1/md。
    expect(agentOptions).toMatchObject({ provider: 'g1', model: 'hi' })
    expect(result.model).toEqual({ provider: 'g1', model: 'hi' })
    expect(runs.get('child-difflevel')?.sequence).toEqual([
      { provider: 'g1', model: 'hi' },
      { provider: 'g1', model: 'md' },
    ])
  })

  it('(d) 显式指定模型运行失败后沿回退链换下一个候选（end-to-end）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const runs = new Map<string, import('../../src/collaboration/model-switch.ts').ChildModelRun>()
    const select = vi.fn(async (opts: { provider: string; model: string; reasoningEffort?: string }) => undefined)
    // 子会话：首轮 running → 报可切换错误（RATE_LIMIT）；idle 后 onAgentStatus 触发切换。
    // proceed 调的是 agent.model.select，不是 agent.selectModel。
    const child = { id: 'child-sw', status: 'idle', model: { select } }
    const parent = { id: 'parent-1', status: 'idle' }
    const sendMessage = vi.fn(async () => 'msg-1')
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      subagents: {
        startActivation: vi.fn(async () => ({ childId: 'child-sw', result: Promise.resolve({}) })),
        sendMessage,
      },
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2']]),
    })
    await run(tool, { ...BASE_ARGS, provider: 'g1', model: 'm1' }, { agent: { id: 'parent-1', session: 'parent-1' } })
    // 派发时登记的游标：首项为显式指定的 m1，回退链去重续接 m2。
    const run0 = runs.get('child-sw')!
    expect(run0.sequence[0]).toEqual({ provider: 'g1', model: 'm1' })
    expect(run0.sequence[1]).toEqual({ provider: 'g1', model: 'm2' })
    expect(run0.phase).toBe('armed')
    expect(run0.index).toBe(0)
    // 模拟子会话首轮 running 报 RATE_LIMIT → 进入 switching；idle 后切换（用真实 createModelSwitch 驱动）。
    const { createModelSwitch } = await import('../../src/collaboration/model-switch.ts')
    const switcher = createModelSwitch({
      runs,
      records,
      signal: new AbortController().signal,
      getAgents: () => ({ get: (id: string) => (id === 'child-sw' ? child : id === 'parent-1' ? parent : undefined) }),
      getSubagents: () => ({ sendMessage }),
      getLlm: () => ({
        listProviders: async () => [{ id: 'g1' }],
        listModels: async () => [],
        resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'medium', name: 'medium' }] } }),
      }),
      breakers: new Map(),
      waitPolicy: { pollMs: 1, timeoutMs: 5_000 },
    })
    child.status = 'running'
    await switcher.onSessionEvent(
      { id: 'child-sw' },
      { type: 'turn/end', turn: 3, data: { turn: 3, reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: '限流' } } } },
    )
    // 子会话还没空闲 → 不立即切。
    expect(select).not.toHaveBeenCalled()
    child.status = 'idle'
    await switcher.onAgentStatus({ agent: { id: 'child-sw' }, status: 'idle' })
    // 等重试链跑完（retryAfterWait 用 pollMs=1 快速重试）。
    await new Promise((resolve) => setTimeout(resolve, 20))
    // 切到回退链下一项 m2（不是显式首项 m1）。
    expect(select).toHaveBeenCalledTimes(1)
    expect(select).toHaveBeenCalledWith({ provider: 'g1', model: 'm2', reasoningEffort: 'medium' })
    expect(runs.get('child-sw')?.index).toBe(1)
    expect(runs.get('child-sw')?.phase).toBe('armed')
  })

  it('(e) 不传 provider/model 时既有行为不变：按 level 随机选首项并登记回退链', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-nodefault' }
        },
      },
      modelCatalog: dispatchableCatalog([['deepseek', 'deepseek-chat'], ['openai', 'gpt-4.1']]),
    })
    const result = (await run(tool, BASE_ARGS)) as {
      explicitModel?: unknown
      model?: { provider: string; model: string }
      level: { requested: string; used: string; source: string; explicit?: unknown }
      diagnostics?: { levelFallback?: unknown }
    }
    // 无显式模型：不返回 explicitModel / level.explicit，首项按 level 洗牌选出（顺序不固定，断言集合）。
    expect(result).not.toHaveProperty('explicitModel')
    expect(result.level).not.toHaveProperty('explicit')
    expect(agentOptions).toBeDefined()
    // R1/R5：不传模型时 level 块全部字段与改造前一致——requested=used=medium（无退让）、source=default、无 fallback。
    expect(result.level.requested).toBe('medium')
    expect(result.level.used).toBe('medium')
    expect(result.level.source).toBe('default')
    expect(result.diagnostics?.levelFallback).toBeUndefined()
    // 回退链包含两个候选（顺序可能因洗牌而异，用集合断言）。
    const seq = runs.get('child-nodefault')?.sequence ?? []
    expect(seq).toHaveLength(2)
    expect(seq).toContainEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(seq).toContainEqual({ provider: 'openai', model: 'gpt-4.1' })
  })
})

/**
 * 显式模型列表（models 数组）覆盖：
 *  - 校验：形状/重复/互斥/空数组/continue、不在可路由目录、目录不可用、全零权重 → 一律 INVALID_INPUT 且无副作用；
 *  - 加权顺序：列表内按现有 modelWeights 选首项，其余按同一顺序作回退链；权重 0 排除；model-wide 回落；默认 5；
 *  - 列表路径不读 level 候选、不因熔断/额度/并发满跳过、不做 level 补充或退让；
 *  - 返回值、level 块、explicitModels 与分工记录正文准确；
 *  - 运行时失败沿列表顺序切换，不越出列表；
 *  - 不传 models 时输出形状与行为不变。
 */
describe('dispatch explicit model list — models 数组', () => {
  const p = (provider: string, model: string): { provider: string; model: string } => ({ provider, model })
  const weightStore = (entries: Array<{ provider: string; model: string; weight: number }>) => ({
    async read(): Promise<{ entries: Array<{ provider: string; model: string; weight: number }> }> {
      return { entries }
    },
  })
  const checkSchema = (schema: any, value: any): void => {
    if (schema.type === 'object') {
      expect(value).toBeTypeOf('object')
      for (const key of schema.required ?? []) expect(value).toHaveProperty(key)
      for (const [key, item] of Object.entries(value)) {
        if (schema.additionalProperties === false) expect(schema.properties).toHaveProperty(key)
        if (schema.properties?.[key]) checkSchema(schema.properties[key], item)
      }
    } else if (schema.type === 'array') {
      expect(Array.isArray(value)).toBe(true)
      value.forEach((v: unknown) => checkSchema(schema.items, v))
    } else if (schema.type) expect(typeof value).toBe(schema.type)
    if (schema.enum) expect(schema.enum).toContain(value)
  }

  it('工具参数含 models 数组；说明写明显式模型列表与回退仅限列表内', async () => {
    const { records, roles } = await makeDeps()
    const tool = buildDispatchTool({ records, roles, modelCatalog: dispatchableCatalog() })
    const params = tool.parameters as { properties: Record<string, any> }
    expect(params.properties.models).toMatchObject({ type: 'array' })
    expect(params.properties.models.items).toMatchObject({ type: 'object', required: ['provider', 'model'], additionalProperties: false })
    expect(tool.description).toContain('models')
    expect(tool.description).toContain('显式模型列表')
    expect(tool.description).toContain('失败只在列表内回退')
  })

  it('非法输入（空数组/非数组/非法形状/重复/互斥）一律 INVALID_INPUT 且无副作用', async () => {
    const cases: Array<Record<string, unknown>> = [
      { models: [] },
      { models: 'g1/m1' },
      { models: { provider: 'g1', model: 'm1' } },
      { models: [null] },
      { models: ['g1/m1'] },
      { models: [{ provider: 'g1' }] },
      { models: [{ model: 'm1' }] },
      { models: [{ provider: 'g1', model: '' }] },
      { models: [{ provider: 'g1', model: '   ' }] },
      { models: [{ provider: 1, model: 'm1' }] },
      { models: [{ provider: 'g1', model: 'm1', extra: 1 }] },
      { models: [p('g1', 'm1'), p('g1', 'M1')] },
      { models: [p('g1', 'm1'), p('g1', ' m1 ')] },
      { models: [p('g1', 'm1')], provider: 'g1' },
      { models: [p('g1', 'm1')], model: 'm1' },
      { models: [p('g1', 'm1')], provider: 'g1', model: 'm1' },
    ]
    for (const extra of cases) {
      const { records, roles } = await makeDeps()
      let reads = 0
      const wrapped = { ...roles, async read(name: string) { reads += 1; return roles.read(name) } }
      const runs = new Map<string, unknown>()
      const startActivation = vi.fn(async () => ({ childId: 'child-none' }))
      const tool = buildDispatchTool({
        records,
        roles: wrapped,
        childModelRuns: runs as never,
        subagents: { startActivation },
        modelCatalog: dispatchableCatalog([['g1', 'm1']]),
      })
      await expect(run(tool, { ...BASE_ARGS, ...extra }), JSON.stringify(extra)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      expect(reads, JSON.stringify(extra)).toBe(0)
      expect(await records.list('root-1', { kind: 'task' }), JSON.stringify(extra)).toEqual([])
      expect(runs.size, JSON.stringify(extra)).toBe(0)
      expect(startActivation, JSON.stringify(extra)).not.toHaveBeenCalled()
    }
  })

  it('continue 携带 models：INVALID_INPUT，不投递也不改任务正文、无副作用', async () => {
    const { records, roles } = await makeDeps()
    let reads = 0
    const wrapped = { ...roles, async read(name: string) { reads += 1; return roles.read(name) } }
    const taskId = await makeTask(records)
    const before = (await records.read('root-1', taskId, taskId)).record.body
    await records.create('root-1', {
      kind: 'assignment',
      taskId,
      title: '已有分工',
      body: '分工',
      sessions: [{ sessionId: 'child-keep', label: '执行者' }],
    })
    const startActivation = vi.fn()
    const sendMessage = vi.fn()
    const tool = buildDispatchTool({
      records,
      roles: wrapped,
      subagents: { startActivation, sendMessage },
      modelCatalog: dispatchableCatalog([['g1', 'm1']]),
    })
    await expect(run(tool, { ...BASE_ARGS, mode: 'continue', expectedChildId: 'child-keep', task: '不要写入', models: [p('g1', 'm1')] })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(reads).toBe(0)
    expect(startActivation).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect((await records.read('root-1', taskId, taskId)).record.body).toBe(before)
    expect(await records.list('root-1', { kind: 'task' })).toHaveLength(1)
  })

  it('不在可路由目录、目录不可用或列表权重全为 0 → 整次拒绝且无副作用', async () => {
    const cases: Array<{ name: string; catalog?: ReturnType<typeof dispatchableCatalog>; weights?: ReturnType<typeof weightStore>; models: Array<{ provider: string; model: string }> }> = [
      { name: '任一项缺失（missing）', catalog: dispatchableCatalog([['g1', 'm1']]), models: [p('g1', 'm1'), p('g1', 'm2')] },
      { name: '任一项提供方不在目录（unlisted）', catalog: dispatchableCatalog([['g1', 'm1']]), models: [p('g1', 'm1'), p('g2', 'm1')] },
      { name: '宿主目录不可用（absent）', models: [p('g1', 'm1')] },
      {
        name: '列表内全部模型权重为 0',
        catalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2']]),
        weights: weightStore([
          { provider: 'g1', model: 'm1', weight: 0 },
          { provider: 'g1', model: 'm2', weight: 0 },
        ]),
        models: [p('g1', 'm1'), p('g1', 'm2')],
      },
    ]
    for (const c of cases) {
      const { records, roles } = await makeDeps()
      let reads = 0
      const wrapped = { ...roles, async read(name: string) { reads += 1; return roles.read(name) } }
      const runs = new Map<string, unknown>()
      const startActivation = vi.fn(async () => ({ childId: 'child-none' }))
      const tool = buildDispatchTool({
        records,
        roles: wrapped,
        childModelRuns: runs as never,
        subagents: { startActivation },
        ...(c.catalog !== undefined ? { modelCatalog: c.catalog } : {}),
        ...(c.weights !== undefined ? { modelWeights: c.weights } : {}),
      })
      await expect(run(tool, { ...BASE_ARGS, models: c.models }), c.name).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      expect(reads, c.name).toBe(0)
      expect(await records.list('root-1', { kind: 'task' }), c.name).toEqual([])
      expect(runs.size, c.name).toBe(0)
      expect(startActivation, c.name).not.toHaveBeenCalled()
    }
  })

  it('4 项列表按权重排定顺序：首项=实际派出模型，其余按同一顺序回退；返回值、schema 与分工记录准确', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const models = [p('g1', 'm1'), p('g1', 'm2'), p('g1', 'm3'), p('g1', 'm4')]
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0.5,
      subagents: {
        async startActivation(input: { request?: { agentOptions?: AgentOptions } | undefined; agentOptions?: AgentOptions }) {
          agentOptions = input.request?.agentOptions ?? input.agentOptions
          return { childId: 'child-list-4' }
        },
      },
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2'], ['g1', 'm3'], ['g1', 'm4']]),
      // m4 权重 7 远大于其余 1：若按均匀随机（默认 5）首项会是 m3（random=0.5 时），按权重才是 m4。
      modelWeights: weightStore([
        { provider: 'g1', model: 'm1', weight: 1 },
        { provider: 'g1', model: 'm2', weight: 1 },
        { provider: 'g1', model: 'm3', weight: 1 },
        { provider: 'g1', model: 'm4', weight: 7 },
      ]),
    })
    const result = (await run(tool, { ...BASE_ARGS, models })) as any
    const expected = [p('g1', 'm4'), p('g1', 'm2'), p('g1', 'm3'), p('g1', 'm1')]
    expect(result.model).toEqual(p('g1', 'm4'))
    expect(result.level).toEqual({ requested: 'medium', used: 'medium', source: 'default' })
    expect(result).not.toHaveProperty('diagnostics')
    expect(agentOptions).toMatchObject({ provider: 'g1', model: 'm4' })
    expect(runs.get('child-list-4')?.sequence).toEqual(expected)
    const assignments = await records.list('root-1', { kind: 'assignment' })
    expect(assignments).toHaveLength(1)
    const body = assignments[0]!.body
    expect(body).toContain('显式模型列表')
    expect(body).toContain('g1/m4、g1/m2、g1/m3、g1/m1')
    expect(body).toContain('本次首项 g1/m4')
    expect(body).toContain('失败回退仅限列表内')
    checkSchema(tool.output!.schema, result)
  })

  it('权重 0 的项不参与；缺少权重项的按默认 5；model-wide 权重回落生效', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      subagents: { startActivation: vi.fn(async () => ({ childId: 'child-w' })) },
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2'], ['g1', 'm3']]),
      modelWeights: weightStore([
        { provider: 'g1', model: 'm1', weight: 0 },
        { provider: '', model: 'm2', weight: 0 },
      ]),
    })
    const result = (await run(tool, { ...BASE_ARGS, models: [p('g1', 'm1'), p('g1', 'm2'), p('g1', 'm3')] })) as any
    // m1 显式权重 0、m2 model-wide 权重 0 → 都排除；只剩 m3（无匹配项按默认 5）。
    expect(result.model).toEqual(p('g1', 'm3'))
    expect(runs.get('child-w')?.sequence).toEqual([p('g1', 'm3')])
  })

  it('列表路径不读/不用 level 候选：不因熔断、额度、并发满跳过任何列表项，也不补充全局候选', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    const breakers: BreakerTable = new Map()
    tripBreaker(breakers, 'g1', 'm2', { code: 'AUTH' })
    const quotaJudge = vi.fn(async () => ({ insufficient: 'balance', observed: 0 }))
    const hasRoom = vi.fn(() => false)
    const acquire = vi.fn(() => () => undefined)
    const gate = { hasRoom, acquire, activeOf: () => 5, limitOf: () => 5 }
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      subagents: { startActivation: vi.fn(async () => ({ childId: 'child-skip' })) },
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2'], ['g1', 'h1'], ['g1', 'h2']]),
      modelLevels: modelLevelsStore([
        { provider: 'g1', model: 'm1', level: 'low' },
        { provider: 'g1', model: 'h1', level: 'high' },
        { provider: 'g1', model: 'h2', level: 'high' },
      ]),
      breakers,
      modelQuotas: { judge: quotaJudge } as unknown as QuotaService,
      concurrency: gate as never,
      modelWeights: weightStore([{ provider: 'g1', model: 'm1', weight: 1 }, { provider: 'g1', model: 'm2', weight: 1 }]),
    })
    const result = (await run(tool, { ...BASE_ARGS, level: 'high', models: [p('g1', 'm1'), p('g1', 'm2')] })) as any
    expect(result.model).toEqual(p('g1', 'm1'))
    expect(result.level).toEqual({ requested: 'high', used: 'low', source: 'explicit' })
    expect(result).not.toHaveProperty('diagnostics')
    expect(runs.get('child-skip')?.sequence).toEqual([p('g1', 'm1'), p('g1', 'm2')])
    expect(quotaJudge).not.toHaveBeenCalled()
    expect(hasRoom).not.toHaveBeenCalled()
    expect(acquire).toHaveBeenCalledWith('g1')
  })

  it('运行时失败沿列表顺序切换（end-to-end），序列只含列表项、不越出到全局 level 候选', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const runs = new Map<string, import('../../src/collaboration/model-switch.ts').ChildModelRun>()
    const select = vi.fn(async (opts: { provider: string; model: string; reasoningEffort?: string }) => undefined)
    const child = { id: 'child-list-sw', status: 'idle', model: { select } }
    const parent = { id: 'parent-1', status: 'idle' }
    const sendMessage = vi.fn(async () => 'msg-1')
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      subagents: {
        startActivation: vi.fn(async () => ({ childId: 'child-list-sw', result: Promise.resolve({}) })),
        sendMessage,
      },
      // 目录里还有 g1/m9 这个全局候选；列表不含它，回退链里不应出现。
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2'], ['g1', 'm3'], ['g1', 'm9']]),
      modelWeights: weightStore([
        { provider: 'g1', model: 'm1', weight: 1 },
        { provider: 'g1', model: 'm2', weight: 1 },
        { provider: 'g1', model: 'm3', weight: 1 },
      ]),
    })
    await run(tool, { ...BASE_ARGS, models: [p('g1', 'm1'), p('g1', 'm2'), p('g1', 'm3')] }, { agent: { id: 'parent-1', session: 'parent-1' } })
    const run0 = runs.get('child-list-sw')!
    expect(run0.sequence).toEqual([p('g1', 'm1'), p('g1', 'm2'), p('g1', 'm3')])
    expect(run0.sequence).not.toContainEqual(p('g1', 'm9'))
    expect(run0.phase).toBe('armed')
    expect(run0.index).toBe(0)
    const { createModelSwitch } = await import('../../src/collaboration/model-switch.ts')
    const switcher = createModelSwitch({
      runs,
      records,
      signal: new AbortController().signal,
      getAgents: () => ({ get: (id: string) => (id === 'child-list-sw' ? child : id === 'parent-1' ? parent : undefined) }),
      getSubagents: () => ({ sendMessage }),
      getLlm: () => ({
        listProviders: async () => [{ id: 'g1' }],
        listModels: async () => [],
        resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'medium', name: 'medium' }] } }),
      }),
      breakers: new Map(),
      waitPolicy: { pollMs: 1, timeoutMs: 5_000 },
    })
    child.status = 'running'
    await switcher.onSessionEvent(
      { id: 'child-list-sw' },
      { type: 'turn/end', turn: 3, data: { turn: 3, reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: '限流' } } } },
    )
    child.status = 'idle'
    await switcher.onAgentStatus({ agent: { id: 'child-list-sw' }, status: 'idle' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(select).toHaveBeenCalledTimes(1)
    expect(select).toHaveBeenCalledWith({ provider: 'g1', model: 'm2', reasoningEffort: 'medium' })
    expect(runs.get('child-list-sw')?.index).toBe(1)
    expect(runs.get('child-list-sw')?.phase).toBe('armed')
  })

  it('不传 models 时输出形状不变：无 explicitModels；单模型路径仍按原规则续接 level 候选', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    const defaultTool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      subagents: { startActivation: vi.fn(async () => ({ childId: 'child-default' })) },
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2']]),
    })
    const defaultResult = (await run(defaultTool, BASE_ARGS)) as Record<string, unknown>
    expect(defaultResult).not.toHaveProperty('explicitModels')
    expect(defaultResult).not.toHaveProperty('explicitModel')
    expect(defaultResult).not.toHaveProperty('diagnostics')
    expect(runs.get('child-default')?.sequence).toHaveLength(2)

    const singleTool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      subagents: { startActivation: vi.fn(async () => ({ childId: 'child-single' })) },
      modelCatalog: dispatchableCatalog([['g1', 'm1'], ['g1', 'm2']]),
    })
    const singleResult = (await run(singleTool, { ...BASE_ARGS, provider: 'g1', model: 'm1' })) as Record<string, unknown>
    expect(singleResult).not.toHaveProperty('explicitModels')
    expect(singleResult.model).toEqual(p('g1', 'm1'))
    expect(singleResult).not.toHaveProperty('diagnostics')
    expect(runs.get('child-single')?.sequence).toEqual([p('g1', 'm1'), p('g1', 'm2')])
  })
})

describe('dispatch_title — 新建子会话固定标题', () => {
  it('spawn 传 title：trim 后设置标题，label 保持角色·taskId 不变', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const sub = fakeSubagents('child-title')
    const renameChildTitle = vi.fn(async () => ({ ok: true as const, title: '执行者.#12.修复登录' }))
    const tool = buildDispatchTool({
      records,
      roles,
      subagents: sub.face,
      modelCatalog: dispatchableCatalog(),
      renameChildTitle,
    })
    const result = (await run(tool, { ...BASE_ARGS, title: '  执行者.#12.修复登录  ' })) as {
      ok: boolean
      childId: string
      taskId: string
      diagnostics?: { titleStatus?: { requested: string; applied: boolean; title?: string } }
    }
    expect(renameChildTitle).toHaveBeenCalledWith('child-title', '执行者.#12.修复登录')
    expect(sub.started()!.label).toBe(`执行者·${result.taskId}`)
    // 标题设置成功不是异常：不附 diagnostics；标题失败才进 diagnostics.titleStatus。
    expect(result).not.toHaveProperty('diagnostics')
  })

  it('标题设置返回失败：派发仍成功，结果保留 childId 与原因', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const sub = fakeSubagents('child-title-fail')
    const renameChildTitle = vi.fn(async () => ({ ok: false as const, reason: 'rename denied' }))
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog(), renameChildTitle })
    const result = (await run(tool, { ...BASE_ARGS, title: '固定标题' })) as {
      childId: string
      diagnostics?: { titleStatus?: { requested: string; applied: boolean; reason: string } }
    }
    expect(result.childId).toBe('child-title-fail')
    expect(result.diagnostics?.titleStatus).toEqual({ requested: '固定标题', applied: false, reason: 'rename denied' })
    expect(await records.list('root-1', { kind: 'assignment' })).toHaveLength(1)
  })

  it('rename 抛错：派发仍成功，错误信息随结果返回', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const sub = fakeSubagents('child-title-throw')
    const tool = buildDispatchTool({
      records,
      roles,
      subagents: sub.face,
      modelCatalog: dispatchableCatalog(),
      renameChildTitle: async () => { throw new Error('title service offline') },
    })
    const result = (await run(tool, { ...BASE_ARGS, title: '固定标题' })) as {
      childId: string
      diagnostics?: { titleStatus?: { applied: boolean; reason: string } }
    }
    expect(result.childId).toBe('child-title-throw')
    expect(result.diagnostics?.titleStatus).toEqual({ requested: '固定标题', applied: false, reason: 'title service offline' })
  })

  it('标题服务缺失：派发仍成功，结果说明标题未设置', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const sub = fakeSubagents('child-no-title-service')
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog() })
    const result = (await run(tool, { ...BASE_ARGS, title: '固定标题' })) as {
      childId: string
      diagnostics?: { titleStatus?: { applied: boolean; reason: string } }
    }
    expect(result.childId).toBe('child-no-title-service')
    expect(result.diagnostics?.titleStatus?.applied).toBe(false)
    expect(result.diagnostics?.titleStatus?.reason).toContain('标题服务不可用')
  })

  it('不传 title：自动写入「任务摘要（角色名）」默认标题，返回里没有 titleStatus', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const sub = fakeSubagents('child-auto-title')
    const renameChildTitle = vi.fn(async () => ({ ok: true as const }))
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog(), renameChildTitle })
    const result = (await run(tool, { ...BASE_ARGS, task: '  改造登录模块\n\n拆成三步：\n1. 读代码\n2. 改实现  ' })) as Record<string, unknown>
    // 空白折叠成单空格、开头 40 字以内；角色名放全角括号里在最后。
    expect(renameChildTitle).toHaveBeenCalledWith('child-auto-title', '改造登录模块 拆成三步： 1. 读代码 2. 改实现（执行者）')
    expect(result).not.toHaveProperty('diagnostics')
  })

  it('autoChildTitle：空白折叠、摘要最多 40 字；角色或任务为空时退到另一方', () => {
    expect(autoChildTitle('执行者', '  第一行\n\n第二行   第三行 ')).toBe('第一行 第二行 第三行（执行者）')
    const long = '很长的任务'.repeat(20)
    expect(autoChildTitle('评审员', long)).toBe(`${long.slice(0, AUTO_CHILD_TITLE_MAX_CHARS)}（评审员）`)
    expect(autoChildTitle('', '只有任务')).toBe('只有任务')
    expect(autoChildTitle('执行者', '   ')).toBe('执行者')
    expect(autoChildTitle(undefined, '')).toBe('子会话')
  })

  it('自动标题失败（rename 抛错 / 服务缺失）：派发仍成功，结果不报 titleStatus（只有显式 title 才报）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const sub = fakeSubagents('child-auto-fail')
    const tool = buildDispatchTool({
      records,
      roles,
      subagents: sub.face,
      modelCatalog: dispatchableCatalog(),
      renameChildTitle: async () => { throw new Error('boom') },
    })
    const result = (await run(tool, BASE_ARGS)) as Record<string, unknown>
    expect(result.ok).toBe(true)
    expect(result.childId).toBe('child-auto-fail')
    expect(result).not.toHaveProperty('diagnostics')

    const noService = buildDispatchTool({ records, roles, subagents: fakeSubagents('child-auto-nosvc').face, modelCatalog: dispatchableCatalog() })
    const r2 = (await run(noService, BASE_ARGS)) as Record<string, unknown>
    expect(r2.ok).toBe(true)
    expect(r2).not.toHaveProperty('diagnostics')
  })

  it('continue：子会话还没有标题（探到空串）→ 顺手补写「本次要求摘要（角色名）」默认标题', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const taskId = await makeTask(records)
    await records.create('root-1', {
      kind: 'assignment',
      taskId,
      title: '已有分工',
      body: '分工',
      sessions: [{ sessionId: 'child-untitled', label: '执行者' }],
    })
    const sendMessage = vi.fn(async () => 'msg-untitled')
    const renameChildTitle = vi.fn(async () => ({ ok: true as const }))
    const childTitleOf = vi.fn(() => '')
    const tool = buildDispatchTool({
      records,
      roles,
      subagents: { startActivation: vi.fn(), sendMessage },
      modelCatalog: dispatchableCatalog(),
      renameChildTitle,
      childTitleOf,
    })
    const result = (await run(tool, {
      ...BASE_ARGS, mode: 'continue', expectedChildId: 'child-untitled', task: '把登录页样式改成暗色\n并补测试',
    })) as Record<string, unknown>
    expect(result).toMatchObject({ ok: true, childId: 'child-untitled', taskId, messageId: 'msg-untitled' })
    expect(childTitleOf).toHaveBeenCalledWith('child-untitled')
    expect(renameChildTitle).toHaveBeenCalledWith('child-untitled', '把登录页样式改成暗色 并补测试（执行者）')
    expect(result).not.toHaveProperty('diagnostics')
  })

  it('continue：子会话已有标题 → 保留原标题不覆盖；探不到 / 补写失败也不拦投递', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const taskId = await makeTask(records)
    await records.create('root-1', {
      kind: 'assignment',
      taskId,
      title: '已有分工',
      body: '分工',
      sessions: [{ sessionId: 'child-titled', label: '执行者' }],
    })
    const sendMessage = vi.fn(async () => 'msg-1')
    const renameChildTitle = vi.fn(async () => ({ ok: true as const }))

    // 已有标题：不调用 rename。
    const titled = buildDispatchTool({
      records,
      roles,
      subagents: { startActivation: vi.fn(), sendMessage },
      modelCatalog: dispatchableCatalog(),
      renameChildTitle,
      childTitleOf: () => '已经有的标题',
    })
    const r1 = (await run(titled, { ...BASE_ARGS, mode: 'continue', expectedChildId: 'child-titled', task: '追加要求' })) as Record<string, unknown>
    expect(r1).toMatchObject({ ok: true, messageId: 'msg-1' })
    expect(renameChildTitle).not.toHaveBeenCalled()

    // 探不到（undefined）：不动标题。
    const unknown = buildDispatchTool({
      records,
      roles,
      subagents: { startActivation: vi.fn(), sendMessage },
      modelCatalog: dispatchableCatalog(),
      renameChildTitle,
      childTitleOf: () => undefined,
    })
    const r2 = (await run(unknown, { ...BASE_ARGS, mode: 'continue', expectedChildId: 'child-titled', task: '追加要求' })) as Record<string, unknown>
    expect(r2).toMatchObject({ ok: true, messageId: 'msg-1' })
    expect(renameChildTitle).not.toHaveBeenCalled()

    // 探到了但没有标题、补写却抛错：消息照常投递，不报错。
    const failing = buildDispatchTool({
      records,
      roles,
      subagents: { startActivation: vi.fn(), sendMessage },
      modelCatalog: dispatchableCatalog(),
      renameChildTitle: async () => { throw new Error('title offline') },
      childTitleOf: () => '',
    })
    const r3 = (await run(failing, { ...BASE_ARGS, mode: 'continue', expectedChildId: 'child-titled', task: '追加要求' })) as Record<string, unknown>
    expect(r3).toMatchObject({ ok: true, childId: 'child-titled', taskId, messageId: 'msg-1' })
    expect(sendMessage).toHaveBeenCalledTimes(3)
  })

  it('空标题、非字符串与超过 80 UTF-8 字节：创建子会话前拒绝', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const sub = fakeSubagents()
    const renameChildTitle = vi.fn(async () => ({ ok: true as const }))
    const tool = buildDispatchTool({ records, roles, subagents: sub.face, modelCatalog: dispatchableCatalog(), renameChildTitle })
    await expect(run(tool, { ...BASE_ARGS, title: ' \n\t ' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(run(tool, { ...BASE_ARGS, title: 123 })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(run(tool, { ...BASE_ARGS, title: '汉'.repeat(27) })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(sub.started()).toBeUndefined()
    expect(renameChildTitle).not.toHaveBeenCalled()

    const exact = await run(tool, { ...BASE_ARGS, title: `${'汉'.repeat(26)}ab` }) as { ok: boolean; diagnostics?: unknown }
    expect(exact.ok).toBe(true)
    expect(exact).not.toHaveProperty('diagnostics')
  })

  it('continue 带 title：拒绝，不投递、不改任务正文、不设置标题', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const taskId = await makeTask(records)
    const before = (await records.read('root-1', taskId, taskId)).record.body
    await records.create('root-1', {
      kind: 'assignment',
      taskId,
      title: '已有分工',
      body: '分工',
      sessions: [{ sessionId: 'child-keep', label: '执行者' }],
    })
    const sendMessage = vi.fn()
    const renameChildTitle = vi.fn(async () => ({ ok: true as const }))
    const tool = buildDispatchTool({ records, roles, subagents: { startActivation: vi.fn(), sendMessage }, modelCatalog: dispatchableCatalog(), renameChildTitle })
    await expect(run(tool, { ...BASE_ARGS, mode: 'continue', expectedChildId: 'child-keep', task: '不要写入', title: '新标题' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(sendMessage).not.toHaveBeenCalled()
    expect(renameChildTitle).not.toHaveBeenCalled()
    expect((await records.read('root-1', taskId, taskId)).record.body).toBe(before)
  })

  it('schema 说明 title 用于固定子会话标题且只在 spawn 生效', () => {
    const tool = buildDispatchTool({ records: createRecordStore('/tmp/router-title-schema'), roles: createRoleStore('/tmp/router-title-schema') })
    const properties = (tool.parameters as { properties: Record<string, { description?: string }> }).properties
    expect(properties.title).toBeDefined()
    expect(properties.title!.description).toContain('固定')
    expect(properties.title!.description).toContain('不被自动生成覆盖')
    expect(properties.title!.description).toContain('只在 spawn 生效')
    expect(properties.title!.description).toContain('80 个 UTF-8 字节')
  })

  it('登记分工失败仍返回 childId，并保留 titleStatus', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const failingRecords = {
      ...records,
      async create(root: string, input: Parameters<typeof records.create>[1]) {
        if (input.kind === 'assignment') throw new Error('disk full')
        return records.create(root, input)
      },
    }
    const tool = buildDispatchTool({
      records: failingRecords,
      roles,
      subagents: fakeSubagents('child-record-error').face,
      modelCatalog: dispatchableCatalog(),
      renameChildTitle: async () => ({ ok: true, title: '固定标题' }),
    })
    const result = (await run(tool, { ...BASE_ARGS, title: '固定标题' })) as {
      ok: boolean
      childId: string
      diagnostics?: { recordError?: string; titleStatus?: { applied: boolean } }
    }
    expect(result.ok).toBe(true)
    expect(result.childId).toBe('child-record-error')
    expect(result.diagnostics?.recordError).toContain('disk full')
    expect(result.diagnostics?.titleStatus).toBeUndefined()
  })
})


describe('active_descendants — 同一根任务树活跃下属总并发（Router 自管 + 宿主硬上限）', () => {
  it('达 Router 配置上限拒绝新派发（在任何副作用前、不建孤儿任务）；不同根树互不占额；result 结算后释放', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const gate = createActiveDescendantGate()
    let releaseFirst!: (value: unknown) => void
    const firstResult = new Promise((resolve) => { releaseFirst = resolve })
    let seq = 0
    const subagents: SubagentsFace = {
      startActivation: vi.fn(async () => {
        seq += 1
        return { childId: `child-tree-${seq}`, result: seq === 1 ? firstResult : new Promise(() => {}) }
      }),
      // 宿主单树容量比 Router 配置宽：按 Router 配置 2 生效。
      capacityOf: () => ({ running: 0, limit: 20 }),
    }
    const tool = buildDispatchTool({
      records,
      roles,
      subagents,
      modelCatalog: dispatchableCatalog(),
      activeDescendants: gate,
      maxActiveDescendants: 2,
      maxDepth: 3,
    })
    const first = await run(tool, BASE_ARGS) as { ok: boolean; diagnostics?: unknown }
    expect(first.ok).toBe(true)
    expect(first).not.toHaveProperty('diagnostics')
    expect(gate.activeOf('root-1')).toBe(1)

    const second = await run(tool, BASE_ARGS)
    expect((second as { ok: boolean }).ok).toBe(true)
    expect(gate.activeOf('root-1')).toBe(2)
    expect(await records.list('root-1', { kind: 'task' })).toHaveLength(2)

    // 第 3 个：在任何副作用（自动建任务）之前拒绝，任务数不增加、子会话不再启动。
    await expect(run(tool, BASE_ARGS)).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('同一根任务树（root-1）当前已有 2 个活跃下属') })
    expect(gate.activeOf('root-1')).toBe(2)
    expect(await records.list('root-1', { kind: 'task' })).toHaveLength(2)
    expect(seq).toBe(2)

    // 另一根任务树独立计数，不被 root-1 的名额挡住。
    const other = await run(tool, { ...BASE_ARGS, rootSessionId: 'root-2' }) as { ok: boolean }
    expect(other.ok).toBe(true)
    expect(gate.activeOf('root-1')).toBe(2)
    expect(gate.activeOf('root-2')).toBe(1)

    // 宿主 activation.result 落定 → 释放 root-1 一个名额，可以继续派发。
    releaseFirst({})
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(gate.activeOf('root-1')).toBe(1)
    const fourth = await run(tool, BASE_ARGS) as { ok: boolean }
    expect(fourth.ok).toBe(true)
    expect(gate.activeOf('root-1')).toBe(2)
  })

  it('宿主单树容量硬上限低于 Router 配置 → 实际按宿主上限生效；成功带 diagnostics.limits，拒绝信息写明两者', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const gate = createActiveDescendantGate()
    let seq = 0
    const subagents: SubagentsFace = {
      startActivation: vi.fn(async () => ({ childId: `child-host-cap-${++seq}`, result: new Promise(() => {}) })),
      capacityOf: () => ({ running: 0, limit: 1 }),
    }
    const tool = buildDispatchTool({
      records,
      roles,
      subagents,
      modelCatalog: dispatchableCatalog(),
      activeDescendants: gate,
      maxActiveDescendants: 10,
      maxDepth: 3,
    })
    const first = await run(tool, BASE_ARGS) as {
      ok: boolean
      diagnostics?: { limits?: { maxDepth: number; maxActiveDescendants: { configured: number; hostLimit: number; effective: number } } }
    }
    expect(first.ok).toBe(true)
    expect(first.diagnostics?.limits).toEqual({
      maxDepth: 3,
      maxActiveDescendants: { configured: 10, hostLimit: 1, effective: 1 },
    })
    // 输出 schema 声明了 limits 字段（additionalProperties:false 下放行）。
    const diagnosticsSchema = (tool.output as unknown as { schema: { properties: { diagnostics: { properties: Record<string, unknown> } } } }).schema.properties.diagnostics
    expect(diagnosticsSchema.properties['limits']).toBeDefined()

    await expect(run(tool, BASE_ARGS)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('宿主单树容量硬上限为 1，低于 Router 配置的 10，实际生效上限为 1'),
    })
    expect(gate.activeOf('root-1')).toBe(1)
  })

  it('旧宿主没有 capacityOf：按 Router 配置上限执行；capacityOf 抛错不影响派发', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    for (const mode of ['absent', 'throw'] as const) {
      const gate = createActiveDescendantGate()
      let seq = 0
      const face: SubagentsFace = {
        startActivation: vi.fn(async () => ({ childId: `child-${mode}-${++seq}`, result: new Promise(() => {}) })),
      }
      if (mode === 'throw') face.capacityOf = () => { throw new Error('capacity introspection boom') }
      const tool = buildDispatchTool({
        records,
        roles,
        subagents: face,
        modelCatalog: dispatchableCatalog(),
        activeDescendants: gate,
        maxActiveDescendants: 1,
        maxDepth: 3,
      })
      const root = `root-${mode}`
      const first = await run(tool, { ...BASE_ARGS, rootSessionId: root }) as { ok: boolean; diagnostics?: unknown }
      expect(first.ok).toBe(true)
      expect(first).not.toHaveProperty('diagnostics')
      await expect(run(tool, { ...BASE_ARGS, rootSessionId: root })).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('（Router 配置上限 1）'),
      })
      expect(gate.activeOf(root)).toBe(1)
    }
  })

  it('并行竞争：两个派发同时通过预检，只有一个占额成功；失败方清理自动建任务不留孤儿', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const gate = createActiveDescendantGate()
    let seq = 0
    const startActivation = vi.fn(async () => {
      seq += 1
      return { childId: `child-race-${seq}`, result: new Promise(() => {}) }
    })
    const subagents: SubagentsFace = {
      startActivation,
      capacityOf: () => ({ running: 0, limit: 20 }),
    }
    const tool = buildDispatchTool({
      records,
      roles,
      subagents,
      modelCatalog: dispatchableCatalog(),
      activeDescendants: gate,
      maxActiveDescendants: 1,
      maxDepth: 3,
    })
    // 两个调用在同一同步段各自通过预检（此时占额仍为 0），随后在临启动前 acquire 竞争同一个名额。
    const [a, b] = await Promise.allSettled([run(tool, BASE_ARGS), run(tool, BASE_ARGS)])
    const settled = [a, b]
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const rejected = settled.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason).toMatchObject({ code: 'INVALID_INPUT' })
    expect(String((rejected.reason as Error).message)).toContain('同一根任务树（root-1）当前已有 1 个活跃下属')
    expect(startActivation).toHaveBeenCalledTimes(1)
    expect(gate.activeOf('root-1')).toBe(1)
    // 失败方在 acquire 抛错前已自动建的任务被清理：只剩成功方那一条任务记录。
    expect(await records.list('root-1', { kind: 'task' })).toHaveLength(1)
  })

  it('宿主在跑数 hostRunning 参与工具层判定：在跑数已达上限时拒绝新派发（不启动、不建任务）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const gate = createActiveDescendantGate()
    const startActivation = vi.fn(async () => ({ childId: 'child-host-running', result: new Promise(() => {}) }))
    const subagents: SubagentsFace = {
      startActivation,
      capacityOf: () => ({ running: 2, limit: 8 }),
    }
    const tool = buildDispatchTool({
      records,
      roles,
      subagents,
      modelCatalog: dispatchableCatalog(),
      activeDescendants: gate,
      maxActiveDescendants: 2,
      maxDepth: 3,
    })
    await expect(run(tool, BASE_ARGS)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('同一根任务树（root-1）当前已有 2 个活跃下属，已达并发上限 2'),
    })
    expect(startActivation).not.toHaveBeenCalled()
    expect(gate.activeOf('root-1')).toBe(0)
    expect(await records.list('root-1', { kind: 'task' })).toHaveLength(0)
  })

  it('可信根树标识：宿主 rootOf(parent) 的根会话 id 作桶键，自造不同 rootSessionId 不能拆桶', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const gate = createActiveDescendantGate()
    const startActivation = vi.fn(async () => ({ childId: 'child-trusted', result: new Promise(() => {}) }))
    const subagents: SubagentsFace = {
      startActivation,
      capacityOf: () => ({ running: 0, limit: 8 }),
      rootOf: () => ({ id: 'trusted-root-9' }),
    }
    const tool = buildDispatchTool({
      records,
      roles,
      subagents,
      modelCatalog: dispatchableCatalog(),
      activeDescendants: gate,
      maxActiveDescendants: 1,
      maxDepth: 3,
    })
    const first = await run(tool, { ...BASE_ARGS, rootSessionId: 'spoof-a' }) as { ok: boolean }
    expect(first.ok).toBe(true)
    expect(gate.activeOf('trusted-root-9')).toBe(1)
    expect(gate.activeOf('spoof-a')).toBe(0)
    // 换一个自造的 rootSessionId，仍按真实根树 trusted-root-9 计桶 → 满额拒绝并报真实根号。
    await expect(run(tool, { ...BASE_ARGS, rootSessionId: 'spoof-b' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('同一根任务树（trusted-root-9）当前已有 1 个活跃下属'),
    })
    expect(startActivation).toHaveBeenCalledOnce()
    expect(gate.activeOf('spoof-b')).toBe(0)
  })

  it('旧宿主无 rootOf：会话绑定表 rootOf(parentSessionId) 作可信桶键（传错 rootSessionId 不拆桶）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const gate = createActiveDescendantGate()
    const startActivation = vi.fn(async () => ({ childId: 'child-bound-root', result: new Promise(() => {}) }))
    const roleDuties = {
      prime: vi.fn(),
      bind: vi.fn(async () => {}),
      unbind: vi.fn(async () => {}),
      rootOf: vi.fn((sessionId: string) => (sessionId === 'parent-1' ? 'bound-root-7' : undefined)),
    }
    const tool = buildDispatchTool({
      records,
      roles,
      subagents: { startActivation, capacityOf: () => ({ running: 0, limit: 8 }) },
      roleDuties,
      modelCatalog: dispatchableCatalog(),
      activeDescendants: gate,
      maxActiveDescendants: 1,
      maxDepth: 3,
    })
    const exec = { agent: { id: 'parent-1', session: 'parent-1' } }
    const first = await run(tool, { ...BASE_ARGS, rootSessionId: 'claimed-a' }, exec) as { ok: boolean }
    expect(first.ok).toBe(true)
    expect(roleDuties.rootOf).toHaveBeenCalledWith('parent-1')
    expect(gate.activeOf('bound-root-7')).toBe(1)
    expect(gate.activeOf('claimed-a')).toBe(0)
    await expect(run(tool, { ...BASE_ARGS, rootSessionId: 'claimed-b' }, exec)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('同一根任务树（bound-root-7）当前已有 1 个活跃下属'),
    })
    expect(startActivation).toHaveBeenCalledOnce()
  })

  it('诊断报实际解析深度 request.maxDepth 而非配置值（防御：若宿主解析器返回不同合法值，以宿主返回为准）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const gate = createActiveDescendantGate()
    let seenDepth: number | undefined
    const resolveMaxDepth = vi.fn(() => 2)
    const subagents: SubagentsFace = {
      resolveMaxDepth,
      startActivation: vi.fn(async (spec) => {
        const flat = spec as { maxDepth?: number }
        seenDepth = flat.maxDepth ?? spec.request?.maxDepth
        return { childId: 'child-diag-depth', result: new Promise(() => {}) }
      }),
      capacityOf: () => ({ running: 0, limit: 1 }),
    }
    const tool = buildDispatchTool({
      records,
      roles,
      subagents,
      modelCatalog: dispatchableCatalog(),
      activeDescendants: gate,
      maxActiveDescendants: 10,
      maxDepth: 3,
    })
    const result = await run(tool, BASE_ARGS) as {
      ok: boolean
      diagnostics?: { limits?: { maxDepth: number; maxActiveDescendants: { configured: number; hostLimit: number; effective: number } } }
    }
    expect(resolveMaxDepth).toHaveBeenCalledWith(3)
    expect(seenDepth).toBe(2)
    expect(result.diagnostics?.limits).toEqual({
      maxDepth: 2,
      maxActiveDescendants: { configured: 10, hostLimit: 1, effective: 1 },
    })
  })

  it('continue 给已活跃成员发消息不重复占名额（上限已满也允许），也不阻止后续 spawn 按上限拒绝', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const gate = createActiveDescendantGate()
    const sendMessage = vi.fn(async () => 'msg-active-1')
    const startActivation = vi.fn(async () => ({ childId: 'child-active', result: new Promise(() => {}) }))
    const tracked: Array<{ childId: string; release(): void }> = []
    const slotKeeper = {
      track: vi.fn((slot: { childId: string; release(): void }) => { tracked.push(slot) }),
      markActive: vi.fn(),
      forget: vi.fn(),
    }
    const tool = buildDispatchTool({
      records,
      roles,
      subagents: { startActivation, sendMessage, capacityOf: () => ({ running: 0, limit: 8 }) },
      modelCatalog: dispatchableCatalog(),
      activeDescendants: gate,
      maxActiveDescendants: 1,
      maxDepth: 3,
      slotKeeper,
    })
    await run(tool, BASE_ARGS)
    expect(gate.activeOf('root-1')).toBe(1)
    expect(gate.isActive('root-1', 'child-active')).toBe(true)
    expect(tracked).toHaveLength(1)

    const continued = await run(tool, { rootSessionId: 'root-1', role: '执行者', task: '继续做', mode: 'continue', expectedChildId: 'child-active' }) as { ok: boolean; messageId: string }
    expect(continued.ok).toBe(true)
    expect(continued.messageId).toBe('msg-active-1')
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(gate.activeOf('root-1')).toBe(1)
    expect(tracked).toHaveLength(1) // 已活跃成员：不新增名额、不重复登记

    // 上限仍被新派发尊重。
    await expect(run(tool, BASE_ARGS)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(startActivation).toHaveBeenCalledOnce()
  })

  it('continue 唤醒非活跃成员也检查并占用名额：满额拒绝；释放后可唤醒并占额，回收后释放', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const gate = createActiveDescendantGate()
    const resolvers = new Map<string, (value: unknown) => void>()
    let seq = 0
    const startActivation = vi.fn(async () => {
      seq += 1
      const childId = `child-cont-${seq}`
      const result = new Promise((resolve) => { resolvers.set(childId, resolve) })
      return { childId, result }
    })
    const sendMessage = vi.fn(async () => 'msg-wake-1')
    const tracked: Array<{ childId: string; provider: string; model: string; release(): void }> = []
    const slotKeeper = {
      track: vi.fn((slot: { childId: string; provider: string; model: string; release(): void }) => { tracked.push(slot) }),
      markActive: vi.fn(),
      forget: vi.fn(),
    }
    const tool = buildDispatchTool({
      records,
      roles,
      subagents: { startActivation, sendMessage, capacityOf: () => ({ running: 0, limit: 8 }) },
      modelCatalog: dispatchableCatalog(),
      activeDescendants: gate,
      maxActiveDescendants: 1,
      maxDepth: 3,
      slotKeeper,
    })
    const continueArgs = { rootSessionId: 'root-1', role: '执行者', task: '继续做', mode: 'continue', expectedChildId: 'child-cont-1' }

    // 先派发 c1 并让它结算 → c1 变为非活跃。
    await run(tool, BASE_ARGS)
    expect(gate.isActive('root-1', 'child-cont-1')).toBe(true)
    resolvers.get('child-cont-1')!({})
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(gate.activeOf('root-1')).toBe(0)
    expect(gate.isActive('root-1', 'child-cont-1')).toBe(false)

    // c2 占满唯一名额（c2 的 result 未结算）。
    await run(tool, BASE_ARGS)
    expect(gate.activeOf('root-1')).toBe(1)

    // 满额时 continue 唤醒非活跃 c1 → 拒绝，不投递、不改任务描述。
    const beforeTask = (await records.list('root-1', { kind: 'task' })).find((t) => t.title === '改造登录模块')!
    await expect(run(tool, continueArgs)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('同一根任务树（root-1）当前已有 1 个活跃下属，已达并发上限 1'),
    })
    expect(sendMessage).not.toHaveBeenCalled()
    const afterRejected = await records.read('root-1', beforeTask.taskId, beforeTask.id)
    expect(afterRejected.record.body).toBe(beforeTask.body)

    // c2 结算释放名额 → 再 continue 唤醒 c1 成功，并占一个名额、登记看护。
    resolvers.get('child-cont-2')!({})
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(gate.activeOf('root-1')).toBe(0)
    const woke = await run(tool, continueArgs) as { ok: boolean; messageId: string }
    expect(woke.ok).toBe(true)
    expect(woke.messageId).toBe('msg-wake-1')
    expect(gate.activeOf('root-1')).toBe(1)
    expect(gate.isActive('root-1', 'child-cont-1')).toBe(true)
    const wakeSlot = tracked.find((slot) => slot.childId === 'child-cont-1' && slot.provider === '执行者')!
    expect(wakeSlot).toBeDefined()
    // 模拟 entry 收到 agent/status idle → slotKeeper.forget(childId) 调用 release → 名额释放。
    wakeSlot.release()
    expect(gate.activeOf('root-1')).toBe(0)
    expect(gate.isActive('root-1', 'child-cont-1')).toBe(false)
  })

  it('旧宿主无 activation.result：派发成功即释放树名额（降级口径，实际并发由宿主硬上限兜底）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const gate = createActiveDescendantGate()
    let seq = 0
    const startActivation = vi.fn(async () => ({ childId: `child-old-host-${++seq}` }))
    const tool = buildDispatchTool({
      records,
      roles,
      subagents: { startActivation },
      modelCatalog: dispatchableCatalog(),
      activeDescendants: gate,
      maxActiveDescendants: 1,
      maxDepth: 3,
    })
    const first = await run(tool, BASE_ARGS) as { ok: boolean }
    expect(first.ok).toBe(true)
    expect(gate.activeOf('root-1')).toBe(0)
    const second = await run(tool, BASE_ARGS) as { ok: boolean }
    expect(second.ok).toBe(true)
    expect(startActivation).toHaveBeenCalledTimes(2)
  })

  it('启动失败释放已占的并发名额（不留孤儿计数）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '职责' })
    const gate = createActiveDescendantGate()
    const subagents: SubagentsFace = {
      startActivation: vi.fn(async () => { throw new Error('host start boom') }),
      capacityOf: () => ({ running: 0, limit: 8 }),
    }
    const tool = buildDispatchTool({
      records,
      roles,
      subagents,
      modelCatalog: dispatchableCatalog(),
      activeDescendants: gate,
      maxActiveDescendants: 10,
      maxDepth: 3,
    })
    await expect(run(tool, BASE_ARGS)).rejects.toThrow('host start boom')
    expect(gate.activeOf('root-1')).toBe(0)
    expect(gate.snapshot()).toEqual({})
  })
})
