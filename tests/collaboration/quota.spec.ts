/**
 * 额度快照读取与判定（quota.ts）测试。
 *
 * 覆盖两条线：
 *  - judgeQuota（纯函数）：「读不到」一律 unknown（缺文件 / 坏 JSON / 版本不符 / state 非 ok /
 *    过期 / 组不命中），「额度为零」才判不够；阈值边界（0.05 / 100 / 3）；多窗口取最小；
 *    已重置与 unlimited 的窗口忽略；groups 命中只看该组。
 *  - 服务（createQuotaService / startQuotaRefresher）：目录读取容错（坏文件不影响别家、
 *    认文件里的 provider 不信文件名）、冷缓存同步读一次带超时且不阻塞、并发共享同一次
 *    刷新、保温定时器到点重读且 dispose 后停。
 */

import { mkdir, mkdtemp, readFile as nodeReadFile, readdir as nodeReaddir, rm, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import {
  createQuotaService,
  isStaleQuota,
  judgeQuota,
  quotaDirectory,
  resolveDshHome,
  startQuotaRefresher,
  QUOTA_CACHE_TTL_MS,
  QUOTA_READ_TIMEOUT_MS,
  QUOTA_SCHEMA_VERSION,
  QUOTA_STALE_AFTER_MS,
  QUOTA_THRESHOLDS,
  type QuotaFs,
  type QuotaSnapshot,
  type QuotaThresholds,
  type QuotaTimers,
} from '../../src/collaboration/quota.ts'

const NOW = 1_800_000_000_000

/** 造一份合法快照（默认 ok + 一个 62% 的 5 小时窗），字段按需覆盖。 */
function snapshot(overrides: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    schemaVersion: QUOTA_SCHEMA_VERSION,
    provider: 'acp:acp-zcode',
    source: 'dsh-zcode',
    state: 'ok',
    fetchedAt: NOW - 60_000,
    writtenAt: NOW - 60_000,
    windows: [{ kind: 'five-hour', remainingFraction: 0.62 }],
    ...overrides,
  }
}

