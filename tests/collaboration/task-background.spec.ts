/**
 * 共享任务背景 + 子会话活跃任务 + 上下文快照顺序（2026-12-17）。
 *
 * 覆盖：
 *  1. 共享任务背景：派发时从工作记录沿 parentRecordId 上溯到任务树顶层任务，取标题 + 完整说明，
 *     拼成「## 任务背景（所有团队成员共享）」块放在初始指令**最前面**；同一任务树派出的两个
 *     不同角色的子会话，这段逐字节一致；读不到任务记录就省略该块，不阻断派发。
 *  2. 子会话的活跃任务：视图缓存以 rootSessionId 为键，子会话按根会话 ID 取——与 Router 同一份，
 *     不再显示「没有活跃任务」。
 *  3. 上下文快照顺序：共享内容（目录/工具/活跃任务/角色清单）在前，按会话/角色不同的内容在后。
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
  type SubagentsFace,
} from '../../src/collaboration/dispatch.ts'
import { buildCollaborationContext } from '../../src/collaboration/context.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import { createRoleStore } from '../../src/collaboration/roles.ts'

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

/** 假宿主：抓下发给每个子会话的初始指令。 */
function promptCapturingHost(): { face: SubagentsFace; prompts: () => string[] } {
  const prompts: string[] = []
  let seq = 0
  const face: SubagentsFace = {
    async startActivation(spec) {
      seq += 1
      const prompt = spec.prompt ?? spec.request?.prompt ?? []
      prompts.push((prompt[0] as { text: string }).text)
      return { childId: `child-${seq}` }
    },
  }
  return { face, prompts: () => prompts }
}

describe('共享任务背景 — 同一任务树的成员拿到同一段文字', () => {
  it('同一任务树下两个不同角色的子会话：初始指令最前面的任务背景逐字节一致', async () => {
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
    const host = promptCapturingHost()
    const tool = buildDispatchTool({ records, roles, subagents: host.face, modelCatalog: catalog() })
    await tool.execute(
      { rootSessionId: 'root-1', role: '执行者', task: '改登录接口', mode: 'spawn', taskId: main.record.taskId },
      EXEC,
    )
    await tool.execute(
      { rootSessionId: 'root-1', role: '测试工程师', task: '补登录用例', mode: 'spawn', taskId: main.record.taskId },
      EXEC,
    )

    const [first, second] = host.prompts()
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    // 背景块在最前面。
    expect(first!.startsWith(TASK_BACKGROUND_HEADING)).toBe(true)
    expect(second!.startsWith(TASK_BACKGROUND_HEADING)).toBe(true)
    // 同一任务树 → 背景逐字节一致（角色职责不同不影响它）。
    const bgOf = (text: string): string => text.slice(0, text.indexOf('\n本次任务：'))
    expect(bgOf(second!)).toBe(bgOf(first!))
    // 背景带的是顶层任务的标题与完整说明。
    expect(bgOf(first!)).toContain('改造登录模块')
    expect(bgOf(first!)).toContain('验收：三条用例全过')
    expect(bgOf(first!)).toContain(main.record.taskId)
    // 各自的任务仍在后面；职责只进系统提示词快照，不再拼进初始指令。
    expect(first!).toContain('改登录接口')
    expect(second!).toContain('补登录用例')
    expect(first!).not.toContain('按分工完成改动并自检。')
    expect(second!).not.toContain('写用例并跑回归。')
  })

  it('背景来自任务树的顶层任务：在子任务下派发，拿到的仍是顶层那段', async () => {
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
    const host = promptCapturingHost()
    const tool = buildDispatchTool({ records, roles, subagents: host.face, modelCatalog: catalog() })
    await tool.execute(
      { rootSessionId: 'root-1', role: '执行者', task: '做子任务里的活', mode: 'spawn', taskId: sub.record.taskId },
      EXEC,
    )
    const prompt = host.prompts()[0]!
    expect(prompt.startsWith(TASK_BACKGROUND_HEADING)).toBe(true)
    expect(prompt).toContain('主任务说明')
    expect(prompt).not.toContain('子任务说明')
    expect(prompt).toContain(main.record.taskId)
  })

  it('顶层任务记录读不到：省略背景块，派发照常成功', async () => {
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

    const host = promptCapturingHost()
    const tool = buildDispatchTool({ records, roles, subagents: host.face, modelCatalog: catalog() })
    const result = (await tool.execute(
      { rootSessionId: 'root-1', role: '执行者', task: '做子任务里的活', mode: 'spawn', taskId: sub.record.taskId },
      EXEC,
    )) as { childId: string }
    expect(result.childId).toBe('child-1')
    const prompt = host.prompts()[0]!
    expect(prompt).not.toContain(TASK_BACKGROUND_HEADING)
    expect(prompt.startsWith('本次任务：')).toBe(true)
  })

  it('composeDispatchInstruction 是纯函数：背景块在最前、「本次任务：」在其后；不带职责尾巴', () => {
    const base = { task: '改造登录模块', taskId: 'task-1', rootSessionId: 'root-1' }
    const withoutBackground = composeDispatchInstruction(base)
    expect(withoutBackground.startsWith('本次任务：')).toBe(true)
    const withBackground = composeDispatchInstruction({
      ...base,
      sharedBackground: formatTaskBackground({ taskId: 'task-1', title: '登录改造', body: '目标：改造登录' }),
    })
    expect(withBackground.startsWith(TASK_BACKGROUND_HEADING)).toBe(true)
    expect(withBackground.indexOf(TASK_BACKGROUND_HEADING)).toBeLessThan(withBackground.indexOf('本次任务：'))
    expect(withBackground).not.toContain('## 你的角色与职责')
    expect(withBackground).toBe(composeDispatchInstruction({
      ...base,
      sharedBackground: formatTaskBackground({ taskId: 'task-1', title: '登录改造', body: '目标：改造登录' }),
    }))
  })

  it('formatTaskBackground：标题 + 完整说明，空说明如实标注', () => {
    const text = formatTaskBackground({ taskId: 't-1', title: '登录改造', body: '  目标：改造登录  ' })
    expect(text.startsWith(TASK_BACKGROUND_HEADING)).toBe(true)
    expect(text).toContain('顶层任务：登录改造（taskId：t-1）')
    expect(text).toContain('目标：改造登录')
    expect(formatTaskBackground({ taskId: 't-2', title: '空说明', body: '   ' })).toContain('（无描述）')
  })
})

describe('上下文快照 — 不再渲染活跃任务段', () => {
  it('根会话与子会话正文都不含活跃任务段；共享内容在前', () => {
    const root = buildCollaborationContext({ sessionId: 'root-1', dataDir: '/data/plugin', sessionKind: 'root', routerPrompt: '手册', roles: [{ name: '测试工程师', description: '写用例并跑回归。' }] })
    expect(root).not.toContain('## 活跃任务')
    expect(root.indexOf('协作记录目录')).toBeLessThan(root.indexOf('可用的协作工具'))
    const child = buildCollaborationContext({ sessionId: 'child-1', dataDir: '/data/plugin', sessionKind: 'child', rootSessionId: 'root-1', duty: { roleName: '执行者', description: '按分工完成改动并自检。' } })
    expect(child).not.toContain('## 活跃任务')
    expect(child).not.toContain('角色模板（专业类型）')
    expect(child.indexOf('协作记录目录')).toBeLessThan(child.indexOf('可用的协作工具'))
    expect(child.indexOf('可用的协作工具')).toBeLessThan(child.indexOf('当前会话 ID：child-1'))
  })
})
