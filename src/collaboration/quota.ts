/**
 * 额度快照读取与判定（router 侧）。判定本模块做；解析与归一化用共享包——契约只有一份真相源。
 *
 * 数据源：各模型行插件把额度快照落盘到 `${DSH_HOME:-~/.dsh}/model-quota/<slug>.json`
 * （写侧与格式契约见 @goodjin2/dsh-model-quota 的 README；provider、state 四态
 * ok/no-credentials/no-data/error、windows[].remainingFraction 0..1、
 * balance{remaining,unit:'credit'}、usesRemaining、groups[]）。router 只读不写；
 * 只认文件里的 provider 字段，不信文件名——这一条由共享包的 readQuotaSnapshots 保证。
 *
 * 读取与归一化（readQuotaSnapshots / normalizeSnapshot）来自共享包
 * `@goodjin2/dsh-model-quota`（link: devDependency + 构建期内联，运行时零依赖）；
 * 写侧与读侧过同一份 normalizeSnapshot，字段口径不会各写各的。router 自己的
 * 额度缓存（内存 Map + 5 分钟保温 + 冷启动同步读）仍留在本仓——共享包无模块级
 * 可变状态是硬约束，带状态的东西留在消费仓。
 *
 * 缓存：内存里一份 provider → 快照（与熔断表 modelBreakers 同款的共享单实例接法，
 * 挂根服务 face 供派发过滤链取用）。装载时立即读一次；后台每 5 分钟重读
 * （定时器由 entry.ts 经 ctx.effect 注册，返回注销器，卸载即清）。某 provider 完全
 * 没有缓存条目时，ensure() 同步读一次，带 500ms 超时（写法照 dispatch.ts 的 withTimeout：
 * 过期 promise 只 resolve 不 reject、查询错误先吃掉再判、timer unref、结算即清），
 * 超时按判不了处理，绝不阻塞调用方。数据年龄超过 15 分钟判不了（新鲜度按
 * fetchedAt ?? writtenAt，严格大于判定——贴线的快照如 grok 15 分钟节流不算过期）。
 *
 * 判定（judgeQuota，纯函数）：**「读不到」与「额度为零」必须分开**；口径是
 * **窗口优先**——有可判窗口时只看窗口（取最小 remainingFraction 与阈值比），
 * 一个可判窗口都没有才看 balance / uses，都判不了 → unknown；state 非 ok /
 * 版本不符 / 过期 / 文件缺 / 组不命中一律 unknown（放行）。窗口优先的理由（真实例子：
 * ~/.dsh/model-quota/minimax.json 的 5 小时窗剩余 13%、周窗 45%、积分余额 remaining=0）：
 * 余额可能是与窗口无关的预付池，不是调用闸门，拿它剔掉窗口还很健康的提供方就是误杀；
 * 宁可放过——真没额度时上游会返 QUOTA 错误，由熔断按重置时间处理。默认放行是刻意的：
 * 额度是事前预判（可能过期、可能误判），误杀比放行更糟；删掉 model-quota 目录即
 * 整体回滚（行为等价没有本模块）。
 */

import {
  quotaDirectory as pkgQuotaDirectory,
  readQuotaSnapshots,
  resolveDshHome as pkgResolveDshHome,
  QUOTA_SCHEMA_VERSION,
  type QuotaReadProblem,
  type QuotaSnapshot,
  type QuotaWindow,
} from '@goodjin2/dsh-model-quota'
import { clearInterval as nodeClearInterval, clearTimeout as nodeClearTimeout, setInterval as nodeSetInterval, setTimeout as nodeSetTimeout } from 'node:timers'

/** 快照形状与常量以共享包为唯一契约来源，这里原样再出口类型，消费方不用直接 import 包。 */
export type {
  QuotaBalance,
  QuotaGroup,
  QuotaReadProblem,
  QuotaSnapshot,
  QuotaState,
  QuotaWindow,
} from '@goodjin2/dsh-model-quota'
export { QUOTA_SCHEMA_VERSION }

