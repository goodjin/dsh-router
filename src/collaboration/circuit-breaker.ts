/**
 * 模型熔断：某个模型出错后，在一段熔断期内把它从候选轮转与回退链里剔掉。
 *
 * 粒度按「提供方 + 模型」逐个记（不是按通道）：同一通道里某个模型坏了，不影响同通道
 * 其他模型。
 *
 * 时长按错误类别分档（凭据不会自己好 vs 限流要等 vs 连接抖动很快就能再试），
 * 表集中在 BREAKER_DURATIONS 一处，便于以后调。
 *
 * 状态在宿主进程内存里（挂在共享 runtime 面上，与 childModelRuns 同样接法），不落盘：
 * 宿主重启即清空——有意的简化，熔断只是优化，不该拖累任务。
 * 到期自动恢复：判断按 now 比较，不做半开探测、不起后台定时器。
 */

/** 熔断时长表（毫秒）：错误类别 → 熔断时长。集中一处，便于以后调。 */
export const BREAKER_DURATIONS = {
  /** 鉴权类：凭据不会自己好，别反复去撞。 */
  auth: 30 * 60_000,
  /** 配额 / 限流：等一会儿再试。 */
  quota: 5 * 60_000,
  /** 传输 / 连接 / 超时 / 服务端抖动：很快就能再试。 */
  transport: 60_000,
  /** 其余（上下文超限、空回复、未知错等）：短熔断。 */
  other: 2 * 60_000,
} as const

/** 熔断时长上限（毫秒）：错误里带的 Retry-After 超过它就截到它。 */
export const BREAKER_MAX_DURATION_MS = BREAKER_DURATIONS.auth

/** 熔断类别（= 时长表的键）。 */
export type BreakerCategory = keyof typeof BREAKER_DURATIONS

/** 单个模型的熔断状态。 */
export interface BreakerState {
  /** 熔断到什么时候（epoch 毫秒）。 */
  until: number
  /** 触发熔断的错误码。 */
  code: string
  /** 触发熔断的错误类别（决定时长）。 */
  category: BreakerCategory
  /** 熔断时长（毫秒）。 */
  durationMs: number
  /** 触发熔断的错误信息（截断存，便于人看）。 */
  message?: string
}

/** 熔断表：键 = `provider\0model`，值 = 熔断状态。宿主进程内存，不落盘。 */
export type BreakerTable = Map<string, BreakerState>

const AUTH_CODES = new Set(['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL'])
const QUOTA_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT'])
const TRANSPORT_CODES = new Set(['TRANSPORT', 'TIMEOUT', 'SERVER'])

/** 熔断表键：提供方 + 模型（用 \0 分隔，避免拼接歧义）。 */
export function breakerKey(provider: string, model: string): string {
  return `${provider}\0${model}`
}

/** 错误里可能带的 Retry-After（毫秒）：宿主给的是 providerRetryAfterMs，也认常见别名。 */
function retryAfterMsOf(error: {
  providerRetryAfterMs?: unknown
  retryAfterMs?: unknown
  retryAfter?: unknown
}): number | undefined {
  const ms = error.providerRetryAfterMs ?? error.retryAfterMs
  if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) return ms
  // retryAfter 常见单位是秒。
  const seconds = error.retryAfter
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  return undefined
}

/**
 * 错误类别 → 熔断时长档。
 *
 * - 鉴权类（AUTH / INVALID_CREDENTIAL / MISSING_CREDENTIAL）→ auth：凭据不会自己好。
 * - 配额 / 限流（QUOTA / ACCOUNT_QUOTA / RATE_LIMIT、HTTP 429、status 429）→ quota。
 * - 传输 / 连接 / 超时 / 服务端（TRANSPORT / TIMEOUT / SERVER、HTTP 5xx、status 5xx）→ transport。
 * - 其余（上下文超限、空回复、未知错、其它 HTTP_* 等）→ other。
 */
