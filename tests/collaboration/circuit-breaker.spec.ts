/**
 * 模型熔断表：明确重置时间优先，配额默认 5 小时，所有时长受 7 天上限约束。
 */

import { describe, expect, it } from 'vitest'

import {
  BREAKER_DURATIONS,
  BREAKER_MAX_DURATION_MS,
  breakerDurationMs,
  breakerKey,
  classifyBreakerCategory,
  clearBreaker,
  formatBreakerLine,
  formatDuration,
  formatUntil,
  isTripped,
  tripBreaker,
  type BreakerTable,
} from '../../src/collaboration/circuit-breaker.ts'

const NOW = 1_800_000_000_000
const HOUR = 60 * 60_000
const DAY = 24 * HOUR

function trip(error: Parameters<typeof tripBreaker>[3]) {
  const table: BreakerTable = new Map()
  return tripBreaker(table, 'p', 'm', error, NOW)
}

describe('熔断时长表：不同错误类别不同默认时长', () => {
  it('鉴权类 → 30 分钟（凭据不会自己好）', () => {
    for (const code of ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL']) {
      expect(classifyBreakerCategory({ code })).toBe('auth')
      expect(breakerDurationMs('auth')).toBe(30 * 60_000)
    }
  })

  it('配额 / 限流 → 默认 5 小时（含 HTTP 429 与 status 429）', () => {
    for (const code of ['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'HTTP_429']) {
      expect(classifyBreakerCategory({ code })).toBe('quota')
      expect(breakerDurationMs('quota')).toBe(5 * HOUR)
    }
    expect(classifyBreakerCategory({ code: 'WEIRD', status: 429 })).toBe('quota')
  })

  it('传输 / 连接 / 超时 / 服务端 5xx → 60 秒', () => {
    for (const code of ['TRANSPORT', 'TIMEOUT', 'SERVER', 'HTTP_500', 'HTTP_503']) {
      expect(classifyBreakerCategory({ code })).toBe('transport')
      expect(breakerDurationMs('transport')).toBe(60_000)
    }
    expect(classifyBreakerCategory({ code: 'WEIRD', status: 502 })).toBe('transport')
  })

  it('其余（上下文超限、空回复、未知错、其它 HTTP_* 等）→ 2 分钟', () => {
    for (const code of [
      'UNKNOWN',
      'EMPTY_RESPONSE',
      'PI_AI_ERROR',
      'STREAM_CLOSED',
      'MALFORMED_RESPONSE',
      'IMAGE_OFFLOAD_REQUIRED',
      'CONTEXT_WINDOW_EXCEEDED',
      'INVALID_REQUEST',
      'HTTP_404',
      'HTTP_400',
    ]) {
      expect(classifyBreakerCategory({ code })).toBe('other')
      expect(breakerDurationMs('other')).toBe(2 * 60_000)
    }
  })

  it('时长表集中一处，四档默认时长与设计一致', () => {
    expect(BREAKER_DURATIONS.auth).toBe(30 * 60_000)
    expect(BREAKER_DURATIONS.quota).toBe(5 * HOUR)
    expect(BREAKER_DURATIONS.transport).toBe(60_000)
    expect(BREAKER_DURATIONS.other).toBe(2 * 60_000)
    expect(BREAKER_MAX_DURATION_MS).toBe(7 * DAY)
  })
})

describe('时长来源优先级：提供方 → 消息 → 类别默认', () => {
  it('providerRetryAfterMs=5 小时 → 熔断 5 小时，不再截到 30 分钟', () => {
    const state = trip({ code: 'RATE_LIMIT', providerRetryAfterMs: 5 * HOUR })
    expect(state.durationMs).toBe(5 * HOUR)
    expect(state.until).toBe(NOW + 5 * HOUR)
    expect(state.durationSource).toBe('provider')
  })

  it('认 retryAfterMs（毫秒）与 retryAfter（秒）', () => {
    expect(trip({ code: 'QUOTA', retryAfterMs: 2 * HOUR }).durationMs).toBe(2 * HOUR)
    const seconds = trip({ code: 'QUOTA', retryAfter: 120 })
    expect(seconds.durationMs).toBe(120_000)
    expect(seconds.durationSource).toBe('provider')
  })

  it('提供方给的明确时长对所有类别都优先于类别默认', () => {
    const auth = trip({ code: 'AUTH', providerRetryAfterMs: 1000 })
    expect(auth.durationMs).toBe(1000)
    expect(auth.durationSource).toBe('provider')
    expect(breakerDurationMs('auth', 5 * HOUR)).toBe(5 * HOUR)
  })

  it('提供方时长优先于消息里的窗口词', () => {
    const state = trip({
      code: 'RATE_LIMIT',
      providerRetryAfterMs: HOUR,
      message: 'weekly limit',
    })
    expect(state.durationMs).toBe(HOUR)
    expect(state.durationSource).toBe('provider')
  })

  it.each([
    ['resets in 5h12m', 5 * HOUR + 12 * 60_000],
    ['5h12m', 5 * HOUR + 12 * 60_000],
    ['3d', 3 * DAY],
    ['45 minutes', 45 * 60_000],
    ['2 hours', 2 * HOUR],
    ['90s', 90_000],
    ['Quota resets in 1 day 2 hours 30 minutes.', DAY + 2 * HOUR + 30 * 60_000],
  ])('消息相对时长 %s → 按明确时长熔断', (message, expected) => {
    const state = trip({ code: 'QUOTA', message })
    expect(state.durationMs).toBe(expected)
    expect(state.until).toBe(NOW + expected)
    expect(state.durationSource).toBe('message')
  })

  it('相对时长优先于同一消息里的绝对时刻', () => {
    const resetAt = new Date(NOW + 4 * HOUR).toISOString()
    const state = trip({ code: 'QUOTA', message: `resets at ${resetAt}; resets in 2h` })
    expect(state.durationMs).toBe(2 * HOUR)
    expect(state.durationSource).toBe('message')
  })

  it('ISO 绝对重置时刻 → 熔断到那一刻', () => {
    const resetAt = NOW + 2 * HOUR
    const state = trip({ code: 'QUOTA', message: `resets at ${new Date(resetAt).toISOString()}` })
    expect(state.until).toBe(resetAt)
    expect(state.durationMs).toBe(2 * HOUR)
    expect(state.durationSource).toBe('message')
  })

  it('epoch 秒绝对重置时刻 → 熔断到那一刻', () => {
    const resetAt = NOW + 3 * HOUR
    const state = trip({ code: 'QUOTA', message: `resets at ${Math.floor(resetAt / 1000)}` })
    expect(state.until).toBe(resetAt)
    expect(state.durationMs).toBe(3 * HOUR)
    expect(state.durationSource).toBe('message')
  })

  it('绝对时刻优先于窗口词', () => {
    const resetAt = NOW + 2 * HOUR
    const state = trip({ code: 'QUOTA', message: `weekly; resets at ${new Date(resetAt).toISOString()}` })
    expect(state.until).toBe(resetAt)
    expect(state.durationMs).toBe(2 * HOUR)
  })

  it('绝对时刻已过 → 回落类别默认，不拿窗口词猜', () => {
    const past = new Date(NOW - HOUR).toISOString()
    const state = trip({ code: 'QUOTA', message: `weekly; resets at ${past}` })
    expect(state.durationMs).toBe(5 * HOUR)
    expect(state.durationSource).toBe('default')
  })

  it.each([
    ['5-hour', 5 * HOUR],
    ['5 hour', 5 * HOUR],
    ['five-hour', 5 * HOUR],
    ['weekly', 7 * DAY],
    ['week limit', 7 * DAY],
    ['7-day', 7 * DAY],
    ['daily', DAY],
    ['day limit', DAY],
    ['per day', DAY],
  ])('消息窗口词 %s → 对应窗口时长', (message, expected) => {
    const state = trip({ code: 'QUOTA', message })
    expect(state.durationMs).toBe(expected)
    expect(state.durationSource).toBe('message')
  })

  it('所有来源都受 7 天上限约束', () => {
    expect(BREAKER_MAX_DURATION_MS).toBe(7 * DAY)
    expect(breakerDurationMs('quota', 8 * DAY)).toBe(7 * DAY)
    expect(trip({ code: 'QUOTA', providerRetryAfterMs: 8 * DAY }).durationMs).toBe(7 * DAY)
    expect(trip({ code: 'QUOTA', message: 'resets in 8d' }).durationMs).toBe(7 * DAY)
    const resetAt = new Date(NOW + 8 * DAY).toISOString()
    expect(trip({ code: 'QUOTA', message: `resets at ${resetAt}` }).durationMs).toBe(7 * DAY)
  })

  it.each([
    'quota exceeded',
    '5',
    '5h12',
    'resets in hours',
    '5 elephants',
    'resets at 2026-02-30T05:00:00Z',
    'request id 1800000000',
  ])('消息没有可用重置信息时不误判：%s', (message) => {
    const state = trip({ code: 'QUOTA', message })
    expect(state.durationMs).toBe(5 * HOUR)
    expect(state.durationSource).toBe('default')
  })

  it('无效提供方字段继续找别名或消息，最后才回落默认', () => {
    expect(trip({
      code: 'QUOTA',
      providerRetryAfterMs: 0,
      retryAfterMs: 2 * HOUR,
    }).durationMs).toBe(2 * HOUR)
    expect(trip({
      code: 'QUOTA',
      providerRetryAfterMs: Number.NaN,
      message: 'resets in 3h',
    }).durationMs).toBe(3 * HOUR)
    expect(trip({ code: 'QUOTA', providerRetryAfterMs: -1 }).durationSource).toBe('default')
  })
})

describe('熔断状态：按提供方+模型逐个记，到期自动恢复', () => {
  it('同通道里某个模型熔断，不影响同通道其它模型', () => {
    const table: BreakerTable = new Map()
    tripBreaker(table, 'deepseek', 'deepseek-chat', { code: 'AUTH' }, NOW)
    expect(isTripped(table, 'deepseek', 'deepseek-chat', NOW)).toBe(true)
    expect(isTripped(table, 'deepseek', 'deepseek-reasoner', NOW)).toBe(false)
    expect(isTripped(table, 'openai', 'deepseek-chat', NOW)).toBe(false)
  })

  it('到期自动恢复（按 now 比较，无后台定时器）', () => {
    const table: BreakerTable = new Map()
    const state = tripBreaker(table, 'p', 'm', { code: 'TIMEOUT' }, NOW)
    expect(state.until).toBe(NOW + 60_000)
    expect(isTripped(table, 'p', 'm', NOW + 59_999)).toBe(true)
    expect(isTripped(table, 'p', 'm', NOW + 60_000)).toBe(false)
  })

  it('再次出错覆盖记录（时长从新的时刻算）', () => {
    const table: BreakerTable = new Map()
    tripBreaker(table, 'p', 'm', { code: 'AUTH' }, NOW)
    const again = tripBreaker(table, 'p', 'm', { code: 'AUTH' }, NOW + 1000)
    expect(again.until).toBe(NOW + 1000 + 30 * 60_000)
    expect(table.size).toBe(1)
  })

  it('清掉熔断：确认模型是好的之后不再拦它', () => {
    const table: BreakerTable = new Map()
    tripBreaker(table, 'p', 'm', { code: 'AUTH' }, NOW)
    clearBreaker(table, 'p', 'm')
    expect(isTripped(table, 'p', 'm', NOW)).toBe(false)
  })

  it('键是提供方+模型；熔断行写明模型、错误码、类别、来源、时长与到期时间', () => {
    expect(breakerKey('a', 'b')).toBe('a\0b')
    const table: BreakerTable = new Map()
    const state = tripBreaker(table, 'p', 'm', { code: 'AUTH', message: '凭证无效' }, NOW)
    const line = formatBreakerLine('p', 'm', state)
    expect(line).toContain('p/m')
    expect(line).toContain('code=AUTH')
    expect(line).toContain('类别=auth')
    expect(line).toContain('来源=类别默认')
    expect(line).toContain('30 分钟')
    expect(line).toContain(`${state.durationMs} 毫秒`)
    expect(line).toContain(formatUntil(state.until))
  })

  it('时长可读格式覆盖小时、组合时长与天', () => {
    expect(formatDuration(5 * HOUR)).toBe('5 小时')
    expect(formatDuration(5 * HOUR + 12 * 60_000)).toBe('5 小时 12 分钟')
    expect(formatDuration(7 * DAY)).toBe('7 天')
  })
})
