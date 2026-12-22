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
const ROOT_SESSION = 's-root-session'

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
    prompt: vi.fn(async (_request: unknown, signal: AbortSignal) => {
      // 宿主 dsh-api-session-controller 的 prompt：第二参 signal 必填，进去先 throwIfAborted()。
      signal.throwIfAborted()
      return { accepted: true as const }
    }),
  }
}

function fakeWorkspaceRegistry(workspaces: Array<{ id: string; sessionIds: string[]; path?: string }>) {
  return {
    list: () => workspaces.map((ws) => ({ id: ws.id, sessionIds: Object.freeze([...ws.sessionIds]), path: ws.path ?? `/ws/${ws.id}` })),
  }
}

/** 建一个真 RecordStore（临时目录），并预置任务记录（挂在当前会话 CALLER 名下）。 */
async function makeRecords(taskIds: string[], workLabel: WorkLabel = '进行中'): Promise<{ store: RecordStore; taskIds: Record<string, string> }> {
  const dir = await makeDir()
  let nowMs = 1_700_000_000_000
  const store = createRecordStore(dir, { now: () => nowMs })
  const map: Record<string, string> = {}
  for (const id of taskIds) {
    const saved = await store.create(CALLER, {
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
  onSessionCreated?: (sessionId: string) => Promise<void> | void
}): Promise<ToolDefinition> {
  return buildOpenSessionTool({
    records: overrides.records ?? (await makeOneRecordStore()).store,
    faces: {
      userQuestions: overrides.userQuestions,
      sessionController: overrides.sessionController,
      workspaceRegistry: overrides.workspaceRegistry,
    },
    ...(overrides.kindOf === undefined ? {} : { kindOf: overrides.kindOf }),
    ...(overrides.onSessionCreated === undefined ? {} : { onSessionCreated: overrides.onSessionCreated }),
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

const BASE_ARGS = { title: '新任务', utterance: '用户原话内容', reason: '与当前任务无关' }
const BASE_EXEC = { agent: { id: CALLER, session: { header: { cwd: '/repo' } } }, signal: undefined }

const OPEN_ANSWER = { selected: ['新开会话'] } as const

/* ───────────────────────── 纯函数 ───────────────────────── */

describe('formatOpeningMessage — 来源说明 + 原话原文', () => {
  it('来源说明在前，原话逐字在后（含首尾空白），不多空行', () => {
    const text = formatOpeningMessage({ sourceSessionId: 'src-1', utterance: '  \n第一行\n第二行 ' })
    expect(text).toBe('这是从另一个 Router 会话转来的需求（来源会话：src-1）。下面空行之后是用户的原话，请把它当作新任务处理：\n\n  \n第一行\n第二行 ')
  })
})

describe('formatQuestionDetail — 只附原话前 200 字', () => {
  it('原话超过 200 字截断加省略号，不加理由行、不 trim', () => {
    const long = '字'.repeat(300)
    const detail = formatQuestionDetail({ utterance: long })
    expect(detail).toBe(`用户原话：${'字'.repeat(200)}…`)
  })
  it('没有理由时也不带第二行', () => {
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
  it('selected 为空且没有自定义文字 → skipped（未答归入 skipped）', () => {
    expect(classifyChoice({ selected: [] })).toBe('skipped')
  })
  it('没有回答 → skipped', () => {
    expect(classifyChoice(undefined)).toBe('skipped')
  })
})

describe('resolveLocation — 位置判定（工作区 > cwd > 都没有）', () => {
  it('恰好一个工作区成员 → workspaceId', () => {
    const reg = fakeWorkspaceRegistry([{ id: 'w1', sessionIds: [CALLER] }, { id: 'w2', sessionIds: ['other'] }])
    expect(resolveLocation(BASE_EXEC as never, reg)).toEqual({ workspaceId: 'w1' })
  })
  it('不在任何工作区 → cwd（读 exec.agent.session.header.cwd）', () => {
    const reg = fakeWorkspaceRegistry([])
    expect(resolveLocation({ agent: { id: CALLER, session: { header: { cwd: '/repo' } } } } as never, reg)).toEqual({ cwd: '/repo' })
  })
  it('两处都读不到 → 空对象（调用方返回 NO_CWD）', () => {
    const noCwdExec = { agent: { id: CALLER }, signal: undefined }
    expect(resolveLocation(BASE_EXEC as never, undefined)).toEqual({ cwd: '/repo' })
    expect(resolveLocation(noCwdExec as never, fakeWorkspaceRegistry([]))).toEqual({})
  })
  it('命中多个工作区（不该发生）→ cwd', () => {
    const reg = fakeWorkspaceRegistry([{ id: 'w1', sessionIds: [CALLER] }, { id: 'w2', sessionIds: [CALLER, 'x'] }])
    expect(resolveLocation({ agent: { id: CALLER, session: { header: { cwd: '/repo' } } } } as never, reg)).toEqual({ cwd: '/repo' })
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

  it('超长 title/utterance/reason 一律 INVALID_INPUT，不截断', async () => {
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }), sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    const result = await runTool(tool, { ...BASE_ARGS, title: '标'.repeat(200), utterance: '话'.repeat(30_000), reason: '理'.repeat(2_000) }, BASE_EXEC)
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(sc.create).not.toHaveBeenCalled()
  })

  it('只传三参数（title/utterance/reason）也能正常工作', async () => {
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }), sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([{ id: 'w1', sessionIds: [CALLER] }]), kindOf: () => 'root' })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: true, value: { opened: true } })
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
    const noCwdExec = { agent: { id: CALLER }, signal: undefined }
    await expect(runTool(tool, BASE_ARGS, noCwdExec)).resolves.toMatchObject({ ok: false, error: { code: 'NO_CWD' } })
    expect(uq.ask).not.toHaveBeenCalled()
    expect(sc.create).not.toHaveBeenCalled()
  })

  it('点 X 关掉（ASK_CANCELLED，signal 未中止）→ dismissed，没有会话', async () => {
    const cancelled = Object.assign(new Error('the user closed the question'), { name: 'UserQuestionError', code: 'ASK_CANCELLED' })
    const uq = fakeUserQuestions({ error: cancelled })
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: uq, sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toEqual({ ok: true, value: { opened: false, choice: 'dismissed' } })
    expect(sc.create).not.toHaveBeenCalled()
  })
})

describe('open_session_ask_failed — 弹窗抛非取消/中止错 → ASK_FAILED', () => {
  it('提问服务抛了别的错 → ASK_FAILED，没有会话', async () => {
    const uq = fakeUserQuestions({ error: new Error('host exploded') })
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: uq, sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: false, error: { code: 'ASK_FAILED' } })
    expect(sc.create).not.toHaveBeenCalled()
  })
})

