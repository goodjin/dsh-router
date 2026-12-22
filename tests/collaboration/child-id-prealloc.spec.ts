/**
 * 子会话 ID 预分配：职责预热与会话绑定写在启动之前（首轮职责 2/2 的修复）。
 *
 * 断言：
 *  - 发号器：序号按（任务 × 角色）各自只增、跨实例持久、并发不重号；不同角色名不会拿到同一个 ID；
 *    序号文件读不懂时拒绝发号且不覆盖原文件。
 *  - 发号器（加固）：任务段是完整任务 ID（前 8 位相同的两个任务不撞号）；两个宿主进程共用同一
 *    dataDir 时 ID 互不相同；序号文件被删或被旧备份覆盖时发号不中断、同一进程不重发旧号。
 *  - 派发（预分配命中）：startActivation 被调用时，预分配 ID 的绑定文件已在盘上、职责已预热、
 *    种类已是 child，而分工记录还没写（记录要等启动成功）。
 *  - 派发失败（宿主 DUPLICATE_CHILD）：错误原样上抛；只撤销本次预留的那一个 ID；别人的绑定不动；
 *    序号不回退（重试换新号）。
 *  - 启动前绑定失败：拒绝派发（不启动、不落记录），预热撤销；本次自动新建的任务记录一并清理，
 *    调用方给的任务不动；清理失败只告警、不掩盖原始错误。
 *  - 旧宿主忽略预分配 ID：撤销预留 ID 的绑定，对宿主实际 ID 补做预热与绑定。
 *  - 职责服务：空的后台解析结果不覆盖仍在有效期内的预热值；过了有效期照常覆盖；非空结果照常覆盖。
 *  - 职责服务（慢启动）：首轮迟到但仍在有效期内，预热值不被「记录未落定」的空结果冲掉；首轮迟到
 *    超过有效期时，后台解析从分工记录补回职责。
 *  - unbind：还原写入前的绑定 / 删掉本进程新建的绑定；不是本进程写的、或之后被别人改过的一律不动。
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

import { buildDispatchTool, type RoleDutyBinder, type SubagentsFace } from '../../src/collaboration/dispatch.ts'
import { createChildIdReserver } from '../../src/collaboration/child-id.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import { createRoleCatalogCache, createRoleStore } from '../../src/collaboration/roles.ts'
import { createRoleDutyService } from '../../src/collaboration/role-duty.ts'
import { createSessionRulesService } from '../../src/collaboration/session-rules.ts'
import type { RecordStore } from '../../src/collaboration/types.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

/** 绑定文件路径（与 role-duty.ts 的 bindingPath 同一约定）。 */
function bindingFile(dir: string, sessionId: string): string {
  return join(dir, 'collaboration', 'sessions', `${createHash('sha256').update(sessionId).digest('hex')}.json`)
}

/** 规则快照文件路径（与 session-rules.ts 同一约定）。 */
function rulesFile(dir: string, sessionId: string): string {
  return join(dir, 'collaboration', 'sessions', `${createHash('sha256').update(sessionId).digest('hex')}.rules.json`)
}

/** 会话规则服务（真实实现，用真实角色目录缓存）。 */
function sessionRulesFor(dir: string, duties: ReturnType<typeof createRoleDutyService>) {
  return createSessionRulesService({
    dataDir: dir,
    handbook: () => '## Router 手册\n手册正文。',
    roleCatalog: createRoleCatalogCache(dir),
    kindOf: (id) => duties.kind(id),
    childDutyOf: (id) => duties.get(id),
    bindingOf: (id) => duties.binding?.(id),
  })
}

/** 取 ID 里的序号：ID 形如 t<任务>-<角色>-<序号>-<发号器标记>，序号在倒数第二段。 */
const seqOf = (id: string): number => Number(id.split('-').at(-2))

