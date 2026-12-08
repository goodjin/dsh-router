/**
 * Router 手册的注入判据测试（2026-11-30 评审阻断项的回归）。
 *
 * 判据是**盘上的会话绑定文件**（collaboration/sessions/<sha256(sessionId)>.json）：
 * 绑定在＝被派发的子会话（手册一个字不进）；确认不在＝根会话（拿手册）。
 * **不是**「职责缓存有没有命中」——缓存未命中既可能是根会话，也可能是子会话缓存过期。
 *
 * 覆盖：
 *  1. 子会话职责缓存过期那一拍：两段皆无（不漏手册）；
 *  2. 宿主重启后子会话第一拍：不拿手册；
 *  3. 根会话（无绑定文件）：拿手册；
 *  4. 职责解析失败的子会话（角色模板被删）：不拿手册；
 *  5. 判据以绑定为准：子会话在任何时候都不拿手册。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { buildDispatchTool } from '../../src/collaboration/dispatch.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import { createRoleStore } from '../../src/collaboration/roles.ts'
import { createRoleDutyService } from '../../src/collaboration/role-duty.ts'
import { apply as contextApply } from '../../src/context.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

interface CapturedEntry {
  name: string
  order: number
  text(assembly?: unknown): string
}

/** 注册上下文行（真实 role-duty 服务 + 真实绑定文件）。 */
function registerContextRow(face: {
  dataDir: string
  roles?: { list(): Promise<Array<{ name: string; description: string }>> }
  roleDuties: ReturnType<typeof createRoleDutyService>
}): { entry: CapturedEntry; dispose: () => void } {
  let captured: CapturedEntry | undefined
  const dispose = contextApply(
    { systemPrompt: { context: (e: CapturedEntry) => { captured = e } }, routerCollaboration: face as never },
    { order: 100, rolesTtlMs: 0 } as never,
  )
  return { get entry() { return captured! }, dispose }
}

/** 派发一个子会话（真跑一遍派发：绑定文件会落盘）。 */
async function dispatchChild(input: {
  records: ReturnType<typeof createRecordStore>
  roles: ReturnType<typeof createRoleStore>
  roleDuties: ReturnType<typeof createRoleDutyService>
  childId: string
  role: string
}): Promise<string> {
  const tool = buildDispatchTool({
    records: input.records,
    roles: input.roles,
    roleDuties: input.roleDuties,
    modelCatalog: () => ({
      async modelCatalog() {
        return { groups: [{ id: 'p1', models: [{ id: 'm1' }] }], routableProviders: ['p1'], failures: [] }
      },
    }),
    subagents: { async startActivation() { return { childId: input.childId } } },
  })
  const saved = await input.records.create('root-1', { kind: 'task', title: '任务', body: '目标' })
  await tool.execute(
    { rootSessionId: 'root-1', role: input.role, task: '改造登录模块', mode: 'spawn', taskId: saved.record.taskId },
    { agent: { id: 'parent-1', session: 'parent-1' } },
  )
  return input.childId
}

/** 轮询等职责缓存落定（比固定等待稳：机器忙时也不误判）。 */
async function waitFor<T>(probe: () => T | undefined, timeoutMs = 2000): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) return undefined
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** 手册段存在与否（用稳定标记判断，避免拿整本手册做断言）。 */
const MANUAL_MARK = '## Router 手册'
const DUTY_MARK = '## 你的角色与职责'

