/**
 * 无关新任务分流工具 router_open_session 测试（设计修订版 §6 清单）。
 *
 * brief 命名断言：
 *  - open_session_param_errors：参数为空/超长 → INVALID_INPUT，任何副作用都不发生。
 *  - open_session_gate_errors：子会话调用 NOT_ROOT、读不出 KIND_UNKNOWN、无调用方 NO_AGENT、
 *    提问/会话服务缺失、两处位置都读不到 NO_CWD、提问服务抛错 ASK_FAILED——都在弹窗前。
 *  - open_session_declined：选「先不做」/自定义/跳过 → 不建会话，返回 choice。
 *  - open_session_opens：选「新开会话」→ 建会话（位置按工作区/cwd）、投来源说明+原文、
 *    写分流留痕（report、标题、四行正文、sessions 标签、workLabel、挂靠三级）、jumped:false。
 *  - open_session_after_create：投消息失败 → promptAccepted:false + 留痕含「原话未送达」；
 *    改名失败 → titled:false 照建；留痕失败 → recorded:false + recordError；无任务 → recorded:false。
 *  - open_session_signal：弹窗前后 signal 中止的处理。
 *  - open_session_location：位置判定的三种分支（纯函数）。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

import { buildOpenSessionTool, classifyChoice, formatOpeningMessage, formatQuestionDetail, resolveLocation } from '../../src/collaboration/open-session.ts'
import type { ToolDefinition } from '../../src/collaboration/tools.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import type { RecordStore, WorkLabel } from '../../src/collaboration/types.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'open-session-'))
  roots.push(dir)
  return dir
}

const ROOT = 's-root'
const CALLER = 's-caller'

/* ───────────────────────── 假对象 ───────────────────────── */

interface FakeUserQuestions {
  ask: ReturnType<typeof vi.fn>
  /** 快捷设定：下一次 ask 的返回/抛出。 */
  respond?: (question: { id: string; question: string; detail?: string }) => unknown
}
function fakeUserQuestions(overrides?: { error?: Error; respond?: (question: { id: string }) => unknown }): FakeUserQuestions {
  const ask = vi.fn(async (request: { questions: Array<{ id: string; question: string; detail?: string }> }) => {
    if (overrides?.error !== undefined) throw overrides.error
    const question = request.questions[0]!
    const answer = overrides?.respond?.(question)
    return { answers: [{ id: question.id, ...(answer as Record<string, unknown>) }] }
  })
  return { ask }
}

function fakeSessionController() {
  return {
    create: vi.fn(async (request: { agentPreset?: string; workspaceId?: string; cwd?: string }) => {
      void request
      return { sessionId: 's-new' }
    }),
    rename: vi.fn(async (request: { sessionId: string; title: string }) => ({ title: request.title, seq: 1 })),
    prompt: vi.fn(async (_request: unknown) => ({ accepted: true as const })),
  }
}

function fakeWorkspaceRegistry(workspaces: Array<{ id: string; sessionIds: string[]; path?: string }>, cwd?: (sessionId: string) => string | undefined) {
  return {
    list: () => workspaces.map((ws) => ({ id: ws.id, sessionIds: Object.freeze([...ws.sessionIds]), path: ws.path ?? `/ws/${ws.id}` })),
    ...(cwd === undefined ? {} : { getSessionCwd: cwd }),
  }
}

/** 建一个真 RecordStore（临时目录），并预置任务记录。 */
async function makeRecords(taskIds: string[], workLabel: WorkLabel = '进行中'): Promise<{ store: RecordStore; taskIds: Record<string, string> }> {
  const dir = await makeDir()
  let nowMs = 1_700_000_000_000
  const store = createRecordStore(dir, { now: () => nowMs })
  const map: Record<string, string> = {}
  for (const id of taskIds) {
    const saved = await store.create(ROOT, {
      kind: 'task',
      title: id,
      body: '',
      workLabel,
    })
    map[id] = saved.record.id
    nowMs += 1000
  }
  return { store, taskIds: map }
}

/** 单任务便捷封装。 */
async function makeOneRecordStore(): Promise<{ store: RecordStore; taskIds: Record<string, string> }> {
  return makeRecords(['t1'])
}

