/**
 * 派发工具 router_dispatch 测试（全自动注入）。
 *
 * brief 命名断言：
 *  - dispatch_composes_duty：初始指令 = 职责说明 + 任务 + 根会话 + 报告链要点，
 *    代码拼装、不依赖模型自觉。
 *  - dispatch_spawns_and_records：spawn 经 subagents.startActivation（provider、
 *    prompt、parent、maxDepth 2、delivery parent），成功后自动登记分工记录
 *    （关联 childId 会话、待处理标签、正文 = 拼装指令）。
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

import { buildDispatchTool, composeDispatchInstruction, DEGRADED_DISPATCH_MARKER, type SubagentsFace } from '../../src/collaboration/dispatch.ts'
import type { ToolDefinition } from '../../src/collaboration/tools.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import { createRoleStore } from '../../src/collaboration/roles.ts'
import { tripBreaker, type BreakerTable } from '../../src/collaboration/circuit-breaker.ts'
import type { QuotaService } from '../../src/collaboration/quota.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

/** 派发请求里的 agentOptions 窄形状：推理强度只在候选支持时才出现。 */
type AgentOptions = { provider: string; model: string; reasoningEffort?: string }

/**
 * 宿主模型目录（可选）：判定候选支持哪几档推理强度。
 * 默认全部支持 medium；返回 undefined = 目录读不到（→ 不传强度）。
 */
function modelCatalog(efforts: (provider: string, model: string) => string[] | undefined = () => ['medium']): () => {
  resolveModelInfo(provider: string, model: string): Promise<unknown>
} {
  return () => ({
    async resolveModelInfo(provider: string, model: string) {
      const ids = efforts(provider, model)
      if (ids === undefined) throw new Error('catalog down')
      return {
        provider,
        id: model,
        name: model,
        reasoning: { efforts: ids.map((id) => ({ id, name: id })) },
      }
    },
  })
}

interface Started {
  provider: string
  label: string | undefined
  promptText: string
  parent: unknown
  maxDepth: number | undefined
  signal: unknown
  delivery: string
}

function fakeSubagents(childId = 'child-1'): { face: SubagentsFace; started: () => Started | undefined; failWith?: (e: Error) => void; setFail(e: Error | undefined): void } {
  let captured: Started | undefined
  let fail: Error | undefined
  const face: SubagentsFace = {
    async startActivation(request) {
      if (fail !== undefined) throw fail
      captured = {
        provider: request.provider,
        label: request.label,
        promptText: (request.request.prompt[0] as { text: string }).text,
        parent: request.request.parent,
        maxDepth: (request.request as { maxDepth?: number }).maxDepth,
        signal: request.signal,
        delivery: request.delivery,
      }
      return { childId }
    },
  }
  return { face, started: () => captured, setFail: (e) => { fail = e } }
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

describe('dispatch_composes_duty — 代码拼装初始指令（职责不在指令里）', () => {
  it('任务 + taskId + 根会话 + 报告链要点都在指令里；角色名与职责正文不在', () => {
    const text = composeDispatchInstruction({
      task: '改造登录模块',
      taskId: 'task-1',
      rootSessionId: 'root-1',
    })
    expect(text).toContain('task-1')
    expect(text).toContain('改造登录模块')
    expect(text).toContain('root-1')
    expect(text).toContain('报告')
    // 职责与角色名进的是系统提示词，不是初始指令。
    expect(text).not.toContain('执行者')
    expect(text).not.toContain('接受分工后独立完成具体工作。')
    expect(text).toContain('你的角色与职责')
  })
})

describe('dispatch_spawns_and_records — 创建子会话并登记分工记录', () => {
  it('spawn：startActivation 收到 provider/prompt/parent/maxDepth/delivery；分工记录带 childId 会话与待处理标签', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents('child-9')
    const tool = buildDispatchTool({ records, roles, subagents: sub.face })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { childId: string; record: { taskId: string; recordId: string } }
    expect(result.childId).toBe('child-9')
    const started = sub.started()!
    expect(started.provider).toBe('spawn')
    // 初始指令只有任务与通用约定：角色名与职责正文不在里面（职责进系统提示词）。
    expect(started.promptText).toContain('改造登录模块')
    expect(started.promptText).not.toContain('拆解并汇总。')
    expect(started.promptText).not.toContain('执行者')
    expect(started.parent).toBe(EXEC.agent)
    expect(started.maxDepth).toBe(2)
    expect(started.delivery).toBe('parent')
    // 分工记录自动登记：关联 childId、工作标签待处理、正文 = 拼装指令。
    const list = await records.list('root-1', { taskId, kind: 'assignment' })
    expect(list).toHaveLength(1)
    const record = list[0]!
    expect(record.workLabel).toBe('待处理')
    expect(record.sessions).toEqual([{ sessionId: 'child-9', label: '执行者' }])
    expect(record.body).toContain('改造登录模块')
    expect(record.body).not.toContain('拆解并汇总。')
    expect(result.record.taskId).toBe(taskId)
    expect(result.record.recordId).toBe(record.id)
  })

  it('fork 已删除：mode=fork 直接被拒，不创建子会话、不落记录', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '调研员', description: '只调研不改动。' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents()
    const tool = buildDispatchTool({ records, roles, subagents: sub.face })
    await expect(run(tool, { ...BASE_ARGS, taskId, role: '调研员', mode: 'fork' }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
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
    const tool = buildDispatchTool({ records, roles, subagents: sub.face })
    const controller = new AbortController()
    await run(tool, { ...BASE_ARGS, taskId }, { agent: EXEC.agent, signal: controller.signal })
    expect(sub.started()!.signal).toBe(controller.signal)
  })

  it('exec.signal 缺席时兜底插件级 AbortSignal（不再传 undefined）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const taskId = await makeTask(records)
    const sub = fakeSubagents()
    const tool = buildDispatchTool({ records, roles, subagents: sub.face })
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
    const tool = buildDispatchTool({ records, roles, subagents: sub.face })
    const result = (await run(tool, { ...BASE_ARGS, taskId, role: saved.id })) as { childId: string }
    expect(result.childId).toBe('child-by-id')
    const list = await records.list('root-1', { taskId, kind: 'assignment' })
    expect(list[0]!.sessions).toEqual([{ sessionId: 'child-by-id', label: '执行者' }])
  })

  it('角色不存在 → NOT_FOUND，不创建子会话', async () => {
    const { records, roles } = await makeDeps()
    const sub = fakeSubagents()
    const tool = buildDispatchTool({ records, roles, subagents: sub.face })
    await expect(run(tool, { ...BASE_ARGS, role: '不存在' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(sub.started()).toBeUndefined()
    expect(await records.list('root-1')).toEqual([])
  })

  it('无调用方（exec.agent 缺席）→ 拒绝且不创建', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const sub = fakeSubagents()
    const tool = buildDispatchTool({ records, roles, subagents: sub.face })
    await expect(run(tool, BASE_ARGS, {})).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(sub.started()).toBeUndefined()
  })

  it('子代理服务缺席 → 明确报错', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const tool = buildDispatchTool({ records, roles })
    await expect(run(tool, BASE_ARGS)).rejects.toThrow(/subagents/)
  })

  it('spawn 失败 → 错误上抛，不落分工记录（自动建的任务留下是准确的：任务存在、尚未派发，可带 taskId 重派）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const sub = fakeSubagents()
    sub.setFail(new Error('activation limit'))
    const tool = buildDispatchTool({ records, roles, subagents: sub.face })
    await expect(run(tool, BASE_ARGS)).rejects.toThrow(/activation limit/)
    expect(await records.list('root-1', { kind: 'assignment' })).toEqual([])
    expect(await records.list('root-1', { kind: 'task' })).toHaveLength(1)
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
    const tool = buildDispatchTool({ records: failingRecords, roles, subagents: sub.face })
    const result = (await run(tool, BASE_ARGS)) as { childId: string; recordError: string }
    expect(result.childId).toBe('child-77')
    expect(result.recordError).toContain('disk full')
  })
})

