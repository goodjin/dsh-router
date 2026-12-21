/**
 * 无关新任务分流工具 router_open_session（2026-12-21 起）。
 *
 * Router 主会话遇到与当前任务无关的新请求时，不再只让模型自己「拒绝 + 建议用户新开」，
 * 而是调本工具：先弹宿主原生提问浮窗（只有「新开会话 / 先不做」两个选项），用户选「新开会话」
 * 就自动新建一个独立的 Router 根会话（同预设、同目录或同工作区），把用户原话发给它开工，
 * 再在当前任务里记一笔分流留痕。
 *
 * 为什么必须走宿主会话服务而不是 router_dispatch 的 spawn：spawn 会写子会话绑定文件，
 * 让新会话被判定为当前任务的 worker（子会话）；这里要的是**独立的根会话**——它不绑定当前任务、
 * 拿到 Router 手册，用它自己的任务树从零开始。所以直接用 sessionController.create +
 * rename + prompt，不走 subagents 服务。
 *
 * 服务注入是机会式的：userQuestions、sessionController、workspaceRegistry 都不属于现有
 * 必需依赖，缺失时工具以明确错误码拒绝（弹窗前 → 不留会话；已建会话后投消息失败 → 如实返回）。
 *
 * 界面切换的退路：宿主没有给插件「让浏览器切会话」的通道，工具固定返回 jumped:false，
 * 由 Router 在回复里给出新会话标题与会话号，请用户从会话列表或工作台记录打开。
 */

import { randomUUID } from 'node:crypto'

import { CollaborationError, type RecordStore } from './types.ts'
import type { ToolDefinition } from './tools.ts'

/* ───────────────────────── 常量 ───────────────────────── */

/** 新会话固定用的预设 id（Router 主会话）。 */
const ROUTER_AGENT_PRESET = 'dsh-router'

/** 弹窗问题的稳定 id（回答按 id 路由，不随文案变）。 */
const QUESTION_ID = 'open-new-session'

/** 弹窗问题的逐字文案（设计修订版 §3，<title> 换成传入标题）。 */
function formatQuestionText(title: string): string {
  return `这个请求与当前任务无关：${title}。要新开一个会话来处理吗？`
}

/** 弹窗问题详情里用户原话的前缀与截断字数（详情只附原话前 200 字，不带理由）。 */
const QUESTION_DETAIL_PREFIX = '用户原话：'
const QUESTION_DETAIL_LIMIT = 200

/** 弹窗选项逐字文案（只有两个，不提供「就在本会话做」）。 */
const OPTION_OPEN = '新开会话'
const OPTION_DECLINE = '先不做'

/** 分流留痕记录的标题（设计修订版 §5，固定）。 */
const TRACE_TITLE = '已分流到新会话'

/** 参数上限（设计修订版 §1）。 */
const TITLE_MAX = 120
const UTTERANCE_MAX = 20_000
const REASON_MAX = 1_000

/* ───────────────────────── 纯函数：消息拼接 / 详情 / 回答归类 ───────────────────────── */

/**
 * 拼投给新会话的第一条消息（纯函数）：按设计修订版 §3 的原文——来源说明两句同一行
 * （句末冒号）、一个空行、用户原话（逐字），不多出空行。
 */
export function formatOpeningMessage(input: { sourceSessionId: string; utterance: string }): string {
  return `这是从另一个 Router 会话转来的需求（来源会话：${input.sourceSessionId}）。下面空行之后是用户的原话，请把它当作新任务处理：\n\n${input.utterance}`
}

/**
 * 弹窗问题详情（纯函数）：只附原话前 200 字（超长加省略号），不加判断理由那一行、
 * 不对原话做 trim（设计修订版 §3）。
 */
export function formatQuestionDetail(input: { utterance: string }): string {
  const chars = Array.from(input.utterance)
  const gist = chars.length <= QUESTION_DETAIL_LIMIT ? input.utterance : `${chars.slice(0, QUESTION_DETAIL_LIMIT).join('')}…`
  return `${QUESTION_DETAIL_PREFIX}${gist}`
}

/** 本次回答的归类：opened（选了「新开会话」）/ custom（用户填了自由文字）/ declined（选了「先不做」）/ skipped（没选也没写）。 */
export type OpenChoice = 'opened' | 'custom' | 'declined' | 'skipped'