/** 异步建工具（内部要建真 RecordStore）。 */
async function buildTool(overrides: {
  userQuestions?: ReturnType<typeof fakeUserQuestions>
  sessionController?: ReturnType<typeof fakeSessionController>
  workspaceRegistry?: ReturnType<typeof fakeWorkspaceRegistry>
  records?: RecordStore
  kindOf?: (sessionId: string) => 'child' | 'root' | 'unknown'
}): Promise<ToolDefinition> {
  return buildOpenSessionTool({
    userQuestions: overrides.userQuestions,
    sessionController: overrides.sessionController,
    workspaceRegistry: overrides.workspaceRegistry,
    records: overrides.records ?? (await makeOneRecordStore()).store,
    ...(overrides.kindOf === undefined ? {} : { kindOf: overrides.kindOf }),
  })
}

/** 执行工具，捕获抛错成对象。 */
async function runTool(tool: ToolDefinition, args: unknown, exec: unknown): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; error: { code: string; message: string } }> {
  try {
    return { ok: true, value: (await tool.execute(args, exec)) as Record<string, unknown> }
  } catch (error) {
    return { ok: false, error: { code: (error as { code?: string }).code ?? 'UNKNOWN', message: error instanceof Error ? error.message : String(error) } }
  }
}

const BASE_ARGS = { title: '新任务', utterance: '用户原话内容', reason: '与当前任务无关', rootSessionId: ROOT }
const BASE_EXEC = { agent: { id: CALLER }, signal: undefined }

const OPEN_ANSWER = { selected: ['新开会话'] } as const

/* ───────────────────────── 纯函数 ───────────────────────── */

describe('formatOpeningMessage — 来源说明 + 原话原文', () => {
  it('来源说明在前，原话逐字在后（含首尾空白）', () => {
    const text = formatOpeningMessage({ sourceSessionId: 'src-1', utterance: '  \n第一行\n第二行 ' })
    expect(text).toBe('这是从另一个 Router 会话转来的需求（来源会话：src-1）。\n\n下面空行之后是用户的原话，请把它当作新任务处理：\n\n  \n第一行\n第二行 ')
  })
})

describe('formatQuestionDetail — 原话前 200 字 + 理由', () => {
  it('原话超过 200 字截断加省略号，理由另起一行', () => {
    const long = '字'.repeat(300)
    const detail = formatQuestionDetail({ utterance: long, reason: '无关' })
    expect(detail).toBe(`用户原话：${'字'.repeat(200)}…\n判断理由：无关`)
  })
  it('没有理由时不带第二行', () => {
    expect(formatQuestionDetail({ utterance: '短句' })).toBe('用户原话：短句')
  })
})

describe('classifyChoice — 回答归类', () => {
  it('选中「新开会话」→ opened', () => {
    expect(classifyChoice({ selected: ['新开会话'] })).toBe('opened')
  })
  it('有自定义文字 → custom（即使也勾了选项）', () => {
    expect(classifyChoice({ selected: ['先不做'], custom: '先放一放' })).toBe('custom')
  })
  it('只选「先不做」→ declined', () => {
    expect(classifyChoice({ selected: ['先不做'] })).toBe('declined')
  })
  it('selected 为空且没有自定义文字 → declined（空回答归入未开）', () => {
    expect(classifyChoice({ selected: [] })).toBe('declined')
  })
  it('没有回答 → declined', () => {
    expect(classifyChoice(undefined)).toBe('declined')
  })
})

describe('resolveLocation — 位置判定（工作区 > cwd > 都没有）', () => {
  it('恰好一个工作区成员 → workspaceId', () => {
    const reg = fakeWorkspaceRegistry([{ id: 'w1', sessionIds: [CALLER] }, { id: 'w2', sessionIds: ['other'] }])
    expect(resolveLocation(BASE_EXEC as never, reg)).toEqual({ workspaceId: 'w1' })
  })
  it('不在任何工作区 → cwd（getSessionCwd）', () => {
    const reg = fakeWorkspaceRegistry([], (id) => (id === CALLER ? '/repo' : undefined))
    expect(resolveLocation(BASE_EXEC as never, reg)).toEqual({ cwd: '/repo' })
  })
  it('两处都读不到 → 空对象（调用方返回 NO_CWD）', () => {
    expect(resolveLocation(BASE_EXEC as never, undefined)).toEqual({})
    expect(resolveLocation(BASE_EXEC as never, fakeWorkspaceRegistry([]))).toEqual({})
  })
  it('命中多个工作区（不该发生）→ cwd', () => {
    const reg = fakeWorkspaceRegistry([{ id: 'w1', sessionIds: [CALLER] }, { id: 'w2', sessionIds: [CALLER, 'x'] }], () => '/repo')
    expect(resolveLocation(BASE_EXEC as never, reg)).toEqual({ cwd: '/repo' })
  })
})

