/**
 * 子会话候选切换：turn/end 报「这个模型用不了」时、并且已经 idle 之后，
 * 用 agent.model.select 换下一个再投递固定继续句。不订阅 agent/request-error，
 * 不返回 retry，不调用 session.selectModel。
 *
 * 判定口径（用户要求）：当前模型用不了就换下一个，不让任务停止。
 * 除 `INVALID_REQUEST` 外，任何轮次错误都进换候选的链路（鉴权失败、上下文超限、
 * 空回复、HTTP_* 等一律换）；只有 `INVALID_REQUEST` 且该模型仍在目录里时，
 * 才留在原模型让它自己重试（不换、不停）。
 *
 * 强度按候选能力给：回退 select 只在**换过去的那个候选支持** medium 时才带
 * `reasoningEffort`（硬传一档它不认的强度会当场死在 select 上）；不支持或查不到就不带，
 * 按该模型自己的默认走（见 reasoning-effort.ts）。
 *
 * 事件形状：宿主的 session/event 载荷是 `{ type, seq, time, data }`，轮次号与结束原因都在
 * `data` 里（官方契约 session.md:264-271，SessionEventMap['turn/end'] = { turn, reason }）。
 * 这里按 `data` 读，不要读顶层。
 */

import type { RecordStore, RoleModelCandidate } from './types.ts'
import {
  breakerKey,
  clearBreaker,
  formatBreakerLine,
  formatBreakerTiming,
  isTripped,
  tripBreaker,
  type BreakerTable,
} from './circuit-breaker.ts'
import {
  childReasoningEffortOption,
  type ChildReasoningEffort,
  type ModelCatalogFace,
} from './reasoning-effort.ts'
import type { ModelListedLlm } from './reasoning-effort.ts'

/** 目录查询的三种结果：present / missing / unreadable（见 modelListed）。 */
export type ModelListed = 'missing' | 'present' | 'unreadable'

/**
 * 判定某个模型是否仍在宿主模型目录里（唯一口径，派发与失败回退共用）。
 *
 * - `present`：provider 与 model 都能在目录里读到 → 确认在目录里。
 * - `missing`：provider 在名单里、但 model 不在该 provider 的模型清单里 → 用户已取消勾选/移除。
 * - `unreadable`：llm 缺席 / listProviders 抛错 / provider 不在名单 / listModels 抛错
 *   / 返回值非数组 → 判不了（不是「不在目录里」）。调用方据此「判不了就不判」，
 *   不误把候选剔光（目录查询失败时派发照常进行）。
 *
 * 与 resolveModelInfo 是两回事：后者查单模型的确切路由元数据（强度支持），
 * 这里查 provider/model 是否在目录清单（用户是否还在用这个模型）。
 */
export async function modelListed(
  llm: ModelListedLlm | undefined,
  provider: string,
  model: string,
): Promise<ModelListed> {
  if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return 'unreadable'
  let providers: ReadonlyArray<{ id?: string }>
  try {
    const listed = await llm.listProviders()
    if (!Array.isArray(listed)) return 'unreadable'
    providers = listed
  } catch {
    return 'unreadable'
  }
  if (!providers.some((item) => item?.id === provider)) return 'unreadable'
  try {
    const models = await llm.listModels(provider)
    if (!Array.isArray(models)) return 'unreadable'
    return models.some((item) => item?.id === model) ? 'present' : 'missing'
  } catch {
    return 'unreadable'
  }
}

export interface ChildModelFailure {
  provider: string
  model: string
  code: string
  status?: number
  message: string
}

export interface ChildModelRun {
  sequence: readonly RoleModelCandidate[]
  /** 当前正在用的下标。只增不减。 */
  index: number
  /** checking = 正在读清单，proceed 不得提前换。stopped = 序列走完或不能安全继续。 */
  phase: 'armed' | 'checking' | 'switching' | 'stopped'
  rootSessionId: string
  taskId: string
  roleName: string
  parentSessionId: string
  failedTurn?: number
  failures: ChildModelFailure[]
  pending?: ChildModelFailure
  delivering?: boolean
  /** 因熔断被跳过的候选（回退链里没走到的那些，报告里要写明，别让人以为没试过）。 */
  skipped?: RoleModelCandidate[]
  /** 开始等待「agents 面就绪 / 子会话空闲」的时刻（毫秒时间戳）；等到了就清掉。 */
  waitingSince?: number
}