export function classifyBreakerCategory(error: {
  code?: unknown
  status?: unknown
}): BreakerCategory {
  const code = typeof error.code === 'string' ? error.code : ''
  if (AUTH_CODES.has(code)) return 'auth'
  if (QUOTA_CODES.has(code)) return 'quota'
  if (TRANSPORT_CODES.has(code)) return 'transport'
  const status = typeof error.status === 'number' ? error.status : undefined
  if (code === 'HTTP_429' || status === 429) return 'quota'
  if (/^HTTP_5\d\d$/.test(code)) return 'transport'
  if (status !== undefined && status >= 500 && status <= 599) return 'transport'
  return 'other'
}

/**
 * 熔断时长（毫秒）：按类别取表；配额类若错误里带 Retry-After 则以它为准（上限 30 分钟）。
 */
export function breakerDurationMs(
  category: BreakerCategory,
  retryAfterMs?: number,
): number {
  if (category === 'quota' && retryAfterMs !== undefined && retryAfterMs > 0) {
    return Math.min(retryAfterMs, BREAKER_MAX_DURATION_MS)
  }
  return BREAKER_DURATIONS[category]
}

/**
 * 记一次熔断：按「提供方 + 模型」写进表，返回写入的状态。
 *
 * 同一个模型再次出错时覆盖（新的 until 更晚就以新的为准——出错就在延长，不缩短）。
 */
export function tripBreaker(
  table: BreakerTable,
  provider: string,
  model: string,
  error: { code?: unknown; status?: unknown; message?: unknown; providerRetryAfterMs?: unknown; retryAfterMs?: unknown; retryAfter?: unknown },
  now: number = Date.now(),
): BreakerState {
  const category = classifyBreakerCategory(error)
  const durationMs = breakerDurationMs(category, retryAfterMsOf(error))
  const code = typeof error.code === 'string' ? error.code : ''
  const message = typeof error.message === 'string' ? error.message : ''
  const state: BreakerState = { until: now + durationMs, code, category, durationMs }
  if (message !== '') state.message = message.slice(0, 200)
  table.set(breakerKey(provider, model), state)
  return state
}

/** 清掉某个模型的熔断记录（确认模型是好的之后用）。 */
export function clearBreaker(
  table: BreakerTable | undefined,
  provider: string,
  model: string,
): void {
  if (table === undefined) return
  table.delete(breakerKey(provider, model))
}

/** 这个模型此刻是否仍在熔断期（到期即自动恢复）。 */
export function isTripped(
  table: BreakerTable | undefined,
  provider: string,
  model: string,
  now: number = Date.now(),
): boolean {
  if (table === undefined) return false
  const state = table.get(breakerKey(provider, model))
  if (state === undefined) return false
  return state.until > now
}

/** 表里此刻仍在熔断期的条目（给报告用）。 */
export function activeBreakers(
  table: BreakerTable | undefined,
  now: number = Date.now(),
): BreakerState[] {
  if (table === undefined) return []
  return [...table.values()].filter((state) => state.until > now)
}

/** 熔断到什么时候：人可读（本地时区）。 */
export function formatUntil(until: number): string {
  const date = new Date(until)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** 熔断时长：人可读（分钟 / 秒）。 */
export function formatDuration(durationMs: number): string {
  if (durationMs >= 60_000) {
    const minutes = durationMs / 60_000
    return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} 分钟`
  }
  return `${Math.round(durationMs / 1000)} 秒`
}

/** 一行熔断说明：哪个模型、哪类错、熔断到什么时候。 */
export function formatBreakerLine(
  provider: string,
  model: string,
  state: BreakerState,
): string {
  const code = state.code === '' ? '(无错误码)' : state.code
  return `${provider}/${model}：code=${code} 类别=${state.category} 熔断 ${formatDuration(state.durationMs)}，至 ${formatUntil(state.until)}`
}