/* ───────────────────────── 未开的回答 ───────────────────────── */

describe('open_session_declined — 不建会话，返回 choice', () => {
  it('选「先不做」→ declined', async () => {
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ respond: () => ({ selected: ['先不做'] }) }), sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toEqual({ ok: true, value: { opened: false, choice: 'declined' } })
    expect(sc.create).not.toHaveBeenCalled()
  })

  it('自定义回复 → custom 并带回原文', async () => {
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ respond: () => ({ selected: [], custom: '先放一放' }) }), sessionController: fakeSessionController(), workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    await expect(runTool(tool, BASE_ARGS, BASE_EXEC)).resolves.toEqual({ ok: true, value: { opened: false, choice: 'custom', custom: '先放一放' } })
  })

  it('selected 为空且没有自定义文字 → skipped（未答归入 skipped）', async () => {
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ respond: () => ({ selected: [] }) }), sessionController: fakeSessionController(), workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    await expect(runTool(tool, BASE_ARGS, BASE_EXEC)).resolves.toEqual({ ok: true, value: { opened: false, choice: 'skipped' } })
  })

  it('signal 在 ask 期间中止（ask 抛 ASK_ABORTED）→ dismissed', async () => {
    const aborted = Object.assign(new Error('ask_user_question was aborted'), { name: 'UserQuestionError', code: 'ASK_ABORTED' })
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ error: aborted }), sessionController: fakeSessionController(), workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    // ask 抛 ASK_ABORTED（signal 已中止）→ dismissed。
    await expect(runTool(tool, BASE_ARGS, BASE_EXEC)).resolves.toEqual({ ok: true, value: { opened: false, choice: 'dismissed' } })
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

  it('新建根会话后调用 onSessionCreated 冻结规则快照；失败只告警、工具照常返回 opened:true', async () => {
    const created: string[] = []
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: fakeSessionController(),
      workspaceRegistry: fakeWorkspaceRegistry([{ id: 'w1', sessionIds: [CALLER] }]),
      kindOf: () => 'root',
      onSessionCreated: (sessionId) => { created.push(sessionId) },
    })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: true, value: { opened: true, sessionId: 's-new' } })
    expect(created).toEqual(['s-new'])

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const failing = await buildTool({
        userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
        sessionController: fakeSessionController(),
        workspaceRegistry: fakeWorkspaceRegistry([{ id: 'w1', sessionIds: [CALLER] }]),
        kindOf: () => 'root',
        onSessionCreated: async () => { throw new Error('磁盘满了') },
      })
      const failedResult = await runTool(failing, BASE_ARGS, BASE_EXEC)
      expect(failedResult).toMatchObject({ ok: true, value: { opened: true, sessionId: 's-new', promptAccepted: true } })
      expect(warn.mock.calls.some(([message]) => String(message).includes('root rules freeze failed'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('不在工作区 → 只传 cwd', async () => {
    const sc = fakeSessionController()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([]),
      kindOf: () => 'root',
    })
    await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(sc.create).toHaveBeenCalledWith({ agentPreset: 'dsh-router', cwd: '/repo' })
  })

  it('工作区服务 list() 抛错 → 按「不在工作区」处理：只传 cwd，工具照常开成', async () => {
    const sc = fakeSessionController()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const tool = await buildTool({
        userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
        sessionController: sc,
        workspaceRegistry: { list: () => { throw new Error('workspace registry down') } },
        kindOf: () => 'root',
      })
      const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
      expect(result).toMatchObject({ ok: true, value: { opened: true, sessionId: 's-new' } })
      expect(sc.create).toHaveBeenCalledWith({ agentPreset: 'dsh-router', cwd: '/repo' })
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('workspaceRegistry.list failed'), 'workspace registry down')
    } finally {
      warn.mockRestore()
    }
  })

  it('投出的消息 = 来源说明 + 原话原文（含首尾空白），requestId 唯一', async () => {
    const sc = fakeSessionController()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([]),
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
      workspaceRegistry: fakeWorkspaceRegistry([]),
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

  it('弹窗问题文案带标题，详情带原话前 200 字（不加理由行）', async () => {
    const uq = fakeUserQuestions({ respond: () => OPEN_ANSWER })
    const tool = await buildTool({ userQuestions: uq, sessionController: fakeSessionController(), workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    await runTool(tool, BASE_ARGS, BASE_EXEC)
    const askArg = uq.ask.mock.calls[0]![0]
    const question = askArg.questions[0]!
    expect(question.id).toBe('open-new-session')
    expect(askArg.agent).toMatchObject({ id: CALLER })
    expect(question.question).toBe('这个请求与当前任务无关：新任务。要新开一个会话来处理吗？')
    expect(question.detail).toBe('用户原话：用户原话内容')
    expect(question.options.map((o: { label: string }) => o.label)).toEqual(['新开会话', '先不做'])
    expect(question.multiSelect).toBe(false)
    expect(askArg.agent).toMatchObject({ id: CALLER })
  })

  it('分流留痕：report、标题「已分流到新会话」、sessions 标签「分流到的新会话」', async () => {
    const { store: records, taskIds } = await makeOneRecordStore()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: fakeSessionController(),
      workspaceRegistry: fakeWorkspaceRegistry([]),
      records,
      kindOf: () => 'root',
    })
    await runTool(tool, BASE_ARGS, BASE_EXEC)
    const list = await records.list(CALLER, { kind: 'report' })
    expect(list).toHaveLength(1)
    const record = list[0]!
    expect(record.title).toBe('已分流到新会话')
    expect(record.taskId).toBe(taskIds['t1']!)
    expect(record.workLabel).toBe('已报告')
    expect(record.sessions).toEqual([{ sessionId: 's-new', label: '分流到的新会话' }])
    expect(record.body).toBe('新会话：s-new\n用户原话：用户原话内容\n判断理由：与当前任务无关\n来源会话：' + CALLER)
  })

  it('只有已报告的任务（无活跃任务）→ 留痕挂到 updatedAt 最新的那一条', async () => {
    // makeRecords 里 updatedAt 依次 +1s，done-2 的 updatedAt 最新。
    const { store: records, taskIds } = await makeRecords(['done-1', 'done-2'], '已报告')
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: fakeSessionController(),
      workspaceRegistry: fakeWorkspaceRegistry([]),
      records,
      kindOf: () => 'root',
    })
    await runTool(tool, BASE_ARGS, BASE_EXEC)
    const list = await records.list(CALLER, { kind: 'report' })
    expect(list[0]!.taskId).toBe(taskIds['done-2']!)
  })

  it('多个活跃任务 → 留痕挂 updatedAt 最新的那一条', async () => {
    // makeRecords 里 updatedAt 依次 +1s，a-2 的 updatedAt 最新（两条都是活跃任务）。
    const { store: records, taskIds } = await makeRecords(['a-1', 'a-2'])
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: fakeSessionController(),
      workspaceRegistry: fakeWorkspaceRegistry([]),
      records,
      kindOf: () => 'root',
    })
    await runTool(tool, BASE_ARGS, BASE_EXEC)
    const list = await records.list(CALLER, { kind: 'report' })
    expect(list[0]!.taskId).toBe(taskIds['a-2']!)
  })

  it('完全没有任务 → recorded:false，不凭空建任务', async () => {
    const { store: records } = await makeRecords([])
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: fakeSessionController(),
      workspaceRegistry: fakeWorkspaceRegistry([]),
      records,
      kindOf: () => 'root',
    })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: true, value: { opened: true, recorded: false } })
    expect((result as { value: { recordError?: string } }).value.recordError).toBeTruthy()
    expect(await records.list(CALLER, { kind: 'task' })).toHaveLength(0)
  })
})

