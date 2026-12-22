/**
 * 角色职责进系统提示词测试。
 *
 * brief 断言：
 *  - 派发初始指令末尾带角色名与职责正文（B1 双轨：系统层与初始指令各一份）；
 *  - 被派发的子会话在系统提示词组装结果里拿到「你的角色与职责」段；
 *  - 根会话/非派发会话没有职责段；
 *  - 角色文件缺失或读取失败时不抛、不渲染坏内容（宁缺勿错）；
 *  - 归属靠分工记录反查（sessions[].label），盘上绑定让跨重启（换进程）仍能反查。
 */

import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { buildDispatchTool } from '../../src/collaboration/dispatch.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import { createRoleCatalogCache, createRoleStore } from '../../src/collaboration/roles.ts'
import { createRoleDutyService } from '../../src/collaboration/role-duty.ts'
import { createSessionRulesService } from '../../src/collaboration/session-rules.ts'
import { apply as contextApply } from '../../src/context.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

interface CapturedEntry {
  name: string
  order: number
  text(assembly?: unknown): string
  interpolate?: false
}

/** 注册上下文行（唯一 router-rules section），返回捕获到的段（text() 是同步回调）。 */
function registerContextRow(input: {
  dataDir: string
  roleDuties: ReturnType<typeof createRoleDutyService>
  handbook?: string
}): { entry: CapturedEntry; dispose: () => void } {
  let captured: CapturedEntry | undefined
  const sessionRules = createSessionRulesService({
    dataDir: input.dataDir,
    handbook: () => input.handbook ?? '## Router 手册\n你是 Router 主会话。',
    roleCatalog: createRoleCatalogCache(input.dataDir),
    kindOf: (id) => input.roleDuties.kind(id),
    childDutyOf: (id) => input.roleDuties.get(id),
    bindingOf: (id) => input.roleDuties.binding?.(id),
    kickChildDuty: (id) => { void input.roleDuties.refresh(id).catch(() => {}) },
  })
  const dispose = contextApply(
    {
      systemPrompt: {
        section: (e: CapturedEntry) => {
          captured = e
          return () => {}
        },
      },
      routerCollaboration: { dataDir: input.dataDir, sessionRules } as never,
    },
    { order: 100 } as never,
  )
  return { get entry() { return captured! }, dispose }
}

/** 派发一个子会话：假 subagents 服务返回固定 childId。 */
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
    subagents: {
      async startActivation() {
        return { childId: input.childId }
      },
    },
  })
  const saved = await input.records.create('root-1', { kind: 'task', title: '任务', body: '目标' })
  await tool.execute(
    { rootSessionId: 'root-1', role: input.role, task: '改造登录模块', mode: 'spawn', taskId: saved.record.taskId },
    { agent: { id: 'parent-1', session: 'parent-1' } },
  )
  return input.childId
}

describe('角色职责进系统提示词', () => {
  it('被派发的子会话：组装结果含「你的角色与职责」段', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-duty-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '接受分工后独立完成具体工作。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })

    const childId = await dispatchChild({ records, roles, roleDuties: duties, childId: 'child-duty', role: '执行者' })

    const row = registerContextRow({ dataDir: dir, roleDuties: duties })
    const text = row.entry.text({ agent: { id: childId } })
    expect(text).toContain('你的角色与职责')
    expect(text).toContain('执行者')
    expect(text).toContain('接受分工后独立完成具体工作。')
    // 子会话不渲染活跃任务段与角色清单段（即便根会话有任务/角色）。
    expect(text).not.toContain('## 活跃任务')
    expect(text).not.toContain('角色模板（专业类型）')
    // 非派发会话（根会话）没有职责段。
    const rootText = row.entry.text({ agent: { id: 'root-session' } })
    expect(rootText).not.toContain('你的角色与职责')
    row.dispose()
  })

  it('跨重启仍能反查：新进程里的服务从盘上绑定 + 分工记录解析出同一份职责', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-duty-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '测试工程师', description: '写用例并跑回归。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    const childId = await dispatchChild({ records, roles, roleDuties: duties, childId: 'child-restart', role: '测试工程师' })

    // 换一个服务实例（模拟宿主重启：内存缓存是空的），靠盘上绑定 + 分工记录反查。
    const cold = createRoleDutyService({ dataDir: dir, records, roles })
    expect(cold.get(childId)).toBeUndefined()
    const duty = await cold.refresh(childId)
    expect(duty).toEqual({ roleName: '测试工程师', description: '写用例并跑回归。' })
  })

  it('角色文件缺失：refresh 静默返回 undefined，不抛、不渲染坏内容', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-duty-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '职责正文' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    const childId = await dispatchChild({ records, roles, roleDuties: duties, childId: 'child-gone', role: '执行者' })

    // 角色文件被删（用户改过/清理）：冷服务解析不到职责。文件名 = 角色 ID。
    const roleId = (await roles.read('执行者')).id
    await rm(join(dir, 'collaboration', 'roles', `${roleId}.md`), { force: true })
    const cold = createRoleDutyService({ dataDir: dir, records, roles })
    await expect(cold.refresh(childId)).resolves.toBeUndefined()

    const row = registerContextRow({ dataDir: dir, roleDuties: cold })
    await cold.refresh(childId)
    const text = row.entry.text({ agent: { id: childId } })
    expect(text).not.toContain('你的角色与职责')
    expect(text).not.toContain('职责正文')
    row.dispose()
  })

  it('没有绑定文件（非派发会话）：refresh 静默返回 undefined', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-duty-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    await expect(duties.refresh('never-dispatched')).resolves.toBeUndefined()
    expect(duties.get('never-dispatched')).toBeUndefined()
  })

  it('派发工具的初始指令不再附职责正文（职责只进系统提示词快照）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-duty-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '架构设计工程师', description: '把需求翻译成可实施方案。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    let promptText = ''
    const tool = buildDispatchTool({
      records,
      roles,
      roleDuties: duties,
      modelCatalog: () => ({
        async modelCatalog() {
          return { groups: [{ id: 'p1', models: [{ id: 'm1' }] }], routableProviders: ['p1'], failures: [] }
        },
      }),
      subagents: {
        async startActivation(request) {
          promptText = ((request.request?.prompt ?? request.prompt ?? [])[0] as { text: string }).text
          return { childId: 'child-arch' }
        },
      },
    })
    const saved = await records.create('root-1', { kind: 'task', title: '任务', body: '目标' })
    await tool.execute(
      { rootSessionId: 'root-1', role: '架构设计工程师', task: '设计派发流程', mode: 'spawn', taskId: saved.record.taskId },
      { agent: { id: 'parent-1' } },
    )
    expect(promptText).toContain('设计派发流程')
    expect(promptText).not.toContain('你的角色：架构设计工程师。')
    expect(promptText).not.toContain('把需求翻译成可实施方案。')
    expect(promptText).not.toContain('## 你的角色与职责')
  })
})

