/**
 * 共享任务背景（2026-12-17 起；2026-12-28 移入子会话规则快照）。
 *
 * 覆盖：
 *  1. 共享任务背景：派发时从工作记录沿 parentRecordId 上溯到任务树顶层任务，取标题 + 完整说明，
 *     拼成「## 任务背景（所有团队成员共享）」写进子会话的规则快照（系统提示词）——放在共享头
 *     （身份 / 协作目录 / 工具清单 / 记录种类）之后、当前会话 ID 之前；同一任务树派出的两个不同
 *     角色的子会话，这段逐字节一致并落在两份快照的共同前缀里（跨会话前缀缓存能共用）；初始指令
 *     不再带它；读不到任务记录就省略该块，不阻断派发。
 *  2. 子会话规则快照：根会话不渲染共享背景；共享内容在前、个体内容在后。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import {
  buildDispatchTool,
  composeDispatchInstruction,
  formatTaskBackground,
  resolveTaskBackground,
  TASK_BACKGROUND_HEADING,
  type RoleDutyBinder,
  type SubagentsFace,
} from '../../src/collaboration/dispatch.ts'
import { buildCollaborationContext } from '../../src/collaboration/context.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import { createRoleCatalogCache, createRoleStore } from '../../src/collaboration/roles.ts'
import { createSessionRulesService, type SessionRulesService } from '../../src/collaboration/session-rules.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

/** 派发用的可路由目录：一个提供方 g1、一个模型 m1。 */
function catalog(): () => { modelCatalog(): Promise<unknown> } {
  return () => ({
    async modelCatalog() {
      return { groups: [{ id: 'g1', name: 'G1', models: [{ id: 'm1' }] }], routableProviders: ['g1'], failures: [] }
    },
  })
}

const EXEC = { agent: { id: 'parent-1', session: 'parent-1' } }

/** 派发 + 规则快照的轻量装配：真实会话规则服务 + 抓初始指令与预留子会话 ID 的假宿主。 */
interface SnapshotHarness {
  subagents: SubagentsFace
  sessionRules: SessionRulesService
  roleDuties: RoleDutyBinder
  childIds: { reserve(input: { taskId: string; roleName: string }): Promise<string> }
  prompts: string[]
  reserved: string[]
}

function snapshotHarness(dir: string): SnapshotHarness {
  const prompts: string[] = []
  const reserved: string[] = []
  let seq = 0
  const subagents: SubagentsFace = {
    async startActivation(spec) {
      const prompt = spec.prompt ?? spec.request?.prompt ?? []
      prompts.push((prompt[0] as { text: string }).text)
      // 宿主采纳预留的子会话 ID（与派发侧比对一致）。
      return { childId: spec.childId ?? `auto-${seq}` }
    },
  }
  const sessionRules = createSessionRulesService({
    dataDir: dir,
    handbook: () => '## Router 手册\n手册。',
    roleCatalog: createRoleCatalogCache(dir),
  })
  const roleDuties: RoleDutyBinder = {
    prime() {},
    async bind() {},
  }
  const childIds = {
    async reserve(_input: { taskId: string; roleName: string }): Promise<string> {
      seq += 1
      const id = `child-${seq}`
      reserved.push(id)
      return id
    },
  }
  return { subagents, sessionRules, roleDuties, childIds, prompts, reserved }
}

function dispatchWithSnapshots(harness: SnapshotHarness, records: ReturnType<typeof createRecordStore>, roles: ReturnType<typeof createRoleStore>) {
  return buildDispatchTool({
    records,
    roles,
    subagents: harness.subagents,
    modelCatalog: catalog(),
    sessionRules: harness.sessionRules,
    roleDuties: harness.roleDuties,
    childIds: harness.childIds,
  })
}