describe('dispatch_bad_args — 参数校验', () => {
  it('空任务 / 非法方式 / 空 taskId → INVALID_INPUT', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: 'd' })
    const sub = fakeSubagents()
    const tool = buildDispatchTool({ records, roles, subagents: sub.face })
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
  const tool = buildDispatchTool({records,roles,subagents:sub.face})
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
  const tool = buildDispatchTool({records,roles,subagents:sub.face})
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
  const tool = buildDispatchTool({records,roles,subagents:{startActivation,sendMessage}})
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
  const tool = buildDispatchTool({records, roles, subagents:{startActivation, sendMessage}})
  const {taskTitle:_t, ...noTitle} = BASE_ARGS
  await run(tool,{...noTitle, taskId:first}); await run(tool,{...noTitle, taskId:second})
  // 把 'a' 再登记到另一个任务下 → 归属不唯一
  await records.create('root-1',{kind:'assignment',taskId:second,title:'冲突登记',body:'',sessions:[{label:'执行者',sessionId:'a'}]})
  await expect(run(tool,{...BASE_ARGS, mode:'continue', expectedChildId:'a', task:'追加'})).rejects.toThrow(/归属不唯一/)
  expect(startActivation).toHaveBeenCalledTimes(2); expect(sendMessage).not.toHaveBeenCalled()
})