describe('会话种类 kind（判据＝盘上的会话绑定文件）', () => {
  it('派发过的会话＝child；没派发过的＝root', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-kind-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '接受分工后独立完成具体工作。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    const childId = await dispatchChild({ records, roles, roleDuties: duties, childId: 'child-kind', role: '执行者' })

    expect(duties.kind(childId)).toBe('child')
    expect(duties.kind('never-dispatched')).toBe('root')
    await expect(duties.refreshKind(childId)).resolves.toBe('child')
    await expect(duties.refreshKind('never-dispatched')).resolves.toBe('root')
  })

  it('职责缓存过期（ttl=0）不改变种类：仍是 child（不会退回 root）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-kind-ttl-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '接受分工后独立完成具体工作。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles, ttlMs: 0 })
    const childId = await dispatchChild({ records, roles, roleDuties: duties, childId: 'child-kind-ttl', role: '执行者' })

    expect(duties.get(childId)).toBeUndefined() // 职责缓存已过期
    expect(duties.kind(childId)).toBe('child') // 但种类判据是绑定文件，不是职责缓存
  })

  it('宿主重启（换服务实例）后：靠盘上绑定仍认得是 child', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-kind-restart-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '接受分工后独立完成具体工作。' })
    const warm = createRoleDutyService({ dataDir: dir, records, roles })
    const childId = await dispatchChild({ records, roles, roleDuties: warm, childId: 'child-kind-restart', role: '执行者' })

    const cold = createRoleDutyService({ dataDir: dir, records, roles })
    expect(cold.get(childId)).toBeUndefined()
    expect(cold.kind(childId)).toBe('child')
    expect(cold.kind('root-never-dispatched')).toBe('root')
  })
})

describe('rootSessionId()（同步取盘上绑定里的根会话 ID；宁缺勿错，绝不抛）', () => {
  it('子会话：返回盘上绑定文件里的 rootSessionId；换服务实例（重启）同样同步读到', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-rootid-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '接受分工后独立完成具体工作。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    const childId = await dispatchChild({ records, roles, roleDuties: duties, childId: 'child-rootid', role: '执行者' })

    expect(duties.rootSessionId(childId)).toBe('root-1')
    // 冷服务（内存缓存为空）：靠盘上绑定同步读到同一个值
    const cold = createRoleDutyService({ dataDir: dir, records, roles })
    expect(cold.rootSessionId(childId)).toBe('root-1')
  })

  it('根会话（绑定文件确认不在）：返回 undefined', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-rootid-root-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    expect(duties.rootSessionId('never-dispatched')).toBeUndefined()
    expect(duties.kind('never-dispatched')).toBe('root')
  })

  it('绑定文件坏了（非法 JSON / 形状不对）：返回 undefined，不抛', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-rootid-bad-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '接受分工后独立完成具体工作。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    const childId = await dispatchChild({ records, roles, roleDuties: duties, childId: 'child-rootid-bad', role: '执行者' })
    const binding = join(dir, 'collaboration', 'sessions', `${createHash('sha256').update(childId).digest('hex')}.json`)

    await writeFile(binding, 'not-json{{', 'utf8')
    expect(() => duties.rootSessionId(childId)).not.toThrow()
    expect(duties.rootSessionId(childId)).toBeUndefined()

    // 文件在但形状不对（缺 rootSessionId/taskId）：仍是 child，但取不到值（宁缺勿错）
    await writeFile(binding, JSON.stringify({ sessionId: childId }), 'utf8')
    expect(duties.rootSessionId(childId)).toBeUndefined()
    expect(duties.kind(childId)).toBe('child')
  })
})