describe('judgeQuota 判定（纯函数）', () => {
  it('缺快照 / 版本不符 / state 非 ok → 一律 unknown（读不到 ≠ 零）', () => {
    expect(judgeQuota(undefined, 'glm-5.3', NOW)).toBe('unknown')
    expect(judgeQuota(snapshot({ schemaVersion: 2, windows: [{ remainingFraction: 0 }] }), 'm', NOW)).toBe('unknown')
    for (const state of ['no-credentials', 'no-data', 'error'] as const) {
      expect(judgeQuota(snapshot({ state, windows: [{ remainingFraction: 0 }] }), 'm', NOW), state).toBe('unknown')
    }
  })

  it('过期 → unknown；14 分钟内参与（新鲜度按 fetchedAt ?? writtenAt，严格大于判定）', () => {
    const stale = NOW - QUOTA_STALE_AFTER_MS - 1
    const fresh = NOW - 14 * 60_000
    expect(judgeQuota(snapshot({ fetchedAt: stale, writtenAt: stale, windows: [{ remainingFraction: 0 }] }), 'm', NOW)).toBe('unknown')
    expect(judgeQuota(snapshot({ fetchedAt: fresh, windows: [{ remainingFraction: 0 }] }), 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0 })
    // 只写 writtenAt（写方漏 fetchedAt）时兜底判新鲜度。
    expect(judgeQuota(snapshot({ fetchedAt: undefined, writtenAt: stale, windows: [{ remainingFraction: 0 }] }), 'm', NOW)).toBe('unknown')
    expect(judgeQuota(snapshot({ fetchedAt: undefined, writtenAt: fresh, windows: [{ remainingFraction: 0 }] }), 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0 })
    // 两个时刻都缺 = 判不了。
    expect(judgeQuota(snapshot({ fetchedAt: undefined, writtenAt: undefined }), 'm', NOW)).toBe('unknown')
    expect(isStaleQuota(snapshot({ fetchedAt: NOW - QUOTA_STALE_AFTER_MS }), NOW)).toBe(false)
  })

  it('零额度判不够（与读不到的分界）', () => {
    expect(judgeQuota(snapshot({ windows: [{ remainingFraction: 0 }] }), 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0 })
    expect(judgeQuota(snapshot({ windows: [], balance: { remaining: 0, unit: 'credit' } }), 'm', NOW)).toEqual({ insufficient: 'balance', observed: 0 })
    expect(judgeQuota(snapshot({ windows: [], usesRemaining: 0 }), 'm', NOW)).toEqual({ insufficient: 'uses', observed: 0 })
  })

  it('阈值边界：比例 0.05 算够 / 0.0499 不够；余额 100 算够 / 99 不够；次数 3 不够 / 4 算够', () => {
    expect(judgeQuota(snapshot({ windows: [{ remainingFraction: QUOTA_THRESHOLDS.remainingFraction }] }), 'm', NOW)).toBe('sufficient')
    expect(judgeQuota(snapshot({ windows: [{ remainingFraction: 0.0499 }] }), 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0.0499 })
    expect(judgeQuota(snapshot({ windows: [], balance: { remaining: QUOTA_THRESHOLDS.balanceCredits, unit: 'credit' } }), 'm', NOW)).toBe('sufficient')
    expect(judgeQuota(snapshot({ windows: [], balance: { remaining: 99, unit: 'credit' } }), 'm', NOW)).toEqual({ insufficient: 'balance', observed: 99 })
    expect(judgeQuota(snapshot({ windows: [], usesRemaining: QUOTA_THRESHOLDS.usesRemaining }), 'm', NOW)).toEqual({ insufficient: 'uses', observed: 3 })
    expect(judgeQuota(snapshot({ windows: [], usesRemaining: 4 }), 'm', NOW)).toBe('sufficient')
  })

  it('多窗口取最小值（最紧的窗定论）', () => {
    expect(judgeQuota(snapshot({ windows: [{ remainingFraction: 0.5 }, { remainingFraction: 0.02 }] }), 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0.02 })
    expect(judgeQuota(snapshot({ windows: [{ remainingFraction: 0.5 }, { remainingFraction: 0.6 }] }), 'm', NOW)).toBe('sufficient')
  })

  it('已重置（resetAt ≤ now）与 unlimited 的窗口忽略', () => {
    const windows = [
      { remainingFraction: 0.01, resetAt: NOW - 1 },
      { remainingFraction: 0.01, resetAt: NOW },
      { remainingFraction: 0.6 },
    ]
    expect(judgeQuota(snapshot({ windows }), 'm', NOW)).toBe('sufficient')
    expect(judgeQuota(snapshot({ windows: [{ unlimited: true, remainingFraction: 0 }, { remainingFraction: 0.4 }] }), 'm', NOW)).toBe('sufficient')
  })

  it('越界 / 非数值的 remainingFraction 忽略（不猜方向，判不了就放行）', () => {
    const bad = [
      { remainingFraction: 1.5 },
      { remainingFraction: -0.1 },
      { remainingFraction: 'oops' as unknown as number },
    ]
    expect(judgeQuota(snapshot({ windows: bad }), 'm', NOW)).toBe('unknown')
    // 有 balance 兜底时落到 balance。
    expect(judgeQuota(snapshot({ windows: bad, balance: { remaining: 1000, unit: 'credit' } }), 'm', NOW)).toBe('sufficient')
  })

  it('groups 命中只看该组；一组都不命中 → unknown', () => {
    const grouped = snapshot({
      windows: [{ remainingFraction: 0 }],
      groups: [{ id: 'gemini', models: ['gemini-4-neon'], windows: [{ remainingFraction: 0.9 }] }],
    })
    expect(judgeQuota(grouped, 'gemini-4-neon', NOW)).toBe('sufficient')
    expect(judgeQuota(grouped, 'other-model', NOW)).toBe('unknown')
  })

  it('有可判窗口即由窗口定论；一个可判窗口都没有才看 balance / uses', () => {
    // 窗口过线 → sufficient，尽管 balance 更紧（窗口优先，口径见设计 2.3）。
    expect(judgeQuota(snapshot({ windows: [{ remainingFraction: 0.5 }], balance: { remaining: 1, unit: 'credit' } }), 'm', NOW)).toBe('sufficient')
    // 全部窗口不可判（unlimited）→ 落到 balance。
    expect(judgeQuota(snapshot({ windows: [{ unlimited: true }], balance: { remaining: 50, unit: 'credit' } }), 'm', NOW)).toEqual({ insufficient: 'balance', observed: 50 })
    // 未知单位的 balance 不参与 → 落到 uses。
    expect(judgeQuota(snapshot({ windows: [], balance: { remaining: 1, unit: 'usd' }, usesRemaining: 10 }), 'm', NOW)).toBe('sufficient')
    // 什么可判量都没有 → unknown。
    expect(judgeQuota(snapshot({ windows: [] }), 'm', NOW)).toBe('unknown')
  })
})