/**
 * 把一次用户回答归成 OpenChoice（纯函数）。判定规则（设计修订版 §2/§3）：
 * - 自定义文字（custom 非空白）→ 'custom'（只作附言转述，不当成「新开会话」）；
 * - 选中含「新开会话」→ 'opened'；
 * - 选中「先不做」→ 'declined'；
 * - selected 为空且没有自定义文字（含未答）→ 'skipped'。
 */
export function classifyChoice(answer: { selected?: string[]; custom?: string } | undefined): OpenChoice {
  if (answer === undefined) return 'skipped'
  if (typeof answer.custom === 'string' && answer.custom.trim() !== '') return 'custom'
  const selected = Array.isArray(answer.selected) ? answer.selected : []
  if (selected.includes(OPTION_OPEN)) return 'opened'
  if (selected.includes(OPTION_DECLINE)) return 'declined'
  return 'skipped'
}

/* ───────────────────────── 宿主服务面（窄接口，测试注入假对象） ───────────────────────── */

/** 宿主提问浮窗的最小面（只用到 ask）。 */
export interface UserQuestionsFace {
  ask(request: {
    questions: Array<{
      id: string
      question: string
      detail?: string
      header?: string
      options: Array<{ label: string; description?: string }>
      multiSelect?: boolean
    }>
    agent: unknown
    signal?: AbortSignal
  }): Promise<{ answers: Array<{ id: string; selected: string[]; custom?: string }> }>
}

/** 会话种类判据（role-duty 的 kind() 同款；root 才允许分流）。 */
export type SessionKind = 'child' | 'root' | 'unknown'

/** 新建会话所需的最小面：建会话 + 改标题 + 投第一条消息。 */
export interface SessionControllerFace {
  create(request: {
    agentPreset?: string
    workspaceId?: string
    cwd?: string
  }): Promise<{ sessionId: string; agentPreset?: string }>
  rename(request: { sessionId: string; title: string }): Promise<{ title: string; seq: number }>
  prompt(request: {
    sessionId: string
    mode: 'queue'
    requestId: string
    content: Array<{ type: 'text'; text: string }>
  }, signal: AbortSignal): Promise<{ accepted: true }>
}

/** 工作区成员资格判定（决定新会话落在哪；宿主该服务没有取目录的方法）。 */
export interface WorkspaceRegistryFace {
  list(): Array<{ id: string; sessionIds: readonly string[]; path: string }>
}

/** 工具执行上下文（execute(args, exec) 的 exec 最小面）。 */
interface OpenSessionExec {
  agent?: { id?: string; session?: { header?: { cwd?: string } } }
  signal?: AbortSignal
}

/** 工具依赖（由 src/tools.ts 的机会式注入提供，缺席即对应 NO_* 错误）。 */
export interface OpenSessionDeps {
  records: RecordStore
  /** 会话种类判据（role-duty 的 kind() 同款）：child → NOT_ROOT，unknown → KIND_UNKNOWN。 */
  kindOf?: (sessionId: string) => SessionKind
  /** 分流留痕写记录后刷新活跃任务视图（可选，与 dispatch 同款）。 */
  afterWrite?: (rootSessionId: string) => Promise<void>
  /**
   * 机会式宿主服务的实时取值（src/tools.ts 在 apply 里用 ctx.inject 捕获 live 引用）。
   * 调用时才读：服务缺席为 undefined → 工具执行时按错误码处理。
   */
  faces: {
    userQuestions: UserQuestionsFace | undefined
    sessionController: SessionControllerFace | undefined
    workspaceRegistry: WorkspaceRegistryFace | undefined
  }
}

/* ───────────────────────── 分流留痕 ───────────────────────── */

/** 分流留痕记录的正文（设计修订版 §5：新会话号、原话、理由、来源会话号；未送达加行）。 */
function formatTraceBody(input: {
  newSessionId: string
  utterance: string
  reason: string
  sourceSessionId: string
  promptAccepted: boolean
}): string {
  const lines = [
    `新会话：${input.newSessionId}`,
    `用户原话：${input.utterance}`,
    `判断理由：${input.reason}`,
    `来源会话：${input.sourceSessionId}`,
  ]
  if (!input.promptAccepted) lines.push('原话未送达')
  return lines.join('\n')
}

