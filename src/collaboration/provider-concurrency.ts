/**
 * 每家 provider 的并发上限（默认 5）与实时占用计数。
 *
 * 口径（用户 2026-12-09 定）：派发时，某家「正在跑的子会话数」已达上限就跳过这家、换别家；
 * 全部候选家都满了才拒绝派发，并在错误里点名是哪几家满。
 *
 * 计数来源：Router 自己派出去的子会话——宿主 startActivation 返回的 activation 带 result 承诺，
 * 承诺落定（成功/失败/被中断）即释放名额。拿不到 result（老宿主）时按「启动即释放」处理：
 * 宁可少限流，也不让名额永远漏不回来。
 *
 * 上限配置：<dataDir>/collaboration/provider-concurrency.json，{ version: 1, default: 5, limits: { provider: n } }。
 * 范围 0–20（用户 2026-12-09 定），0 = 该家永不接收新派发（hasRoom 恒 false）。
 */
import { join } from 'node:path'

import { CollaborationError } from './types.ts'

export const DEFAULT_PROVIDER_CONCURRENCY = 5
export const MIN_PROVIDER_CONCURRENCY = 0
export const MAX_PROVIDER_CONCURRENCY = 20

const FILE_VERSION = 1
const FILE_RELATIVE = join('collaboration', 'provider-concurrency.json')

export interface ProviderConcurrencyConfig {
  default: number
  limits: Record<string, number>
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 并发数是否合法：0–20 的整数（0 = 该家一个名额都不给）。 */
export function isProviderConcurrency(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_PROVIDER_CONCURRENCY && value <= MAX_PROVIDER_CONCURRENCY
}

function parseConfig(text: string): ProviderConcurrencyConfig {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new CollaborationError('CORRUPT_RECORD', '并发配置不是合法 JSON')
  }
  if (!isPlainRecord(parsed)) throw new CollaborationError('CORRUPT_RECORD', '并发配置不是对象')
  if (parsed['version'] !== FILE_VERSION) throw new CollaborationError('CORRUPT_RECORD', `并发配置版本不是 ${FILE_VERSION}`)
  const fallback = parsed['default']
  const defaultLimit = isProviderConcurrency(fallback) ? fallback : DEFAULT_PROVIDER_CONCURRENCY
  const limits: Record<string, number> = Object.create(null)
  const rawLimits = parsed['limits']
  if (isPlainRecord(rawLimits)) {
    for (const [provider, value] of Object.entries(rawLimits)) {
      if (provider.trim() === '') continue
      if (isProviderConcurrency(value)) limits[provider] = value
    }
  }
  return { default: defaultLimit, limits }
}

export interface ProviderConcurrencyRead {
  path: string
  default: number
  limits: Record<string, number>
  active: Record<string, number>
  problem?: string
}

/** 派发侧用的最小面（便于测试注入）。 */
export interface ProviderConcurrencyGate {
  /** 该家此刻还有没有名额。 */
  hasRoom(provider: string): boolean
  /** 占一个名额；返回释放函数。 */
  acquire(provider: string): () => void
  /** 某家当前占用（供错误信息与面板展示）。 */
  activeOf(provider: string): number
  /** 某家上限。 */
  limitOf(provider: string): number
  /** 面板/配置侧用：替换上限（省略 provider 的部分保持原样）。 */
  setLimits?(config: { default?: number; limits?: Record<string, number> }): void
  /** 面板用：当前占用快照。 */
  snapshotActive?(): Record<string, number>
  /** 面板用：当前上限快照。 */
  snapshotLimits?(): { default: number; limits: Record<string, number> }
}