/* ───────────────────────── 建会话之后 ───────────────────────── */

describe('open_session_after_create — 改名/投消息/留痕失败的降级', () => {
  it('投消息抛错 → opened:true + promptAccepted:false + 留痕标注「原话未送达」', async () => {
    const sc = fakeSessionController()
    sc.prompt = vi.fn(async (_request: unknown, signal: AbortSignal) => {
      signal.throwIfAborted()
      throw new Error('queue failed')
    })
    const { store: records, taskIds } = await makeOneRecordStore()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([]),
      records,
      kindOf: () => 'root',
    })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: true, value: { opened: true, sessionId: 's-new', promptAccepted: false, recorded: true } })
    const list = await records.list(CALLER, { kind: 'report' })
    expect(list[0]!.body).toContain('原话未送达')
  })

  it('改名失败 → titled:false，会话照建、消息照投', async () => {
    const sc = fakeSessionController()
    sc.rename = vi.fn(async () => { throw new Error('title service down') })
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([]),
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
      workspaceRegistry: fakeWorkspaceRegistry([]),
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
      workspaceRegistry: fakeWorkspaceRegistry([]),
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
      workspaceRegistry: fakeWorkspaceRegistry([]),
      records,
      kindOf: () => 'root',
    })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: false, error: { code: 'CREATE_FAILED' } })
    expect(sc.prompt).not.toHaveBeenCalled()
    expect(sc.rename).not.toHaveBeenCalled()
    expect(await records.list(CALLER, { kind: 'report' })).toHaveLength(0)
  })
})

