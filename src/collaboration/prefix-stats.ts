/**
 * 前缀一致性与缓存统计（方案 B 第二块，2026-12-22 起）。
 *
 * 监听挂在预设作用域的 context.ts apply()（不是根服务）：`llm/stream` 拿本次请求的
 * messages 与 tools，`session/event` 拿助手消息 usage 与 compaction/start|end。
 *
 * 口径（设计 §5）：
 * - 请求指纹：tools 的名字/参数 schema 与 messages 文本按稳定顺序（对象键排序、数组保序）
 *   拼成字节（tools 在前、messages 在后，逐条换行分隔）→ 追加新消息时旧字节是新的前缀；
 *   sha256 只是标识，公共前缀字节数 = 与上一次请求字节的公共前缀长度。
 * - stablePrefixRatio = 公共前缀字节 / 上一次请求总字节（第一次没有比值）。
 * - 正常步骤前缀一致率 = ratio === 1 的次数 / 有比值的次数；变化点为 rules / safety /
 *   compaction 的步骤不计入「正常」，单独按变化点计数。
 * - 用量：只记助手消息 usage 的 inputTokens（已是未缓存量，不再减 cacheRead）、
 *   cacheReadTokens、cacheWriteTokens；没有 usage 就不记样本，不估算冒充账单。
 * - 压缩：compaction/start 记发起；compaction/end 带 error 记失败，error 含「not smaller」
 *   再单独记 notSmaller；router_compact 因缩减 <50% 被拒单独计数（不算失败）。
 * - 变化点枚举只有：rules / safety / tools / time-context / compaction / tail / unknown。
 * - 工具表：每个会话第一次见到 tools 时记字节长度与 sha256（可选 tokenMeter 估算），
 *   每个会话只记一次；不写 schema 原文。
 * - 不把请求正文、工具参数、消息文本写进统计对象或统计文件。进程内按 sessionId 累计；
 *   可选追加 `<dataDir>/collaboration/prefix-stats/<sha256(sessionId)>.jsonl`（只追加，
 *   每行只含时间、比值、用量、变化点名、estimate 类型等小对象）。
 */

import { createHash } from 'node:crypto'
import { appendFileSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { isValidSessionId } from './path-guard.ts'

const NAMESPACE = 'collaboration'
const STATS_DIR = 'prefix-stats'

/** 变化点枚举（只允许这些；不把消息正文写进原因）。 */
export const CHANGE_POINTS = ['rules', 'safety', 'tools', 'time-context', 'compaction', 'tail', 'unknown'] as const
export type ChangePoint = (typeof CHANGE_POINTS)[number]

/** 单条请求的公开结果形状（GET 路由与测试用）。 */
export interface PrefixStatsSnapshot {
  sessionId: string
  requests: number
  prefix: {
    compared: number
    exact: number
    /** ratio === 1 的次数 / 有比值的次数（总一致率）。 */
    stablePrefixRatio: number | null
    average: number | null
    last: number | null
    /** 排除 rules / safety / compaction 变化点后的「正常步骤」一致率。 */
    normal: {
      compared: number
      exact: number
      stablePrefixRatio: number | null
      average: number | null
    }
  }
  usage: {
    inputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    totalTokens: number
    samples: number
  }
  compaction: {
    /** 宿主摘要器的 compaction/start|end（不含 router_compact 自己写的 id）。 */
    started: number
    succeeded: number
    failed: number
    notSmaller: number
    /** 宿主摘要器失败率 = failed / started（无发起为 null）。 */
    failureRate: number | null
    /** router_compact 自交接单独计数（含缩减 <50% 被拒，不算宿主失败）。 */
    selfHandoffRejected: number
    self: {
      started: number
      succeeded: number
      failed: number
      notSmaller: number
      rejectedBelowThreshold: number
    }
  }
  tools: { bytes: number; sha256: string } | null
  changes: Record<ChangePoint, number>
  lastChange: ChangePoint | null
}

export interface PrefixStatsService {
  /** 观察一次模型请求（llm/stream 的参数）。只统计主对话请求；带 purpose 的辅助调用忽略。 */
  observeRequest(options: unknown): void
  /** 观察会话事件：assistant/message 的 usage 与 compaction/start|end。 */
  observeSessionEvent(session: unknown, event: unknown): void
  /** 规则快照刷新 / 安全收紧导致系统提示词文本变化（由 session-rules 通知）。 */
  noteChange(sessionId: string, change: 'rules' | 'safety'): void
  /** 自交接因缩减 <50% 被拒（不算失败）。 */
  noteSelfHandoffRejected(sessionId: string | undefined): void
  /** 登记 router_compact 自己写的 compactionId（在 append compaction/start 前调用；用于和宿主摘要器分开计数）。 */
  noteSelfCompactionId(sessionId: string | undefined, compactionId: string): void
  /** 取某会话累计统计（无记录返回全零，不含任何原文）。 */
  snapshot(sessionId: string): PrefixStatsSnapshot
}

export interface PrefixStatsDeps {
  /** 插件数据根（可选）：给了就追加 jsonl；不给只留进程内。 */
  dataDir?: string
  now?: () => number
}

/** 稳定 JSON：对象键按字典序排序、数组保序、undefined 字段省略。 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).filter((key) => obj[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',')}}`
}

/** sha256 十六进制。 */
export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex')
}

