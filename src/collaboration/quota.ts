/**
 * 额度快照读取与判定（本模块只做「读取 + 缓存 + 判定」，不接入派发流程）。
 *
 * 数据源：各模型行插件把额度快照落盘到 `${DSH_HOME:-~/.dsh}/model-quota/<slug>.json`
 * （契约见设计记录 45eb063e 1.2 节与补遗 f4c09d82 1.3 节：schemaVersion=1、provider、
 * state 四态 ok/no-credentials/no-data/error、windows[].remainingFraction 0..1、
 * balance{remaining,unit:'credit'}、usesRemaining、groups[]）。router 只读不写；
 * **只认文件里的 provider 字段，不信文件名**——provider id 带 `:` 不能当文件名，
 * 让 router 维护「文件名 ↔ provider」映射会把每家起名漂移变成 router 的 bug。
 *
 * 缓存：内存里一份 provider → 快照（与熔断表 modelBreakers 同款的共享单实例接法，
 * 挂根服务 face 供后续派发接入取用）。装载时立即读一次；后台每 5 分钟重读
 * （定时器由 entry.ts 经 ctx.effect 注册，返回注销器，卸载即清）。某 provider 完全
 * 没有缓存条目时，ensure() 同步读一次，带 500ms 超时（写法照 dispatch.ts 的 withTimeout：
 * 过期 promise 只 resolve 不 reject、查询错误先吃掉再判、timer unref、结算即清），
 * 超时按判不了处理，绝不阻塞调用方。数据年龄超过 15 分钟判不了（新鲜度按
 * fetchedAt ?? writtenAt，严格大于判定——贴线的快照如 grok 15 分钟节流不算过期）。
 *
 * 判定（judgeQuota，纯函数）：**「读不到」与「额度为零」必须分开**——只有明确读到
 * 余量低于阈值才算不够；state 非 ok / 版本不符 / 过期 / 文件缺 / 组不命中一律
 * unknown（放行）。默认放行是刻意的：额度是事前预判（可能过期、可能误判），
 * 误杀比放行更糟；删掉 model-quota 目录即整体回滚（行为等价没有本模块）。
 *
 * 与派发过滤链（dispatch.ts 的 filterTripped / filterByCatalog）互不调用；派发接入
 * 是后续分工。读侧解析目前自含；共享包 @goodjin2/dsh-model-quota 落地后，其
 * readQuotaSnapshots / normalizeSnapshot 可替换本文件的 readQuotaDir（契约单一真相源），
 * service 与 judgeQuota 的对外接口不变。
 */

import { readFile as nodeReadFile, readdir as nodeReaddir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  clearInterval as nodeClearInterval,
  clearTimeout as nodeClearTimeout,
  setInterval as nodeSetInterval,
  setTimeout as nodeSetTimeout,
} from 'node:timers'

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
/** 快照目录名（相对 DSH_HOME）。 */
export const QUOTA_DIR_NAME = 'model-quota'
/** 快照 schema 版本：≠ 此值的文件整份忽略。 */
export const QUOTA_SCHEMA_VERSION = 1

/** 快照四态（与写方契约一致；未知状态按「非 ok」判不了处理）。 */
export type QuotaState = 'ok' | 'no-credentials' | 'no-data' | 'error'

/** 一个额度窗口。字段在判定处逐一校验，不信任盘上数据的形状。 */
export interface QuotaWindow {
  kind?: string
  /** 0..1 的**剩余**比例（方向知识在写方）。 */
  remainingFraction?: number
  /** 重置时刻（epoch ms）；≤ now 视为已重置，整窗忽略。 */
  resetAt?: number
  /** true 表示该窗不限额，不参与判定。 */
  unlimited?: boolean
}

/** 积分/余额。unit 本版只认 'credit'，未知单位不参与判定。 */
export interface QuotaBalance {
  remaining: number
  unit: string
}

/** 按模型族分账的提供方（如 antigravity 的 gemini / 3p）才有。 */
export interface QuotaGroup {
  id?: string
  models: string[]
  windows?: QuotaWindow[]
}