describe('dispatch role models', () => {
  it('序列为空时 startActivation 参数没有 agentOptions，返回键与现在相同', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({ name: '执行者', description: '拆解并汇总。' })
    const taskId = await makeTask(records)
    let request: Record<string, unknown> | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      subagents: {
        async startActivation(input) {
          request = input.request as Record<string, unknown>
          return { childId: 'child-empty' }
        },
      },
    })
    const result = await run(tool, { ...BASE_ARGS, taskId }) as Record<string, unknown>
    expect(Object.keys(request ?? {}).sort()).toEqual(['maxDepth', 'parent', 'prompt'])
    expect(request).not.toHaveProperty('agentOptions')
    expect(Object.keys(result).sort()).toEqual(['childId', 'createdTask', 'record', 'taskId'])
    expect(result).not.toHaveProperty('model')
  })

  it('候选支持 medium 时才带推理强度：所有角色、所有候选起点一致（不按角色区分）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }],
    })
    await roles.save({
      name: '调研员',
      description: '只读调查',
      models: [{ provider: 'p3', model: 'm3' }, { provider: 'p4', model: 'm4' }],
    })
    const taskId = await makeTask(records)
    const seen: Array<Record<string, unknown>> = []
    const subagents = {
      async startActivation(input: { request: { agentOptions?: Record<string, unknown> } }) {
        if (input.request.agentOptions !== undefined) seen.push(input.request.agentOptions)
        return { childId: `child-${seen.length}` }
      },
    }
    // 两个角色 × 两个不同随机起点，覆盖不同候选：强度都一样。
    for (const role of ['执行者', '调研员']) {
      for (const random of [0, 0.7]) {
        const tool = buildDispatchTool({ records, roles, subagents, random: () => random, llm: modelCatalog() })
        await run(tool, { ...BASE_ARGS, role, taskId })
      }
    }
    expect(seen).toHaveLength(4)
    for (const options of seen) {
      expect(options.reasoningEffort).toBe('medium')
      expect(Object.keys(options).sort()).toEqual(['model', 'provider', 'reasoningEffort'])
    }
    // 不同角色拿到的是各自角色的候选（强度不是把模型统一掉的副作用）。
    expect(seen.map((item) => item.provider)).toEqual(['p1', 'p2', 'p3', 'p4'])
  })

  it('随机起点为 0 时角色候选的第一项作为子会话初始模型；序列非空时 agentOptions 是 provider/model + 候选支持的强度，成功和 recordError 都带 model', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '只写职责',
      models: [
        { provider: 'deepseek', model: 'deepseek-chat' },
        { provider: 'openai', model: 'gpt-4.1' },
      ],
    })
    const taskId = await makeTask(records)
    const runs = new Map<string, { parentSessionId: string; sequence: Array<{ provider: string; model: string }> }>()
    let request: { agentOptions?: Record<string, unknown>; prompt: Array<{ text: string }> } | undefined
    const subagents = {
      async startActivation(input: { request: { agentOptions?: Record<string, unknown>; prompt: Array<{ text: string }> } }) {
        request = input.request
        return { childId: 'child-model' }
      },
    }
    const tool = buildDispatchTool({ records, roles, subagents, childModelRuns: runs as never, random: () => 0, llm: modelCatalog() })
    const result = await run(tool, { ...BASE_ARGS, taskId }, { agent: { id: 'parent-9', session: 'other' } }) as { model?: { provider: string; model: string } }
    expect(Object.keys(request ?? {}).sort()).toEqual(['agentOptions', 'maxDepth', 'parent', 'prompt'])
    // 起点 0 → 候选第一项 = 子会话初始模型；后面的候选留给失败回退。
    // 强度不按角色与候选区分：一律 medium（用户要求）。
    expect(request?.agentOptions).toEqual({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' })
    expect(Object.keys(request!.agentOptions!)).toEqual(['provider', 'model', 'reasoningEffort'])
    expect(request?.prompt[0]!.text).not.toContain('dsh-router:models')
    expect(request?.prompt[0]!.text).not.toContain('deepseek')
    // 职责不在初始指令里（它进的是子会话的系统提示词）。
    expect(request?.prompt[0]!.text).not.toContain('只写职责')
    expect(result.model).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(runs.get('child-model')?.parentSessionId).toBe('parent-9')
    expect(runs.get('child-model')?.sequence).toEqual([
      { provider: 'deepseek', model: 'deepseek-chat' },
      { provider: 'openai', model: 'gpt-4.1' },
    ])

    const failing = {
      ...records,
      async create(root: string, input: Parameters<typeof records.create>[1]) {
        if (input.kind === 'assignment') throw new Error('disk full')
        return records.create(root, input)
      },
    }
    const tool2 = buildDispatchTool({ records: failing, roles, subagents, childModelRuns: runs as never, random: () => 0, llm: modelCatalog() })
    const errored = await run(tool2, { ...BASE_ARGS, taskId, task: '另一件' }, { agent: { id: 'parent-9' } }) as { recordError?: string; model?: { provider: string; model: string } }
    expect(errored.recordError).toContain('disk full')
    expect(errored.model).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
  })

  it('随机起点决定初始模型与回退序列：起点 k → 序列是 [k, …, 末尾, 1, …, k-1]', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
        { provider: 'p3', model: 'm3' },
        { provider: 'p4', model: 'm4' },
        { provider: 'p5', model: 'm5' },
      ],
    })
    const taskId = await makeTask(records)
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const subagents = {
      async startActivation(input: { request: { agentOptions?: AgentOptions } }) {
        agentOptions = input.request.agentOptions
        return { childId: 'child-rotated' }
      },
    }
    // k = floor(0.4 * 5) = 2 → 第三项起步。
    const tool = buildDispatchTool({ records, roles, subagents, childModelRuns: runs as never, random: () => 0.4, llm: modelCatalog() })
    const result = await run(tool, { ...BASE_ARGS, taskId }) as { model?: { provider: string; model: string } }
    expect(agentOptions).toEqual({ provider: 'p3', model: 'm3', reasoningEffort: 'medium' })
    expect(result.model).toEqual({ provider: 'p3', model: 'm3' })
    // 游标里的序列就是旋转后的实际顺序：失败回退沿它往后走，最后绕回起点之前的那几项。
    expect(runs.get('child-rotated')?.sequence).toEqual([
      { provider: 'p3', model: 'm3' },
      { provider: 'p4', model: 'm4' },
      { provider: 'p5', model: 'm5' },
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
    ])
  })

  it('随机起点不同 → 顺序相应不同，但仍是同一集合的轮转', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
        { provider: 'p3', model: 'm3' },
      ],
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
        llm: modelCatalog(),
        subagents: {
          async startActivation(input: { request: { agentOptions?: AgentOptions } }) {
            agentOptions = input.request.agentOptions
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
      models: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
        { provider: 'p3', model: 'm3' },
      ],
    })
    const taskId = await makeTask(records)
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      subagents: {
        async startActivation(input: { request: { agentOptions?: AgentOptions } }) {
          agentOptions = input.request.agentOptions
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

  it('派发不能指定模型：带 provider/model 一律 INVALID_INPUT，且在建任务和读角色之前拒绝', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [
        { provider: 'openai', model: 'gpt-4.1' },
        { provider: 'deepseek', model: 'deepseek-chat' },
      ],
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
      llm: modelCatalog(),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-override' }
        },
      },
    })
    await expect(run(tool, { ...BASE_ARGS, provider: 'only-provider' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(run(tool, { ...BASE_ARGS, model: 'only-model' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(run(tool, { ...BASE_ARGS, provider: 'deepseek', model: 'deepseek-chat' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(reads).toBe(0)
    expect(await records.list('root-1', { kind: 'task' })).toEqual([])
    expect(runs.size).toBe(0)
    expect(agentOptions).toBeUndefined()

    // 不带模型参数正常派发：随机起点为 0 时初始模型就是角色候选的第一项。
    await run(tool, { ...BASE_ARGS })
    expect(agentOptions).toEqual({ provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'medium' })
    expect(runs.get('child-override')?.sequence).toEqual([
      { provider: 'openai', model: 'gpt-4.1' },
      { provider: 'deepseek', model: 'deepseek-chat' },
    ])
  })

  it('工具参数里没有 provider/model；工具说明写明模型由角色自己决定', async () => {
    const { records, roles } = await makeDeps()
    const tool = buildDispatchTool({ records, roles })
    const properties = (tool.parameters as { properties: Record<string, unknown> }).properties
    expect(properties).not.toHaveProperty('provider')
    expect(properties).not.toHaveProperty('model')
    expect(tool.description).toContain('不能指定模型')
    expect(tool.description).not.toContain('仅这一次')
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
    const tool = buildDispatchTool({ records, roles, subagents: { startActivation, sendMessage } })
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
      models: [{ provider: 'p', model: 'm1' }, { provider: 'p', model: 'm2' }],
    })
    const runs = new Map<string, unknown>()
    let calls = 0
    const tool = buildDispatchTool({
      records,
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
    await roles.save({ name: '执行者', description: '职责', models: [{ provider: 'p', model: 'm' }] })
    const taskId = await makeTask(records)
    const runs = new Map<string, { parentSessionId: string }>()
    const tool = buildDispatchTool({
      records,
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
    await roles.save({ name: '执行者', description: '职责', models })
    const taskId = await makeTask(records)
    const breakers: BreakerTable = new Map()
    let request: { agentOptions?: Record<string, unknown> } | undefined
    const subagents = {
      async startActivation(input: { request: { agentOptions?: Record<string, unknown> } }) {
        request = input.request
        return { childId: 'child-breaker' }
      },
    }
    const tool = buildDispatchTool({ records, roles, subagents, breakers, random: () => 0 })
    return { records, taskId, breakers, tool, subagents, getRequest: () => request }
  }

  it('熔断期内的候选被跳过：起点模型在熔断时改用下一个候选', async () => {
    const h = await setup([
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
    ])
    tripBreaker(h.breakers, 'p1', 'm1', { code: 'AUTH' })
    const result = await run(h.tool, { ...BASE_ARGS, taskId: h.taskId }) as Record<string, unknown>
    expect(h.getRequest()?.agentOptions).toMatchObject({ provider: 'p2', model: 'm2' })
    const breaker = result.breaker as { skipped: Array<{ provider: string; model: string }>; allTripped: boolean; note: string }
    expect(breaker.skipped).toEqual([{ provider: 'p1', model: 'm1' }])
    expect(breaker.allTripped).toBe(false)
    expect(breaker.note).toContain('跳过')
  })

  it('全部候选都在熔断期：仍按轮转派出，并注明全部熔断', async () => {
    const h = await setup([
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
    ])
    tripBreaker(h.breakers, 'p1', 'm1', { code: 'AUTH' })
    tripBreaker(h.breakers, 'p2', 'm2', { code: 'AUTH' })
    const result = await run(h.tool, { ...BASE_ARGS, taskId: h.taskId }) as Record<string, unknown>
    // 熔断只是优化，不堵死任务：照样派出去。
    expect(h.getRequest()?.agentOptions).toMatchObject({ provider: 'p1', model: 'm1' })
    const breaker = result.breaker as { skipped: Array<{ provider: string; model: string }>; allTripped: boolean; note: string }
    expect(breaker.allTripped).toBe(true)
    expect(breaker.skipped).toHaveLength(2)
    expect(breaker.note).toContain('全部候选处于熔断中，仍按轮转派出')
  })

  it('熔断到期后自动恢复：不再跳过该候选', async () => {
    const h = await setup([
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
    ])
    // 熔断已经过期（写入时刻在过去）：到期即恢复。
    tripBreaker(h.breakers, 'p1', 'm1', { code: 'AUTH' }, Date.now() - 60 * 60_000)
    const result = await run(h.tool, { ...BASE_ARGS, taskId: h.taskId }) as Record<string, unknown>
    expect(h.getRequest()?.agentOptions).toMatchObject({ provider: 'p1', model: 'm1' })
    expect(result).not.toHaveProperty('breaker')
  })

  it('没有候选被跳过时，返回值不带 breaker 字段', async () => {
    const h = await setup([{ provider: 'p1', model: 'm1' }])
    const result = await run(h.tool, { ...BASE_ARGS, taskId: h.taskId }) as Record<string, unknown>
    expect(result).not.toHaveProperty('breaker')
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
      models: [{ provider: 'acp:acp-zcode', model: 'GLM-5.3-Flash' }],
    })
    const taskId = await makeTask(records)
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      llm: modelCatalog(efforts),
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
    const options = await dispatchWithCatalog(() => ['low', 'medium', 'high'])
    expect(options).toEqual({ provider: 'acp:acp-zcode', model: 'GLM-5.3-Flash', reasoningEffort: 'medium' })
  })

  it('候选不支持 medium → 不出现 reasoningEffort 键（只剩 provider/model）', async () => {
    const options = await dispatchWithCatalog(() => ['low', 'high'])
    expect(options).toEqual({ provider: 'acp:acp-zcode', model: 'GLM-5.3-Flash' })
    expect(Object.keys(options!).sort()).toEqual(['model', 'provider'])
  })

  it('目录读不到（查询抛错）→ 不出现 reasoningEffort 键', async () => {
    const options = await dispatchWithCatalog(() => undefined)
    expect(options).toEqual({ provider: 'acp:acp-zcode', model: 'GLM-5.3-Flash' })
  })

  it('没有宿主模型目录（llm 缺席）→ 不出现 reasoningEffort 键', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [{ provider: 'p', model: 'm' }],
    })
    const taskId = await makeTask(records)
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-nollm' }
        },
      },
    })
    await run(tool, { ...BASE_ARGS, taskId })
    expect(agentOptions).toEqual({ provider: 'p', model: 'm' })
  })
})