/** 请求字节构造：tools 在前，messages 在后（逐条换行分隔，追加消息时旧字节保持为前缀）。 */
export function buildRequestBytes(input: { messages?: unknown; tools?: unknown; system?: unknown }): {
  bytes: Buffer
  toolsJson: string
  messages: unknown[]
  systemJson: string
} {
  const tools = Array.isArray(input.tools) ? input.tools : []
  const messages = Array.isArray(input.messages) ? input.messages : []
  const toolsJson = stableStringify(tools)
  // 兼容 one-shot 的 system 槽（loop-built 请求 system 恒 undefined，系统提示词在 messages[0]）；
  // system 放在 header 最前，system 或 tools 变化都让公共前缀在 header 处截断。
  const systemJson = stableStringify(input.system ?? null)
  const parts: Buffer[] = [Buffer.from(`system:${systemJson}\ntools:${toolsJson}\nmessages:\n`, 'utf8')]
  for (let i = 0; i < messages.length; i += 1) {
    if (i > 0) parts.push(Buffer.from('\n', 'utf8'))
    parts.push(Buffer.from(stableStringify(messages[i]), 'utf8'))
  }
  return { bytes: Buffer.concat(parts), toolsJson, messages, systemJson }
}

/** 两段字节的公共前缀长度。 */
export function commonPrefixBytes(previous: Buffer, current: Buffer): number {
  const max = Math.min(previous.length, current.length)
  let index = 0
  while (index < max && previous[index] === current[index]) index += 1
  return index
}

function messageSystemHash(systemJson: string, messages: readonly unknown[]): string {
  return sha256Hex(stableStringify({ system: systemJson, first: messages.length === 0 ? null : messages[0] }))
}

/**
 * 宿主 dsh-time-context 注入的报时消息文本特征：
 * `<system-reminder>\nTime sampled while preparing turn N, step M: ...`。
 * llm/stream 的 RequestUserInput 不带 source 字段，所以按内容特征识别；若运行时保留了
 * durable Message 的 source.kind === 'time-context' 也认。
 */
const TIME_CONTEXT_TEXT_RE = /Time sampled while preparing turn \d+, step \d+:/

function isTimeContextMessage(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false
  const source = (message as { source?: unknown }).source
  if (typeof source === 'object' && source !== null && (source as { kind?: unknown }).kind === 'time-context') return true
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const b = block as { type?: unknown; text?: unknown }
    if (b.type === 'text' && typeof b.text === 'string' && TIME_CONTEXT_TEXT_RE.test(b.text)) return true
  }
  return false
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function zeroChanges(): Record<ChangePoint, number> {
  return { rules: 0, safety: 0, tools: 0, 'time-context': 0, compaction: 0, tail: 0, unknown: 0 }
}