/** 一份额度快照（盘上 JSON 的形状；字段有效性在判定处校验）。 */
export interface QuotaSnapshot {
  schemaVersion: number
  provider: string
  source?: string
  state: QuotaState
  stateDetail?: string
  /** 数据取自上游的时刻（epoch ms）；新鲜度唯一依据。 */
  fetchedAt?: number
  /** 落盘时刻（epoch ms）；排障用，fetchedAt 缺失时兜底。 */
  writtenAt?: number
  windows?: QuotaWindow[]
  balance?: QuotaBalance
  usesRemaining?: number
  groups?: QuotaGroup[]
}

/** 判定结果：够 / 不够（带原因与观测值）/ 判不了。 */
export type QuotaJudgement =
  | 'sufficient'
  | 'unknown'
  | { insufficient: 'ratio' | 'balance' | 'uses'; observed: number }

/** 定时器注入面（测试用假时钟；生产用 node:timers 且 unref）。 */
export interface QuotaTimers {
  setInterval(callback: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

/** 文件系统注入面（测试用假 fs / 挂起 fs；生产用 node:fs/promises）。 */
export interface QuotaFs {
  readdir(path: string): Promise<string[]>
  readFile(path: string): Promise<string>
}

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

const defaultFs: QuotaFs = {
  readdir: (path) => nodeReaddir(path),
  readFile: (path) => nodeReadFile(path, 'utf8'),
}

/* ------------------------------------------------------------------ */
/* 小工具：不信任盘上数据，逐字段收窄。                                  */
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

/** 解析宿主数据根：DSH_HOME 优先（非空字符串），缺省 ~/.dsh。 */
export function resolveDshHome(env: { DSH_HOME?: unknown } = process.env): string {
  const value = env.DSH_HOME
  return typeof value === 'string' && value.trim() !== '' ? value : join(homedir(), '.dsh')
}

/** 额度快照目录：`<DSH_HOME>/model-quota/`。router 只读；目录由写方创建。 */
export function quotaDirectory(home: string = resolveDshHome()): string {
  return join(home, QUOTA_DIR_NAME)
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
  for (const window of windows) {
    if (!isRecord(window)) continue
    if (window.unlimited === true) continue
    const resetAt = finiteNumber(window.resetAt)
    if (resetAt !== undefined && resetAt <= now) continue
    const fraction = finiteFraction(window.remainingFraction)
    if (fraction !== undefined) fractions.push(fraction)
  }
  return fractions
}

/**
 * 判定某个候选模型此刻额度够不够（纯函数，测试直接喂快照）。
 *
 * 规则（按设计 2.3）：
 * 1. 快照缺 / 版本不符 / state 非 ok / 过期 → unknown；
 * 2. groups 命中才看该组；一组都不命中 → unknown；
 * 3. 窗口：丢掉已重置与 unlimited 的，取 remainingFraction **最小值**（最紧的窗），
 *    < 阈值 → insufficient 'ratio'；有可判窗口即由窗口定论；
 * 4. 没有可判窗口才看 balance（unit='credit'，< 阈值 → 'balance'）；
 * 5. 再看 usesRemaining（≤ 阈值 → 'uses'）；
 * 6. 都判不了 → unknown。
 *
 * 「读不到」与「额度为零」必须分开：state ok 且 remainingFraction 为 0 是明确的零，
 * 判不够；文件缺 / 坏 / 过期才是读不到，放行。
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
/* 目录读取                                                             */
/* ------------------------------------------------------------------ */

interface ReadResult {
  snapshots: Map<string, QuotaSnapshot>
  problems: string[]
}

/**
 * 读快照目录下全部 *.json，逐文件容错：
 * 目录不存在（还没任何写方落盘）是正常冷状态，不算问题；坏 JSON / 缺 provider /
 * 版本不符只记 problem、不影响同目录其它文件；**缓存键取文件里的 provider 字段**，
 * 同一 provider 多份文件时后写者胜（按文件名排序，确定性）。
 */
async function readQuotaDir(directory: string, fs: QuotaFs): Promise<ReadResult> {
  const result: ReadResult = { snapshots: new Map(), problems: [] }
  let names: string[]
  try {
    names = await fs.readdir(directory)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ENOENT') {
      // 读不了目录（权限等）≠ 没有数据：记一条 problem；无论哪种，本轮都判不了 → 放行。
      result.problems.push(`readdir ${directory} failed (${code ?? 'unknown'})`)
    }
    return result
  }
  const jsonNames = names.filter((name) => name.endsWith('.json')).sort()
  for (const name of jsonNames) {
    let raw: string
    try {
      raw = await fs.readFile(join(directory, name))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      result.problems.push(`${name}: read failed (${code ?? 'unknown'})`)
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      result.problems.push(`${name}: invalid JSON`)
      continue
    }
    if (!isRecord(parsed)) {
      result.problems.push(`${name}: not an object`)
      continue
    }
    const provider = typeof parsed.provider === 'string' ? parsed.provider.trim() : ''
    if (provider === '') {
      result.problems.push(`${name}: missing provider`)
      continue
    }
    if (parsed.schemaVersion !== QUOTA_SCHEMA_VERSION) {
      result.problems.push(`${name}: schemaVersion ${String(parsed.schemaVersion)} ≠ ${QUOTA_SCHEMA_VERSION}`)
      continue
    }
    if (typeof parsed.state !== 'string') {
      result.problems.push(`${name}: missing state`)
      continue
    }
    result.snapshots.set(provider, parsed as unknown as QuotaSnapshot)
  }
  return result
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
  /** 告警出口（缺省 console.warn，带 [dsh-router] 前缀，与熔断日志同风格）。 */
  warn?: (message: string) => void
  fs?: QuotaFs
  timers?: QuotaTimers
}

export interface QuotaService {
  /** 快照目录（供报告/排障指路）。 */
  readonly directory: string
  /** 读缓存：只看内存，不做 IO。没有该 provider 的条目返回 undefined。 */
  snapshot(provider: string): QuotaSnapshot | undefined
  /**
   * 取快照：有缓存条目直接用；**完全没有**该 provider 的条目时同步读一次
   * （带 readTimeoutMs 超时，超时/失败 → undefined）。绝不 reject、绝不长时间阻塞。
   */
  ensure(provider: string): Promise<QuotaSnapshot | undefined>
  /** 判定某候选此刻额度够不够（先 ensure 再走 judgeQuota）。绝不 reject。 */
  judge(provider: string, model: string, now?: number): Promise<QuotaJudgement>
  /** 重读快照目录（后台定时器与测试用）。绝不 reject；失败只告警。 */
  refresh(): Promise<void>
  /** 最近一次 refresh 发现的问题（只含文件名与原因，不含文件内容）。 */
  problems(): readonly string[]
}

export function createQuotaService(options: QuotaServiceOptions = {}): QuotaService {
  const directory = quotaDirectory(options.home)
  const fs = options.fs ?? defaultFs
  const timers = options.timers ?? defaultTimers
  const now = options.now ?? Date.now
  const thresholds = options.thresholds ?? QUOTA_THRESHOLDS
  const staleAfterMs = options.staleAfterMs ?? QUOTA_STALE_AFTER_MS
  const readTimeoutMs = options.readTimeoutMs ?? QUOTA_READ_TIMEOUT_MS
  const warn = options.warn ?? ((message: string) => { console.warn(`[dsh-router] ${message}`) })

  const cache = new Map<string, QuotaSnapshot>()
  let latestProblems: string[] = []
  let refreshing: Promise<void> | undefined

  const refresh = async (): Promise<void> => {
    const result = await readQuotaDir(directory, fs)
    cache.clear()
    for (const [provider, snapshot] of result.snapshots) cache.set(provider, snapshot)
    latestProblems = result.problems
    if (result.problems.length > 0) {
      warn(`额度快照读取问题（只影响对应 provider，判不了 → 放行）: ${result.problems.join('; ')}`)
    }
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
      try {
        await withTimeout(service.refresh(), readTimeoutMs, timers)
      } catch {
        // refresh 内部已全兜底；这里再兜一层，确保 ensure 绝不 reject。
      }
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
