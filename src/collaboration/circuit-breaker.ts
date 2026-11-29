/**
 * 模型熔断：某个模型出错后，在一段熔断期内把它从候选轮转与回退链里剔掉。
 *
 * 粒度按「提供方 + 模型」逐个记（不是按通道）：同一通道里某个模型坏了，不影响同通道
 * 其他模型。
 *
 * 时长优先采用提供方或错误消息里的明确重置时间；都认不出时按错误类别取默认值。
 * 时长表集中在 BREAKER_DURATIONS 一处，便于以后调。
 *
 * 状态在宿主进程内存里（挂在共享 runtime 面上，与 childModelRuns 同样接法），不落盘：
 * 宿主重启即清空——有意的简化，熔断只是优化，不该拖累任务。
 * 到期自动恢复：判断按 now 比较，不做半开探测、不起后台定时器。
 */

/** 熔断时长表（毫秒）：错误类别 → 默认熔断时长。集中一处，便于以后调。 */
export const BREAKER_DURATIONS = {
  /** 鉴权类：凭据不会自己好，别反复去撞。 */
  auth: 30 * 60_000,
  /** 配额 / 限流：常见窗口是 5 小时；有明确重置时间时以重置时间为准。 */
  quota: 5 * 60 * 60_000,
  /** 传输 / 连接 / 超时 / 服务端抖动：很快就能再试。 */
  transport: 60_000,
  /** 其余（上下文超限、空回复、未知错等）：短熔断。 */
  other: 2 * 60_000,
} as const

/** 熔断时长上限（毫秒）：周限额级别，所有来源都受这个上限约束。 */
export const BREAKER_MAX_DURATION_MS = 7 * 24 * 60 * 60_000

/** 熔断类别（= 时长表的键）。 */
export type BreakerCategory = keyof typeof BREAKER_DURATIONS

/** 熔断时长的来源。 */
export type BreakerDurationSource = 'provider' | 'message' | 'default'

/** 单个模型的熔断状态。 */
export interface BreakerState {
  /** 熔断到什么时候（epoch 毫秒）。 */
  until: number
  /** 触发熔断的错误码。 */
  code: string
  /** 触发熔断的错误类别（没有明确重置时间时决定默认时长）。 */
  category: BreakerCategory
  /** 熔断时长（毫秒）。 */
  durationMs: number
  /** 时长来源：提供方给的 / 消息解析 / 类别默认。 */
  durationSource: BreakerDurationSource
  /** 触发熔断的错误信息（截断存，便于人看）。 */
  message?: string
}

/** 熔断表：键 = `provider\0model`，值 = 熔断状态。宿主进程内存，不落盘。 */
export type BreakerTable = Map<string, BreakerState>

/** 熔断计算需要读取的错误字段。 */
export interface BreakerError {
  code?: unknown
  status?: unknown
  message?: unknown
  providerRetryAfterMs?: unknown
  retryAfterMs?: unknown
  retryAfter?: unknown
}

const AUTH_CODES = new Set(['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL'])
const QUOTA_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT'])
const TRANSPORT_CODES = new Set(['TRANSPORT', 'TIMEOUT', 'SERVER'])

/** 熔断表键：提供方 + 模型（用 \0 分隔，避免拼接歧义）。 */
export function breakerKey(provider: string, model: string): string {
  return `${provider}\0${model}`
}

function positiveDurationMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function boundedDurationMs(durationMs: number): number {
  return Math.min(durationMs, BREAKER_MAX_DURATION_MS)
}

/** 错误里可能带的 Retry-After（毫秒）：宿主给的是 providerRetryAfterMs，也认常见别名。 */
function retryAfterMsOf(error: BreakerError): number | undefined {
  const ms = positiveDurationMs(error.providerRetryAfterMs) ?? positiveDurationMs(error.retryAfterMs)
  if (ms !== undefined) return ms
  // retryAfter 常见单位是秒。
  const seconds = positiveDurationMs(error.retryAfter)
  if (seconds === undefined) return undefined
  const retryAfterMs = seconds * 1000
  return Number.isFinite(retryAfterMs) ? retryAfterMs : undefined
}