export interface ModelSwitchAgent {
  id?: string
  status?: string
  model?: {
    select?: (selection: { provider: string; model: string; reasoningEffort?: ChildReasoningEffort }) => unknown
  }
}

export interface ModelSwitchAgents {
  get(id: string): ModelSwitchAgent | undefined
}

export interface ModelSwitchSubagents {
  sendMessage?(
    sender: unknown,
    targetId: string,
    content: Array<{ type: 'text'; text: string }>,
    options: { signal: AbortSignal },
  ): Promise<unknown>
}

export interface ModelSwitchLlm extends ModelCatalogFace {
  listProviders(): Promise<ReadonlyArray<{ id?: string }>> | ReadonlyArray<{ id?: string }>
  listModels(provider: string): Promise<ReadonlyArray<{ id?: string }>> | ReadonlyArray<{ id?: string }>
}

export interface ModelSwitchDeps {
  runs: Map<string, ChildModelRun>
  records: Pick<RecordStore, 'create' | 'update'>
  activeTasks?: { refresh(rootSessionId: string): Promise<unknown> }
  signal: AbortSignal
  getAgents(): ModelSwitchAgents | undefined
  getSubagents(): ModelSwitchSubagents | undefined
  getLlm(): ModelSwitchLlm | undefined
  /** 模型熔断表（共享单实例，宿主进程内存）：出错记熔断，回退链跳过熔断中的候选。 */
  breakers?: BreakerTable
  /**
   * 进入切换链路却暂时走不下去（取不到 agents 服务面 / 子会话还没空闲）时的等待上限。
   * 超时不再静默：写「模型切换受阻」报告并把任务标受阻。默认 30 秒、每 500ms 重试一次。
   */
  waitPolicy?: { timeoutMs?: number; pollMs?: number }
}

export interface ModelSwitchController {
  onSessionEvent(session: unknown, event: unknown): Promise<void>
  onAgentStatus(payload: unknown): Promise<void>
  onAgentsAvailable(): Promise<void>
}

interface TurnError {
  code?: unknown
  status?: unknown
  message?: unknown
  providerRetryAfterMs?: unknown
  retryAfterMs?: unknown
  retryAfter?: unknown
}

function warn(error: unknown): void {
  console.warn('[dsh-router] model switch failed:', error instanceof Error ? error.message : String(error))
}

function sessionIdOf(session: unknown): string {
  if (typeof session !== 'object' || session === null) return ''
  const id = (session as { id?: unknown }).id
  return typeof id === 'string' ? id : ''
}

function agentIdOf(agent: unknown): string {
  if (typeof agent !== 'object' || agent === null) return ''
  const id = (agent as { id?: unknown }).id
  return typeof id === 'string' ? id : ''
}

type SwitchClass = 'switch' | 'invalid-request'

/**
 * 判定口径：当前模型用不了就换下一个，不让任务停止。
 *
 * 除 `INVALID_REQUEST` 外，任何轮次错误都换下一个候选——包括鉴权失败
 * （`AUTH` / `INVALID_CREDENTIAL` / `MISSING_CREDENTIAL`）、上下文超限
 * （`CONTEXT_WINDOW_EXCEEDED`）、空回复（`EMPTY_RESPONSE`）、`HTTP_*` 等等。
 * 不再有「丢弃错误、任务就此停住」的分支。
 *
 * `INVALID_REQUEST` 单独按目录判断（见 modelListed）：模型还在目录里 → 留在原模型
 * 让它自己重试；不在目录里 → 换下一个。
 */
export function classifyTurnError(error: TurnError): SwitchClass {
  const code = typeof error.code === 'string' ? error.code : ''
  if (code === 'INVALID_REQUEST') return 'invalid-request'
  return 'switch'
}

