/**
 * B1 双轨装配：子会话首轮同时拿到「系统层职责」与「初始指令末尾的职责」；continue 消息附职责要点行。
 *
 * 断言：
 *  - 预分配命中：startActivation 被调用那一刻（子会话首轮组装系统提示词的时点），系统层（真职责服务 +
 *    真上下文构建器）有「你的角色与职责」段，初始指令末尾有同一份职责正文，且在 briefing 之后；
 *  - 两轨措辞一致、同一份角色模板正文（不是两份各写各的文本）；
 *  - 退回旧时序（没有发号器）：那一刻系统层还拿不到职责，初始指令仍带职责——冗余的兜底；
 *  - continue：消息末尾附一行职责要点（职责正文第一段压一行），追加要求原文不变；
 *    角色模板被删时照常投递、不附行。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { buildDispatchTool, composeContinueMessage, roleDutyGist, type SubagentsFace } from '../../src/collaboration/dispatch.ts'
import { createChildIdReserver } from '../../src/collaboration/child-id.ts'
import { buildCollaborationContext } from '../../src/collaboration/context.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import { createRoleStore } from '../../src/collaboration/roles.ts'
import { createRoleDutyService } from '../../src/collaboration/role-duty.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

/** 角色模板正文：首行摘要 + 空行 + 详细正文（v3 两层结构），用来验证「第一段压一行」。 */
const DUTY = '接受分工后独立完成具体工作。\n\n## 职责\n- 按已确认的目标完成最小完整改动。\n- 留下可定位的完成证据。'

const catalog = (): ReturnType<NonNullable<Parameters<typeof buildDispatchTool>[0]['modelCatalog']>> => ({
  async modelCatalog() {
    return { groups: [{ id: 'p1', models: [{ id: 'm1' }] }], routableProviders: ['p1'], failures: [] }
  },
})

const EXEC = { agent: { id: 'parent-1', session: 'parent-1' } }
const ARGS = (taskId: string): Record<string, unknown> => ({
  rootSessionId: 'root-1',
  role: '执行者',
  task: '改造登录模块',
  mode: 'spawn',
  taskId,
})

interface Seen {
  childId: string
  promptText: string
  systemText: string
}

/** 假宿主：startActivation 被调用那一刻同时抓「初始指令」与「系统层上下文」。 */
function dualTrackHost(dir: string, duties: ReturnType<typeof createRoleDutyService>): { face: SubagentsFace; seen: () => Seen | undefined } {
  let seen: Seen | undefined
  const face: SubagentsFace = {
    async startActivation(spec) {
      const id = spec.childId ?? 'host-made-id'
      const promptText = ((spec.prompt ?? spec.request?.prompt ?? [])[0] as { text: string }).text
      const systemText = buildCollaborationContext({
        sessionId: id,
        dataDir: dir,
        duty: duties.get(id),
        sessionKind: duties.kind(id),
        rootSessionId: duties.rootSessionId(id),
      })
      seen = { childId: id, promptText, systemText }
      return { childId: id }
    },
  }
  return { face, seen: () => seen }
}

async function setup(): Promise<{
  dir: string
  records: ReturnType<typeof createRecordStore>
  roles: ReturnType<typeof createRoleStore>
  duties: ReturnType<typeof createRoleDutyService>
  taskId: string
}> {
  const dir = await tempDir('router-dual-')
  const records = createRecordStore(dir)
  const roles = createRoleStore(dir)
  await roles.save({ name: '执行者', description: DUTY })
  const duties = createRoleDutyService({ dataDir: dir, records, roles })
  const saved = await records.create('root-1', { kind: 'task', title: '任务', body: '目标' })
  return { dir, records, roles, duties, taskId: saved.record.taskId }
}

describe('B1 双轨：子会话首轮的系统层职责与初始指令职责', () => {
  it('预分配命中：系统层与初始指令末尾都有同一份职责（职责在 briefing 之后，两轨措辞一致）', async () => {
    const { dir, records, roles, duties, taskId } = await setup()
    const host = dualTrackHost(dir, duties)
    const tool = buildDispatchTool({
      records,
      roles,
      roleDuties: duties,
      childIds: createChildIdReserver({ dataDir: dir }),
      modelCatalog: catalog,
      subagents: host.face,
    })
    await tool.execute(ARGS(taskId), EXEC)

    const seen = host.seen()!
    const segment = `## 你的角色与职责\n你的角色：执行者。\n下面是你的职责说明（你的角色设定，按它行事）：\n${DUTY}`
    // 系统层：职责段在（子会话首轮就能拿到）。
    expect(seen.systemText).toContain(`${segment}\n`)
    // 初始指令：同一段在末尾，且在 briefing（任务说明）之后。
    expect(seen.promptText.endsWith(segment)).toBe(true)
    expect(seen.promptText.indexOf(DUTY)).toBeGreaterThan(seen.promptText.indexOf('改造登录模块'))
  })

  it('退回旧时序（没有发号器）：那一刻系统层还拿不到职责，初始指令仍带职责', async () => {
    const { dir, records, roles, duties, taskId } = await setup()
    const host = dualTrackHost(dir, duties)
    const tool = buildDispatchTool({ records, roles, roleDuties: duties, modelCatalog: catalog, subagents: host.face })
    await tool.execute(ARGS(taskId), EXEC)

    const seen = host.seen()!
    expect(seen.systemText).not.toContain('## 你的角色与职责')
    expect(seen.promptText).toContain(DUTY)
  })
})

