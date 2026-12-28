/**
 * Router 手册 / 角色职责在会话级规则快照里的隔离测试（方案 B 第一块）。
 *
 * 判据仍是盘上的会话绑定文件（kind）：
 * - 根会话（无绑定）：快照里有 Router 手册（不内联角色目录，指引 router_role_list），没有职责段；
 * - 被派发的子会话：快照里有职责全文，**手册一个字都不进**；
 * - 子会话职责解析失败：只返回固定常量（不泄漏手册、不渲染坏职责）。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { createRecordStore } from '../../src/collaboration/records.ts'
import { createRoleCatalogCache, createRoleStore } from '../../src/collaboration/roles.ts'
import { createRoleDutyService } from '../../src/collaboration/role-duty.ts'
import { createSessionRulesService } from '../../src/collaboration/session-rules.ts'
import { apply as contextApply } from '../../src/context.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

interface CapturedSection {
  name: string
  order: number
  complete?: boolean
  interpolate?: boolean
  text(assembly?: unknown): string
}

function registerRow(input: { dataDir: string; roleDuties: ReturnType<typeof createRoleDutyService>; handbook: string }): CapturedSection {
  let captured: CapturedSection | undefined
  const sessionRules = createSessionRulesService({
    dataDir: input.dataDir,
    handbook: () => input.handbook,
    roleCatalog: createRoleCatalogCache(input.dataDir),
    kindOf: (id) => input.roleDuties.kind(id),
    childDutyOf: (id) => input.roleDuties.get(id),
    bindingOf: (id) => input.roleDuties.binding?.(id),
    kickChildDuty: (id) => { void input.roleDuties.refresh(id).catch(() => {}) },
  })
  contextApply(
    {
      systemPrompt: { section: (entry: CapturedSection) => { captured = entry; return () => {} } },
      routerCollaboration: { dataDir: input.dataDir, sessionRules } as never,
    },
    { order: 100 } as never,
  )
  return captured!
}

const MANUAL_MARK = '## Router 手册'
const DUTY_MARK = '## 你的角色与职责'

describe('会话规则快照：手册只在根会话，子会话只有职责', () => {
  it('根会话（没有绑定文件）：快照含 Router 手册、不内联角色目录（指引 router_role_list）、不含职责段', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-manual-root-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '按分工完成改动并自检。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    const entry = registerRow({ dataDir: dir, roleDuties: duties, handbook: '## Router 手册\n你是 Router 主会话。' })
    const text = entry.text({ agent: { id: 'root-session-never-dispatched' } })
    expect(text).toContain(MANUAL_MARK)
    expect(text).toContain('你是 Router 主会话。')
    expect(text).toContain('collaboration/prompts/router.md')
    expect(text).not.toContain('角色模板（专业类型）')
    expect(text).not.toContain('执行者：按分工完成改动并自检。')
    expect(text).toContain('router_role_list')
    expect(text).not.toContain(DUTY_MARK)
  })

  it('子会话（已冻结规则快照）：只含职责全文，手册与角色目录都不进', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-manual-child-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '按分工完成改动并自检。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    const childId = 'child-frozen-1'
    await duties.bind({ sessionId: childId, rootSessionId: 'root-1', taskId: 'task-1' })
    const rules = createSessionRulesService({
      dataDir: dir,
      handbook: () => '## Router 手册\n你是 Router 主会话。',
      roleCatalog: createRoleCatalogCache(dir),
      kindOf: (id) => duties.kind(id),
      childDutyOf: (id) => duties.get(id),
      bindingOf: (id) => duties.binding?.(id),
    })
    const frozen = await rules.freezeChild({
      sessionId: childId,
      rootSessionId: 'root-1',
      parentSessionId: 'parent-1',
      taskId: 'task-1',
      roleName: '执行者',
      description: '按分工完成改动并自检。',
    })
    expect(frozen.ok).toBe(true)

    const entry = registerRow({ dataDir: dir, roleDuties: duties, handbook: '## Router 手册\n你是 Router 主会话。' })
    const text = entry.text({ agent: { id: childId } })
    expect(text).toContain(DUTY_MARK)
    expect(text).toContain('你的角色：执行者。')
    expect(text).toContain('按分工完成改动并自检。')
    expect(text).toContain('## 子会话工作协议')
    expect(text).not.toContain(MANUAL_MARK)
    expect(text).not.toContain('你是 Router 主会话')
    expect(text).not.toContain('角色模板（专业类型）')
  })

  it('旧子会话（无规则文件、有绑定与职责缓存）：懒生成子会话快照，仍不拿手册', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-manual-legacy-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '调研员', description: '只读调查并给证据位置。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    await duties.bind({ sessionId: 'child-legacy', rootSessionId: 'root-1', taskId: 'task-1' })
    duties.prime('child-legacy', { roleName: '调研员', description: '只读调查并给证据位置。' })
    const entry = registerRow({ dataDir: dir, roleDuties: duties, handbook: '## Router 手册\n你是 Router 主会话。' })
    const text = entry.text({ agent: { id: 'child-legacy' } })
    expect(text).toContain(DUTY_MARK)
    expect(text).toContain('你的角色：调研员。')
    expect(text).not.toContain(MANUAL_MARK)
    expect(text).not.toContain('你是 Router 主会话')
  })

  it('子会话职责解析失败（角色模板被删）：返回固定常量，不泄漏手册、不渲染坏职责', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-manual-norole-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '按分工完成改动并自检。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    await duties.bind({ sessionId: 'child-norole', rootSessionId: 'root-1', taskId: 'task-1' })
    const entry = registerRow({ dataDir: dir, roleDuties: duties, handbook: '## Router 手册\n你是 Router 主会话。' })
    const text = entry.text({ agent: { id: 'child-norole' } })
    expect(text).toContain('规则快照不可用')
    expect(text).not.toContain(MANUAL_MARK)
    expect(text).not.toContain('你是 Router 主会话')
    expect(text).not.toContain(DUTY_MARK)
  })

  it('改手册后旧会话快照不变；新会话拿到新手册', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-manual-frozen-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    let handbook = '## Router 手册\n旧手册。'
    const sessionRules = createSessionRulesService({
      dataDir: dir,
      handbook: () => handbook,
      roleCatalog: createRoleCatalogCache(dir),
      kindOf: (id) => duties.kind(id),
    })
    let captured: CapturedSection | undefined
    contextApply(
      {
        systemPrompt: { section: (entry: CapturedSection) => { captured = entry; return () => {} } },
        routerCollaboration: { dataDir: dir, sessionRules } as never,
      },
      { order: 100 } as never,
    )
    const oldText = captured!.text({ agent: { id: 'old-root' } })
    expect(oldText).toContain('旧手册。')
    handbook = '## Router 手册\n新手册。'
    expect(captured!.text({ agent: { id: 'old-root' } })).toBe(oldText)
    expect(captured!.text({ agent: { id: 'new-root' } })).toContain('新手册。')
    await sessionRules.flush()
  })
})