// catalog listing face (listProviders + listModels), separate from resolveModelInfo.
type CatalogFace = { listProviders(): Promise<Array<{ id: string }>>; listModels(provider: string): Promise<Array<{ id: string }>> }
function catalog(opts?: Record<string, unknown>): CatalogFace {
  const o = opts || {}
  const providerSet = new Set<string>(Array.isArray(o.providers) ? (o.providers as string[]) : ['p1', 'p2'])
  const modelsOf = (typeof o.models === 'function' ? (o.models as (p: string) => string[]) : ((p: string) => (p === 'p1' ? ['m1'] : ['m2'])))
  return {
    async listProviders() {
      if (o.throwProviders) throw new Error('providers down')
      if (o.emptyArray) return {} as never
      return [...providerSet].map((id) => ({ id }))
    },
    async listModels(provider: string) {
      if (o.throwModels) throw new Error('models down')
      if (o.emptyArray) return {} as never
      return modelsOf(provider).map((id) => ({ id }))
    },
  }
}

describe('dispatch catalog filter', () => {
  it('missing candidate is skipped: not the start, not in the fallback chain, return value carries catalog.skipped', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      // random 0 → first item is p1/m1, which is gone from the catalog; should switch to p2/m2.
      models: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }],
    })
    const taskId = await makeTask(records)
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      catalogLlm: () => catalog({ providers: ['p1', 'p2'], models: (p: string) => (p === 'p1' ? [] : ['m2']) }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-cat' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string }; catalog?: { skipped: Array<{ provider: string; model: string; reason: string }>; note?: string } }
    expect(agentOptions).toEqual({ provider: 'p2', model: 'm2' })
    expect(result.model).toEqual({ provider: 'p2', model: 'm2' })
    expect(runs.get('child-cat')?.sequence).toEqual([{ provider: 'p2', model: 'm2' }])
    // p1 的清单成功取到但为空 → 归因 provider-empty（可能被隐藏），不是「模型不存在」。
    expect(result.catalog?.skipped).toEqual([{ provider: 'p1', model: 'm1', reason: 'provider-empty' }])
    expect(result.catalog?.note).toContain('可能已被隐藏')
  })

  it('provider present but model id absent → treated as missing and skipped', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [{ provider: 'p1', model: 'gone' }, { provider: 'p1', model: 'here' }],
    })
    const taskId = await makeTask(records)
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      catalogLlm: () => catalog({ providers: ['p1'], models: () => ['here'] }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-m' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string }; catalog?: { skipped: Array<{ provider: string; model: string; reason: string }>; note?: string } }
    expect(agentOptions).toEqual({ provider: 'p1', model: 'here' })
    // 清单非空但不含该 id → 归因 missing（模型确不在目录），note 不提「隐藏」。
    expect(result.catalog?.skipped).toEqual([{ provider: 'p1', model: 'gone', reason: 'missing' }])
    expect(result.catalog?.note).not.toContain('可能已被隐藏')
  })

  it('catalog unreadable (listProviders throws) → cannot judge, candidates not wrongly dropped, dispatch proceeds', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }],
    })
    const taskId = await makeTask(records)
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      catalogLlm: () => catalog({ throwProviders: true }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-unreadable' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string }; catalog?: unknown }
    expect(agentOptions).toEqual({ provider: 'p1', model: 'm1' })
    expect(result.model).toEqual({ provider: 'p1', model: 'm1' })
    expect(runs.get('child-unreadable')?.sequence).toEqual([
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
    ])
    expect(result).not.toHaveProperty('catalog')
  })

  it('catalog unreadable (listModels throws) → likewise not wrongly dropped', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [{ provider: 'p1', model: 'm1' }],
    })
    const taskId = await makeTask(records)
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      catalogLlm: () => catalog({ providers: ['p1'], throwModels: true }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-throwmodels' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string } }
    expect(agentOptions).toEqual({ provider: 'p1', model: 'm1' })
    expect(result.model).toEqual({ provider: 'p1', model: 'm1' })
  })

  it('catalogLlm absent (host did not inject) → not dropped, dispatch proceeds, no catalog field in return', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [{ provider: 'p1', model: 'm1' }],
    })
    const taskId = await makeTask(records)
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-nocatalog' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string }; catalog?: unknown }
    expect(agentOptions).toEqual({ provider: 'p1', model: 'm1' })
    expect(result).not.toHaveProperty('catalog')
  })

  it('all candidates missing from catalog → dispatch rejected (INVALID_INPUT), no child session, no record, message names the candidates + points at role config', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }],
    })
    // 给一个自动新建任务前的既有任务：拒绝必须发生在建任务之前，所以这条也该保持不存在。
    const before = await records.list('root-1')
    let started = false
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      catalogLlm: () => catalog({ providers: ['p1', 'p2'], models: () => [] }),
      subagents: {
        async startActivation() {
          started = true
          return { childId: 'child-allmissing' }
        },
      },
    })
    // 省略 taskId（走自动建任务路径）：若拒绝晚了，会留下孤儿任务。
    let error: unknown
    try {
      await run(tool, BASE_ARGS)
    } catch (e) {
      error = e
    }
    expect(error).toMatchObject({ code: 'INVALID_INPUT' })
    const message = (error as Error).message
    // 点名了哪些候选不在目录里（provider/model）。
    expect(message).toContain('p1/m1')
    expect(message).toContain('p2/m2')
    // 指引去改角色配置。
    expect(message).toMatch(/角色设置|删掉|换一个/)
    // 不创建子会话、不落任何记录（连自动建的任务都不留）。
    expect(started).toBe(false)
    expect(await records.list('root-1')).toEqual(before)
  })

  it('breaker and catalog stack: first drop tripped ones, then drop missing-from-catalog ones', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      // random 0 → p1/m1 starts but is tripped; p2/m2 also removed from catalog → only p3/m3 remains.
      models: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
        { provider: 'p3', model: 'm3' },
      ],
    })
    const taskId = await makeTask(records)
    const breakers: BreakerTable = new Map()
    tripBreaker(breakers, 'p1', 'm1', { code: 'AUTH' })
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      breakers,
      random: () => 0,
      catalogLlm: () => catalog({ providers: ['p1', 'p2', 'p3'], models: (p: string) => (p === 'p3' ? ['m3'] : []) }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-both' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string }; breaker?: unknown; catalog?: unknown }
    expect(agentOptions).toEqual({ provider: 'p3', model: 'm3' })
    expect(result.model).toEqual({ provider: 'p3', model: 'm3' })
    expect((result.breaker as { skipped: unknown[] })?.skipped).toEqual([{ provider: 'p1', model: 'm1' }])
    expect((result.catalog as { skipped: Array<{ provider: string; model: string; reason: string }> })?.skipped).toEqual([{ provider: 'p2', model: 'm2', reason: 'provider-empty' }])
  })

  it('listProviders is queried once per dispatch; same-provider candidates share one listModels call', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      // p1 两个候选（同 provider 只查一次清单），p2 一个；全部在目录里 → 无剔除。
      models: [{ provider: 'p1', model: 'm1' }, { provider: 'p1', model: 'm1b' }, { provider: 'p2', model: 'm2' }],
    })
    const taskId = await makeTask(records)
    let providerQueries = 0
    const modelQueries = new Map<string, number>()
    const countingCatalog = {
      async listProviders() {
        providerQueries += 1
        return [{ id: 'p1' }, { id: 'p2' }]
      },
      async listModels(provider: string) {
        modelQueries.set(provider, (modelQueries.get(provider) ?? 0) + 1)
        return provider === 'p1' ? [{ id: 'm1' }, { id: 'm1b' }] : [{ id: 'm2' }]
      },
    }
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      catalogLlm: () => countingCatalog,
      subagents: {
        async startActivation() {
          return { childId: 'child-count' }
        },
      },
    })
    await run(tool, { ...BASE_ARGS, taskId })
    expect(providerQueries).toBe(1)
    expect(modelQueries.get('p1')).toBe(1)
    expect(modelQueries.get('p2')).toBe(1)
    expect(modelQueries.size).toBe(2)
  })

  it('provider not in the provider list → its listModels is never queried, candidate kept (same short-circuit as modelListed)', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      // p9 不在 provider 名单里 → 判不了 → 保留；它的清单不该被查。
      models: [{ provider: 'p1', model: 'm1' }, { provider: 'p9', model: 'm9' }],
    })
    const taskId = await makeTask(records)
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    const modelProviders: string[] = []
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      catalogLlm: () => ({
        async listProviders() {
          return [{ id: 'p1' }]
        },
        async listModels(provider: string) {
          modelProviders.push(provider)
          return [{ id: 'm1' }]
        },
      }),
      subagents: {
        async startActivation() {
          return { childId: 'child-short' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { catalog?: unknown }
    expect(modelProviders).toEqual(['p1'])
    // p9 判不了 → 保留（不误剔），派发照常，无 skipped。
    expect(runs.get('child-short')?.sequence).toEqual([{ provider: 'p1', model: 'm1' }, { provider: 'p9', model: 'm9' }])
    expect(result).not.toHaveProperty('catalog')
  })

  // 这两条用**真定时器**：派发链路里有真实 I/O（记录落盘），假时钟推进不会带动它们，
  // 假定时器下这两条会挂到用例超时。真实等一次 CATALOG_TIMEOUT_MS（2s）即可，故给 10s 余量。
  it('listModels hangs → catalog timeout treats it as unreadable, candidate kept, dispatch not stalled', async () => {
      const { records, roles } = await makeDeps()
      await roles.save({
        name: '执行者',
        description: '职责',
        // p1 的清单永不结算（宿主目录挂起且 signal 不 abort）→ 超时判不了 → 保留，仍是起点。
        models: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }],
      })
      const taskId = await makeTask(records)
      let agentOptions: AgentOptions | undefined
      const tool = buildDispatchTool({
        records,
        roles,
        random: () => 0,
        catalogLlm: () => ({
          async listProviders() {
            return [{ id: 'p1' }, { id: 'p2' }]
          },
          listModels(provider: string): Promise<Array<{ id: string }>> {
            if (provider === 'p1') return new Promise<never>(() => {})
            return Promise.resolve([{ id: 'm2' }])
          },
        }),
        subagents: {
          async startActivation(input) {
            agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
            return { childId: 'child-hang' }
          },
        },
      })
      const pending = run(tool, { ...BASE_ARGS, taskId })
      await new Promise((r) => setTimeout(r, 2100)) // 等真实超时到期
      const result = (await pending) as { catalog?: unknown }
      expect(agentOptions).toEqual({ provider: 'p1', model: 'm1' })
      expect(result).not.toHaveProperty('catalog')
  }, 10000)

  it('listProviders hangs → catalog timeout likewise keeps every candidate, dispatch not stalled', async () => {
      const { records, roles } = await makeDeps()
      await roles.save({
        name: '执行者',
        description: '职责',
        models: [{ provider: 'p1', model: 'm1' }],
      })
      const taskId = await makeTask(records)
      let agentOptions: AgentOptions | undefined
      const tool = buildDispatchTool({
        records,
        roles,
        random: () => 0,
        catalogLlm: () => ({
          listProviders(): Promise<Array<{ id: string }>> {
            return new Promise<never>(() => {}) // 名单查询挂起
          },
          async listModels() {
            return [{ id: 'm1' }]
          },
        }),
        subagents: {
          async startActivation(input) {
            agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
            return { childId: 'child-phang' }
          },
        },
      })
      const pending = run(tool, { ...BASE_ARGS, taskId })
      await new Promise((r) => setTimeout(r, 2100)) // 等真实超时到期
      const result = (await pending) as { catalog?: unknown }
      expect(agentOptions).toEqual({ provider: 'p1', model: 'm1' })
      expect(result).not.toHaveProperty('catalog')
  }, 10000)

  it('one candidate missing, the other unreadable → not rejected: missing skipped, unreadable kept, dispatch proceeds', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      // p1/m1 不在目录里（missing）；p2 的 listModels 抛错（unreadable）→ 判不了 → 保留。不能据此拒绝。
      models: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }],
    })
    const taskId = await makeTask(records)
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      childModelRuns: runs as never,
      random: () => 0,
      catalogLlm: () => ({
        async listProviders() {
          return [{ id: 'p1' }, { id: 'p2' }]
        },
        async listModels(provider: string) {
          if (provider === 'p2') throw new Error('models down')
          // p1 名单在、清单非空但不含 m1 → p1/m1 = missing（非空才归因 missing）
          return [{ id: 'other' }]
        },
      }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-mixed' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string }; catalog?: { skipped: Array<{ provider: string; model: string; reason: string }> } }
    // 判不了的 p2/m2 被保留、missing 的 p1/m1 被跳过 → 用剩下的 p2/m2 派，不拒绝。
    expect(agentOptions).toEqual({ provider: 'p2', model: 'm2' })
    expect(result.model).toEqual({ provider: 'p2', model: 'm2' })
    expect(runs.get('child-mixed')?.sequence).toEqual([{ provider: 'p2', model: 'm2' }])
    expect(result.catalog?.skipped).toEqual([{ provider: 'p1', model: 'm1', reason: 'missing' }])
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
      models: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }],
    })
    const taskId = await makeTask(records)
    const runs = new Map<string, { sequence: Array<{ provider: string; model: string }> }>()
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      childModelRuns: runs as never,
      modelQuotas: quotaService({ 'p1/m1': { insufficient: 'ratio', observed: 0.02 } }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-quota' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string }; quota?: { skipped: Array<{ provider: string; model: string; reason: string; observed: number }>; note?: string } }
    expect(agentOptions).toEqual({ provider: 'p2', model: 'm2' })
    expect(result.model).toEqual({ provider: 'p2', model: 'm2' })
    // 回退链只剩 p2/m2：额度不足的 p1/m1 既不是起点也不进回退链。
    expect(runs.get('child-quota')?.sequence).toEqual([{ provider: 'p2', model: 'm2' }])
    expect(result.quota?.skipped).toEqual([{ provider: 'p1', model: 'm1', reason: 'ratio', observed: 0.02 }])
    expect(result.quota?.note).toContain('跳过')
  })

  it('读不到额度（unknown）→ 照常参与，返回值无 quota 字段（行为与没有额度预判时一致）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }],
    })
    const taskId = await makeTask(records)
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      modelQuotas: quotaService({}),
      subagents: {
        async startActivation() {
          return { childId: 'child-unknown' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string }; quota?: unknown }
    expect(result.model).toEqual({ provider: 'p1', model: 'm1' })
    expect(result).not.toHaveProperty('quota')
  })

  it('轻档角色候选全部额度不足 → 回退为不过滤照常派，quota.allSkipped=true', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }],
    })
    const taskId = await makeTask(records)
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      modelQuotas: quotaService({
        'p1/m1': { insufficient: 'balance', observed: 30 },
        'p2/m2': { insufficient: 'uses', observed: 2 },
      }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-all-skipped' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as { model?: { provider: string; model: string }; quota?: { allSkipped?: boolean; skipped?: unknown[]; note?: string } }
    expect(agentOptions).toEqual({ provider: 'p1', model: 'm1' })
    expect(result.model).toEqual({ provider: 'p1', model: 'm1' })
    expect(result.quota?.allSkipped).toBe(true)
    expect(result.quota?.skipped).toHaveLength(2)
    expect(result.quota?.note).toContain('回退')
  })

  it('重档角色重模型全部额度不足 → 走降级池，quota.degraded + 分工记录正文首行降级说明', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '评审员',
      description: '职责',
      models: [{ provider: 'acp:acp-zcode', model: 'GLM-5.3' }],
    })
    const taskId = await makeTask(records)
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      modelQuotas: quotaService({ 'acp:acp-zcode/GLM-5.3': { insufficient: 'ratio', observed: 0 } }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-degraded' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, role: '评审员', taskId })) as { model?: { provider: string; model: string }; quota?: { degraded?: { reason: string; from: string }; note?: string } }
    // 降级池第一项（熔断/目录/额度三道都过：默认 unknown → 保留）。
    expect(agentOptions).toEqual({ provider: 'acp:opencode-global', model: 'step-5' })
    expect(result.quota?.degraded).toEqual({ reason: 'all-heavy-unavailable', from: 'heavy' })
    expect(result.quota?.note).toContain('降级')
    // 分工记录正文首行写明降级（记录是用户真正读的地方）。
    const assignments = await records.list('root-1', { kind: 'assignment' })
    const row = assignments[0]
    expect(row).toBeDefined()
    const saved = await records.read('root-1', row!.taskId, row!.id)
    expect(saved.record.body.startsWith(DEGRADED_DISPATCH_MARKER)).toBe(true)
  })

  it('重档角色目录全灭 → 走降级池而不是拒绝；池过目录过滤后正常派', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '架构设计工程师',
      description: '职责',
      models: [{ provider: 'acp:acp-zcode', model: 'GLM-5.3' }],
    })
    const taskId = await makeTask(records)
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      catalogLlm: () => catalog({
        providers: ['acp:acp-zcode', 'acp:opencode-global', 'iquest', 'acp:acp-qwen-office', 'acp:acp-trae-cn', 'acp:acp-workbuddy'],
        models: () => ['step-5', 'IQuest-Q1', 'qwen4-max', 'mimo-v2.6-pro', 'hy4std'],
      }),      modelQuotas: quotaService({}),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-heavy-hidden' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, role: '架构设计工程师', taskId })) as { model?: { provider: string; model: string }; quota?: { degraded?: { reason: string; from: string } } }
    // 主候选（GLM-5.3）不在目录 → 全灭；降级池第一项 step-5 在目录里（额度 unknown → 保留）。
    expect(agentOptions).toEqual({ provider: 'acp:opencode-global', model: 'step-5' })
    expect(result.quota?.degraded).toEqual({ reason: 'all-heavy-unavailable', from: 'heavy' })
  })

  it('轻档角色目录全灭 → 拒绝派发；全因提供方无模型时文案写「可能已被隐藏」', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [{ provider: 'p1', model: 'm1' }],
    })
    const taskId = await makeTask(records)
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      catalogLlm: () => catalog({ providers: ['p1'], models: () => [] }),
      subagents: {
        async startActivation() {
          return { childId: 'child-light-reject' }
        },
      },
    })
    let error: unknown
    try {
      await run(tool, { ...BASE_ARGS, taskId })
    } catch (e) {
      error = e
    }
    expect(error).toMatchObject({ code: 'INVALID_INPUT' })
    const message = (error as Error).message
    expect(message).toContain('p1/m1')
    expect(message).toContain('可能已被隐藏')
    const assignments = await records.list('root-1', { kind: 'assignment' })
    expect(assignments).toHaveLength(0)
  })

  it('熔断与额度互不影响：熔断中的候选只被熔断剔，额度不足的候选只被额度剔', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '执行者',
      description: '职责',
      models: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }, { provider: 'p3', model: 'm3' }],
    })
    const taskId = await makeTask(records)
    const breakers: BreakerTable = new Map()
    tripBreaker(breakers, 'p1', 'm1', { code: 'QUOTA' })
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      breakers,
      modelQuotas: quotaService({ 'p2/m2': { insufficient: 'balance', observed: 10 } }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-both' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, taskId })) as {
      model?: { provider: string; model: string }
      breaker?: { skipped: Array<{ provider: string; model: string }> }
      quota?: { skipped: Array<{ provider: string; model: string; reason: string; observed: number }> }
    }
    // 起点 = p3/m3；p1/m1 只进 breaker.skipped，p2/m2 只进 quota.skipped。
    expect(agentOptions).toEqual({ provider: 'p3', model: 'm3' })
    expect(result.breaker?.skipped).toEqual([{ provider: 'p1', model: 'm1' }])
    expect(result.quota?.skipped).toEqual([{ provider: 'p2', model: 'm2', reason: 'balance', observed: 10 }])
  })
})