/** 额度阈值（集中一处，便于以后调）：剩余比例、余额（单位 credit）、剩余次数。 */
export const QUOTA_THRESHOLDS = {
  /** 窗口剩余比例低于此值判不够（0.05 本身算够，严格小于才算不够）。 */
  remainingFraction: 0.05,
  /** 积分余额低于此值判不够（credit；100 本身算够）。 */
  balanceCredits: 100,
  /** 剩余次数 3 次及以下判不够（≤）。 */
  usesRemaining: 3,
} as const

export type QuotaThresholds = {
  remainingFraction: number
  balanceCredits: number
  usesRemaining: number
}

/** 后台重读节奏（毫秒）。 */
export const QUOTA_CACHE_TTL_MS = 5 * 60_000
/** 数据年龄超过这个值判不了（毫秒）。 */
export const QUOTA_STALE_AFTER_MS = 15 * 60_000
/** 冷启动同步读一次的上限（毫秒）：超时按判不了处理，绝不拖住派发。 */
export const QUOTA_READ_TIMEOUT_MS = 500
/** 「确认无快照」负缓存的 TTL（毫秒）：TTL 内同 provider 不再重复全目录扫描。 */
export const QUOTA_NEGATIVE_TTL_MS = 30_000

export type QuotaJudgementReason = 'ratio' | 'balance' | 'uses'

/** 判定结果：够 / 不够（带原因与观测值）/ 判不了。 */
export type QuotaJudgement =
  | 'sufficient'
  | 'unknown'
  | { insufficient: QuotaJudgementReason; observed: number }