describe('B1 双轨：continue 消息末尾的职责要点行', () => {
  /** spawn 一个子会话（走真发号器与假宿主），返回它的 childId 与已投递的 continue 文本。 */
  async function spawnThenContinue(
    roles: ReturnType<typeof createRoleStore>,
    records: ReturnType<typeof createRecordStore>,
    dir: string,
    taskId: string,
    beforeContinue: () => Promise<void> = async () => {},
  ): Promise<{ childId: string; sent: string[] }> {
    const sent: string[] = []
    const tool = buildDispatchTool({
      records,
      roles,
      childIds: createChildIdReserver({ dataDir: dir }),
      modelCatalog: catalog,
      subagents: {
        async startActivation(spec) {
          return { childId: spec.childId ?? 'host-made-id' }
        },
        async sendMessage(_sender, _targetId, content) {
          sent.push(...content.map((part) => part.text))
          return 'receipt-1'
        },
      },
    })
    const spawned = (await tool.execute(ARGS(taskId), EXEC)) as { childId: string }
    await beforeContinue()
    await tool.execute(
      { rootSessionId: 'root-1', role: '执行者', task: '补充边界用例', mode: 'continue', expectedChildId: spawned.childId },
      EXEC,
    )
    return { childId: spawned.childId, sent }
  }

  it('角色名从分工记录反查：消息末尾附一行职责要点（第一段压一行），追加要求原文不变', async () => {
    const { dir, records, roles, taskId } = await setup()
    const { sent } = await spawnThenContinue(roles, records, dir, taskId)
    expect(sent).toHaveLength(1)
    const text = sent[0]!
    const line = `[上下文] 任务：任务（${taskId}）；你的职责：执行者——接受分工后独立完成具体工作。`
    // 追加要求原文不变；职责要点是末尾的一行。
    expect(text).toContain('补充边界用例')
    expect(text.endsWith(line)).toBe(true)
    expect(line).not.toContain('\n')
    // 只带第一段，不带后面的详细正文。
    expect(text).not.toContain('## 职责')
  })

  it('角色模板被删：照常投递、不附职责要点行（追加要求不被这一行挡住）', async () => {
    const { dir, records, roles, taskId } = await setup()
    // 子会话派出去之后角色模板被删：追加要求仍要送达，只是不附职责要点行。
    const { sent } = await spawnThenContinue(roles, records, dir, taskId, async () => {
      expect(await roles.remove('执行者')).toBe(true)
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('补充边界用例')
    expect(sent[0]).not.toContain('[上下文]')
  })
})

describe('B1 双轨：职责要点与 continue 消息（纯函数）', () => {
  it('要点 = 职责正文第一段压成一行；超长截断加省略号；空白正文没有要点', () => {
    expect(roleDutyGist('第一段。\n\n第二段。')).toBe('第一段。')
    expect(roleDutyGist('  多行\n  也压成一行  ')).toBe('多行 也压成一行')
    const long = roleDutyGist('甲'.repeat(200))
    expect(long).toBe(`${'甲'.repeat(160)}…`)
    expect(roleDutyGist('   ')).toBe('')
  })

  it('不给 duty：消息与 B1 之前逐字节相同；给 duty：末尾多一行，标题与角色名也压成单行', () => {
    const input = { task: '补充边界用例', taskId: 'task-1', taskTitle: '任务\n标题', duty: { roleName: '执行者', description: '第一段。\n\n第二段。' } }
    expect(composeContinueMessage({ task: input.task, taskId: input.taskId, taskTitle: input.taskTitle })).toBe(
      ['同一任务追加要求（已同步进该任务描述），优先续用你已有的上下文；需要补人由 Router 决定。', '任务 taskId：task-1', '补充边界用例'].join('\n\n'),
    )
    const text = composeContinueMessage(input)
    expect(text.endsWith('[上下文] 任务：任务 标题（task-1）；你的职责：执行者——第一段。')).toBe(true)
    expect(text.split('\n').at(-1)).toBe('[上下文] 任务：任务 标题（task-1）；你的职责：执行者——第一段。')
  })
})