describe('dispatch degrade pool — 降级池两条保底分支（评审修复）', () => {
  /** 最小额度服务（dispatch 只用 judge；缺表项 = unknown）。 */
  function quotaService(table: Record<string, 'sufficient' | 'unknown' | { insufficient: 'ratio' | 'balance' | 'uses'; observed: number }>): QuotaService {
    return {
      judge: async (provider: string, model: string) => table[`${provider}/${model}`] ?? 'unknown',
    } as unknown as QuotaService
  }

  it('池目录全灭 → 拒绝派发，文案点名降级池（不建子会话、不落分工记录）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '架构设计工程师',
      description: '职责',
      models: [{ provider: 'acp:acp-zcode', model: 'GLM-5.3' }],
    })
    const taskId = await makeTask(records)
    let started = false
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      catalogLlm: () => catalog({
        providers: ['acp:acp-zcode', 'acp:opencode-global', 'iquest', 'acp:acp-qwen-office', 'acp:acp-trae-cn', 'acp:acp-workbuddy'],
        models: () => [],
      }),
      subagents: {
        async startActivation() {
          started = true
          return { childId: 'child-pool-reject' }
        },
      },
    })
    let error: unknown
    try {
      await run(tool, { ...BASE_ARGS, role: '架构设计工程师', taskId })
    } catch (e) {
      error = e
    }
    expect(error).toMatchObject({ code: 'INVALID_INPUT' })
    expect((error as Error).message).toContain('降级池')
    expect(started).toBe(false)
    expect(await records.list('root-1', { kind: 'assignment' })).toHaveLength(0)
  })

  it('池全被额度过滤 → 回退为不过滤、照常按轮转派降级池第一项（不堵死任务）', async () => {
    const { records, roles } = await makeDeps()
    await roles.save({
      name: '评审员',
      description: '职责',
      models: [{ provider: 'acp:acp-zcode', model: 'GLM-5.3' }],
    })
    const taskId = await makeTask(records)
    const insufficient = { insufficient: 'balance' as const, observed: 1 }
    let agentOptions: AgentOptions | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      random: () => 0,
      modelQuotas: quotaService({
        'acp:acp-zcode/GLM-5.3': insufficient,
        'acp:opencode-global/step-5': insufficient,
        'iquest/IQuest-Q1': insufficient,
        'acp:acp-qwen-office/qwen4-max': insufficient,
        'acp:acp-trae-cn/mimo-v2.6-pro': insufficient,
        'acp:acp-workbuddy/hy4std': insufficient,
      }),
      subagents: {
        async startActivation(input) {
          agentOptions = (input.request as { agentOptions?: AgentOptions }).agentOptions
          return { childId: 'child-pool-allskipped' }
        },
      },
    })
    const result = (await run(tool, { ...BASE_ARGS, role: '评审员', taskId })) as { model?: { provider: string; model: string }; quota?: { degraded?: { reason: string; from: string }; note?: string } }
    // 池也全没额度 → 不拒绝、照常派降级池第一项（轻模型回退与轻档同一口径）。
    expect(agentOptions).toEqual({ provider: 'acp:opencode-global', model: 'step-5' })
    expect(result.model).toEqual({ provider: 'acp:opencode-global', model: 'step-5' })
    expect(result.quota?.degraded).toEqual({ reason: 'all-heavy-unavailable', from: 'heavy' })
    expect(result.quota?.note).toContain('降级')
  })
})
