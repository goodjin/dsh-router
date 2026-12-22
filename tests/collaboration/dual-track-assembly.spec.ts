/**
 * 派发时职责进入会话级规则快照（方案 B：职责只进子会话的系统提示词，初始指令不再附职责尾巴）；
 * continue 消息仍附一行职责要点。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { buildDispatchTool, composeContinueMessage, roleDutyGist, type SubagentsFace } from '../../src/collaboration/dispatch.ts'
import { createChildIdReserver } from '../../src/collaboration/child-id.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import { createRoleCatalogCache, createRoleStore } from '../../src/collaboration/roles.ts'
import { createRoleDutyService } from '../../src/collaboration/role-duty.ts'
import { createSessionRulesService } from '../../src/collaboration/session-rules.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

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
  rulesText: string
}

/** 假宿主：startActivation 被调用那一刻同时抓「初始指令」与「该会话的固定规则文本」。 */
function dualTrackHost(
  rules: ReturnType<typeof createSessionRulesService>,
): { face: SubagentsFace; seen: () => Seen | undefined } {
  let seen: Seen | undefined
  const face: SubagentsFace = {
    async startActivation(spec) {
      const id = spec.childId ?? 'host-made-id'
      const promptText = ((spec.prompt ?? spec.request?.prompt ?? [])[0] as { text: string }).text
      const rulesText = rules.textFor(id)
      seen = { childId: id, promptText, rulesText }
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
  rules: ReturnType<typeof createSessionRulesService>
  taskId: string
}> {
  const dir = await tempDir('router-dual-')
  const records = createRecordStore(dir)
  const roles = createRoleStore(dir)
  await roles.save({ name: '执行者', description: DUTY })
  const duties = createRoleDutyService({ dataDir: dir, records, roles })
  const rules = createSessionRulesService({
    dataDir: dir,
    handbook: () => '## Router 手册\n手册正文。',
    roleCatalog: createRoleCatalogCache(dir),
    kindOf: (id) => duties.kind(id),
    childDutyOf: (id) => duties.get(id),
    bindingOf: (id) => duties.binding?.(id),
  })
  const saved = await records.create('root-1', { kind: 'task', title: '任务', body: '目标' })
  return { dir, records, roles, duties, rules, taskId: saved.record.taskId }
}

describe('派发时职责只进子会话规则快照（系统提示词）', () => {
  it('预分配命中：startActivation 调用那一刻规则文件已在盘上，快照含职责全文；初始指令不含职责正文', async () => {
    const { dir, records, roles, duties, rules, taskId } = await setup()
    const host = dualTrackHost(rules)
    const tool = buildDispatchTool({
      records,
      roles,
      roleDuties: duties,
      sessionRules: rules,
      childIds: createChildIdReserver({ dataDir: dir }),
      modelCatalog: catalog,
      subagents: host.face,
    })
    await tool.execute(ARGS(taskId), EXEC)

    const seen = host.seen()!
    expect(seen.rulesText).toContain('## 你的角色与职责')
    expect(seen.rulesText).toContain('你的角色：执行者。')
    expect(seen.rulesText).toContain(DUTY)
    expect(seen.rulesText).toContain('## 子会话工作协议')
    expect(seen.rulesText).not.toContain('## Router 手册')
    // 初始指令不再附职责尾巴（职责只在系统提示词快照里）。
    expect(seen.promptText).toContain('改造登录模块')
    expect(seen.promptText).not.toContain(DUTY)
    expect(seen.promptText).not.toContain('## 你的角色与职责')
    await rules.flush()
  })
})

describe('continue 消息末尾的职责要点行', () => {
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
    expect(text).toContain('补充边界用例')
    expect(text.endsWith(line)).toBe(true)
    expect(line).not.toContain('\n')
    expect(text).not.toContain('## 职责')
  })

  it('角色模板被删：照常投递、不附职责要点行', async () => {
    const { dir, records, roles, taskId } = await setup()
    const { sent } = await spawnThenContinue(roles, records, dir, taskId, async () => {
      expect(await roles.remove('执行者')).toBe(true)
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('补充边界用例')
    expect(sent[0]).not.toContain('[上下文]')
  })
})

describe('职责要点与 continue 消息（纯函数）', () => {
  it('要点 = 职责正文第一段压成一行；超长截断加省略号；空白正文没有要点', () => {
    expect(roleDutyGist('第一段。\n\n第二段。')).toBe('第一段。')
    expect(roleDutyGist('  多行\n  也压成一行  ')).toBe('多行 也压成一行')
    const long = roleDutyGist('甲'.repeat(200))
    expect(long).toBe(`${'甲'.repeat(160)}…`)
    expect(roleDutyGist('   ')).toBe('')
  })

  it('不给 duty 与给 duty 的消息形状', () => {
    const input = { task: '补充边界用例', taskId: 'task-1', taskTitle: '任务\n标题', duty: { roleName: '执行者', description: '第一段。\n\n第二段。' } }
    expect(composeContinueMessage({ task: input.task, taskId: input.taskId, taskTitle: input.taskTitle })).toBe(
      ['同一任务追加要求（已同步进该任务描述），优先续用你已有的上下文；需要补人由 Router 决定。', '任务 taskId：task-1', '补充边界用例'].join('\n\n'),
    )
    const text = composeContinueMessage(input)
    expect(text.endsWith('[上下文] 任务：任务 标题（task-1）；你的职责：执行者——第一段。')).toBe(true)
  })
})
