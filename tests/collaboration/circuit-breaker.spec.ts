/**
 * 模型熔断表：按错误类别给不同熔断时长（鉴权 30 分钟 / 配额 5 分钟 / 传输 60 秒 / 其余 2 分钟）。
 */

import { describe, expect, it } from 'vitest'

import {
  BREAKER_DURATIONS,
  breakerDurationMs,
  breakerKey,
  classifyBreakerCategory,
  clearBreaker,
  formatBreakerLine,
  isTripped,
  tripBreaker,
  type BreakerTable,
} from '../../src/collaboration/circuit-breaker.ts'

const NOW = 1_800_000_000_000

describe('熔断时长表：不同错误类别不同时长', () => {
  it('鉴权类 → 30 分钟（凭据不会自己好）', () => {
    for (const code of ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL']) {
      expect(classifyBreakerCategory({ code })).toBe('auth')
      expect(breakerDurationMs('auth')).toBe(30 * 60_000)
    }
  })

  it('配额 / 限流 → 5 分钟（含 HTTP 429 与 status 429）', () => {
    for (const code of ['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'HTTP_429']) {
      expect(classifyBreakerCategory({ code })).toBe('quota')
      expect(breakerDurationMs('quota')).toBe(5 * 60_000)
    }
    expect(classifyBreakerCategory({ code: 'WEIRD', status: 429 })).toBe('quota')
  })

  it('配额类带 Retry-After 时以它为准，上限 30 分钟', () => {
    const table: BreakerTable = new Map()
    const short = tripBreaker(table, 'p', 'm', { code: 'RATE_LIMIT', providerRetryAfterMs: 90_000 }, NOW)
    expect(short.durationMs).toBe(90_000)
    const long = tripBreaker(table, 'p', 'm2', { code: 'RATE_LIMIT', providerRetryAfterMs: 60 * 60_000 }, NOW)
    expect(long.durationMs).toBe(30 * 60_000)
    const seconds = tripBreaker(table, 'p', 'm3', { code: 'RATE_LIMIT', retryAfter: 120 }, NOW)
    expect(seconds.durationMs).toBe(120_000)
    // 非配额类不看 Retry-After：仍按本类时长。
    const auth = tripBreaker(table, 'p', 'm4', { code: 'AUTH', providerRetryAfterMs: 1000 }, NOW)
    expect(auth.durationMs).toBe(30 * 60_000)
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

  it('时长表集中一处，四档时长与设计一致', () => {
    expect(BREAKER_DURATIONS.auth).toBe(30 * 60_000)
    expect(BREAKER_DURATIONS.quota).toBe(5 * 60_000)
    expect(BREAKER_DURATIONS.transport).toBe(60_000)
    expect(BREAKER_DURATIONS.other).toBe(2 * 60_000)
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

  it('键是提供方+模型；熔断行写明模型、错误码、类别与到期时间', () => {
    expect(breakerKey('a', 'b')).toBe('a\0b')
    const table: BreakerTable = new Map()
    const state = tripBreaker(table, 'p', 'm', { code: 'AUTH', message: '凭证无效' }, NOW)
    const line = formatBreakerLine('p', 'm', state)
    expect(line).toContain('p/m')
    expect(line).toContain('code=AUTH')
    expect(line).toContain('类别=auth')
    expect(line).toContain('30 分钟')
  })
})