describe('子会话 ID 发号器', () => {
  it('序号按（任务 × 角色）各自只增；换实例（模拟重启）接着数', async () => {
    const dir = await tempDir('router-seq-')
    const reserver = createChildIdReserver({ dataDir: dir })
    const a1 = await reserver.reserve({ taskId: '600b3687-6fb9-4d94-b474-05402ee454d0', roleName: '执行者' })
    const a2 = await reserver.reserve({ taskId: '600b3687-6fb9-4d94-b474-05402ee454d0', roleName: '执行者' })
    const b1 = await reserver.reserve({ taskId: '600b3687-6fb9-4d94-b474-05402ee454d0', roleName: '测试工程师' })
    const c1 = await reserver.reserve({ taskId: 'aaaaaaaa-0000-0000-0000-000000000000', roleName: '执行者' })
    expect(a1).toMatch(/^t600b3687-6fb9-4d94-b474-05402ee454d0-role-[0-9a-f]{6}-1-[0-9a-f]{8}$/)
    expect(seqOf(a1)).toBe(1)
    expect(seqOf(a2)).toBe(2)
    expect(seqOf(b1)).toBe(1)
    expect(seqOf(c1)).toBe(1)
    expect(c1.startsWith('taaaaaaaa-0000-0000-0000-000000000000-')).toBe(true)

    const restarted = createChildIdReserver({ dataDir: dir })
    const a3 = await restarted.reserve({ taskId: '600b3687-6fb9-4d94-b474-05402ee454d0', roleName: '执行者' })
    expect(seqOf(a3)).toBe(3)
    expect(a3).not.toBe(a2)
  })

  it('并发发号不重号', async () => {
    const dir = await tempDir('router-seq-')
    const reserver = createChildIdReserver({ dataDir: dir })
    const ids = await Promise.all(
      Array.from({ length: 6 }, () => reserver.reserve({ taskId: 'task-x', roleName: '执行者' })),
    )
    expect(new Set(ids).size).toBe(6)
    expect(ids.map(seqOf).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('折成同一片段的两个角色名拿到不同 ID（序号是按角色名各算各的）', async () => {
    const dir = await tempDir('router-seq-')
    const reserver = createChildIdReserver({ dataDir: dir })
    const one = await reserver.reserve({ taskId: 'task-x', roleName: 'Codex 代码审查员' })
    const two = await reserver.reserve({ taskId: 'task-x', roleName: 'Codex 实施工程师' })
    expect(one).not.toBe(two)
    expect(one).toMatch(/^ttask-x-codex-[0-9a-f]{6}-1-[0-9a-f]{8}$/)
    expect(two).toMatch(/^ttask-x-codex-[0-9a-f]{6}-1-[0-9a-f]{8}$/)
    // ID 只含小写字母、数字与连字符（要当文件名用）。
    expect(one).toMatch(/^[a-z0-9-]+$/)
  })

  it('序号文件读不懂：拒绝发号且不覆盖原文件；缺 taskId/角色名也拒绝', async () => {
    const dir = await tempDir('router-seq-')
    const reserver = createChildIdReserver({ dataDir: dir })
    await reserver.reserve({ taskId: 'task-x', roleName: '执行者' })
    const path = join(dir, 'collaboration', 'child-id-seq.json')
    await writeFile(path, '{ 不是 JSON', 'utf8')
    await expect(reserver.reserve({ taskId: 'task-x', roleName: '执行者' })).rejects.toThrow(/不是合法 JSON/)
    expect(await readFile(path, 'utf8')).toBe('{ 不是 JSON')

    await writeFile(path, JSON.stringify({ version: 1, tasks: { 'task-x': { 执行者: 'many' } } }), 'utf8')
    await expect(reserver.reserve({ taskId: 'task-x', roleName: '执行者' })).rejects.toThrow(/形状不对/)

    const fresh = await tempDir('router-seq-')
    const other = createChildIdReserver({ dataDir: fresh })
    await expect(other.reserve({ taskId: ' ', roleName: '执行者' })).rejects.toThrow(/taskId/)
    await expect(other.reserve({ taskId: 'task-x', roleName: '' })).rejects.toThrow(/角色名/)
  })

  it('前 8 位相同的两个任务拿到不同 ID（任务段是完整任务 ID）', async () => {
    const dir = await tempDir('router-seq-')
    const reserver = createChildIdReserver({ dataDir: dir })
    const one = await reserver.reserve({ taskId: '600b3687-1111-4d94-b474-05402ee454d0', roleName: '执行者' })
    const two = await reserver.reserve({ taskId: '600b3687-2222-4d94-b474-05402ee454d0', roleName: '执行者' })
    // 两个任务的序号各是 1：任务段若只取前 8 位，这两个 ID 会一模一样。
    expect(seqOf(one)).toBe(1)
    expect(seqOf(two)).toBe(1)
    expect(one).not.toBe(two)
    expect(one).toContain('600b3687-1111-4d94-b474-05402ee454d0')
    expect(two).toContain('600b3687-2222-4d94-b474-05402ee454d0')
  })

  it('两个宿主进程共用同一 dataDir：各发各的号，ID 互不相同', async () => {
    const dir = await tempDir('router-seq-')
    const desktop = createChildIdReserver({ dataDir: dir })
    const cli = createChildIdReserver({ dataDir: dir })
    // 序号文件互相覆盖也不怕：两个实例并发发号，ID 靠发号器标记区分。
    const ids = await Promise.all([
      ...Array.from({ length: 4 }, () => desktop.reserve({ taskId: 'task-x', roleName: '执行者' })),
      ...Array.from({ length: 4 }, () => cli.reserve({ taskId: 'task-x', roleName: '执行者' })),
    ])
    expect(new Set(ids).size).toBe(8)
    expect(new Set(ids.map((id) => id.slice(id.lastIndexOf('-') + 1))).size).toBe(2)
  })

  it('序号文件被删或被旧备份覆盖：发号不中断，同一进程不重发旧号；重启后从文件继续、ID 仍不同', async () => {
    const dir = await tempDir('router-seq-')
    const path = join(dir, 'collaboration', 'child-id-seq.json')
    const reserver = createChildIdReserver({ dataDir: dir })
    const first = await reserver.reserve({ taskId: 'task-x', roleName: '执行者' })
    const second = await reserver.reserve({ taskId: 'task-x', roleName: '执行者' })

    // 文件被删：接着发，不抛错，号不回退。
    await rm(path, { force: true })
    const afterDelete = await reserver.reserve({ taskId: 'task-x', roleName: '执行者' })
    expect(seqOf(afterDelete)).toBe(3)

    // 文件被旧备份覆盖（回到只有 1 号的状态）：仍不回退。
    await writeFile(path, JSON.stringify({ version: 1, tasks: { 'task-x': { 执行者: 1 } } }), 'utf8')
    const afterRollback = await reserver.reserve({ taskId: 'task-x', roleName: '执行者' })
    expect(seqOf(afterRollback)).toBe(4)

    // 进程重启、文件又被删：从 1 号重新开始，但发号器标记不同，不会与还活着的旧会话撞号。
    await rm(path, { force: true })
    const restarted = createChildIdReserver({ dataDir: dir })
    const fresh = await restarted.reserve({ taskId: 'task-x', roleName: '执行者' })
    expect(seqOf(fresh)).toBe(1)
    expect([first, second, afterDelete, afterRollback]).not.toContain(fresh)
  })
})

/** 派发测试的公共装配：真记录/角色存储 + 真职责服务 + 真发号器 + 可编程的假宿主。 */
async function setup(): Promise<{
  dir: string
  records: ReturnType<typeof createRecordStore>
  roles: ReturnType<typeof createRoleStore>
  duties: ReturnType<typeof createRoleDutyService>
  taskId: string
}> {
  const dir = await tempDir('router-prealloc-')
  const records = createRecordStore(dir)
  const roles = createRoleStore(dir)
  await roles.save({ name: '执行者', description: '接受分工后独立完成具体工作。' })
  const duties = createRoleDutyService({ dataDir: dir, records, roles })
  const saved = await records.create('root-1', { kind: 'task', title: '任务', body: '目标' })
  return { dir, records, roles, duties, taskId: saved.record.taskId }
}

const catalog = (): ReturnType<NonNullable<Parameters<typeof buildDispatchTool>[0]['modelCatalog']>> => ({
  async modelCatalog() {
    return { groups: [{ id: 'p1', models: [{ id: 'm1' }] }], routableProviders: ['p1'], failures: [] }
  },
})

const ARGS = (taskId: string): Record<string, unknown> => ({
  rootSessionId: 'root-1',
  role: '执行者',
  task: '改造登录模块',
  mode: 'spawn',
  taskId,
})
const EXEC = { agent: { id: 'parent-1', session: 'parent-1' } }

describe('派发：绑定与职责先于启动', () => {
  it('预分配命中：startActivation 被调用时绑定已在盘上、职责已预热、分工记录还没写', async () => {
    const { dir, records, roles, duties, taskId } = await setup()
    let seen: { childId: string; binding: string | undefined; duty: unknown; kind: string; assignments: number } | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      roleDuties: duties,
      childIds: createChildIdReserver({ dataDir: dir }),
      modelCatalog: catalog,
      subagents: {
        async startActivation(spec) {
          const id = spec.childId ?? 'host-made-id'
          seen = {
            childId: id,
            binding: existsSync(bindingFile(dir, id)) ? await readFile(bindingFile(dir, id), 'utf8') : undefined,
            duty: duties.get(id),
            kind: duties.kind(id),
            assignments: (await records.list('root-1', { taskId, kind: 'assignment' })).length,
          }
          return { childId: id }
        },
      },
    })

    const result = await tool.execute(ARGS(taskId), EXEC) as { childId: string }

    expect(seen).toBeDefined()
    // 预分配命中：没有退回说明（这个字段只在退回旧时序时出现）。
    expect(result).not.toHaveProperty('dutyBinding')
    expect(seen!.childId).toMatch(new RegExp(`^t${taskId}-role-[0-9a-f]{6}-1-[0-9a-f]{8}$`))
    expect(result.childId).toBe(seen!.childId)
    expect(JSON.parse(seen!.binding!)).toEqual({ sessionId: seen!.childId, rootSessionId: 'root-1', taskId })
    expect(seen!.duty).toEqual({ roleName: '执行者', description: '接受分工后独立完成具体工作。' })
    expect(seen!.kind).toBe('child')
    expect(seen!.assignments).toBe(0)

    // 启动成功后分工记录关联的是同一个 ID。
    const assignments = await records.list('root-1', { taskId, kind: 'assignment' })
    expect(assignments).toHaveLength(1)
    expect(assignments[0]!.sessions).toEqual([{ sessionId: seen!.childId, label: '执行者', parentSessionId: 'parent-1' }])
  })

  it('宿主拒绝预分配 ID（DUPLICATE_CHILD）：错误原样上抛，只撤销本次预留，序号不回退', async () => {
    const { dir, records, roles, duties, taskId } = await setup()
    // 别人的绑定：失败回滚时一个字节都不能动。
    await duties.bind({ sessionId: 'other-child', rootSessionId: 'root-1', taskId })
    const otherBefore = await readFile(bindingFile(dir, 'other-child'), 'utf8')

    const attempted: string[] = []
    let rejectNext = true
    const tool = buildDispatchTool({
      records,
      roles,
      roleDuties: duties,
      childIds: createChildIdReserver({ dataDir: dir }),
      modelCatalog: catalog,
      subagents: {
        async startActivation(spec) {
          const id = spec.childId!
          attempted.push(id)
          if (rejectNext) {
            rejectNext = false
            throw Object.assign(new Error(`subagent "${id}" already exists`), { code: 'DUPLICATE_CHILD' })
          }
          return { childId: id }
        },
      },
    })

    const failure = await tool.execute(ARGS(taskId), EXEC).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as { code?: string }).code).toBe('DUPLICATE_CHILD')
    expect((failure as Error).message).toContain('already exists')

    const first = attempted[0]!
    expect(seqOf(first)).toBe(1)
    expect(existsSync(bindingFile(dir, first))).toBe(false)
    expect(duties.get(first)).toBeUndefined()
    expect(duties.kind(first)).toBe('root')
    expect(await readFile(bindingFile(dir, 'other-child'), 'utf8')).toBe(otherBefore)
    expect(await records.list('root-1', { taskId, kind: 'assignment' })).toHaveLength(0)

    // 重试：换新号（序号不回退），这次成功。
    const result = await tool.execute(ARGS(taskId), EXEC) as { childId: string }
    expect(result.childId).not.toBe(first)
    expect(seqOf(result.childId)).toBe(2)
    expect(existsSync(bindingFile(dir, result.childId))).toBe(true)
    expect(await records.list('root-1', { taskId, kind: 'assignment' })).toHaveLength(1)
  })

  it('启动前绑定失败：拒绝派发（不启动、不落记录），预热撤销，下次换新号', async () => {
    const { dir, records, roles, duties, taskId } = await setup()
    const primed: string[] = []
    const failing: RoleDutyBinder = {
      prime: (sessionId, duty) => { primed.push(sessionId); duties.prime(sessionId, duty) },
      bind: async () => { throw new Error('EACCES: 写不了绑定目录') },
      unbind: (sessionId) => duties.unbind(sessionId),
    }
    let started = 0
    const subagents: SubagentsFace = {
      async startActivation(spec) {
        started += 1
        return { childId: spec.childId! }
      },
    }
    const failingTool = buildDispatchTool({
      records,
      roles,
      roleDuties: failing,
      childIds: createChildIdReserver({ dataDir: dir }),
      modelCatalog: catalog,
      subagents,
    })

    const failure = await failingTool.execute(ARGS(taskId), EXEC).then(() => undefined, (error: unknown) => error)
    // 调用方给的任务不动（只清理本次自动新建的），拒绝原因里也就不提任务记录。
    expect((failure as Error).message).toMatch(/会话绑定写入失败，已拒绝派发（未创建子会话）：EACCES/)
    expect((await records.read('root-1', taskId, taskId)).record.title).toBe('任务')
    expect(started).toBe(0)
    expect(primed).toHaveLength(1)
    expect(duties.get(primed[0]!)).toBeUndefined()
    expect(existsSync(bindingFile(dir, primed[0]!))).toBe(false)
    expect(await records.list('root-1', { taskId, kind: 'assignment' })).toHaveLength(0)

    // 序号不回退：绑定恢复正常后重试拿到 2 号。
    const healthyTool = buildDispatchTool({
      records,
      roles,
      roleDuties: duties,
      childIds: createChildIdReserver({ dataDir: dir }),
      modelCatalog: catalog,
      subagents,
    })
    const result = await healthyTool.execute(ARGS(taskId), EXEC) as { childId: string }
    expect(started).toBe(1)
    expect(result.childId).not.toBe(primed[0])
    expect(seqOf(result.childId)).toBe(2)
  })

  it('启动前绑定失败 + 自动新建的任务：任务记录一并清理；清理失败只告警、不掩盖原始错误', async () => {
    const { dir, records, roles, duties } = await setup()
    const failing: RoleDutyBinder = {
      prime: (sessionId, duty) => { duties.prime(sessionId, duty) },
      bind: async () => { throw new Error('EACCES: 写不了绑定目录') },
      unbind: (sessionId) => duties.unbind(sessionId),
    }
    let started = 0
    const subagents: SubagentsFace = {
      async startActivation(spec) {
        started += 1
        return { childId: spec.childId! }
      },
    }
    const autoArgs: Record<string, unknown> = {
      rootSessionId: 'root-1',
      role: '执行者',
      task: '改造登录模块',
      mode: 'spawn',
      taskTitle: '登录改造',
    }
    const failingTool = buildDispatchTool({
      records,
      roles,
      roleDuties: failing,
      childIds: createChildIdReserver({ dataDir: dir }),
      modelCatalog: catalog,
      subagents,
    })

    await expect(failingTool.execute(autoArgs, EXEC)).rejects.toThrow(/任务记录已清理/)
    expect(started).toBe(0)
    // 派发被拒绝就什么都不留：既没有分工，也没有刚自动新建的任务（装配时建的那条任务不受影响）。
    expect((await records.list('root-1')).map((r) => r.title)).toEqual(['任务'])

    // 清理失败（记录存储拒绝）只告警：原始错误照常上抛，任务记录留着，拒绝原因写明没清掉。
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const stubborn = { ...records, removeTask: async () => { throw new Error('删不掉') } } as RecordStore
    const stubbornTool = buildDispatchTool({
      records: stubborn,
      roles,
      roleDuties: failing,
      childIds: createChildIdReserver({ dataDir: dir }),
      modelCatalog: catalog,
      subagents,
    })
    const failure = await stubbornTool.execute(autoArgs, EXEC).then(() => undefined, (error: unknown) => error)
    expect((failure as Error).message).toMatch(/任务记录未清理.*EACCES/)
    expect(warn).toHaveBeenCalledWith(
      '[dsh-router] discarding the task created by a refused dispatch failed:',
      '删不掉',
    )
    warn.mockRestore()
    expect((await records.list('root-1')).map((r) => r.title)).toEqual(['任务', '登录改造'])
  })

  it('宿主返回的 childId 与预留不一致：撤销本次派发（不补绑定、删规则、不写 childModelRuns、清理任务、返回失败）', async () => {
    const { dir, records, roles, duties, taskId } = await setup()
    const rules = sessionRulesFor(dir, duties)
    const runs = new Map<string, import('../../src/collaboration/model-switch.ts').ChildModelRun>()
    let reserved: string | undefined
    let started = 0
    const tool = buildDispatchTool({
      records,
      roles,
      roleDuties: duties,
      sessionRules: rules,
      childModelRuns: runs,
      childIds: createChildIdReserver({ dataDir: dir }),
      modelCatalog: catalog,
      subagents: {
        async startActivation(spec) {
          started += 1
          reserved = spec.childId
          return { childId: 'host-generated-1' }
        },
      },
    })
    const failure = await tool.execute(
      { rootSessionId: 'root-1', role: '执行者', task: '改造登录模块', mode: 'spawn', taskTitle: '新建任务' },
      EXEC,
    ).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toContain('子会话 ID 不一致')
    expect((failure as Error).message).toContain(String(reserved))
    expect((failure as Error).message).toContain('host-generated-1')
    expect((failure as Error).message).toContain('作废')
    expect(started).toBe(1)
    // 预留 ID 与实际 ID 都没有绑定 / 规则文件；不补绑定、不写 childModelRuns；自动新建任务被清理。
    expect(existsSync(bindingFile(dir, reserved!))).toBe(false)
    expect(existsSync(rulesFile(dir, reserved!))).toBe(false)
    expect(existsSync(bindingFile(dir, 'host-generated-1'))).toBe(false)
    expect(existsSync(rulesFile(dir, 'host-generated-1'))).toBe(false)
    expect(duties.kind(reserved!)).toBe('root')
    expect(runs.size).toBe(0)
    expect(await records.list('root-1', { kind: 'assignment' })).toHaveLength(0)
    expect((await records.list('root-1', { kind: 'task' })).map((r) => r.title)).toEqual(['任务'])
    await rules.flush()
  })

  it('预分配抛错：拒绝派发（不调用 startActivation、不留任务记录）', async () => {
    const { dir, records, roles, duties } = await setup()
    await writeFile(join(dir, 'collaboration', 'child-id-seq.json'), '坏文件', 'utf8')
    const rules = sessionRulesFor(dir, duties)
    let started = 0
    const tool = buildDispatchTool({
      records,
      roles,
      roleDuties: duties,
      sessionRules: rules,
      childIds: createChildIdReserver({ dataDir: dir }),
      modelCatalog: catalog,
      subagents: {
        async startActivation() {
          started += 1
          return { childId: 'never' }
        },
      },
    })
    const failure = await tool.execute(
      { rootSessionId: 'root-1', role: '执行者', task: '改造登录模块', mode: 'spawn', taskTitle: '新建任务' },
      EXEC,
    ).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toMatch(/预分配失败，已拒绝派发/)
    expect((failure as Error).message).toContain('不是合法 JSON')
    expect(started).toBe(0)
    expect((await records.list('root-1')).map((r) => r.title)).toEqual(['任务'])
    await rules.flush()
  })

  it('发号器缺席：走旧时序（启动时没有 childId、也没有绑定）', async () => {
    const { dir, records, roles, duties, taskId } = await setup()
    let seen: { hasChildId: boolean; binding: boolean } | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      roleDuties: duties,
      modelCatalog: catalog,
      subagents: {
        async startActivation(spec) {
          seen = { hasChildId: 'childId' in spec, binding: existsSync(bindingFile(dir, 'child-legacy')) }
          return { childId: 'child-legacy' }
        },
      },
    })

    const result = await tool.execute(ARGS(taskId), EXEC) as { childId: string }

    expect(seen).toEqual({ hasChildId: false, binding: false })
    expect(result.childId).toBe('child-legacy')
    expect(existsSync(bindingFile(dir, 'child-legacy'))).toBe(true)
  })

})