interface SessionStatsState {
  requests: number
  ratioCount: number
  ratioExact: number
  ratioSum: number
  lastRatio: number | null
  normalRatioCount: number
  normalRatioExact: number
  normalRatioSum: number
  usage: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; samples: number }
  compaction: { started: number; succeeded: number; failed: number; notSmaller: number; self: { started: number; succeeded: number; failed: number; notSmaller: number; rejectedBelowThreshold: number } }
  selfCompactionIds: Set<string>
  tools: { bytes: number; sha256: string } | null
  changes: Record<ChangePoint, number>
  lastChange: ChangePoint | null
  last: {
    bytes: Buffer
    toolsJson: string
    systemHash: string
    messageCount: number
  } | undefined
  pendingChanges: Array<'rules' | 'safety'>
  compactionPending: boolean
}

function emptyState(): SessionStatsState {
  return {
    requests: 0,
    ratioCount: 0,
    ratioExact: 0,
    ratioSum: 0,
    lastRatio: null,
    normalRatioCount: 0,
    normalRatioExact: 0,
    normalRatioSum: 0,
    usage: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, samples: 0 },
    compaction: { started: 0, succeeded: 0, failed: 0, notSmaller: 0, self: { started: 0, succeeded: 0, failed: 0, notSmaller: 0, rejectedBelowThreshold: 0 } },
    selfCompactionIds: new Set(),
    tools: null,
    changes: zeroChanges(),
    lastChange: null,
    last: undefined,
    pendingChanges: [],
    compactionPending: false,
  }
}

const NORMAL_EXCLUDED: ReadonlySet<ChangePoint> = new Set(['rules', 'safety', 'compaction'])