describe('共享任务背景 — 写进子会话系统提示词快照的共享前缀', () => {
  it('同一任务树下两个不同角色的子会话：背景落在快照共享头之后，两份快照的共同前缀覆盖整段背景', async () => {
    const dir = await tempDir('router-bg-shared-')
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '按分工完成改动并自检。' })
    await roles.save({ name: '测试工程师', description: '写用例并跑回归。' })
    const main = await records.create('root-1', {
      kind: 'task',
      title: '改造登录模块',
      body: '目标：登录改造\n约束：不改动注册流程\n验收：三条用例全过',
    })
    const harness = snapshotHarness(dir)
    const tool = dispatchWithSnapshots(harness, records, roles)
    await tool.execute(
      { rootSessionId: 'root-1', role: '执行者', task: '改登录接口', mode: 'spawn', taskId: main.record.taskId },
      EXEC,
    )
    await tool.execute(
      { rootSessionId: 'root-1', role: '测试工程师', task: '补登录用例', mode: 'spawn', taskId: main.record.taskId },
      EXEC,
    )

    const [first, second] = harness.prompts
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    // 初始指令只是这一摊活的一次性任务说明：不再带共享背景块。
    expect(first!.startsWith('本次任务：')).toBe(true)
    expect(second!.startsWith('本次任务：')).toBe(true)
    expect(first).not.toContain(TASK_BACKGROUND_HEADING)
    expect(second).not.toContain(TASK_BACKGROUND_HEADING)
    expect(first).toContain('改登录接口')
    expect(second).toContain('补登录用例')
    expect(first).not.toContain('按分工完成改动并自检。')
    expect(second).not.toContain('写用例并跑回归。')

    const textA = harness.sessionRules.textFor(harness.reserved[0]!)
    const textB = harness.sessionRules.textFor(harness.reserved[1]!)
    for (const text of [textA, textB]) {
      expect(text).toContain(TASK_BACKGROUND_HEADING)
      expect(text).toContain('改造登录模块')
      expect(text).toContain('验收：三条用例全过')
      expect(text).toContain(main.record.taskId)
      // 共享头之后、当前会话 ID 之前：到背景末尾为止，兄弟快照逐字节一致。
      expect(text.indexOf('记录种类')).toBeLessThan(text.indexOf(TASK_BACKGROUND_HEADING))
      expect(text.indexOf(TASK_BACKGROUND_HEADING)).toBeLessThan(text.indexOf('当前会话 ID：'))
      expect(text).not.toContain('## 活跃任务')
    }
    // 逐字节比对两份快照的共同前缀：必须覆盖整段背景，分叉从「当前会话 ID」开始。
    let i = 0
    while (i < Math.min(textA.length, textB.length) && textA[i] === textB[i]) i += 1
    const common = textA.slice(0, i)
    expect(common).toContain(TASK_BACKGROUND_HEADING)
    expect(common).toContain('顶层任务：改造登录模块')
    expect(common).toContain('验收：三条用例全过')
    // 共同前缀只延伸到「当前会话 ID：child-」这一段（两份 ID 恰好同前缀），再往后就分叉了。
    expect(common).toContain('当前会话 ID：')
    expect(common.length).toBeLessThan(textA.indexOf('当前会话 ID：') + '当前会话 ID：child-1'.length)
    expect(textA.slice(i)).not.toBe(textB.slice(i))
    // 个体内容（角色职责）仍在背景之后，各自不同。
    expect(textA).toContain('你的角色：执行者。')
    expect(textB).toContain('你的角色：测试工程师。')
  })

  it('背景来自任务树的顶层任务：在子任务下派发，快照里拿到的仍是顶层那段', async () => {
    const dir = await tempDir('router-bg-top-')
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '按分工完成改动并自检。' })
    const main = await records.create('root-1', { kind: 'task', title: '主任务', body: '主任务说明' })
    const sub = await records.create('root-1', {
      kind: 'task',
      parentRecordId: main.record.taskId,
      title: '子任务',
      body: '子任务说明',
    })
    const harness = snapshotHarness(dir)
    const tool = dispatchWithSnapshots(harness, records, roles)
    await tool.execute(
      { rootSessionId: 'root-1', role: '执行者', task: '做子任务里的活', mode: 'spawn', taskId: sub.record.taskId },
      EXEC,
    )
    const text = harness.sessionRules.textFor(harness.reserved[0]!)
    expect(text).toContain(TASK_BACKGROUND_HEADING)
    expect(text).toContain('主任务说明')
    expect(text).not.toContain('子任务说明')
    expect(text).toContain(main.record.taskId)
    expect(harness.prompts[0]!).not.toContain(TASK_BACKGROUND_HEADING)
    expect(harness.prompts[0]!).toContain('做子任务里的活')
  })

  it('顶层任务记录读不到：快照省略背景块，派发照常成功', async () => {
    const dir = await tempDir('router-bg-missing-')
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '按分工完成改动并自检。' })
    const main = await records.create('root-1', { kind: 'task', title: '主任务', body: '主任务说明' })
    const sub = await records.create('root-1', {
      kind: 'task',
      parentRecordId: main.record.taskId,
      title: '子任务',
      body: '子任务说明',
    })
    // 顶层任务记录被删（盘上读不到）：背景读不出来，但派发不能被它挡住。
    await records.removeTask!('root-1', main.record.taskId)
    expect(await resolveTaskBackground(records, 'root-1', sub.record.taskId)).toBeUndefined()

    const harness = snapshotHarness(dir)
    const tool = dispatchWithSnapshots(harness, records, roles)
    const result = (await tool.execute(
      { rootSessionId: 'root-1', role: '执行者', task: '做子任务里的活', mode: 'spawn', taskId: sub.record.taskId },
      EXEC,
    )) as { childId: string }
    expect(result.childId).toBe('child-1')
    const text = harness.sessionRules.textFor(harness.reserved[0]!)
    expect(text).not.toContain(TASK_BACKGROUND_HEADING)
    expect(text.indexOf('记录种类')).toBeLessThan(text.indexOf('当前会话 ID：'))
    expect(harness.prompts[0]!).not.toContain(TASK_BACKGROUND_HEADING)
    expect(harness.prompts[0]!.startsWith('本次任务：')).toBe(true)
  })

  it('composeDispatchInstruction 是纯函数：只有公共段（「本次任务：」开头），不带背景块与职责尾巴', () => {
    const input = { task: '改造登录模块', taskId: 'task-1', rootSessionId: 'root-1' }
    const text = composeDispatchInstruction(input)
    expect(text.startsWith('本次任务：')).toBe(true)
    expect(text).toContain('改造登录模块')
    expect(text).not.toContain(TASK_BACKGROUND_HEADING)
    expect(text).not.toContain('## 你的角色与职责')
    expect(composeDispatchInstruction(input)).toBe(text)
  })

  it('formatTaskBackground：标题 + 完整说明，空说明如实标注', () => {
    const text = formatTaskBackground({ taskId: 't-1', title: '登录改造', body: '  目标：改造登录  ' })
    expect(text.startsWith(TASK_BACKGROUND_HEADING)).toBe(true)
    expect(text).toContain('顶层任务：登录改造（taskId：t-1）')
    expect(text).toContain('目标：改造登录')
    expect(formatTaskBackground({ taskId: 't-2', title: '空说明', body: '   ' })).toContain('（无描述）')
  })
})