const DURATION_UNIT = String.raw`(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)`
const DURATION_PART = String.raw`(\d+(?:\.\d+)?)\s*${DURATION_UNIT}`
const DURATION_SEQUENCE = String.raw`(?:${DURATION_PART}\s*)+`
const DURATION_SEQUENCE_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}_.+-])(?:${DURATION_PART}\s*)+(?![\p{L}\p{N}_.+-])`,
  'iu',
)
const RESET_RELATIVE_RE = new RegExp(
  String.raw`\b(?:resets?|retry|try\s+again)\s+(?:in|after)\s+(?<duration>${DURATION_SEQUENCE})(?![\p{L}\p{N}_]|\.\d)`,
  'iu',
)
const DURATION_PART_RE = new RegExp(DURATION_PART, 'giu')
const DURATION_UNIT_MS: Record<string, number> = {
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 60 * 60_000,
  hr: 60 * 60_000,
  hrs: 60 * 60_000,
  hour: 60 * 60_000,
  hours: 60 * 60_000,
  d: 24 * 60 * 60_000,
  day: 24 * 60 * 60_000,
  days: 24 * 60 * 60_000,
}

function durationMsOfSequence(sequence: string): number | undefined {
  let total = 0
  for (const match of sequence.matchAll(DURATION_PART_RE)) {
    const amount = Number(match[1])
    const factor = match[2] === undefined ? undefined : DURATION_UNIT_MS[match[2].toLowerCase()]
    if (!Number.isFinite(amount) || amount <= 0 || factor === undefined) return undefined
    total += amount * factor
  }
  return positiveDurationMs(total)
}

/** 消息里的相对时长：优先取 resets in / retry after 后面的完整组合，再认独立时长。 */
function relativeDurationMsOf(message: string): number | undefined {
  const explicit = RESET_RELATIVE_RE.exec(message)?.groups?.duration
  if (explicit !== undefined) {
    const durationMs = durationMsOfSequence(explicit)
    if (durationMs !== undefined) return durationMs
  }
  const sequence = DURATION_SEQUENCE_RE.exec(message)?.[0]
  return sequence === undefined ? undefined : durationMsOfSequence(sequence)
}

const ISO_TIMESTAMP_PATTERN = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})`
const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/i
const ABSOLUTE_RESET_RE = new RegExp(
  String.raw`\bresets?\s+(?:at|on)\s*[:=]?\s*(?<value>${ISO_TIMESTAMP_PATTERN}|\d{10})(?![\p{L}\p{N}_]|\.\d)`,
  'iu',
)
const BARE_ABSOLUTE_RE = new RegExp(
  String.raw`^\s*(?<value>${ISO_TIMESTAMP_PATTERN}|\d{10})\s*$`,
  'iu',
)

/** 严格解析带时区的 ISO 时间戳，避免 Date.parse 把不存在的日期自动顺延。 */
function isoTimestampMs(value: string): number | undefined {
  const match = ISO_TIMESTAMP_RE.exec(value)
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const offsetHour = match[8] === undefined ? 0 : Number(match[8])
  const offsetMinute = match[9] === undefined ? 0 : Number(match[9])
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) {
    return undefined
  }
  const monthEnd = new Date(0)
  monthEnd.setUTCHours(0, 0, 0, 0)
  monthEnd.setUTCFullYear(year, month + 1, 0)
  if (day < 1 || day > monthEnd.getUTCDate()) return undefined
  const timestampMs = Date.parse(value)
  return Number.isFinite(timestampMs) ? timestampMs : undefined
}

/**
 * 消息里的绝对重置时刻。返回 matched 是为了区分「没有绝对时间」与「识别到但已过/无效」：
 * 后者按需求直接回落类别默认，不再拿别的窗口词猜一个更长时间。
 */
function absoluteResetDurationMs(
  message: string,
  now: number,
): { matched: boolean; durationMs?: number } {
  const match = ABSOLUTE_RESET_RE.exec(message) ?? BARE_ABSOLUTE_RE.exec(message)
  const value = match?.groups?.value
  if (value === undefined) return { matched: false }
  const timestampMs = /^\d{10}$/.test(value) ? Number(value) * 1000 : isoTimestampMs(value)
  if (timestampMs === undefined || timestampMs <= now) return { matched: true }
  return { matched: true, durationMs: timestampMs - now }
}

const FIVE_HOUR_WINDOW_RE = /(?<![\p{L}\p{N}])(?:5|five)[ -]?hours?(?![\p{L}\p{N}])/iu
const WEEK_WINDOW_RE = /(?<![\p{L}\p{N}])(?:weekly|week\s+limit|7[ -]?days?)(?![\p{L}\p{N}])/iu
const DAY_WINDOW_RE = /(?<![\p{L}\p{N}])(?:daily|day\s+limit|per\s+day)(?![\p{L}\p{N}])/iu