function toFailure(candidate: RoleModelCandidate, error: TurnError): ChildModelFailure {
  const failure: ChildModelFailure = {
    provider: candidate.provider,
    model: candidate.model,
    code: typeof error.code === 'string' ? error.code : '',
    message: typeof error.message === 'string' ? error.message : '',
  }
  if (typeof error.status === 'number') failure.status = error.status
  return failure
}

function formatPair(candidate: RoleModelCandidate): string {
  return `${candidate.provider}/${candidate.model}`
}

function formatSequence(sequence: readonly RoleModelCandidate[]): string {
  return sequence.map(formatPair).join('、')
}

function formatFailure(failure: ChildModelFailure): string {
  const status = failure.status !== undefined ? ` status=${failure.status}` : ''
  return `- ${failure.provider}/${failure.model}：code=${failure.code}${status} message=${failure.message}`
}

async function modelListed(
  llm: ModelSwitchLlm | undefined,
  provider: string,
  model: string,
): Promise<'missing' | 'present' | 'unreadable'> {
  if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return 'unreadable'
  let providers: ReadonlyArray<{ id?: string }>
  try {
    const listed = await llm.listProviders()
    if (!Array.isArray(listed)) return 'unreadable'
    providers = listed
  } catch {
    return 'unreadable'
  }
  if (!providers.some((item) => item?.id === provider)) return 'unreadable'
  try {
    const models = await llm.listModels(provider)
    if (!Array.isArray(models)) return 'unreadable'
    return models.some((item) => item?.id === model) ? 'present' : 'missing'
  } catch {
    return 'unreadable'
  }
}

/**
 * 进入切换链路后「等 agents 面就绪 / 等子会话空闲」的上限与重试间隔。
 *
 * 这两个常量存在的理由：以前取不到 agents 面、或子会话不是 idle 时 proceed 直接 return——
 * 不换模型、不写报告、任务也不标受阻，任务表面停在「进行中」，实际已经放弃切换。
 * 现在改成有限等待：等到了继续换，等不到就写「模型切换受阻」报告并标受阻。
 */
const WAIT_TIMEOUT_MS = 30_000
const WAIT_POLL_MS = 500