/* ───────────────────────── signal 中止 ───────────────────────── */

describe('open_session_signal — 弹窗前后中止', () => {
  it('signal 在弹窗前已中止 → 不调用 ask、不建会话', async () => {
    const uq = fakeUserQuestions()
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: uq, sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    const ac = new AbortController()
    ac.abort()
    const result = await runTool(tool, BASE_ARGS, { agent: { id: CALLER, session: { header: { cwd: '/repo' } } }, signal: ac.signal })
    // 弹窗前 signal 已中止：不调用 ask，直接 dismissed。
    expect(result).toMatchObject({ ok: true, value: { opened: false, choice: 'dismissed' } })
    expect(uq.ask).not.toHaveBeenCalled()
    expect(sc.create).not.toHaveBeenCalled()
  })

  it('signal 在建会话之后中止 → promptAccepted:false，留痕仍写', async () => {
    const sc = fakeSessionController()
    const { store: records, taskIds } = await makeOneRecordStore()
    const tool = await buildTool({
      userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }),
      sessionController: sc,
      workspaceRegistry: fakeWorkspaceRegistry([]),
      records,
      kindOf: () => 'root',
    })
    // create 之后立刻中止：signal 复查命中 → promptAccepted:false、不投消息。
    const ac = new AbortController()
    sc.create = vi.fn(async () => { ac.abort(); return { sessionId: 's-new' } })
    const result = await runTool(tool, BASE_ARGS, { agent: { id: CALLER, session: { header: { cwd: '/repo' } } }, signal: ac.signal })
    expect(result).toMatchObject({ ok: true, value: { opened: true, promptAccepted: false } })
    expect(sc.prompt).not.toHaveBeenCalled()
    // 留痕仍写（promptAccepted:false 时正文带「原话未送达」）。
    const list = await records.list(CALLER, { kind: 'report' })
    expect(list[0]!.taskId).toBe(taskIds['t1']!)
    expect(list[0]!.body).toContain('原话未送达')
  })
})