/* ───────────────────────── 参数校验 ───────────────────────── */

describe('open_session_param_errors — 参数为空/超长 → INVALID_INPUT，无副作用', () => {
  it('非对象 / 缺字段 / 空白 utterance → INVALID_INPUT', async () => {
    const uq = fakeUserQuestions()
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: uq, sessionController: sc, kindOf: () => 'root' })
    await expect(runTool(tool, 'not an object', BASE_EXEC)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    await expect(runTool(tool, { ...BASE_ARGS, title: '   ' }, BASE_EXEC)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    await expect(runTool(tool, { ...BASE_ARGS, utterance: '   ' }, BASE_EXEC)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    await expect(runTool(tool, { ...BASE_ARGS, reason: '' }, BASE_EXEC)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(uq.ask).not.toHaveBeenCalled()
    expect(sc.create).not.toHaveBeenCalled()
  })

  it('超长 title/utterance/reason 被截断而非拒绝', async () => {
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }), sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'), kindOf: () => 'root' })
    const result = await runTool(tool, { ...BASE_ARGS, title: '标'.repeat(200), utterance: '话'.repeat(30_000), reason: '理'.repeat(2_000) }, BASE_EXEC)
    expect(result).toMatchObject({ ok: true })
    const createArg = sc.create.mock.calls[0]![0]
    expect(createArg.agentPreset).toBe('dsh-router')
  })
})

/* ───────────────────────── 门禁（弹窗前错误） ───────────────────────── */

describe('open_session_gate_errors — 弹窗前的拒绝都不建会话', () => {
  it('子会话调用 → NOT_ROOT，弹窗与建会话都没发生', async () => {
    const uq = fakeUserQuestions()
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: uq, sessionController: sc, kindOf: () => 'child' })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: false, error: { code: 'NOT_ROOT' } })
    expect(uq.ask).not.toHaveBeenCalled()
    expect(sc.create).not.toHaveBeenCalled()
  })

  it('读不出身份 → KIND_UNKNOWN', async () => {
    const tool = await buildTool({ userQuestions: fakeUserQuestions(), sessionController: fakeSessionController(), kindOf: () => 'unknown' })
    await expect(runTool(tool, BASE_ARGS, BASE_EXEC)).resolves.toMatchObject({ ok: false, error: { code: 'KIND_UNKNOWN' } })
  })

  it('拿不到调用方 → NO_AGENT', async () => {
    const tool = await buildTool({ userQuestions: fakeUserQuestions(), sessionController: fakeSessionController(), kindOf: () => 'root' })
    await expect(runTool(tool, BASE_ARGS, { agent: {} })).resolves.toMatchObject({ ok: false, error: { code: 'NO_AGENT' } })
  })

  it('提问服务缺失 → NO_QUESTIONS；会话服务缺失 → NO_CONTROLLER', async () => {
    const onlyQuestions = await buildTool({ userQuestions: fakeUserQuestions(), sessionController: undefined, kindOf: () => 'root' })
    await expect(runTool(onlyQuestions, BASE_ARGS, BASE_EXEC)).resolves.toMatchObject({ ok: false, error: { code: 'NO_CONTROLLER' } })
    const onlyController = await buildTool({ userQuestions: undefined, sessionController: fakeSessionController(), kindOf: () => 'root' })
    await expect(runTool(onlyController, BASE_ARGS, BASE_EXEC)).resolves.toMatchObject({ ok: false, error: { code: 'NO_QUESTIONS' } })
  })

  it('工作区和目录都读不到 → NO_CWD（不弹窗不建会话）', async () => {
    const uq = fakeUserQuestions()
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: uq, sessionController: sc, workspaceRegistry: undefined, kindOf: () => 'root' })
    await expect(runTool(tool, BASE_ARGS, BASE_EXEC)).resolves.toMatchObject({ ok: false, error: { code: 'NO_CWD' } })
    expect(uq.ask).not.toHaveBeenCalled()
    expect(sc.create).not.toHaveBeenCalled()
  })

  it('提问服务抛了别的错 → ASK_FAILED，没有会话', async () => {
    const uq = fakeUserQuestions({ error: new Error('ASK_ABORTED') })
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: uq, sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'), kindOf: () => 'root' })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: false, error: { code: 'ASK_FAILED' } })
    expect(sc.create).not.toHaveBeenCalled()
  })
})