describe('上下文快照 — 共享内容在前、个体内容在后；根会话不渲染共享背景', () => {
  it('根会话与子会话正文都不含活跃任务段；共享内容在前', () => {
    const root = buildCollaborationContext({ sessionId: 'root-1', dataDir: '/data/plugin', sessionKind: 'root', routerPrompt: '手册', roles: [{ name: '测试工程师', description: '写用例并跑回归。' }] })
    expect(root).not.toContain('## 活跃任务')
    expect(root.indexOf('协作记录目录')).toBeLessThan(root.indexOf('可用的协作工具'))
    const child = buildCollaborationContext({ sessionId: 'child-1', dataDir: '/data/plugin', sessionKind: 'child', rootSessionId: 'root-1', duty: { roleName: '执行者', description: '按分工完成改动并自检。' } })
    expect(child).not.toContain('## 活跃任务')
    expect(child).not.toContain('角色模板（专业类型）')
    expect(child.indexOf('协作记录目录')).toBeLessThan(child.indexOf('可用的协作工具'))
    expect(child.indexOf('可用的协作工具')).toBeLessThan(child.indexOf('当前会话 ID：child-1'))
    expect(child).not.toContain(TASK_BACKGROUND_HEADING)
  })

  it('子会话快照给出 sharedBackground：放在共享头之后、当前会话 ID 之前；根会话忽略它', () => {
    const bg = formatTaskBackground({ taskId: 'task-1', title: '登录改造', body: '目标：改造登录' })
    const base = {
      dataDir: '/data/plugin',
      sessionKind: 'child' as const,
      rootSessionId: 'root-1',
      taskId: 'task-1',
      duty: { roleName: '执行者', description: '按分工完成改动并自检。' },
      sharedBackground: bg,
    }
    const a = buildCollaborationContext({ ...base, sessionId: 'child-a' })
    const b = buildCollaborationContext({ ...base, sessionId: 'child-b' })
    expect(a.indexOf('记录种类')).toBeLessThan(a.indexOf(TASK_BACKGROUND_HEADING))
    expect(a.indexOf(TASK_BACKGROUND_HEADING)).toBeLessThan(a.indexOf('当前会话 ID：child-a'))
    expect(a.indexOf(bg)).toBeGreaterThan(-1)
    // 同一任务树的兄弟：共同前缀覆盖整段背景（到「当前会话 ID：」前逐字节一致）。
    const cut = a.indexOf('当前会话 ID：')
    expect(b.slice(0, cut)).toBe(a.slice(0, cut))
    expect(a.slice(0, cut)).toContain('目标：改造登录')
    // 根会话即使传了 sharedBackground 也不渲染。
    const root = buildCollaborationContext({ dataDir: '/data/plugin', sessionKind: 'root', sessionId: 'root-1', routerPrompt: '手册', sharedBackground: bg })
    expect(root).not.toContain(TASK_BACKGROUND_HEADING)
    expect(root).not.toContain('目标：改造登录')
  })
})