/** 创建前缀统计服务（进程内累计 + 可选 jsonl 追加）。 */
export function createPrefixStatsService(deps: PrefixStatsDeps = {}): PrefixStatsService {
  const now = deps.now ?? (() => Date.now())
  const sessions = new Map<string, SessionStatsState>()

  const stateOf = (sessionId: string): SessionStatsState => {
    let state = sessions.get(sessionId)
    if (state === undefined) {
      state = emptyState()
      sessions.set(sessionId, state)
    }
    return state
  }

  /** 追加一行小对象到该会话的 jsonl（只追加、不改旧行；不含正文）。失败静默不影响请求路径。 */
  const persist = (sessionId: string, line: Record<string, unknown>): void => {
    if (deps.dataDir === undefined || deps.dataDir === '' || !isValidSessionId(sessionId)) return
    try {
      const base = join(deps.dataDir, NAMESPACE)
      const dir = join(base, STATS_DIR)
      for (const path of [base, dir]) {
        try {
          const stat = lstatSync(path)
          if (stat.isSymbolicLink()) return
        } catch { /* 不存在：下面 mkdir 创建 */ }
      }
      mkdirSync(dir, { recursive: true })
      const file = join(dir, `${sha256Hex(sessionId)}.jsonl`)
      appendFileSync(file, `${JSON.stringify(line)}\n`, 'utf8')
    } catch { /* 统计落盘失败不影响主流程 */ }
  }

  const classify = (
    state: SessionStatsState,
    current: { toolsJson: string; systemHash: string; messages: unknown[] },
    ratio: number | undefined,
  ): ChangePoint | null => {
    if (state.last === undefined) return null
    const previous = state.last
    const hadCompaction = state.compactionPending
    state.compactionPending = false
    if (current.toolsJson !== previous.toolsJson) return 'tools'
    if (current.systemHash !== previous.systemHash) {
      const pending = state.pendingChanges
      state.pendingChanges = []
      const last = pending[pending.length - 1]
      return last === 'safety' ? 'safety' : 'rules'
    }
    if (ratio === 1) {
      const appended = current.messages.slice(previous.messageCount)
      if (appended.length === 0) return null // 完全相同请求（重试）：没有变化点
      if (appended.some(isTimeContextMessage)) return 'time-context'
      return 'tail'
    }
    if (hadCompaction) return 'compaction'
    if (current.messages.length < previous.messageCount) return 'compaction'
    return 'unknown'
  }

  const observeRequest = (raw: unknown): void => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
    const options = raw as Record<string, unknown>
    // 辅助调用（压缩摘要、标题生成等带 purpose）不是会话相邻请求，不计入前缀统计。
    if (typeof options.purpose === 'string' && options.purpose !== '') return
    const sessionId = options.sessionId
    if (!isValidSessionId(sessionId)) return
    const state = stateOf(sessionId)
    const built = buildRequestBytes({ messages: options.messages, tools: options.tools, system: options.system })
    const systemHash = messageSystemHash(built.systemJson, built.messages)
    const ratio = state.last === undefined || state.last.bytes.length === 0
      ? undefined
      : commonPrefixBytes(state.last.bytes, built.bytes) / state.last.bytes.length
    const change = classify(state, { toolsJson: built.toolsJson, systemHash, messages: built.messages }, ratio)
    state.requests += 1
    if (ratio !== undefined) {
      state.ratioCount += 1
      state.ratioSum += ratio
      state.lastRatio = ratio
      if (ratio === 1) state.ratioExact += 1
      if (change === null || !NORMAL_EXCLUDED.has(change)) {
        state.normalRatioCount += 1
        state.normalRatioSum += ratio
        if (ratio === 1) state.normalRatioExact += 1
      }
    }
    if (change !== null) {
      state.changes[change] += 1
      state.lastChange = change
    }
    // 工具表：每个会话第一次见到 tools 时记一次（字节长度 + sha256，可选估算）；不写原文。
    if (state.tools === null && Array.isArray(options.tools)) {
      state.tools = {
        bytes: Buffer.byteLength(built.toolsJson, 'utf8'),
        sha256: sha256Hex(built.toolsJson),
      }
      persist(sessionId, {
        t: now(),
        kind: 'tools',
        bytes: state.tools.bytes,
        sha256: state.tools.sha256,
      })
    }
    state.last = {
      bytes: built.bytes,
      toolsJson: built.toolsJson,
      systemHash,
      messageCount: built.messages.length,
    }
    persist(sessionId, {
      t: now(),
      kind: 'request',
      ratio: ratio === undefined ? null : ratio,
      change,
      bytes: built.bytes.length,
      sha256: sha256Hex(built.bytes),
    })
  }

  const observeSessionEvent = (session: unknown, event: unknown): void => {
    if (typeof session !== 'object' || session === null) return
    const sessionId = (session as { id?: unknown }).id
    if (!isValidSessionId(sessionId)) return
    if (typeof event !== 'object' || event === null) return
    const ev = event as { type?: unknown; data?: unknown }
    if (typeof ev.type !== 'string') return
    const data = typeof ev.data === 'object' && ev.data !== null ? ev.data as Record<string, unknown> : {}
    if (ev.type === 'assistant/message') {
      const usage = data.usage
      if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return
      const raw = usage as Record<string, unknown>
      if (typeof raw.inputTokens !== 'number') return
      const inputTokens = finiteNonNegative(raw.inputTokens)
      const cacheReadTokens = finiteNonNegative(raw.cacheReadTokens)
      const cacheWriteTokens = finiteNonNegative(raw.cacheWriteTokens)
      const state = stateOf(sessionId)
      state.usage.inputTokens += inputTokens
      state.usage.cacheReadTokens += cacheReadTokens
      state.usage.cacheWriteTokens += cacheWriteTokens
      state.usage.samples += 1
      persist(sessionId, { t: now(), kind: 'usage', inputTokens, cacheReadTokens, cacheWriteTokens })
      return
    }
    if (ev.type === 'compaction/start') {
      const state = stateOf(sessionId)
      const compactionId = typeof data.compactionId === 'string' ? data.compactionId : ''
      const isSelf = compactionId !== '' && state.selfCompactionIds.has(compactionId)
      state.compactionPending = true
      if (isSelf) state.compaction.self.started += 1
      else state.compaction.started += 1
      persist(sessionId, { t: now(), kind: 'compaction', event: 'start', self: isSelf })
      return
    }
    if (ev.type === 'compaction/end') {
      const state = stateOf(sessionId)
      const compactionId = typeof data.compactionId === 'string' ? data.compactionId : ''
      const isSelf = compactionId !== '' && state.selfCompactionIds.has(compactionId)
      if (isSelf) state.selfCompactionIds.delete(compactionId)
      const error = typeof data.error === 'string' && data.error !== '' ? data.error : undefined
      const notSmaller = error !== undefined && error.toLowerCase().includes('not smaller')
      if (isSelf) {
        if (error === undefined) state.compaction.self.succeeded += 1
        else {
          state.compaction.self.failed += 1
          if (notSmaller) state.compaction.self.notSmaller += 1
        }
      } else if (error === undefined) {
        state.compaction.succeeded += 1
      } else {
        state.compaction.failed += 1
        if (notSmaller) state.compaction.notSmaller += 1
      }
      persist(sessionId, {
        t: now(),
        kind: 'compaction',
        event: 'end',
        self: isSelf,
        ok: error === undefined,
        notSmaller,
      })
    }
  }

  const noteChange = (sessionId: string, change: 'rules' | 'safety'): void => {
    if (!isValidSessionId(sessionId)) return
    const state = stateOf(sessionId)
    state.pendingChanges.push(change)
    if (state.pendingChanges.length > 16) state.pendingChanges.shift()
  }

  const noteSelfHandoffRejected = (sessionId: string | undefined): void => {
    if (!isValidSessionId(sessionId)) return
    const state = stateOf(sessionId)
    state.compaction.self.rejectedBelowThreshold += 1
    persist(sessionId, { t: now(), kind: 'self-handoff-rejected', reason: 'below-50%' })
  }

  const noteSelfCompactionId = (sessionId: string | undefined, compactionId: string): void => {
    if (!isValidSessionId(sessionId) || typeof compactionId !== 'string' || compactionId === '') return
    const state = stateOf(sessionId)
    state.selfCompactionIds.add(compactionId)
    if (state.selfCompactionIds.size > 256) {
      const oldest = state.selfCompactionIds.values().next().value as string | undefined
      if (oldest !== undefined) state.selfCompactionIds.delete(oldest)
    }
  }

  const snapshot = (sessionId: string): PrefixStatsSnapshot => {
    const state = sessions.get(sessionId) ?? emptyState()
    const ratioOrNull = (count: number, value: number): number | null => (count > 0 ? value : null)
    return {
      sessionId,
      requests: state.requests,
      prefix: {
        compared: state.ratioCount,
        exact: state.ratioExact,
        stablePrefixRatio: ratioOrNull(state.ratioCount, state.ratioExact / state.ratioCount),
        average: ratioOrNull(state.ratioCount, state.ratioSum / state.ratioCount),
        last: state.lastRatio,
        normal: {
          compared: state.normalRatioCount,
          exact: state.normalRatioExact,
          stablePrefixRatio: ratioOrNull(state.normalRatioCount, state.normalRatioExact / state.normalRatioCount),
          average: ratioOrNull(state.normalRatioCount, state.normalRatioSum / state.normalRatioCount),
        },
      },
      usage: {
        inputTokens: state.usage.inputTokens,
        cacheReadTokens: state.usage.cacheReadTokens,
        cacheWriteTokens: state.usage.cacheWriteTokens,
        totalTokens: state.usage.inputTokens + state.usage.cacheReadTokens + state.usage.cacheWriteTokens,
        samples: state.usage.samples,
      },
      compaction: {
        started: state.compaction.started,
        succeeded: state.compaction.succeeded,
        failed: state.compaction.failed,
        notSmaller: state.compaction.notSmaller,
        failureRate: state.compaction.started > 0 ? state.compaction.failed / state.compaction.started : null,
        selfHandoffRejected: state.compaction.self.rejectedBelowThreshold,
        self: { ...state.compaction.self },
      },
      tools: state.tools === null ? null : { ...state.tools },
      changes: { ...state.changes },
      lastChange: state.lastChange,
    }
  }

  return { observeRequest, observeSessionEvent, noteChange, noteSelfHandoffRejected, noteSelfCompactionId, snapshot }
}