/* ───────────────────────── 未开的回答 ───────────────────────── */

describe('open_session_declined — 不建会话，返回 choice', () => {
  it('选「先不做」→ declined', async () => {
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ respond: () => ({ selected: ['先不做'] }) }), sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'), kindOf: () => 'root' })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toEqual({ ok: true, value: { opened: false, choice: 'declined' } })
    expect(sc.create).not.toHaveBeenCalled()
  })

  it('自定义回复 → custom 并带回原文', async () => {
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ respond: () => ({ selected: [], custom: '先放一放' }) }), sessionController: fakeSessionController(), workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'), kindOf: () => 'root' })
    await expect(runTool(tool, BASE_ARGS, BASE_EXEC)).resolves.toEqual({ ok: true, value: { opened: false, choice: 'custom', custom: '先放一放' } })
  })

  it('selected 为空且没有自定义文字 → declined（空回答归入未开）', async () => {
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ respond: () => ({ selected: [] }) }), sessionController: fakeSessionController(), workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'), kindOf: () => 'root' })
    await expect(runTool(tool, BASE_ARGS, BASE_EXEC)).resolves.toEqual({ ok: true, value: { opened: false, choice: 'declined' } })
  })

  it('signal 在 ask 期间中止 → dismissed（点 X 关掉同路径）', async () => {
    const ac = new AbortController()
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ error: new Error('aborted') }), sessionController: fakeSessionController(), workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'), kindOf: () => 'root' })
    // ask 抛错 + signal 已中止 → dismissed。
    ac.abort()
    await expect(runTool(tool, BASE_ARGS, { agent: { id: CALLER }, signal: ac.signal })).resolves.toEqual({ ok: true, value: { opened: false, choice: 'dismissed' } })
  })

  it('提问服务抛了别的错（signal 未中止）→ ASK_FAILED', async () => {
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ error: new Error('host exploded') }), sessionController: fakeSessionController(), workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'), kindOf: () => 'root' })
    await expect(runTool(tool, BASE_ARGS, BASE_EXEC)).resolves.toMatchObject({ ok: false, error: { code: 'ASK_FAILED' } })
  })
})

/* ───────────────────────── 建会话主路径 ───────────────────────── */