describe('Router 手册的注入判据＝会话绑定，不是职责缓存', () => {
  it('1. 子会话职责缓存过期那一拍：两段皆无（不漏手册）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-manual-ttl-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '按分工完成改动并自检。' })
    // ttlMs=0：职责缓存一落地就过期（模拟「缓存未命中/已过期」）。
    const duties = createRoleDutyService({ dataDir: dir, records, roles, ttlMs: 0 })
    const childId = await dispatchChild({ records, roles, roleDuties: duties, childId: 'child-ttl', role: '执行者' })

    const row = registerContextRow({ dataDir: dir, roles: { list: async () => roles.list() }, roleDuties: duties })
    const text = row.entry.text({ agent: { id: childId } })
    expect(text).not.toContain(MANUAL_MARK)
    expect(text).not.toContain(DUTY_MARK)
    expect(text).not.toContain('你是 Router 主会话')
    row.dispose()
  })

  it('2. 宿主重启后子会话第一拍：不拿手册；刷新后有职责段、仍没有手册', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-manual-restart-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '测试工程师', description: '写用例并跑回归。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    const childId = await dispatchChild({ records, roles, roleDuties: duties, childId: 'child-restart', role: '测试工程师' })

    // 换一个服务实例（模拟宿主重启：内存缓存是空的），盘上绑定还在。
    const cold = createRoleDutyService({ dataDir: dir, records, roles })
    const row = registerContextRow({ dataDir: dir, roles: { list: async () => roles.list() }, roleDuties: cold })

    const first = row.entry.text({ agent: { id: childId } })
    expect(first, '重启后第一拍不能漏手册').not.toContain(MANUAL_MARK)
    expect(first).not.toContain('你是 Router 主会话')

    // 第一拍 kick 的后台刷新落定（轮询等，不吃固定等待的抖动）
    await waitFor(() => cold.get(childId))
    await cold.refresh(childId)
    const after = row.entry.text({ agent: { id: childId } })
    expect(after).toContain(DUTY_MARK)
    expect(after).toContain('测试工程师')
    expect(after).not.toContain(MANUAL_MARK)
    row.dispose()
  })

  it('3. 根会话（没有绑定文件）：拿手册', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-manual-root-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    const duties = createRoleDutyService({ dataDir: dir, records, roles })

    const row = registerContextRow({ dataDir: dir, roles: { list: async () => roles.list() }, roleDuties: duties })
    const text = row.entry.text({ agent: { id: 'root-session-never-dispatched' } })
    expect(text).toContain(MANUAL_MARK)
    expect(text).toContain('你是 Router 主会话')
    expect(text).toContain('collaboration/prompts/router.md')
    expect(text).not.toContain(DUTY_MARK)
    row.dispose()
  })

  it('4. 职责解析失败的子会话（角色模板被删）：不拿手册，也不渲染坏职责', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-manual-norole-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '按分工完成改动并自检。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    const childId = await dispatchChild({ records, roles, roleDuties: duties, childId: 'child-norole', role: '执行者' })

    // 角色模板被删：职责解析不出来。绑定文件还在 → 它仍然是子会话。
    const roleId = (await roles.read('执行者')).id
    await rm(join(dir, 'collaboration', 'roles', `${roleId}.md`), { force: true })
    await duties.refresh(childId)

    const row = registerContextRow({ dataDir: dir, roles: { list: async () => roles.list() }, roleDuties: duties })
    const text = row.entry.text({ agent: { id: childId } })
    expect(text).not.toContain(MANUAL_MARK)
    expect(text).not.toContain(DUTY_MARK)
    expect(text).not.toContain('你是 Router 主会话')
    row.dispose()
  })

  it('5. 判据以绑定为准：子会话在任何渲染时机都不拿手册', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-manual-binding-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '调研员', description: '只读调查并给证据位置。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    const childId = await dispatchChild({ records, roles, roleDuties: duties, childId: 'child-binding', role: '调研员' })

    const row = registerContextRow({ dataDir: dir, roles: { list: async () => roles.list() }, roleDuties: duties })
    // 连续渲染多次（职责命中 → 过期 → 再刷新），手册一次都不许出现。
    for (let i = 0; i < 3; i += 1) {
      const text = row.entry.text({ agent: { id: childId } })
      expect(text, `第 ${i + 1} 拍`).not.toContain(MANUAL_MARK)
      expect(text, `第 ${i + 1} 拍`).not.toContain('你是 Router 主会话')
      await duties.refresh(childId)
    }
    expect(duties.kind(childId)).toBe('child')
    expect(duties.kind('root-session-never-dispatched')).toBe('root')
    row.dispose()
  })
})