/* ───────────────────────── 第二轮修复补的用例 ───────────────────────── */

describe('open_session_round2 — 错误码、prompt signal、留痕读失败', () => {
  it('ASK_TIMED_OUT（倒计时归零，不是用户关掉）→ ASK_FAILED，没有会话', async () => {
    const timedOut = Object.assign(new Error('the question timed out'), { name: 'UserQuestionError', code: 'ASK_TIMED_OUT' })
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ error: timedOut }), sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: false, error: { code: 'ASK_FAILED' } })
    expect(sc.create).not.toHaveBeenCalled()
  })

  it('只有 name 没有 code 的错误（旧假错误形状，不是宿主形状）不再被当成 dismissed → ASK_FAILED', async () => {
    const legacy = Object.assign(new Error('closed'), { name: 'ASK_CANCELLED' })
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ error: legacy }), sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: false, error: { code: 'ASK_FAILED' } })
    expect(sc.create).not.toHaveBeenCalled()
  })

  it('exec.signal 存在 → 宿主 prompt 收到的就是它；缺席 → 兜底为一个未中止的 AbortSignal', async () => {
    const ac = new AbortController()
    const sc = fakeSessionController()
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }), sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    const withSignal = await runTool(tool, BASE_ARGS, { agent: { id: CALLER, session: { header: { cwd: '/repo' } } }, signal: ac.signal })
    expect(withSignal).toMatchObject({ ok: true, value: { opened: true, promptAccepted: true } })
    expect(sc.prompt.mock.calls[0]?.[1]).toBe(ac.signal)
    // 缺席（BASE_EXEC.signal 为 undefined）：第二参仍必须是 AbortSignal 实例且未中止。
    const sc2 = fakeSessionController()
    const tool2 = await buildTool({ userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }), sessionController: sc2, workspaceRegistry: fakeWorkspaceRegistry([]), kindOf: () => 'root' })
    await runTool(tool2, BASE_ARGS, BASE_EXEC)
    const fallback = sc2.prompt.mock.calls[0]?.[1]
    expect(fallback).toBeInstanceOf(AbortSignal)
    expect(fallback?.aborted).toBe(false)
  })

  it('留痕时读任务列表抛错 → 仍返回 opened:true + sessionId，recorded:false，recordError 带原因', async () => {
    const sc = fakeSessionController()
    const records = { list: async () => { throw new Error('任务列表读盘失败') } } as unknown as RecordStore
    const tool = await buildTool({ userQuestions: fakeUserQuestions({ respond: () => OPEN_ANSWER }), sessionController: sc, workspaceRegistry: fakeWorkspaceRegistry([]), records, kindOf: () => 'root' })
    const result = await runTool(tool, BASE_ARGS, BASE_EXEC)
    expect(result).toMatchObject({ ok: true, value: { opened: true, sessionId: 's-new', promptAccepted: true, recorded: false } })
    expect(result.ok ? result.value.recordError : '').toContain('任务列表读盘失败')
  })
})