describe('open_session_opens — 选「新开会话」的全链路', () => {
  it('当前会话在工作区里 → 只传 workspaceId，预设 dsh-router', async () => {
    const sc = fakeSessionController()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([{ id: 'w1', sessionIds: [CALLER] }]),
      kindOf: () => 'root',
    })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({
      ok: true,
      value: { opened: true, sessionId: 's-new', title: '新任务', titled: true, promptAccepted: true, jumped: false, recorded: true },
    })
    expect(typeof (result as { value: { recordId?: string } }).value.recordId).toBe('string')
    expect(sc.create).toHaveBeenCalledWith({ agentPreset: 'dsh-router', workspaceId: 'w1' })
  })

  it('不在工作区 → 只传 cwd', async () => {
    const sc = fakeSessionController()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([], (id) => (id === CALLER ? '/repo' : undefined)),
      kindOf: () => 'root',
    })
    await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(sc.create).toHaveBeenCalledWith({ agentPreset: 'dsh-router', cwd: '/repo' })
  })

  it('投出的消息 = 来源说明 + 原话原文（含首尾空白），requestId 唯一', async () => {
    const sc = fakeSessionController()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      kindOf: () => 'root',
    })
    const utterance = ' \n原话带空白 '
    await runTool(tool, { ...BASE_ARGS, utterance }, BASE_EXEC)
    const promptArg = sc.prompt.mock.calls[0]?.[0] as
      | { sessionId: string; mode: string; requestId: string; content: unknown[] }
      | undefined
    expect(promptArg).toBeDefined()
    expect(promptArg?.sessionId).toBe('s-new')
    expect(promptArg?.mode).toBe('queue')
    expect(typeof promptArg?.requestId).toBe('string')
    expect(promptArg?.requestId.length).toBeGreaterThan(0)
    expect(promptArg?.content).toEqual([{ type: 'text', text: formatOpeningMessage({ sourceSessionId: CALLER, utterance }) }])
  })

  it('两次调用 requestId 不同（宿主按会话去重，重复会被静默吞掉）', async () => {
    const sc = fakeSessionController()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      kindOf: () => 'root',
    })
    await runTool(tool, BASE_ARGS, BASE_EXEC)
    await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(sc.prompt).toHaveBeenCalledTimes(2)
    const first = (sc.prompt.mock.calls[0]?.[0] as { requestId: string } | undefined)?.requestId
    const second = (sc.prompt.mock.calls[1]?.[0] as { requestId: string } | undefined)?.requestId
    expect(first).toBeTruthy()
    expect(second).toBeTruthy()
    expect(second).not.toBe(first)
  })

  it('弹窗问题文案带标题，详情带原话前 200 字与理由', async () => {
    const uq = fakeUserQuestions({ respond: () => OPEN_ANSWER })
    const tool = await buildTool({ userQuestions: uq, sessionController: fakeSessionController(), workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'), kindOf: () => 'root' })
    await runTool(tool, BASE_ARGS, BASE_EXEC)
    const askArg = uq.ask.mock.calls[0]![0]
    const question = askArg.questions[0]!
    expect(question.id).toBe('open-new-session')
    expect(question.question).toBe('这个请求与当前任务无关：新任务。要新开一个会话来处理吗？')
    expect(question.detail).toBe('用户原话：用户原话内容\n判断理由：与当前任务无关')
    expect(question.options.map((o: { label: string }) => o.label)).toEqual(['新开会话', '先不做'])
    expect(question.multiSelect).toBe(false)
    expect(askArg.agent).toEqual({ id: CALLER })
  })

  it('分流留痕：report、标题「已分流到新会话」、sessions 标签「分流到的新会话」', async () => {
    const { store: records, taskIds } = await makeOneRecordStore()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: fakeSessionController(),
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      records,
      kindOf: () => 'root',
    })
    await runTool(tool, BASE_ARGS, BASE_EXEC)
    const list = await records.list(ROOT, { kind: 'report' })
    expect(list).toHaveLength(1)
    const record = list[0]!
    expect(record.title).toBe('已分流到新会话')
    expect(record.taskId).toBe(taskIds['t1']!)
    expect(record.workLabel).toBe('已报告')
    expect(record.sessions).toEqual([{ sessionId: 's-new', label: '分流到的新会话' }])
    expect(record.body).toBe('新会话：s-new\n用户原话：用户原话内容\n判断理由：与当前任务无关\n来源会话：' + CALLER)
  })

  it('显式传 taskId → 留痕记到那条任务下', async () => {
    const { store: records, taskIds } = await makeRecords(['t1', 't2'])
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: fakeSessionController(),
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      records,
      kindOf: () => 'root',
    })
    await runTool(tool, { ...BASE_ARGS, taskId: taskIds['t2']! }, BASE_EXEC)
    const list = await records.list(ROOT, { kind: 'report' })
    expect(list[0]!.taskId).toBe(taskIds['t2']!)
  })

  it('只有已报告的任务（无活跃任务）→ 留痕挂到 updatedAt 最新的那一条', async () => {
    // makeRecords 里 updatedAt 依次 +1s，done-2 的 updatedAt 最新。
    const { store: records, taskIds } = await makeRecords(['done-1', 'done-2'], '已报告')
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: fakeSessionController(),
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      records,
      kindOf: () => 'root',
    })
    await runTool(tool, BASE_ARGS, BASE_EXEC)
    const list = await records.list(ROOT, { kind: 'report' })
    expect(list[0]!.taskId).toBe(taskIds['done-2']!)
  })

  it('多个活跃任务 → 留痕挂 updatedAt 最新的那一条', async () => {
    // makeRecords 里 updatedAt 依次 +1s，a-2 的 updatedAt 最新（两条都是活跃任务）。
    const { store: records, taskIds } = await makeRecords(['a-1', 'a-2'])
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: fakeSessionController(),
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      records,
      kindOf: () => 'root',
    })
    await runTool(tool, BASE_ARGS, BASE_EXEC)
    const list = await records.list(ROOT, { kind: 'report' })
    expect(list[0]!.taskId).toBe(taskIds['a-2']!)
  })

  it('完全没有任务 → recorded:false，不凭空建任务', async () => {
    const { store: records } = await makeRecords([])
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: fakeSessionController(),
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      records,
      kindOf: () => 'root',
    })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: true, value: { opened: true, recorded: false } })
    expect((result as { value: { recordError?: string } }).value.recordError).toBeTruthy()
    expect(await records.list(ROOT, { kind: 'task' })).toHaveLength(0)
  })
})