/* ───────────────────────── 位置判定：工作区优先，退回当前会话目录 ───────────────────────── */

/**
 * 判定新会话建在哪（设计修订版 §1/§2）：工作区服务可用、且恰好一个工作区的成员含当前
 * 会话号 → 只传 workspaceId；否则有 cwd（当前会话的 exec.agent.session.header.cwd）→ 只传
 * cwd；两样都没有 → 空对象（调用方据此返回 NO_CWD，不弹窗不建会话）。命中多个工作区按传
 * cwd 处理；工作区服务没注入、或 list() 抛错（查不到工作区）时都按「不在工作区」处理、走 cwd。
 */
export function resolveLocation(
  exec: OpenSessionExec,
  workspaceRegistry: WorkspaceRegistryFace | undefined,
): { workspaceId?: string; cwd?: string } {
  const sessionId = exec?.agent?.id
  if (typeof sessionId === 'string' && sessionId !== '' && workspaceRegistry !== undefined) {
    try {
      const members = workspaceRegistry.list().filter((ws) => ws.sessionIds.includes(sessionId))
      if (members.length === 1) return { workspaceId: members[0]!.id }
    } catch (error) {
      // 查不到工作区就按「不在工作区」处理：退回传 cwd，不让整个工具报错。
      console.warn('[dsh-router] open-session workspaceRegistry.list failed (fallback to cwd):', error instanceof Error ? error.message : String(error))
    }
  }
  const cwd = exec?.agent?.session?.header?.cwd
  if (typeof cwd === 'string' && cwd !== '') return { cwd }
  return {}
}

/* ───────────────────────── 分流留痕挂靠 ───────────────────────── */

/**
 * 分流留痕挂到哪条任务（设计修订版 §5 三级）：
 * 1. 活跃任务（workLabel 不是「已报告」）里 updatedAt 最新的一条（时间相同按 id 排）；
 * 2. 没有活跃任务 → 全部任务里 updatedAt 最新的一条；
 * 3. 完全没有任务 → undefined（不凭空建任务，recorded 为 false）。
 */