export function createProviderConcurrencyGate(initial: { default: number; limits?: Record<string, number> }): ProviderConcurrencyGate & {
  setLimits(config: { default?: number; limits?: Record<string, number> }): void
  snapshotLimits(): { default: number; limits: Record<string, number> }
  snapshotActive(): Record<string, number>
} {
  let defaultLimit = isProviderConcurrency(initial.default) ? initial.default : DEFAULT_PROVIDER_CONCURRENCY
  let limits: Record<string, number> = { ...(initial.limits ?? {}) }
  const active = new Map<string, number>()
  const limitOf = (provider: string): number => limits[provider] ?? defaultLimit
  return {
    limitOf,
    activeOf: (provider) => active.get(provider) ?? 0,
    hasRoom(provider) {
      return (active.get(provider) ?? 0) < limitOf(provider)
    },
    acquire(provider) {
      active.set(provider, (active.get(provider) ?? 0) + 1)
      let released = false
      return () => {
        if (released) return
        released = true
        const next = (active.get(provider) ?? 0) - 1
        if (next <= 0) active.delete(provider)
        else active.set(provider, next)
      }
    },
    setLimits(config) {
      if (isProviderConcurrency(config.default)) defaultLimit = config.default
      if (config.limits !== undefined) {
        const next: Record<string, number> = { ...limits }
        for (const [provider, value] of Object.entries(config.limits)) {
          if (value === undefined) { delete next[provider]; continue }
          if (isProviderConcurrency(value)) next[provider] = value
        }
        limits = next
      }
    },
    snapshotLimits: () => ({ default: defaultLimit, limits: { ...limits } }),
    snapshotActive: () => Object.fromEntries([...active.entries()]),
  }
}

export function createProviderConcurrencyStore(dataDir: string) {
  const path = join(dataDir, FILE_RELATIVE)
  let writeChain: Promise<unknown> = Promise.resolve()
  const enqueue = <T,>(task: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(task, task)
    writeChain = run.then(() => undefined, () => undefined)
    return run
  }
  const load = async (): Promise<{ config: ProviderConcurrencyConfig; problem?: string }> => {
    const { readFile } = await import('node:fs/promises')
    try {
      return { config: parseConfig(await readFile(path, 'utf8')) }
    } catch (error) {
      const code = (error as { code?: string }).code
      const config: ProviderConcurrencyConfig = { default: DEFAULT_PROVIDER_CONCURRENCY, limits: {} }
      if (code === 'ENOENT') return { config }
      return { config, problem: error instanceof Error ? error.message : String(error) }
    }
  }
  return {
    path,
    async read(gate?: ProviderConcurrencyGate): Promise<ProviderConcurrencyRead> {
      const { config, problem } = await load()
      if (gate !== undefined) gate.setLimits?.(config)
      return {
        path,
        default: config.default,
        limits: config.limits,
        active: gate?.snapshotActive?.() ?? {},
        ...(problem === undefined ? {} : { problem }),
      }
    },
    async set(input: { default?: number; provider?: string; limit?: number | null }, gate?: ProviderConcurrencyGate): Promise<ProviderConcurrencyConfig> {
      return enqueue(async () => {
        const { config } = await load()
        if (input.default !== undefined) {
          if (!isProviderConcurrency(input.default)) throw new CollaborationError('INVALID_INPUT', `默认并发数须为 ${MIN_PROVIDER_CONCURRENCY}–${MAX_PROVIDER_CONCURRENCY} 的整数`)
          config.default = input.default
        }
        if (input.provider !== undefined) {
          const provider = input.provider.trim()
          if (provider === '') throw new CollaborationError('INVALID_INPUT', 'provider 不能为空')
          if (input.limit === null || input.limit === undefined) delete config.limits[provider]
          else {
            if (!isProviderConcurrency(input.limit)) throw new CollaborationError('INVALID_INPUT', `并发数须为 ${MIN_PROVIDER_CONCURRENCY}–${MAX_PROVIDER_CONCURRENCY} 的整数或 null`)
            config.limits[provider] = input.limit
          }
        }
        const { writeFile, rename, mkdir } = await import('node:fs/promises')
        const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
        await mkdir(join(path, '..'), { recursive: true })
        await writeFile(tmp, `${JSON.stringify({ version: FILE_VERSION, default: config.default, limits: config.limits }, null, 2)}\n`, 'utf8')
        await rename(tmp, path)
        gate?.setLimits?.(config)
        return config
      })
    },
  }
}