/* ───────────────────────── 建会话之后 ───────────────────────── */

describe('open_session_after_create — 改名/投消息/留痕失败的降级', () => {
  it('投消息抛错 → opened:true + promptAccepted:false + 留痕标注「原话未送达」', async () => {
    const sc = fakeSessionController()
    sc.prompt = vi.fn(async () => { throw new Error('queue failed') })
    const { store: records, taskIds } = await makeOneRecordStore()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      records,
      kindOf: () => 'root',
    })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: true, value: { opened: true, sessionId: 's-new', promptAccepted: false, recorded: true } })
    const list = await records.list(ROOT, { kind: 'report' })
    expect(list[0]!.body).toContain('原话未送达')
  })

  it('改名失败 → titled:false，会话照建、消息照投', async () => {
    const sc = fakeSessionController()
    sc.rename = vi.fn(async () => { throw new Error('title service down') })
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      kindOf: () => 'root',
    })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: true, value: { opened: true, titled: false, promptAccepted: true } })
  })

  it('留痕写入失败 → recorded:false + recordError，会话与消息不受影响', async () => {
    const { store: records } = await makeOneRecordStore()
    const failing: RecordStore = {
      ...records,
      create: async () => { throw new Error('disk full') },
    }
    const sc = fakeSessionController()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      records: failing,
      kindOf: () => 'root',
    })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: true, value: { opened: true, promptAccepted: true, recorded: false } })
    expect((result as { value: { recordError?: string } }).value.recordError).toBe('disk full')
  })

  it('建会话抛错 → CREATE_FAILED', async () => {
    const sc = fakeSessionController()
    sc.create = vi.fn(async () => { throw new Error('controller boom') })
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      kindOf: () => 'root',
    })
    await expect(runTool(tool, BASE_ARGS, BASE_EXEC)).resolves.toMatchObject({ ok: false, error: { code: 'CREATE_FAILED' } })
  })

  it('建会话抛错 → 不投消息、不写留痕（不留半成品）', async () => {
    const sc = fakeSessionController()
    sc.create = vi.fn(async () => { throw new Error('controller boom') })
    const { store: records } = await makeOneRecordStore()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      records,
      kindOf: () => 'root',
    })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: false, error: { code: 'CREATE_FAILED' } })
    expect(sc.prompt).not.toHaveBeenCalled()
    expect(sc.rename).not.toHaveBeenCalled()
    expect(await records.list(ROOT, { kind: 'report' })).toHaveLength(0)
  })
})

/* ───────────────────────── signal 中止 ───────────────────────── */

describe('open_session_signal — 弹窗前后中止', () => {
  it('signal 在弹窗前已中止 → 不建会话（用户未点新开）', async () => {
    const uq = fakeUserQuestions()
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: uq, sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'), kindOf: () => 'root' })
    const ac = new AbortController()
    ac.abort()
    const result = await runTool(tool, BASE_ARGS, { agent: { id: CALLER }, signal: ac.signal })
    // 弹窗前 signal 已中止：ask 照常弹出（宿主侧会自己处理中止），但用户没点「新开」→ 不建会话。
    expect(result).toMatchObject({ ok: true, value: { opened: false } })
    expect(sc.create).not.toHaveBeenCalled()
  })

  it('signal 在建会话之后中止 → promptAccepted:false，留痕仍写', async () => {
    const sc = fakeSessionController()
    const { store: records, taskIds } = await makeOneRecordStore()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([], () => '/repo'),
      records,
      kindOf: () => 'root',
    })
    // create 之后立刻中止：signal 复查命中 → promptAccepted:false、不投消息。
    const ac = new AbortController()
    sc.create = vi.fn(async () => { ac.abort(); return { sessionId: 's-new' } })
    const result = await runTool(tool, BASE_ARGS, { agent: { id: CALLER }, signal: ac.signal })
    expect(result).toMatchObject({ ok: true, value: { opened: true, promptAccepted: false } })
    expect(sc.prompt).not.toHaveBeenCalled()
    // 留痕仍写（promptAccepted:false 时正文带「原话未送达」）。
    const list = await records.list(ROOT, { kind: 'report' })
    expect(list[0]!.taskId).toBe(taskIds['t1']!)
    expect(list[0]!.body).toContain('原话未送达')
  })
})