describe('目录读取与服务', () => {
  const homes: string[] = []
  afterAll(async () => {
    await Promise.all(homes.map((home) => rm(home, { recursive: true, force: true })))
  })

  /** 造一个临时宿主根（可选预建 model-quota 目录），注册 afterAll 清理。 */
  async function makeHome(withDir: boolean): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), 'router-quota-'))
    homes.push(home)
    if (withDir) await mkdir(quotaDirectory(home), { recursive: true })
    return home
  }

  async function writeSnapshot(home: string, name: string, content: unknown): Promise<void> {
    await writeFile(join(quotaDirectory(home), name), typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
  }

  it('目录不存在 → 空缓存、不抛、problems 为空（冷状态，判不了 → 放行）', async () => {
    const home = await makeHome(false)
    const service = createQuotaService({ home, now: () => NOW })
    await expect(service.refresh()).resolves.toBeUndefined()
    expect(service.snapshot('acp:acp-zcode')).toBeUndefined()
    expect(service.problems()).toEqual([])
    expect(await service.judge('acp:acp-zcode', 'glm-5.3', NOW)).toBe('unknown')
  })

  it('只认文件里的 provider 字段，不信文件名', async () => {
    const home = await makeHome(true)
    await writeSnapshot(home, 'weird-name.json', snapshot({ provider: 'acp:acp-zcode' }))
    await writeSnapshot(home, 'zcode.json', snapshot({ provider: 'acp:other' }))
    const service = createQuotaService({ home, now: () => NOW })
    await service.refresh()
    expect(service.snapshot('acp:acp-zcode')?.source).toBe('dsh-zcode')
    expect(service.snapshot('acp:other')).toBeDefined()
    expect(await service.judge('acp:other', 'glm-5.3', NOW)).toBe('sufficient')
  })

  it('坏 JSON 只影响该文件；其余 provider 照读；problems 记录文件名与原因', async () => {
    const home = await makeHome(true)
    await writeSnapshot(home, 'bad.json', '{oops')
    await writeSnapshot(home, 'good.json', snapshot({ provider: 'acp:good', windows: [{ remainingFraction: 0.9 }] }))
    const warns: string[] = []
    const service = createQuotaService({ home, now: () => NOW, warn: (message) => warns.push(message) })
    await service.refresh()
    expect(service.snapshot('acp:good')).toBeDefined()
    expect(await service.judge('acp:good', 'm', NOW)).toBe('sufficient')
    expect(service.snapshot('acp:acp-zcode')).toBeUndefined()
    expect(service.problems().some((p) => p.startsWith('bad.json'))).toBe(true)
    expect(warns.some((w) => w.includes('bad.json'))).toBe(true)
  })

  it('缺 provider / 缺 state / 版本不符 → 整份忽略，不影响同目录其它文件', async () => {
    const home = await makeHome(true)
    await writeSnapshot(home, 'no-provider.json', { schemaVersion: 1, state: 'ok' })
    await writeSnapshot(home, 'no-state.json', { schemaVersion: 1, provider: 'acp:x' })
    await writeSnapshot(home, 'v2.json', snapshot({ provider: 'acp:v2', schemaVersion: 2 }))
    await writeSnapshot(home, 'ok.json', snapshot({ provider: 'acp:ok' }))
    const service = createQuotaService({ home, now: () => NOW })
    await service.refresh()
    expect(service.snapshot('acp:ok')).toBeDefined()
    expect(service.snapshot('acp:x')).toBeUndefined()
    expect(service.snapshot('acp:v2')).toBeUndefined()
    expect(service.problems()).toHaveLength(3)
  })

  it('同一 provider 多份文件 → 后写者胜（按文件名排序，确定性）', async () => {
    const home = await makeHome(true)
    await writeSnapshot(home, 'a.json', snapshot({ provider: 'acp:p', windows: [{ remainingFraction: 0.9 }] }))
    await writeSnapshot(home, 'b.json', snapshot({ provider: 'acp:p', windows: [{ remainingFraction: 0.01 }] }))
    const service = createQuotaService({ home, now: () => NOW })
    await service.refresh()
    expect(await service.judge('acp:p', 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0.01 })
  })

  it('ensure 冷缓存同步读一次；热缓存不再读盘', async () => {
    const home = await makeHome(true)
    const file = join(quotaDirectory(home), 'zcode.json')
    await writeSnapshot(home, 'zcode.json', snapshot({ provider: 'acp:acp-zcode', windows: [{ remainingFraction: 0.01 }] }))
    let reads = 0
    const fs: QuotaFs = {
      readdir: (p) => nodeReaddir(p),
      readFile: (p) => {
        reads += 1
        return nodeReadFile(p, 'utf8')
      },
    }
    const service = createQuotaService({ home, now: () => NOW, fs })
    expect(await service.ensure('acp:acp-zcode')).toBeDefined()
    const readsAfterCold = reads
    expect(readsAfterCold).toBeGreaterThan(0)
    // 删掉盘上文件后，缓存仍命中（ensure 不重读）。
    await unlink(file)
    expect(await service.ensure('acp:acp-zcode')).toBeDefined()
    expect(reads).toBe(readsAfterCold)
  })

  it('并发 ensure 共享同一次刷新（目录只扫一次）', async () => {
    const home = await makeHome(true)
    await writeSnapshot(home, 'a.json', snapshot({ provider: 'acp:a' }))
    await writeSnapshot(home, 'b.json', snapshot({ provider: 'acp:b' }))
    let scans = 0
    const fs: QuotaFs = {
      readdir: (p) => {
        scans += 1
        return nodeReaddir(p)
      },
      readFile: (p) => nodeReadFile(p, 'utf8'),
    }
    const service = createQuotaService({ home, now: () => NOW, fs })
    const [a, b] = await Promise.all([service.ensure('acp:a'), service.ensure('acp:b')])
    expect(a).toBeDefined()
    expect(b).toBeDefined()
    expect(scans).toBe(1)
  })

  it('同步读超时不阻塞：超时按判不了处理（注入立刻到点的假 setTimeout + 挂起的 readFile）', async () => {
    const home = await makeHome(true)
    const timers: QuotaTimers = {
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: (callback) => {
        queueMicrotask(callback)
        return 0
      },
      clearTimeout: () => {},
    }
    const fs: QuotaFs = {
      readdir: async () => ['slow.json'],
      readFile: () => new Promise<string>(() => {}), // 永不结算
    }
    const service = createQuotaService({ home, now: () => NOW, fs, timers, readTimeoutMs: QUOTA_READ_TIMEOUT_MS })
    expect(await service.ensure('acp:slow')).toBeUndefined()
    expect(await service.judge('acp:slow', 'm', NOW)).toBe('unknown')
  })

  it('service.judge 组合 ensure 与 judgeQuota（读不到 → unknown；零额度 → insufficient）', async () => {
    const home = await makeHome(true)
    await writeSnapshot(home, 'low.json', snapshot({ provider: 'acp:low', windows: [{ remainingFraction: 0.01 }] }))
    const service = createQuotaService({ home, now: () => NOW })
    expect(await service.judge('acp:low', 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0.01 })
    expect(await service.judge('acp:missing', 'm', NOW)).toBe('unknown')
  })
})