async function resolveTraceTaskId(
  records: RecordStore,
  rootSessionId: string,
): Promise<string | undefined> {
  const tasks = await records.list(rootSessionId, { kind: 'task' })
  const latest = (rows: typeof tasks): string | undefined => {
    const sorted = [...rows].sort((left, right) =>
      right.updatedAt - left.updatedAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    return sorted[0]?.taskId
  }
  const active = tasks.filter((task) => task.workLabel !== '已报告')
  return latest(active.length > 0 ? active : tasks)
}

/** 分流留痕的写入结果（进返回值；失败不致命）。 */
interface TraceResult {
  recorded: boolean
  recordId?: string
  recordError?: string
}

/**
 * 写分流留痕（设计修订版 §5）：挂靠三级（活跃任务 updatedAt 最新 → 全部任务 updatedAt 最新 →
 * 无任务不记）。写记录失败（含读任务列表抛错）不致命：recorded 为 false、recordError 带原因，
 * 会话号与 promptAccepted 照常返回。
 */
async function writeTrace(
  deps: OpenSessionDeps,
  currentSessionId: string,
  newSessionId: string,
  utterance: string,
  reason: string,
  promptAccepted: boolean,
): Promise<TraceResult> {
  let targetTaskId: string | undefined
  try {
    targetTaskId = await resolveTraceTaskId(deps.records, currentSessionId)
  } catch (error) {
    return { recorded: false, recordError: `读取任务列表失败：${error instanceof Error ? error.message : String(error)}` }
  }
  if (targetTaskId === undefined) {
    return { recorded: false, recordError: '当前没有任何任务可挂靠，分流留痕未写入' }
  }
  try {
    const saved = await deps.records.create(currentSessionId, {
      kind: 'report',
      taskId: targetTaskId,
      title: TRACE_TITLE,
      body: formatTraceBody({ newSessionId, utterance, reason, sourceSessionId: currentSessionId, promptAccepted }),
      workLabel: '已报告',
      sessions: [{ sessionId: newSessionId, label: '分流到的新会话' }],
    })
    await afterWriteSafe(deps.afterWrite, currentSessionId)
    return { recorded: true, recordId: saved.record.id }
  } catch (error) {
    return { recorded: false, recordError: error instanceof Error ? error.message : String(error) }
  }
}

/* ───────────────────────── 工具定义构建 ───────────────────────── */

/** 写记录失败只告警，绝不让一次成功的分流变成失败（与 dispatch/compact 同款 afterWrite）。 */
async function afterWriteSafe(afterWrite: OpenSessionDeps['afterWrite'], rootSessionId: string): Promise<void> {
  if (afterWrite === undefined) return
  try {
    await afterWrite(rootSessionId)
  } catch (error) {
    console.warn('[dsh-router] active-task view refresh failed after open-session trace:', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 构造 router_open_session 工具定义。
 *
 * 执行顺序（设计修订版 §4，前八个错误码在弹窗前抛出 → 不留会话）：
 *  1. 校验参数（title/utterance/reason 必填且非空、长度上限）→ INVALID_INPUT；
 *  2. 判角色：拿不到调用方 → NO_AGENT；kind() child → NOT_ROOT、unknown → KIND_UNKNOWN（都不弹窗不建会话）；
 *  3. 确认 userQuestions 在 → NO_QUESTIONS；sessionController 在 → NO_CONTROLLER；
 *  4. 定位置（resolveLocation）→ 两样都读不到 → NO_CWD；
 *  5. 弹窗 ask → 用户选「先不做」/自定义/跳过 → 不建会话，返回 opened:false；ask 抛错 → ASK_FAILED；
 *  6. 弹窗后、create 前再查 signal → 中止返回 dismissed（此时还没建会话）；
 *  7. create → CREATE_FAILED；
 *  8. create 后再查 signal → 中止/中止抛错：会话已建、原话没投 → 如实返回会话号、promptAccepted:false；
 *  9. rename 标题 → titled:false（标题失败不致命，回传入标题）；
 * 10. prompt（新 requestId = randomUUID，投原文）→ 投失败如实返回会话号、promptAccepted:false；
 * 11. records 写分流留痕 → recorded:false + recordError 不致命；
 * 12. 返回 opened:true（jumped:false）。
 */
export function buildOpenSessionTool(deps: OpenSessionDeps): ToolDefinition {
  return {
    name: 'router_open_session',
    description:
      '把与当前任务无关的用户请求分流到一个新开的 Router 会话：调用即弹宿主原生提问浮窗（只有「新开会话」「先不做」两个选项），' +
      '用户选「新开会话」就立即新建一个独立的 Router 根会话（同预设、同目录或同工作区），把用户原话发给它开工。' +
      '传入：title（新会话标题，≤120 字）、utterance（用户原话，逐字照抄，≤2万）、reason（判断「与当前任务无关」的理由，≤1000）。' +
      '返回：opened:false 时带 choice（declined/custom/dismissed/skipped）；opened:true 时带新会话 sessionId 与标题，jumped 恒为 false' +
      '（宿主不支持让插件切会话，请把会话号与标题告诉用户、指引从会话列表或工作台记录打开）。' +
      '只在确定请求与当前任务无关时调用；拿不准先在对话里用文字问一句，不要弹窗。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: '新会话标题（≤120 字，非空）' },
        utterance: { type: 'string', description: '用户原话（逐字照抄，≤2万字，非空）' },
        reason: { type: 'string', description: '判断「与当前任务无关」的理由（≤1000 字，非空）' },
      },
      required: ['title', 'utterance', 'reason'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          opened: { type: 'boolean' },
          choice: { type: 'string', enum: ['declined', 'custom', 'dismissed', 'skipped'] },
          custom: { type: 'string' },
          sessionId: { type: 'string' },
          title: { type: 'string' },
          titled: { type: 'boolean' },
          promptAccepted: { type: 'boolean' },
          recordId: { type: 'string' },
          recorded: { type: 'boolean' },
          recordError: { type: 'string' },
          jumped: { type: 'boolean' },
        },
        required: ['opened'],
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args: unknown, exec: unknown): Promise<unknown> {
      // 1. 参数校验（任何副作用之前）。utterance 只修剪判空，投递与留痕用原文。
      if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        throw new CollaborationError('INVALID_INPUT', '参数必须是对象')
      }
      const a = args as Record<string, unknown>
      const title = typeof a.title === 'string' ? a.title.trim() : ''
      const utterance = typeof a.utterance === 'string' ? a.utterance : ''
      const reason = typeof a.reason === 'string' ? a.reason.trim() : ''
      if (title === '') throw new CollaborationError('INVALID_INPUT', 'title 必须是非空字符串')
      if (utterance.trim() === '') throw new CollaborationError('INVALID_INPUT', 'utterance 必须是非空字符串（用户原话逐字照抄）')
      if (reason === '') throw new CollaborationError('INVALID_INPUT', 'reason 必须是非空字符串')
      // 超长不截断，一律 INVALID_INPUT（设计修订版 §1）。
      if (Array.from(title).length > TITLE_MAX) throw new CollaborationError('INVALID_INPUT', `title 超过 ${TITLE_MAX} 字`)
      if (Array.from(utterance).length > UTTERANCE_MAX) throw new CollaborationError('INVALID_INPUT', `utterance 超过 ${UTTERANCE_MAX} 字`)
      if (Array.from(reason).length > REASON_MAX) throw new CollaborationError('INVALID_INPUT', `reason 超过 ${REASON_MAX} 字`)

  const execFace = (exec ?? {}) as OpenSessionExec
  const signal = execFace.signal instanceof AbortSignal ? execFace.signal : undefined
  const agent = execFace.agent
  const currentSessionId = typeof agent?.id === 'string' ? agent.id : ''

      // 2. 角色判定（弹窗前）：只有 Router 根会话能分流。服务缺席按 unknown 处理（不跳过判定）。
      if (currentSessionId === '') throw new CollaborationError('NO_AGENT', '拿不到调用方会话：无法确认由哪个会话分流')
      const kind = deps.kindOf === undefined ? 'unknown' : deps.kindOf(currentSessionId)
      if (kind === 'child') throw new CollaborationError('NOT_ROOT', '只有 Router 会话能分流新任务')
      if (kind === 'unknown') throw new CollaborationError('KIND_UNKNOWN', '这次没能确认会话身份，请重试')

      // 3. 服务与位置确认（弹窗前）：任一不满足直接报错，不弹窗不建会话。
      const userQuestions = deps.faces.userQuestions
      const sessionController = deps.faces.sessionController
      const workspaceRegistry = deps.faces.workspaceRegistry
      if (userQuestions === undefined) throw new CollaborationError('NO_QUESTIONS', '宿主提问浮窗服务不可用：无法弹出「新开会话」确认')
      if (sessionController === undefined) throw new CollaborationError('NO_CONTROLLER', '宿主会话控制器不可用：无法新建会话')
      const location = resolveLocation(execFace, workspaceRegistry)
      if (location.workspaceId === undefined && location.cwd === undefined) {
        throw new CollaborationError('NO_CWD', '当前会话既不在任何工作区、也读不到目录：无法建新会话的位置')
      }

      // 5. 弹窗（signal 已中止则不调用，直接 dismissed——设计修订版 §6）。
      const question = {
        id: QUESTION_ID,
        question: formatQuestionText(title),
        detail: formatQuestionDetail({ utterance }),
        header: '新开会话',
        options: [
          { label: OPTION_OPEN, description: '新建一个独立的 Router 会话处理这个请求' },
          { label: OPTION_DECLINE, description: '不新建，继续当前会话' },
        ],
        multiSelect: false,
      }
      if (signal?.aborted) return { opened: false, choice: 'dismissed' as const }
      let answer: { selected?: string[]; custom?: string } | undefined
      try {
        const result = await userQuestions.ask({ questions: [question], agent, signal })
        const answers: Array<{ id?: string; selected?: string[]; custom?: string }> = Array.isArray(result?.answers) ? result.answers : []
        answer = answers.find((item) => item?.id === QUESTION_ID)
      } catch (error) {
        // 判错误码：宿主提问错误是 HarnessError，码在实例 .code 上（name 恒为 UserQuestionError）。
        // ASK_CANCELLED（用户点 X 关掉，signal 未中止）与 ASK_ABORTED（signal 中止）都按
        // 「未开：dismissed」处理；ASK_TIMED_OUT 等其余情况才是 ASK_FAILED（弹窗前没有会话，如实报错）。
        const code = (error as { code?: unknown } | null)?.code
        if (code === 'ASK_CANCELLED' || code === 'ASK_ABORTED' || (signal?.aborted ?? false)) {
          return { opened: false, choice: 'dismissed' as const }
        }
        const message = error instanceof Error ? error.message : String(error)
        throw new CollaborationError('ASK_FAILED', `提问浮窗失败：${message}`, { cause: error })
      }

      const choice = classifyChoice(answer)
      if (choice !== 'opened') {
        // 自定义文字原样保留（不 trim）。
        const customText = choice === 'custom' && typeof answer?.custom === 'string' ? answer.custom : undefined
        return { opened: false, choice, ...(customText === undefined ? {} : { custom: customText }) }
      }

      // 6. 弹窗后、create 前再查 signal。
      if (signal?.aborted) return { opened: false, choice: 'dismissed' as const }

      // 7. create（位置按 resolveLocation；workspaceId 与 cwd 至多传一个）。
      let created: { sessionId: string; agentPreset?: string }
      try {
        created = await sessionController.create({
          agentPreset: ROUTER_AGENT_PRESET,
          ...(location.workspaceId !== undefined
            ? { workspaceId: location.workspaceId }
            : location.cwd !== undefined
              ? { cwd: location.cwd }
              : {}),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new CollaborationError('CREATE_FAILED', `新建会话失败：${message}`, { cause: error })
      }
      const newSessionId = created.sessionId

      // 8. create 后再查 signal：已建会话、原话没投。不 return——留痕照写（设计修订版 §5：
      //    「留痕在改名之后写，不管投消息成不成功都写」），promptAccepted 为 false 即可。
      //    建会话之后 signal 才中止：不再改名、不投消息，直接走 promptAccepted:false 的返回。
      const abortedAfterCreate = signal?.aborted ?? false
      if (abortedAfterCreate) {
        // 11. 分流留痕（失败不致命）。
        const trace = await writeTrace(deps, currentSessionId, newSessionId, utterance, reason, false)
        // 12. 返回（如实带会话号；标题没有改）。
        return {
          opened: true,
          sessionId: newSessionId,
          title,
          titled: false,
          promptAccepted: false,
          jumped: false,
          ...trace,
        }
      }

      // 9. rename（标题失败不致命）。
      let titled = false
      let finalTitle = title
      try {
        const renamed = await sessionController.rename({ sessionId: newSessionId, title })
        titled = true
        if (typeof renamed?.title === 'string' && renamed.title !== '') finalTitle = renamed.title
      } catch (error) {
        console.warn('[dsh-router] open-session rename failed (non-fatal):', error instanceof Error ? error.message : String(error))
      }

      // 10. prompt（新 requestId，避免与历史请求撞车被静默接受；投用户原话原文）。
      //     信号在改名期间中止也走这里（投失败，promptAccepted 保持 false）。
      //     宿主 prompt 第二参 signal 必填（进去先 signal.throwIfAborted()），exec.signal 缺席时
      //     给一个永不中止的 signal，绝不把 undefined 传给宿主。
      const opening = formatOpeningMessage({ sourceSessionId: currentSessionId, utterance })
      const promptSignal = signal ?? new AbortController().signal
      let promptAccepted = false
      try {
        await sessionController.prompt(
          { sessionId: newSessionId, mode: 'queue', requestId: randomUUID(), content: [{ type: 'text', text: opening }] },
          promptSignal,
        )
        promptAccepted = true
      } catch (error) {
        // 会话已建、原话没投：如实返回会话号，不吞掉错误。
        console.warn('[dsh-router] open-session prompt failed (session created, utterance not delivered):', error instanceof Error ? error.message : String(error))
      }

      // 11. 分流留痕（失败不致命）。挂靠三级：活跃任务 updatedAt 最新 → 全部任务 updatedAt 最新 → 无任务不记。
      const trace = await writeTrace(deps, currentSessionId, newSessionId, utterance, reason, promptAccepted)

      // 12. 返回。
      return {
        opened: true,
        sessionId: newSessionId,
        title: finalTitle,
        titled,
        promptAccepted,
        jumped: false,
        ...trace,
      }
    },
  }
}