/** 定时器注入面（测试用假时钟；生产用 node:timers 且 unref）。 */
export interface QuotaTimers {
  setInterval(callback: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

/** 读快照目录的注入面：生产走共享包 readQuotaSnapshots，测试注入假读器（挂起 / 计数）。 */
export type QuotaSnapshotReader = (options: { home: string }) => Promise<{
  snapshots: Map<string, QuotaSnapshot>
  problems: readonly QuotaReadProblem[]
}>

const defaultReader: QuotaSnapshotReader = ({ home }) => readQuotaSnapshots({ home })

const defaultTimers: QuotaTimers = {
  setInterval(callback, ms) {
    const handle = nodeSetInterval(callback, ms)
    handle.unref?.()
    return handle
  },
  clearInterval(handle) {
    nodeClearInterval(handle as NodeJS.Timeout)
  },
  setTimeout(callback, ms) {
    const handle = nodeSetTimeout(callback, ms)
    handle.unref?.()
    return handle
  },
  clearTimeout(handle) {
    nodeClearTimeout(handle as NodeJS.Timeout)
  },
}

/* ------------------------------------------------------------------ */
/* 小工具：不信任数据形状，逐字段收窄（共享包归一化后的快照字段可信，     */
/* 纯函数 judgeQuota 也接受外部喂的任意对象，这里仍防御）。               */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 合法的剩余比例：有限数且落在 [0, 1]（越界是写方换算错了，忽略该窗，不猜）。 */
function finiteFraction(value: unknown): number | undefined {
  const n = finiteNumber(value)
  return n !== undefined && n >= 0 && n <= 1 ? n : undefined
}

/** 余额只有 unit === 'credit' 才参与判定；remaining 非有限数视为没有。 */
function balanceRemaining(balance: unknown): number | undefined {
  if (!isRecord(balance) || balance.unit !== 'credit') return undefined
  return finiteNumber(balance.remaining)
}

/* ------------------------------------------------------------------ */
/* 路径                                                                 */
/* ------------------------------------------------------------------ */

/** 解析宿主数据根：DSH_HOME 优先（非空字符串），缺省 ~/.dsh。实现在共享包（单一来源）。 */
export function resolveDshHome(env: { DSH_HOME?: unknown } = process.env): string {
  const normalized: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') normalized[key] = value
  }
  return pkgResolveDshHome(normalized)
}

/** 额度快照目录：`<DSH_HOME>/model-quota/`。router 只读；目录由写方创建。 */
export function quotaDirectory(home: string = resolveDshHome()): string {
  return pkgQuotaDirectory({ home })
}

/* ------------------------------------------------------------------ */
/* 新鲜度与判定（纯函数）                                               */
/* ------------------------------------------------------------------ */

/** 数据是否过期：fetchedAt ?? writtenAt 为准，两者都缺 = 判不了（按过期处理）。 */
export function isStaleQuota(
  snapshot: QuotaSnapshot,
  now: number,
  staleAfterMs: number = QUOTA_STALE_AFTER_MS,
): boolean {
  const at = finiteNumber(snapshot.fetchedAt) ?? finiteNumber(snapshot.writtenAt)
  if (at === undefined) return true
  // 严格大于：贴线（如 grok 快照 15 分钟过期 + 5 分钟轮询）不算过期，判不了就是放行。
  return now - at > staleAfterMs
}

/**
 * 候选模型该看哪些窗口：
 * - 有 groups 且命中某组 → 只看命中的组（不拿别的组的余量误杀）；
 * - 有 groups 但一组都不命中 → undefined（调用方判 unknown）；
 * - 没有 groups → 顶层 windows（缺 = 空数组）。
 */
function windowsForModel(
  snapshot: QuotaSnapshot,
  model: string,
): ReadonlyArray<QuotaWindow> | undefined {
  const groups = snapshot.groups
  if (Array.isArray(groups) && groups.length > 0) {
    const matched: QuotaWindow[] = []
    let hit = false
    for (const group of groups) {
      if (!isRecord(group)) continue
      const models = group.models
      if (Array.isArray(models) && models.some((id) => id === model)) {
        hit = true
        if (Array.isArray(group.windows)) matched.push(...group.windows)
      }
    }
    return hit ? matched : undefined
  }
  return Array.isArray(snapshot.windows) ? snapshot.windows : []
}

/** 可判窗口的剩余比例集合：丢掉 unlimited 与已重置（resetAt ≤ now）的窗。 */
function judgableFractions(windows: ReadonlyArray<QuotaWindow>, now: number): number[] {
  const fractions: number[] = []
  for (const quotaWindow of windows) {
    if (!isRecord(quotaWindow)) continue
    if (quotaWindow.unlimited === true) continue
    const resetAt = finiteNumber(quotaWindow.resetAt)
    if (resetAt !== undefined && resetAt <= now) continue
    const fraction = finiteFraction(quotaWindow.remainingFraction)
    if (fraction !== undefined) fractions.push(fraction)
  }
  return fractions
}

/**
 * 判定某个候选模型此刻额度够不够（纯函数，测试直接喂快照）。
 *
 * 规则（窗口优先）：
 * 1. 快照缺 / 版本不符 / state 非 ok / 过期 → unknown；
 * 2. groups 命中才看该组；一组都不命中 → unknown；
 * 3. 窗口比例：丢掉已重置与 unlimited 的，取 remainingFraction **最小值**（最紧的窗），
 *    < 阈值 → { insufficient: 'ratio', observed }；**有可判窗口即由窗口定论**——
 *    balance / uses 不再参与；
 * 4. 一个可判窗口都没有才看 balance（unit='credit'，< 阈值 → 'balance'）；
 * 5. 再看 usesRemaining（≤ 阈值 → 'uses'）；
 * 6. 都判不了 → unknown。
 *
 * 「读不到」与「额度为零」必须分开：state ok 且余量为 0 是明确的零，判不够；
 * 文件缺 / 坏 / 过期才是读不到，放行。
 * 窗口优先的理由（真实例子：minimax 落盘快照 5 小时窗剩 13%、周窗剩 45%，但积分余额
 * remaining=0）：余额可能是与窗口无关的预付池，不是调用闸门——拿它剔掉窗口还很健康的
 * 提供方就是误杀；宁可放过，真没额度时上游会返 QUOTA 错误、由熔断按重置时间处理。
 */
export function judgeQuota(
  snapshot: QuotaSnapshot | undefined,
  model: string,
  now: number = Date.now(),
  thresholds: QuotaThresholds = QUOTA_THRESHOLDS,
  staleAfterMs: number = QUOTA_STALE_AFTER_MS,
): QuotaJudgement {
  if (snapshot === undefined) return 'unknown'
  if (snapshot.schemaVersion !== QUOTA_SCHEMA_VERSION) return 'unknown'
  if (snapshot.state !== 'ok') return 'unknown'
  if (isStaleQuota(snapshot, now, staleAfterMs)) return 'unknown'
  const windows = windowsForModel(snapshot, model)
  if (windows === undefined) return 'unknown'
  const fractions = judgableFractions(windows, now)
  if (fractions.length > 0) {
    // 有可判窗口即由窗口定论（窗口优先）：余额/次数不参与。理由见函数头注释
    // （余额可能是与窗口无关的预付池，minimax 真实例子：窗口 13%/45% 健康、余额 0）。
    const lowest = Math.min(...fractions)
    return lowest < thresholds.remainingFraction
      ? { insufficient: 'ratio', observed: lowest }
      : 'sufficient'
  }
  const balance = balanceRemaining(snapshot.balance)
  if (balance !== undefined) {
    return balance < thresholds.balanceCredits
      ? { insufficient: 'balance', observed: balance }
      : 'sufficient'
  }
  const uses = finiteNumber(snapshot.usesRemaining)
  if (uses !== undefined) {
    return uses <= thresholds.usesRemaining
      ? { insufficient: 'uses', observed: uses }
      : 'sufficient'
  }
  return 'unknown'
}

/* ------------------------------------------------------------------ */
/* 服务：缓存 + 冷启动同步读 + 判定                                      */
/* ------------------------------------------------------------------ */

export interface QuotaServiceOptions {
  /** 快照目录的宿主根（缺省 DSH_HOME ?? ~/.dsh）。测试注入临时目录。 */
  home?: string
  /** 当前时间源（测试注入固定时刻）。 */
  now?: () => number
  thresholds?: QuotaThresholds
  refreshMs?: number
  staleAfterMs?: number
  readTimeoutMs?: number
  /** 「确认无快照」负缓存 TTL（毫秒）；0 = 关闭负缓存（每次都扫）。 */
  negativeTtlMs?: number
  /** 告警出口（缺省 console.warn，带 [dsh-router] 前缀，与熔断日志同风格）。 */
  warn?: (message: string) => void
  /** 读器注入（生产 = 共享包 readQuotaSnapshots；测试注入假读器）。 */
  reader?: QuotaSnapshotReader
  timers?: QuotaTimers
}

export interface QuotaService {
  /** 快照目录（供报告/排障指路）。 */
  readonly directory: string
  /** 读缓存：只看内存，不做 IO。没有该 provider 的条目返回 undefined。 */
  snapshot(provider: string): QuotaSnapshot | undefined
  /**
   * 取快照：有缓存条目直接用；**完全没有**该 provider 的条目时同步读一次
   * （带 readTimeoutMs 超时，超时/失败 → undefined）；「确认没有」后进短 TTL 负缓存，
   * TTL 内同 provider 不再重复扫描。绝不 reject、绝不长时间阻塞。
   */
  ensure(provider: string): Promise<QuotaSnapshot | undefined>
  /** 判定某候选此刻额度够不够（先 ensure 再走 judgeQuota）。绝不 reject。 */
  judge(provider: string, model: string, now?: number): Promise<QuotaJudgement>
  /** 重读快照目录（后台定时器与测试用）。绝不 reject；失败只告警。 */
  refresh(): Promise<void>
  /** 最近一次 refresh 发现的问题（只含文件名/归因/脱敏说明，不含文件内容）。 */
  problems(): readonly QuotaReadProblem[]
}

export function createQuotaService(options: QuotaServiceOptions = {}): QuotaService {
  const directory = quotaDirectory(options.home)
  const reader = options.reader ?? defaultReader
  const timers = options.timers ?? defaultTimers
  const now = options.now ?? Date.now
  const thresholds = options.thresholds ?? QUOTA_THRESHOLDS
  const staleAfterMs = options.staleAfterMs ?? QUOTA_STALE_AFTER_MS
  const readTimeoutMs = options.readTimeoutMs ?? QUOTA_READ_TIMEOUT_MS
  const negativeTtlMs = options.negativeTtlMs ?? QUOTA_NEGATIVE_TTL_MS
  const warn = options.warn ?? ((message: string) => { console.warn(`[dsh-router] ${message}`) })

  const cache = new Map<string, QuotaSnapshot>()
  const negativeUntil = new Map<string, number>()
  let latestProblems: QuotaReadProblem[] = []
  let lastWarnKey = ''
  let refreshing: Promise<void> | undefined

  const refresh = async (): Promise<void> => {
    const result = await reader({ home: options.home ?? resolveDshHome() })
    cache.clear()
    negativeUntil.clear() // 负缓存在每次真实扫描后重置：下一位无快照的 provider 按需重建。
    for (const [provider, snapshot] of result.snapshots) cache.set(provider, snapshot)
    latestProblems = [...result.problems]
    // 告警按内容去重：同一批坏文件在后台刷新间只喊一次，内容变了才再喊。
    const warnKey = latestProblems.map((p) => `${p.file}:${p.reason}`).join(';')
    if (latestProblems.length > 0 && warnKey !== lastWarnKey) {
      warn(`额度快照读取问题（只影响对应 provider，判不了 → 放行）: ${latestProblems.map((p) => `${p.file}: ${p.reason}`).join('; ')}`)
    }
    lastWarnKey = warnKey
  }

  const service: QuotaService = {
    directory,
    snapshot: (provider) => cache.get(provider),
    refresh: () => {
      // 并发去重：同一拍内的多次调用共享同一次目录扫描（≤12 个小文件，但别浪费）。
      if (refreshing === undefined) {
        refreshing = refresh().finally(() => { refreshing = undefined })
      }
      return refreshing
    },
    ensure: async (provider) => {
      const cached = cache.get(provider)
      if (cached !== undefined) return cached
      // 负缓存：TTL 内已确认「没有该 provider 的快照」就不重复全目录扫描（高频派发下
      // 省掉无谓 IO 与重复告警）。只影响要不要再扫盘，不影响判定——读不到依旧放行。
      const until = negativeUntil.get(provider)
      if (until !== undefined && until > now()) return undefined
      try {
        await withTimeout(service.refresh(), readTimeoutMs, timers)
      } catch {
        // refresh 内部已全兜底；这里再兜一层，确保 ensure 绝不 reject。
      }
      if (cache.has(provider)) return cache.get(provider)
      negativeUntil.set(provider, now() + negativeTtlMs)
      return cache.get(provider)
    },
    judge: async (provider, model, at) => {
      const snapshot = await service.ensure(provider)
      return judgeQuota(snapshot, model, at ?? now(), thresholds, staleAfterMs)
    },
    problems: () => latestProblems,
  }
  return service
}

/** 给一次查询包超时：挂起超过 timeoutMs → undefined（判不了），查询错误同样 → undefined。 */
function withTimeout<T>(query: Promise<T>, timeoutMs: number, timers: QuotaTimers): Promise<T | undefined> {
  let timer: unknown
  const expired = new Promise<undefined>((resolve) => {
    timer = timers.setTimeout(() => resolve(undefined), timeoutMs)
  })
  return Promise.race([query.then((value) => value, () => undefined), expired])
    .finally(() => {
      timers.clearTimeout(timer)
    })
}

/**
 * 起 5 分钟保温定时器，返回注销器（entry.ts 经 ctx.effect 注册，卸载即清）。
 * 首拍（装载时立即读一次）由 entry.ts 在注册 effect 之外自己做，不在这里。
 */
export function startQuotaRefresher(
  service: Pick<QuotaService, 'refresh'>,
  options: { refreshMs?: number; timers?: QuotaTimers } = {},
): () => void {
  const timers = options.timers ?? defaultTimers
  const refreshMs = options.refreshMs ?? QUOTA_CACHE_TTL_MS
  const handle = timers.setInterval(() => {
    // refresh 内部全兜底；这里再兜一层：宿主把未捕获 rejection 当致命错误。
    void service.refresh().catch(() => {})
  }, refreshMs)
  return () => {
    timers.clearInterval(handle)
  }
}