describe('startQuotaRefresher 保温', () => {
  it('到点触发重读；dispose 后停（clearInterval 被调）', async () => {
    const home = await mkdtemp(join(tmpdir(), 'router-quota-refresh-'))
    try {
      await mkdir(quotaDirectory(home), { recursive: true })
      let tick: (() => void) | undefined
      let cleared = false
      const timers: QuotaTimers = {
        setInterval: (callback) => {
          tick = callback
          return 'handle'
        },
        clearInterval: () => {
          cleared = true
        },
        setTimeout: () => 0,
        clearTimeout: () => {},
      }
      const service = createQuotaService({ home, now: () => NOW })
      const dispose = startQuotaRefresher(service, { timers, refreshMs: QUOTA_CACHE_TTL_MS })
      expect(typeof tick).toBe('function')
      expect(service.snapshot('acp:new')).toBeUndefined()
      // 到点：先落一个新 provider 的快照，再手动拨一拍。
      await writeFile(join(quotaDirectory(home), 'new.json'), JSON.stringify(snapshot({ provider: 'acp:new' })), 'utf8')
      tick!()
      // 拨的那拍与手动调用共享同一次 in-flight 刷新，这里等它结算。
      await service.refresh()
      expect(service.snapshot('acp:new')).toBeDefined()
      dispose()
      expect(cleared).toBe(true)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe('路径与常量（阈值集中一处的回归 tripwire）', () => {
  it('resolveDshHome：DSH_HOME 优先，缺省 ~/.dsh', () => {
    expect(resolveDshHome({ DSH_HOME: '/tmp/dsh-home' })).toBe('/tmp/dsh-home')
    expect(resolveDshHome({})).toBe(join(homedir(), '.dsh'))
    expect(resolveDshHome({ DSH_HOME: '  ' })).toBe(join(homedir(), '.dsh'))
  })

  it('quotaDirectory：<home>/model-quota', () => {
    expect(quotaDirectory('/tmp/dsh-home')).toBe(join('/tmp/dsh-home', 'model-quota'))
    expect(quotaDirectory()).toBe(join(resolveDshHome(), 'model-quota'))
  })

  it('阈值与节奏常量与设计一致', () => {
    expect(QUOTA_THRESHOLDS).toEqual({ remainingFraction: 0.05, balanceCredits: 100, usesRemaining: 3 })
    expect(QUOTA_CACHE_TTL_MS).toBe(5 * 60_000)
    expect(QUOTA_STALE_AFTER_MS).toBe(15 * 60_000)
    expect(QUOTA_READ_TIMEOUT_MS).toBe(500)
    expect(QUOTA_SCHEMA_VERSION).toBe(1)
  })
})