describe('职责服务：预热值不被空结果冲掉', () => {
  /** 分工记录读取被闸住：模拟「后台解析已开始 → 派发预热 → 解析返回空」。 */
  function gatedRecords(rows: unknown[]): { store: RecordStore; open: () => void; opened: Promise<void> } {
    let open!: () => void
    const gate = new Promise<void>((resolve) => { open = resolve })
    let entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const store = {
      async list() {
        entered()
        await gate
        return rows
      },
    } as unknown as RecordStore
    return { store, open, opened: started }
  }

  const duty = { roleName: '执行者', description: '接受分工后独立完成具体工作。' }

  it('有效期内的预热值不被空结果覆盖；非空结果照常覆盖；过期后空结果可以覆盖', async () => {
    const dir = await tempDir('router-duty-')
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '接受分工后独立完成具体工作。' })
    await roles.save({ name: '测试工程师', description: '设计用例并执行。' })

    // 1) 有效期内：解析出「没有职责」时保留预热值。
    const empty = gatedRecords([])
    const duties = createRoleDutyService({ dataDir: dir, records: empty.store, roles })
    await duties.bind({ sessionId: 'c1', rootSessionId: 'root-1', taskId: 't1' })
    expect(duties.get('c1')).toBeUndefined()
    const pending = duties.refresh('c1')
    await empty.opened
    duties.prime('c1', duty)
    empty.open()
    expect(await pending).toBeUndefined()
    expect(duties.get('c1')).toEqual(duty)

    // 2) 非空结果照常覆盖预热值。
    const filled = gatedRecords([{ sessions: [{ sessionId: 'c1', label: '测试工程师' }] }])
    const other = createRoleDutyService({ dataDir: dir, records: filled.store, roles })
    other.prime('c1', duty)
    const pending2 = other.refresh('c1')
    await filled.opened
    filled.open()
    expect((await pending2)?.roleName).toBe('测试工程师')
    expect(other.get('c1')).toEqual({ roleName: '测试工程师', description: '设计用例并执行。' })

    // 3) 过了有效期：空结果可以覆盖（角色被删后不该永远渲染旧职责）。
    const stale = gatedRecords([])
    const shortLived = createRoleDutyService({ dataDir: dir, records: stale.store, roles, ttlMs: 0 })
    shortLived.prime('c1', duty)
    const pending3 = shortLived.refresh('c1')
    await stale.opened
    stale.open()
    expect(await pending3).toBeUndefined()
    expect(shortLived.get('c1')).toBeUndefined()
  })

  it('慢启动：首轮迟到但仍在有效期内，预热值不被「记录未落定」的空结果冲掉', async () => {
    const dir = await tempDir('router-duty-')
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '接受分工后独立完成具体工作。' })
    const now = vi.spyOn(Date, 'now')
    let clock = 1_700_000_000_000
    now.mockImplementation(() => clock)
    try {
      const empty = gatedRecords([])
      const duties = createRoleDutyService({ dataDir: dir, records: empty.store, roles })
      // 派发时刻：预热 + 绑定。
      await duties.bind({ sessionId: 'c1', rootSessionId: 'root-1', taskId: 't1' })
      duties.prime('c1', duty)
      // 子会话首轮迟到 29 秒（默认有效期 30 秒）才发起后台解析，而分工记录还没落盘。
      clock += 29_000
      const pending = duties.refresh('c1')
      await empty.opened
      empty.open()
      expect(await pending).toBeUndefined()
      expect(duties.get('c1')).toEqual(duty)
    } finally {
      now.mockRestore()
    }
  })

  it('慢启动：首轮迟到超过有效期，后台解析从分工记录补回职责', async () => {
    const dir = await tempDir('router-duty-')
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '接受分工后独立完成具体工作。' })
    const now = vi.spyOn(Date, 'now')
    let clock = 1_700_000_000_000
    now.mockImplementation(() => clock)
    try {
      const duties = createRoleDutyService({ dataDir: dir, records, roles })
      const saved = await records.create('root-1', { kind: 'task', title: '任务', body: '目标' })
      await duties.bind({ sessionId: 'c1', rootSessionId: 'root-1', taskId: saved.record.taskId })
      duties.prime('c1', duty)
      // 派发已落定：分工记录写好了。
      await records.create('root-1', {
        kind: 'assignment',
        taskId: saved.record.taskId,
        title: '分工',
        body: '正文',
        sessions: [{ sessionId: 'c1', label: '执行者' }],
      })
      // 首轮迟到 31 秒：预热值已过有效期，只能靠后台解析从分工记录补回。
      clock += 31_000
      expect(await duties.refresh('c1')).toEqual(duty)
      expect(duties.get('c1')).toEqual(duty)
    } finally {
      now.mockRestore()
    }
  })

  it('角色模板被删是确定失败：预热值照常清掉（不留旧职责）', async () => {
    const dir = await tempDir('router-duty-')
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '接受分工后独立完成具体工作。' })
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    const saved = await records.create('root-1', { kind: 'task', title: '任务', body: '目标' })
    await records.create('root-1', {
      kind: 'assignment',
      taskId: saved.record.taskId,
      title: '分工',
      body: '正文',
      sessions: [{ sessionId: 'c1', label: '执行者' }],
    })
    await duties.bind({ sessionId: 'c1', rootSessionId: 'root-1', taskId: saved.record.taskId })
    duties.prime('c1', duty)
    expect(await duties.refresh('c1')).toEqual(duty)

    const roleId = (await roles.read('执行者')).id
    await rm(join(dir, 'collaboration', 'roles', `${roleId}.md`), { force: true })
    expect(await duties.refresh('c1')).toBeUndefined()
    expect(duties.get('c1')).toBeUndefined()
    // 绑定还在：它仍然是子会话（只是没有职责段）。
    expect(duties.kind('c1')).toBe('child')
  })

  it('unbind：还原写入前的绑定、删掉本进程新建的绑定；不是本进程写的或被改过的不动', async () => {
    const dir = await tempDir('router-duty-')
    const records = createRecordStore(dir)
    const roles = createRoleStore(dir)
    const duties = createRoleDutyService({ dataDir: dir, records, roles })
    const file = bindingFile(dir, 'c1')
    await rm(file, { force: true })

    // 本进程新建 → 撤销即删除。
    await duties.bind({ sessionId: 'c1', rootSessionId: 'root-1', taskId: 't1' })
    duties.prime('c1', duty)
    expect(duties.kind('c1')).toBe('child')
    await duties.unbind('c1')
    expect(existsSync(file)).toBe(false)
    expect(duties.get('c1')).toBeUndefined()
    expect(duties.kind('c1')).toBe('root')

    // 覆盖了别人的绑定 → 撤销即原样还原（不是删）。
    const original = '{"sessionId":"c1","rootSessionId":"old-root","taskId":"old-task"}'
    await writeFile(file, original, 'utf8')
    await duties.bind({ sessionId: 'c1', rootSessionId: 'root-1', taskId: 't1' })
    await duties.bind({ sessionId: 'c1', rootSessionId: 'root-1', taskId: 't1' })
    expect(await readFile(file, 'utf8')).not.toBe(original)
    await duties.unbind('c1')
    expect(await readFile(file, 'utf8')).toBe(original)
    expect(duties.kind('c1')).toBe('child')

    // 不是本进程写的 → 一个字节都不动。
    const foreign = '{"sessionId":"c2","rootSessionId":"root-9","taskId":"t9"}'
    await writeFile(bindingFile(dir, 'c2'), foreign, 'utf8')
    await duties.unbind('c2')
    expect(await readFile(bindingFile(dir, 'c2'), 'utf8')).toBe(foreign)

    // 本进程写的、之后被别人改过 → 不覆盖别人的现状。
    await duties.bind({ sessionId: 'c3', rootSessionId: 'root-1', taskId: 't1' })
    const changed = '{"sessionId":"c3","rootSessionId":"root-2","taskId":"t2"}'
    await writeFile(bindingFile(dir, 'c3'), changed, 'utf8')
    await duties.unbind('c3')
    expect(await readFile(bindingFile(dir, 'c3'), 'utf8')).toBe(changed)
  })
})