function formatWait(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} 毫秒`
  return `${(ms / 1000).toFixed(1)} 秒`
}

export function createModelSwitch(deps: ModelSwitchDeps): ModelSwitchController {
  const { runs, records, signal } = deps

  const commitPending = (run: ChildModelRun): void => {
    if (run.pending === undefined) return
    run.failures.push(run.pending)
    run.pending = undefined
  }

  /**
   * 记一次熔断：这一轮的模型用不了（除 INVALID_REQUEST 且模型仍在目录里——那是请求本身的问题）。
   * 按明确的重置时间或错误类别给时长（鉴权默认 30 分钟 / 配额默认 5 小时 / 传输默认 60 秒 / 其余默认 2 分钟）。
   */
  const trip = (candidate: RoleModelCandidate, error: TurnError): void => {
    if (deps.breakers === undefined) return
    const state = tripBreaker(deps.breakers, candidate.provider, candidate.model, error)
    console.log(`[dsh-router] 模型熔断：${formatBreakerLine(candidate.provider, candidate.model, state)}`)
  }

  /** 记下被熔断跳过的候选（去重）：报告里要写明，别让人以为没试过。 */
  const rememberSkipped = (run: ChildModelRun, skipped: readonly RoleModelCandidate[]): void => {
    if (skipped.length === 0) return
    const list = run.skipped ?? []
    for (const candidate of skipped) {
      if (!list.some((row) => row.provider === candidate.provider && row.model === candidate.model)) {
        list.push(candidate)
      }
    }
    run.skipped = list
  }

  /** 被熔断跳过的候选的报告行。 */
  const formatSkipped = (run: ChildModelRun): string[] => {
    const list = run.skipped ?? []
    if (list.length === 0) return []
    return list.map((candidate) => {
      const state = deps.breakers?.get(breakerKey(candidate.provider, candidate.model))
      const timing = state === undefined ? '熔断状态未知' : formatBreakerTiming(state)
      return `- ${formatPair(candidate)}：熔断中已跳过（${timing}）`
    })
  }

  const markBlocked = async (run: ChildModelRun): Promise<void> => {
    try {
      await records.update(run.rootSessionId, run.taskId, run.taskId, { workLabel: '受阻' })
    } catch (error) {
      warn(error)
    }
    if (deps.activeTasks === undefined) return
    try {
      await deps.activeTasks.refresh(run.rootSessionId)
    } catch (error) {
      warn(error)
    }
  }

  const writeReport = async (run: ChildModelRun, childId: string, title: string, body: string): Promise<void> => {
    try {
      await records.create(run.rootSessionId, {
        kind: 'report',
        taskId: run.taskId,
        title,
        body,
        workLabel: '已报告',
        sessions: [{ sessionId: childId, label: run.roleName }],
      })
    } catch (error) {
      warn(error)
    }
  }

  const stopUnsafe = async (
    run: ChildModelRun,
    childId: string,
    detail: { stuck: RoleModelCandidate; selectChanged: boolean; delivered: boolean; errorText: string; extra?: string },
  ): Promise<void> => {
    run.phase = 'stopped'
    clearWait(childId)
    const lines = [
      '不能安全地再自动走下一步。',
      `卡在候选：${formatPair(detail.stuck)}`,
      `select 已改模型：${detail.selectChanged ? '是' : '否'}`,
      `投递是否发生：${detail.delivered ? '是' : '否'}`,
      `最后一次错误：${detail.errorText}`,
      '未退回主会话模型。',
      '任务已标为受阻。',
    ]
    if (detail.extra !== undefined && detail.extra !== '') lines.push(detail.extra)
    const skipped = formatSkipped(run)
    if (skipped.length > 0) {
      lines.push('被熔断跳过的候选（没试过）：')
      lines.push(...skipped)
    }
    await markBlocked(run)
    await writeReport(run, childId, '模型切换受阻', lines.join('\n'))
  }

  const stopExhausted = async (run: ChildModelRun, childId: string): Promise<void> => {
    commitPending(run)
    run.phase = 'stopped'
    clearWait(childId)
    const last = run.failures[run.failures.length - 1]
    const lines = [
      '候选已用完，已停止。',
      '试过：',
      ...run.failures.map(formatFailure),
    ]
    const skipped = formatSkipped(run)
    if (skipped.length > 0) {
      lines.push('被熔断跳过的候选（没试过）：')
      lines.push(...skipped)
    }
    lines.push(
      `最后一次错误：${last ? `${last.code} ${last.message}` : ''}`,
      '未退回主会话模型。',
      '未再投递继续。',
      '任务已标为受阻，等待用户决定。',
    )
    await markBlocked(run)
    await writeReport(run, childId, '模型切换受阻', lines.join('\n'))
  }

  const waitTimeoutMs = deps.waitPolicy?.timeoutMs ?? WAIT_TIMEOUT_MS
  const waitPollMs = deps.waitPolicy?.pollMs ?? WAIT_POLL_MS
  /**
   * 正在等待的会话：since = 开始等的那一刻，scheduled = 已排了下一轮重试或超时结算。
   * 每个会话同时只排一轮，避免每次事件都多排一条重试。
   */
  const waits = new Map<string, { since: number; reason: string; scheduled: boolean }>()

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve()
      return
    }
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })

  /** 等到下一步了：把等待状态清掉（下次卡住重新计时）。 */
  const clearWait = (childId: string): void => {
    waits.delete(childId)
    const run = runs.get(childId)
    if (run !== undefined) run.waitingSince = undefined
  }

  /**
   * 等不到就写「模型切换受阻」并标受阻——这条出口必须有记录。
   * 以前这里是静默 return：不换模型、不写报告、不标受阻，任务表面停在「进行中」。
   */
  const stopWaiting = async (childId: string, reason: string, waitedMs: number): Promise<void> => {
    const run = runs.get(childId)
    if (run === undefined || run.phase !== 'switching' || signal.aborted) return
    run.delivering = true
    try {
      if (signal.aborted || run.phase !== 'switching') return
      commitPending(run)
      const last = run.failures[run.failures.length - 1]
      const extra = [
        `进入切换链路后等了约 ${formatWait(waitedMs)} 仍无法继续：${reason}。`,
        ...(last === undefined ? [] : [`上一轮失败：${last.code} ${last.message}`]),
        '未换模型、未投递继续。',
      ].join('\n')
      await stopUnsafe(run, childId, {
        stuck: run.sequence[run.index]!,
        selectChanged: false,
        delivered: false,
        errorText: `${reason}（等了约 ${formatWait(waitedMs)} 仍未恢复）`,
        extra,
      })
    } finally {
      run.delivering = false
    }
  }

  const retryAfterWait = async (childId: string): Promise<void> => {
    await sleep(waitPollMs)
    const state = waits.get(childId)
    if (state === undefined) return
    state.scheduled = false
    if (signal.aborted) {
      waits.delete(childId)
      return
    }
    const run = runs.get(childId)
    if (run === undefined || run.phase !== 'switching') {
      clearWait(childId)
      return
    }
    await proceed(childId)
  }

  /**
   * 进了切换链路却暂时走不下去（取不到 agents 服务面 / 子会话还没空闲）时的统一出口：
   * 有限等待，超时就写受阻报告并标受阻。禁止静默 return。
   */
  const waitForNext = (childId: string, reason: string): void => {
    const run = runs.get(childId)
    if (run === undefined || signal.aborted) return
    const state = waits.get(childId) ?? { since: Date.now(), reason, scheduled: false }
    state.reason = reason
    waits.set(childId, state)
    run.waitingSince = state.since
    if (state.scheduled) return
    state.scheduled = true
    const waited = Date.now() - state.since
    if (waited >= waitTimeoutMs) {
      waits.delete(childId)
      void stopWaiting(childId, reason, waited).catch(warn)
      return
    }
    void retryAfterWait(childId).catch(warn)
  }

  const proceed = async (childId: string): Promise<void> => {
    const run = runs.get(childId)
    if (run === undefined || run.phase !== 'switching' || run.delivering === true || signal.aborted) return
    if (run.index + 1 >= run.sequence.length) {
      run.delivering = true
      try {
        if (signal.aborted || run.phase !== 'switching') return
        await stopExhausted(run, childId)
      } finally {
        run.delivering = false
      }
      return
    }
    const agents = deps.getAgents()
    if (agents === undefined) {
      // 取不到 agents 面不再静默 return：有限等待，等不到就写受阻报告并标受阻。
      waitForNext(childId, '取不到宿主 agents 服务面')
      return
    }
    const agent = agents.get(childId)
    if (agent === undefined) {
      run.delivering = true
      try {
        if (signal.aborted || run.phase !== 'switching') return
        commitPending(run)
        const stuck = run.sequence[run.index]!
        await stopUnsafe(run, childId, {
          stuck,
          selectChanged: false,
          delivered: false,
          errorText: '没有在线子会话',
        })
      } finally {
        run.delivering = false
      }
      return
    }
    if (agent.status !== 'idle' || agents.get(childId)?.status !== 'idle') {
      // 子会话还没空闲也不再静默丢：有限等待（轮询 + idle 事件都会重试），等不到写受阻报告。
      waitForNext(childId, `子会话还没进入空闲状态（当前 ${String(agents.get(childId)?.status ?? agent.status ?? '未知')}）`)
      return
    }
    clearWait(childId)
    run.delivering = true
    let successReport: { title: string; body: string } | undefined
    try {
      if (signal.aborted || run.phase !== 'switching') return
      const modelApi = agent.model
      if (modelApi === undefined || typeof modelApi.select !== 'function') {
        commitPending(run)
        await stopUnsafe(run, childId, {
          stuck: run.sequence[run.index]!,
          selectChanged: false,
          delivered: false,
          errorText: '宿主没有 agent.model.select',
          extra: '宿主没有 agent.model.select。',
        })
        return
      }
      const from = run.sequence[run.index]!
      const failure = run.pending
      let chosen = -1
      let selectError: unknown
      const skipped: RoleModelCandidate[] = []
      for (let index = run.index + 1; index < run.sequence.length; index++) {
        if (signal.aborted || run.phase !== 'switching') return
        const candidate = run.sequence[index]!
        // 熔断中的候选跳过：刚坏过的模型别立刻再撞一次。跳过的记下来，报告里写明。
        if (isTripped(deps.breakers, candidate.provider, candidate.model)) {
          skipped.push(candidate)
          continue
        }
        try {
          // 强度按候选能力给：换过去的候选支持 medium 才带这一项；不支持（或查不到）
          // 就不带——硬传一档它不认的强度会当场死在 select 上（UNSUPPORTED_REASONING_EFFORT）。
          const effort = await childReasoningEffortOption(deps.getLlm(), candidate, signal)
          await modelApi.select({
            provider: candidate.provider,
            model: candidate.model,
            ...(effort === undefined ? {} : { reasoningEffort: effort }),
          })
          chosen = index
          break
        } catch (error) {
          selectError = error
        }
      }
      if (signal.aborted || run.phase !== 'switching') return
      if (chosen < 0) {
        commitPending(run)
        rememberSkipped(run, skipped)
        const allSkipped = skipped.length > 0 && selectError === undefined
        await stopUnsafe(run, childId, {
          stuck: run.sequence[run.index + 1] ?? from,
          selectChanged: false,
          delivered: false,
          errorText: allSkipped
            ? `剩下的候选都在熔断中：${skipped.map(formatPair).join('、')}`
            : selectError instanceof Error ? selectError.message : String(selectError),
          extra: allSkipped ? '剩余候选全部处于熔断中，未能切换。' : undefined,
        })
        return
      }
      rememberSkipped(run, skipped)
      const to = run.sequence[chosen]!
      const parent = agents.get(run.parentSessionId)
      if (parent === undefined) {
        commitPending(run)
        run.index = chosen
        await stopUnsafe(run, childId, {
          stuck: to,
          selectChanged: true,
          delivered: false,
          errorText: '没有在线父会话',
          extra: '已改模型，未能取得在线父会话，未投递。',
        })
        return
      }
      const text = `已从 ${from.provider}/${from.model} 换到 ${to.provider}/${to.model}，继续原任务。`
      const subagents = deps.getSubagents()
      if (subagents?.sendMessage === undefined) {
        commitPending(run)
        run.index = chosen
        await stopUnsafe(run, childId, {
          stuck: to,
          selectChanged: true,
          delivered: false,
          errorText: '宿主缺少向子会话投递的能力',
        })
        return
      }
      try {
        await subagents.sendMessage(parent, childId, [{ type: 'text', text }], { signal })
      } catch (error) {
        commitPending(run)
        run.index = chosen
        await stopUnsafe(run, childId, {
          stuck: to,
          selectChanged: true,
          delivered: false,
          errorText: error instanceof Error ? error.message : String(error),
        })
        return
      }
      commitPending(run)
      run.index = chosen
      run.phase = 'armed'
      run.failedTurn = undefined
      clearWait(childId)
      const reported = failure ?? run.failures[run.failures.length - 1]
      const statusLine = reported?.status !== undefined ? `状态：${reported.status}\n` : ''
      const breakerState = deps.breakers?.get(breakerKey(from.provider, from.model))
      const breakerLine = breakerState === undefined
        ? undefined
        : `熔断：${formatBreakerLine(from.provider, from.model, breakerState)}`
      const skippedLines = formatSkipped(run)
      successReport = {
        title: '模型切换',
        body: [
          `已从 ${from.provider}/${from.model} 换到 ${to.provider}/${to.model}。`,
          `错误码：${reported?.code ?? ''}`,
          `${statusLine}错误信息：${reported?.message ?? ''}`,
          ...(breakerLine === undefined ? [] : [breakerLine]),
          ...(skippedLines.length === 0 ? [] : ['被熔断跳过的候选（没试过）：', ...skippedLines]),
          `本次序列（本次随机起点轮转后的实际顺序）：${formatSequence(run.sequence)}`,
          `已经放弃的前缀：${formatSequence(run.sequence.slice(0, chosen))}`,
          '未退回主会话模型。',
        ].join('\n'),
      }
    } finally {
      run.delivering = false
    }
    if (successReport !== undefined && !signal.aborted) {
      await writeReport(run, childId, successReport.title, successReport.body)
    }
  }

  const arm = (childId: string, run: ChildModelRun, turn: number, failure: ChildModelFailure): void => {
    run.phase = 'switching'
    run.failedTurn = turn
    run.pending = failure
    // 新一次失败：等待计时重新开始（上一轮的等待不算数）。
    clearWait(childId)
  }

  return {
    async onSessionEvent(session: unknown, event: unknown): Promise<void> {
      const childId = sessionIdOf(session)
      const run = runs.get(childId)
      if (run === undefined || run.phase === 'stopped' || signal.aborted) return
      if (typeof event !== 'object' || event === null) return
      // 宿主的 session/event 载荷：{ type, seq, time, data }——轮次号与结束原因都在 data 里
      // （官方契约 SessionEvent = {type, seq, time, data: SessionEventMap[K]}）。
      const record = event as { type?: unknown; data?: unknown }
      const data = (typeof record.data === 'object' && record.data !== null
        ? record.data
        : {}) as { turn?: unknown; reason?: unknown }
      if (record.type === 'turn/start') {
        if (
          (run.phase === 'switching' || run.phase === 'checking')
          && typeof data.turn === 'number'
          && run.failedTurn !== undefined
          && data.turn > run.failedTurn
        ) {
          run.phase = 'armed'
          run.pending = undefined
          run.failedTurn = undefined
        }
        return
      }
      if (record.type !== 'turn/end' || run.phase !== 'armed') return
      const reason = data.reason
      if (typeof reason !== 'object' || reason === null) return
      if ((reason as { kind?: unknown }).kind !== 'error') return
      const error = (reason as { error?: unknown }).error
      if (typeof error !== 'object' || error === null) return
      const turnError = error as TurnError
      const current = run.sequence[run.index]
      if (current === undefined) return
      const kind = classifyTurnError(turnError)
      const turn = typeof data.turn === 'number' ? data.turn : 0
      const failure = toFailure(current, turnError)
      if (kind === 'invalid-request') {
        // 先标 checking，避免清单还没读完时 idle 事件走 proceed 把「在清单里」的 id 换掉。
        run.phase = 'checking'
        run.failedTurn = turn
        run.pending = failure
        const verdict = await modelListed(deps.getLlm(), current.provider, current.model)
        const latest = runs.get(childId)
        if (latest === undefined || latest.phase !== 'checking' || latest.failedTurn !== turn || signal.aborted) return
        if (verdict === 'present') {
          // 模型确认还在目录里：它是好的，不熔断（顺手清掉可能存在的旧熔断记录）。
          clearBreaker(deps.breakers, current.provider, current.model)
          latest.phase = 'armed'
          latest.pending = undefined
          latest.failedTurn = undefined
          return
        }
        if (verdict === 'missing') {
          // 模型不在目录里：它用不了，记一次熔断再换下一个。
          trip(current, turnError)
          latest.phase = 'switching'
          await proceed(childId)
          return
        }
        // 目录读不到：无法确认模型是否还在目录里（不算「模型仍在目录里」），记一次短熔断，
        // 但仍不切换——留在原模型让它自己重试。
        trip(current, turnError)
        latest.phase = 'armed'
        latest.pending = undefined
        latest.failedTurn = undefined
        return
      }
      // 这一轮模型用不了：记一次熔断（按错误类别给时长）再换下一个。
      trip(current, turnError)
      arm(childId, run, turn, failure)
      await proceed(childId)
    },

    async onAgentStatus(payload: unknown): Promise<void> {
      if (typeof payload !== 'object' || payload === null || signal.aborted) return
      const record = payload as { agent?: unknown; status?: unknown }
      if (record.status !== 'idle') return
      const childId = agentIdOf(record.agent)
      if (childId === '') return
      await proceed(childId)
    },

    async onAgentsAvailable(): Promise<void> {
      if (signal.aborted) return
      const pending = [...runs.keys()]
      for (const childId of pending) {
        // 服务面刚就绪：把等待重新计时，别拿之前等的时间直接判超时。
        clearWait(childId)
        await proceed(childId)
      }
    },
  }
}