/** 消息里的额度窗口词。 */
function windowDurationMsOf(message: string): number | undefined {
  if (FIVE_HOUR_WINDOW_RE.test(message)) return 5 * 60 * 60_000
  if (WEEK_WINDOW_RE.test(message)) return BREAKER_MAX_DURATION_MS
  if (DAY_WINDOW_RE.test(message)) return 24 * 60 * 60_000
  return undefined
}

/** 消息时长优先级：相对时长 → 绝对时刻 → 窗口词。 */
function messageDurationMsOf(message: string, now: number): number | undefined {
  const relative = relativeDurationMsOf(message)
  if (relative !== undefined) return relative
  const absolute = absoluteResetDurationMs(message, now)
  if (absolute.matched) return absolute.durationMs
  return windowDurationMsOf(message)
}

/**
 * 错误类别 → 默认熔断时长档。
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
 * 熔断时长（毫秒）：显式 Retry-After 对所有类别都生效；没有显式值时取类别默认。
 * 完整错误对象与消息解析由 tripBreaker 处理。
 */
export function breakerDurationMs(
  category: BreakerCategory,
  retryAfterMs?: number,
): number {
  const explicit = positiveDurationMs(retryAfterMs)
  return explicit === undefined ? BREAKER_DURATIONS[category] : boundedDurationMs(explicit)
}

function resolveBreakerDuration(
  category: BreakerCategory,
  error: BreakerError,
  now: number,
): { durationMs: number; durationSource: BreakerDurationSource } {
  const providerDurationMs = retryAfterMsOf(error)
  if (providerDurationMs !== undefined) {
    return { durationMs: boundedDurationMs(providerDurationMs), durationSource: 'provider' }
  }
  const parsedDurationMs = typeof error.message === 'string' ? messageDurationMsOf(error.message, now) : undefined
  if (parsedDurationMs !== undefined) {
    return { durationMs: boundedDurationMs(parsedDurationMs), durationSource: 'message' }
  }
  return { durationMs: BREAKER_DURATIONS[category], durationSource: 'default' }
}

/**
 * 记一次熔断：按「提供方 + 模型」写进表，返回写入的状态。
 *
 * 同一个模型再次出错时按新错误重算并覆盖（时长从新的时刻算）。
 */
export function tripBreaker(
  table: BreakerTable,
  provider: string,
  model: string,
  error: BreakerError,
  now: number = Date.now(),
): BreakerState {
  const category = classifyBreakerCategory(error)
  const { durationMs, durationSource } = resolveBreakerDuration(category, error, now)
  const code = typeof error.code === 'string' ? error.code : ''
  const message = typeof error.message === 'string' ? error.message : ''
  const state: BreakerState = { until: now + durationMs, code, category, durationMs, durationSource }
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

/** 熔断时长：人可读（天 / 小时 / 分钟 / 秒）。 */
export function formatDuration(durationMs: number): string {
  let remainingSeconds = Math.max(0, Math.round(durationMs / 1000))
  const days = Math.floor(remainingSeconds / 86_400)
  remainingSeconds %= 86_400
  const hours = Math.floor(remainingSeconds / 3600)
  remainingSeconds %= 3600
  const minutes = Math.floor(remainingSeconds / 60)
  const seconds = remainingSeconds % 60
  const parts: string[] = []
  if (days > 0) parts.push(`${days} 天`)
  if (hours > 0) parts.push(`${hours} 小时`)
  if (minutes > 0) parts.push(`${minutes} 分钟`)
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds} 秒`)
  return parts.join(' ')
}

const DURATION_SOURCE_LABELS: Record<BreakerDurationSource, string> = {
  provider: '提供方给的',
  message: '消息解析',
  default: '类别默认',
}

/** 熔断计时说明：来源、时长与到期时刻，日志和报告共用。 */
export function formatBreakerTiming(state: BreakerState): string {
  return `来源=${DURATION_SOURCE_LABELS[state.durationSource]} 时长=${formatDuration(state.durationMs)}（${state.durationMs} 毫秒），至 ${formatUntil(state.until)}`
}

/** 一行熔断说明：哪个模型、哪类错、时长来源、熔断多久、到什么时候。 */
export function formatBreakerLine(
  provider: string,
  model: string,
  state: BreakerState,
): string {
  const code = state.code === '' ? '(无错误码)' : state.code
  return `${provider}/${model}：code=${code} 类别=${state.category} ${formatBreakerTiming(state)}`
}
