/**
 * 额度快照读取与判定（quota.ts）测试。
 *
 * 覆盖两条线：
 *  - judgeQuota（纯函数）：「读不到」一律 unknown（缺文件 / 版本不符 / state 非 ok / 过期 /
 *    组不命中），「额度为零」才判不够；判定口径为**窗口优先**（有可判窗口时以窗口定论、
 *    balance / uses 不参与；一个可判窗口都没有才看 balance / uses；任一低于阈值即判不够，
 *    带原因与观测值）；阈值边界（0.05 / 100 / 3）；多窗口取最小；
 *    已重置与 unlimited 的窗口忽略；groups 命中只看该组。
 *  - 服务（createQuotaService / startQuotaRefresher）：读侧走共享包 readQuotaSnapshots
 *    （测试注入假读器），目录缺失不抛、坏文件问题列表、认文件里的 provider、冷缓存同步读
 *    一次带超时且不阻塞、并发共享同一次刷新、保温定时器到点重读且 dispose 后停。
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  type QuotaReadProblem,
  type QuotaSnapshot,
  type QuotaSnapshotReader,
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
    groups: [],
    ...overrides,
  }
}

/** 造一个读器：把快照表当目录内容返回（provider → 快照），可选记录扫描次数。 */
function readerOf(snapshots: Map<string, QuotaSnapshot>, problems: QuotaReadProblem[] = [], onRead?: () => void): QuotaSnapshotReader {
  return async () => {
    onRead?.()
    return { snapshots, problems }
  }
}

describe('judgeQuota 判定（纯函数）', () => {
  it('缺快照 / 版本不符 / state 非 ok → 一律 unknown（读不到 ≠ 零）', () => {
    expect(judgeQuota(undefined, 'glm-5.3', NOW)).toBe('unknown')
    expect(judgeQuota(snapshot({ schemaVersion: 2, windows: [{ kind: 'five-hour', remainingFraction: 0 }] }), 'm', NOW)).toBe('unknown')
    for (const state of ['no-credentials', 'no-data', 'error'] as const) {
      expect(judgeQuota(snapshot({ state, windows: [{ kind: 'five-hour', remainingFraction: 0 }] }), 'm', NOW), state).toBe('unknown')
    }
  })

  it('过期 → unknown；14 分钟内参与（新鲜度按 fetchedAt ?? writtenAt，严格大于判定）', () => {
    const stale = NOW - QUOTA_STALE_AFTER_MS - 1
    const fresh = NOW - 14 * 60_000
    expect(judgeQuota(snapshot({ fetchedAt: stale, writtenAt: stale, windows: [{ kind: 'five-hour', remainingFraction: 0 }] }), 'm', NOW)).toBe('unknown')
    expect(judgeQuota(snapshot({ fetchedAt: fresh, windows: [{ kind: 'five-hour', remainingFraction: 0 }] }), 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0 })
    // 只写 writtenAt（写方漏 fetchedAt）时兜底判新鲜度。
    expect(judgeQuota(snapshot({ fetchedAt: undefined, writtenAt: stale, windows: [{ kind: 'five-hour', remainingFraction: 0 }] }), 'm', NOW)).toBe('unknown')
    expect(judgeQuota(snapshot({ fetchedAt: undefined, writtenAt: fresh, windows: [{ kind: 'five-hour', remainingFraction: 0 }] }), 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0 })
    // 两个时刻都缺 = 判不了。
    expect(judgeQuota(snapshot({ fetchedAt: undefined, writtenAt: undefined }), 'm', NOW)).toBe('unknown')
    expect(isStaleQuota(snapshot({ fetchedAt: NOW - QUOTA_STALE_AFTER_MS }), NOW)).toBe(false)
  })

  it('零额度判不够（与读不到的分界）', () => {
    expect(judgeQuota(snapshot({ windows: [{ kind: 'five-hour', remainingFraction: 0 }] }), 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0 })
    expect(judgeQuota(snapshot({ windows: [], balance: { remaining: 0, unit: 'credit' } }), 'm', NOW)).toEqual({ insufficient: 'balance', observed: 0 })
    expect(judgeQuota(snapshot({ windows: [], usesRemaining: 0 }), 'm', NOW)).toEqual({ insufficient: 'uses', observed: 0 })
  })

  it('阈值边界：比例 0.05 算够 / 0.0499 不够；余额 100 算够 / 99 不够；次数 3 不够 / 4 算够', () => {
    expect(judgeQuota(snapshot({ windows: [{ kind: 'five-hour', remainingFraction: QUOTA_THRESHOLDS.remainingFraction }] }), 'm', NOW)).toBe('sufficient')
    expect(judgeQuota(snapshot({ windows: [{ kind: 'five-hour', remainingFraction: 0.0499 }] }), 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0.0499 })
    expect(judgeQuota(snapshot({ windows: [], balance: { remaining: QUOTA_THRESHOLDS.balanceCredits, unit: 'credit' } }), 'm', NOW)).toBe('sufficient')
    expect(judgeQuota(snapshot({ windows: [], balance: { remaining: 99, unit: 'credit' } }), 'm', NOW)).toEqual({ insufficient: 'balance', observed: 99 })
    expect(judgeQuota(snapshot({ windows: [], usesRemaining: QUOTA_THRESHOLDS.usesRemaining }), 'm', NOW)).toEqual({ insufficient: 'uses', observed: 3 })
    expect(judgeQuota(snapshot({ windows: [], usesRemaining: 4 }), 'm', NOW)).toBe('sufficient')
  })

  it('窗口优先：有可判窗口即由窗口定论，balance / uses 不参与；窗口不足报 ratio', () => {
    // 窗口过线 → sufficient，尽管余额见底：余额可能是与窗口无关的预付池（minimax 真实例子），
    // 拿它剔掉窗口健康的提供方是误杀；真没额度时上游会返 QUOTA 错误、由熔断处理。
    expect(judgeQuota(snapshot({ windows: [{ kind: 'five-hour', remainingFraction: 0.5 }], balance: { remaining: 1, unit: 'credit' } }), 'm', NOW)).toBe('sufficient')
    expect(judgeQuota(snapshot({ windows: [{ kind: 'five-hour', remainingFraction: 0.5 }], usesRemaining: 1 }), 'm', NOW)).toBe('sufficient')
    // 窗口不足 → insufficient ratio（观测最紧的窗），即便余额同样见底。
    expect(judgeQuota(snapshot({ windows: [{ kind: 'five-hour', remainingFraction: 0.02 }], balance: { remaining: 1, unit: 'credit' } }), 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0.02 })
    // 三项都过线且可判 → sufficient。
    expect(judgeQuota(snapshot({ windows: [{ kind: 'five-hour', remainingFraction: 0.5 }], balance: { remaining: 1000, unit: 'credit' }, usesRemaining: 10 }), 'm', NOW)).toBe('sufficient')
  })

  it('minimax 真实落盘形状：窗口 13%/45% 健康 + 积分余额 0（预付池）→ sufficient，不误杀', () => {
    // ~/.dsh/model-quota/minimax.json 的真实形状（2026-12-07）：「任一低于阈值即不够」的
    // 旧口径会把窗口还很健康的这家整个剔掉；窗口优先口径下判定放行。
    const minimax = snapshot({
      provider: 'acp:acp-minimax',
      windows: [
        { kind: 'five-hour', remainingFraction: 0.13 },
        { kind: 'weekly', remainingFraction: 0.45 },
      ],
      balance: { remaining: 0, unit: 'credit' },
    })
    expect(judgeQuota(minimax, 'MiniMax-M4', NOW)).toBe('sufficient')
    // 同形状、窗口真的见底时仍判不够（窗口优先 ≠ 无视窗口）。
    const drained = snapshot({
      provider: 'acp:acp-minimax',
      windows: [
        { kind: 'five-hour', remainingFraction: 0.13 },
        { kind: 'weekly', remainingFraction: 0.02 },
      ],
      balance: { remaining: 0, unit: 'credit' },
    })
    expect(judgeQuota(drained, 'MiniMax-M4', NOW)).toEqual({ insufficient: 'ratio', observed: 0.02 })
  })

  it('多窗口取最小值（最紧的窗定论）', () => {
    expect(judgeQuota(snapshot({ windows: [{ kind: 'five-hour', remainingFraction: 0.5 }, { kind: 'weekly', remainingFraction: 0.02 }] }), 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0.02 })
    expect(judgeQuota(snapshot({ windows: [{ kind: 'five-hour', remainingFraction: 0.5 }, { kind: 'weekly', remainingFraction: 0.6 }] }), 'm', NOW)).toBe('sufficient')
  })

  it('已重置（resetAt ≤ now）与 unlimited 的窗口忽略', () => {
    const windows = [
      { kind: 'five-hour' as const, remainingFraction: 0.01, resetAt: NOW - 1 },
      { kind: 'five-hour' as const, remainingFraction: 0.01, resetAt: NOW },
      { kind: 'weekly' as const, remainingFraction: 0.6 },
    ]
    expect(judgeQuota(snapshot({ windows }), 'm', NOW)).toBe('sufficient')
    expect(judgeQuota(snapshot({ windows: [{ kind: 'five-hour', unlimited: true, remainingFraction: 0 }, { kind: 'weekly', remainingFraction: 0.4 }] }), 'm', NOW)).toBe('sufficient')
  })

  it('越界 / 非数值的 remainingFraction 忽略（不猜方向，判不了就放行）', () => {
    const bad = [
      { kind: 'five-hour' as const, remainingFraction: 1.5 },
      { kind: 'five-hour' as const, remainingFraction: -0.1 },
      { kind: 'five-hour' as const, remainingFraction: 'oops' as unknown as number },
    ]
    expect(judgeQuota(snapshot({ windows: bad }), 'm', NOW)).toBe('unknown')
    // 有 balance 兜底时落到 balance。
    expect(judgeQuota(snapshot({ windows: bad, balance: { remaining: 1000, unit: 'credit' } }), 'm', NOW)).toBe('sufficient')
  })

  it('groups 命中只看该组；一组都不命中 → unknown', () => {
    const grouped = snapshot({
      windows: [{ kind: 'five-hour', remainingFraction: 0 }],
      groups: [{ id: 'gemini', models: ['gemini-4-neon'], windows: [{ kind: 'five-hour', remainingFraction: 0.9 }] }],
    })
    expect(judgeQuota(grouped, 'gemini-4-neon', NOW)).toBe('sufficient')
    expect(judgeQuota(grouped, 'other-model', NOW)).toBe('unknown')
  })

  it('什么可判量都没有 → unknown（groups 命中但窗全 unlimited 也一样）', () => {
    expect(judgeQuota(snapshot({ windows: [] }), 'm', NOW)).toBe('unknown')
    expect(judgeQuota(snapshot({ windows: [{ kind: 'five-hour', unlimited: true }] }), 'm', NOW)).toBe('unknown')
    // 未知单位的 balance 不参与（防御分支；共享包归一化后 unit 只会是 credit）。
    const foreign = snapshot({
      windows: [],
      balance: { remaining: 1, unit: 'usd' } as unknown as QuotaSnapshot['balance'],
    })
    expect(judgeQuota(foreign, 'm', NOW)).toBe('unknown')
  })
})

describe('目录读取与服务', () => {
  const homes: string[] = []
  afterAll(async () => {
    await Promise.all(homes.map((home) => rm(home, { recursive: true, force: true })))
  })

  /** 造一个临时宿主根（可选预建 model-quota 目录并写文件），注册 afterAll 清理。 */
  async function makeHome(files?: Record<string, unknown>): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), 'router-quota-'))
    homes.push(home)
    if (files !== undefined) {
      const { mkdir } = await import('node:fs/promises')
      await mkdir(quotaDirectory(home), { recursive: true })
      for (const [name, content] of Object.entries(files)) {
        await writeFile(join(quotaDirectory(home), name), typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
      }
    }
    return home
  }

  it('目录不存在 → 空缓存、不抛、problems 为空（冷状态，判不了 → 放行）——读共享包真实读盘', async () => {
    const home = await makeHome()
    const service = createQuotaService({ home, now: () => NOW })
    await expect(service.refresh()).resolves.toBeUndefined()
    expect(service.snapshot('acp:acp-zcode')).toBeUndefined()
    expect(service.problems()).toEqual([])
    expect(await service.judge('acp:acp-zcode', 'glm-5.3', NOW)).toBe('unknown')
  })

  it('读共享包真实读盘：只认文件里的 provider 字段，坏 JSON 只进 problems 不影响别家', async () => {
    const home = await makeHome({
      'weird-name.json': snapshot({ provider: 'acp:acp-zcode', windows: [{ kind: 'five-hour', remainingFraction: 0.9 }] }),
      'zcode.json': snapshot({ provider: 'acp:other', windows: [{ kind: 'five-hour', remainingFraction: 0.9 }] }),
      'bad.json': '{oops',
    })
    const service = createQuotaService({ home, now: () => NOW })
    await service.refresh()
    expect(service.snapshot('acp:acp-zcode')).toBeDefined()
    expect(service.snapshot('acp:other')).toBeDefined()
    expect(await service.judge('acp:acp-zcode', 'glm-5.3', NOW)).toBe('sufficient')
    expect(service.snapshot('acp:acp-zcode')).toBeDefined()
    expect(service.problems().some((p) => p.file === 'bad.json' && p.reason === 'invalid-json')).toBe(true)
    // 缓存键认 provider 字段（weird-name.json 的内容是 acp:acp-zcode），文件名只决定谁写的。
    expect(service.snapshot('acp:other')).toBeDefined()
  })

  it('同一 provider 多份文件 → 后写者胜（按文件名排序，确定性）', async () => {
    const home = await makeHome({
      'a.json': snapshot({ provider: 'acp:p', windows: [{ kind: 'five-hour', remainingFraction: 0.9 }] }),
      'b.json': snapshot({ provider: 'acp:p', windows: [{ kind: 'five-hour', remainingFraction: 0.01 }] }),
    })
    const service = createQuotaService({ home, now: () => NOW })
    await service.refresh()
    expect(await service.judge('acp:p', 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0.01 })
  })

  it('ensure 冷缓存同步读一次；热缓存不再读盘（共享包读器只走一次）', async () => {
    const home = await makeHome()
    const snap = snapshot({ provider: 'acp:acp-zcode', windows: [{ kind: 'five-hour', remainingFraction: 0.01 }] })
    let reads = 0
    const service = createQuotaService({ home, now: () => NOW, reader: readerOf(new Map([['acp:acp-zcode', snap]]), [], () => { reads += 1 }) })
    expect(await service.ensure('acp:acp-zcode')).toBeDefined()
    const readsAfterCold = reads
    expect(readsAfterCold).toBeGreaterThan(0)
    // 读器换成空目录后，缓存仍命中（ensure 不重读）。
    expect(await service.ensure('acp:acp-zcode')).toBeDefined()
    expect(reads).toBe(readsAfterCold)
  })

  it('并发 ensure 共享同一次刷新（读器只调一次）', async () => {
    const home = await makeHome()
    let scans = 0
    const reader: QuotaSnapshotReader = async () => {
      scans += 1
      return {
        snapshots: new Map([
          ['acp:a', snapshot({ provider: 'acp:a' })],
          ['acp:b', snapshot({ provider: 'acp:b' })],
        ]),
        problems: [],
      }
    }
    const service = createQuotaService({ home, now: () => NOW, reader })
    const [a, b] = await Promise.all([service.ensure('acp:a'), service.ensure('acp:b')])
    expect(a).toBeDefined()
    expect(b).toBeDefined()
    expect(scans).toBe(1)
  })

  it('同步读超时不阻塞：超时按判不了处理（注入立刻到点的假 setTimeout + 挂起的读器）', async () => {
    const home = await makeHome()
    const timers: QuotaTimers = {
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: (callback) => {
        queueMicrotask(callback)
        return 0
      },
      clearTimeout: () => {},
    }
    const service = createQuotaService({
      home,
      now: () => NOW,
      reader: async () => new Promise<{ snapshots: Map<string, QuotaSnapshot>; problems: [] }>(() => {}), // 永不结算
      timers,
      readTimeoutMs: QUOTA_READ_TIMEOUT_MS,
    })
    expect(await service.ensure('acp:slow')).toBeUndefined()
    expect(await service.judge('acp:slow', 'm', NOW)).toBe('unknown')
  })

  it('service.judge 组合 ensure 与 judgeQuota（读不到 → unknown；零额度 → insufficient）', async () => {
    const home = await makeHome()
    const low = snapshot({ provider: 'acp:low', windows: [{ kind: 'five-hour', remainingFraction: 0.01 }] })
    const service = createQuotaService({ home, now: () => NOW, reader: readerOf(new Map([['acp:low', low]])) })
    expect(await service.judge('acp:low', 'm', NOW)).toEqual({ insufficient: 'ratio', observed: 0.01 })
    expect(await service.judge('acp:missing', 'm', NOW)).toBe('unknown')
  })

  it('problems 带文件名与归因（invalid-schema / invalid-json），warn 输出一行汇总', async () => {
    const home = await makeHome()
    const warns: string[] = []
    const problems: QuotaReadProblem[] = [
      { file: 'v2.json', reason: 'invalid-schema', detail: 'schemaVersion 2 ≠ 1' },
      { file: 'bad.json', reason: 'invalid-json' },
    ]
    const service = createQuotaService({ home, now: () => NOW, reader: readerOf(new Map(), problems), warn: (m) => warns.push(m) })
    await service.refresh()
    expect(service.problems()).toHaveLength(2)
    expect(warns.some((w) => w.includes('v2.json: invalid-schema') && w.includes('bad.json: invalid-json'))).toBe(true)
  })
})

describe('startQuotaRefresher 保温', () => {
  it('到点触发重读；dispose 后停（clearInterval 被调）', async () => {
    const home = await mkdtemp(join(tmpdir(), 'router-quota-refresh-'))
    try {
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
      const snap = snapshot({ provider: 'acp:new' })
      const service = createQuotaService({
        home,
        now: () => NOW,
        reader: async () => ({ snapshots: new Map([['acp:new', snap]]), problems: [] }),
      })
      const dispose = startQuotaRefresher(service, { timers, refreshMs: QUOTA_CACHE_TTL_MS })
      expect(typeof tick).toBe('function')
      expect(service.snapshot('acp:new')).toBeUndefined()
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
  it('resolveDshHome：DSH_HOME 优先，缺省 ~/.dsh（实现来自共享包，行为不变）', () => {
    expect(resolveDshHome({ DSH_HOME: '/tmp/dsh-home' })).toBe('/tmp/dsh-home')
    expect(resolveDshHome({})).toBe(join(homedir(), '.dsh'))
    expect(resolveDshHome({ DSH_HOME: '  ' })).toBe(join(homedir(), '.dsh'))
  })

  it('quotaDirectory：<home>/model-quota', () => {
    expect(quotaDirectory('/tmp/dsh-home')).toBe(join('/tmp/dsh-home', 'model-quota'))
    expect(quotaDirectory()).toBe(join(resolveDshHome(), 'model-quota'))
  })

  it('阈值与节奏常量与设计一致；schema/目录名再出口自共享包（契约单一真相源）', () => {
    expect(QUOTA_THRESHOLDS).toEqual({ remainingFraction: 0.05, balanceCredits: 100, usesRemaining: 3 })
    expect(QUOTA_CACHE_TTL_MS).toBe(5 * 60_000)
    expect(QUOTA_STALE_AFTER_MS).toBe(15 * 60_000)
    expect(QUOTA_READ_TIMEOUT_MS).toBe(500)
    expect(QUOTA_SCHEMA_VERSION).toBe(1)
  })
})

describe('负缓存与告警去重（评审修复）', () => {
  it('确认无快照后 TTL 内不再扫描；TTL 过后重扫（读器计数）', async () => {
    const home = await mkdtemp(join(tmpdir(), 'router-quota-neg-'))
    try {
      let current = NOW
      let reads = 0
      const service = createQuotaService({
        home,
        now: () => current,
        reader: async () => {
          reads += 1
          return { snapshots: new Map(), problems: [] }
        },
      })
      expect(await service.ensure('acp:missing')).toBeUndefined()
      expect(reads).toBe(1)
      // TTL 内：不重扫（读不到依旧放行——判定语义不变）。
      expect(await service.ensure('acp:missing')).toBeUndefined()
      expect(await service.judge('acp:missing', 'm')).toBe('unknown')
      expect(reads).toBe(1)
      // TTL 过后：重新扫一次。
      current = NOW + 31_000
      expect(await service.ensure('acp:missing')).toBeUndefined()
      expect(reads).toBe(2)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('provider 拿到快照后不进负缓存；refresh 重扫后负缓存清空、新快照立即可见', async () => {
    const home = await mkdtemp(join(tmpdir(), 'router-quota-neg2-'))
    try {
      let current = NOW
      const snap = snapshot({ provider: 'acp:late', windows: [{ kind: 'five-hour', remainingFraction: 0.9 }] })
      let present = false
      const service = createQuotaService({
        home,
        now: () => current,
        reader: async () => ({
          snapshots: present ? new Map([['acp:late', snap]]) : new Map(),
          problems: [],
        }),
      })
      expect(await service.ensure('acp:late')).toBeUndefined()
      // 写方开始落盘：下一次扫描（负缓存过期后）立即可见。
      present = true
      current = NOW + 31_000
      expect(await service.ensure('acp:late')).toBeDefined()
      // 有快照的 provider 不进负缓存：反复 ensure 不受 TTL 影响。
      current += 100_000
      expect(await service.ensure('acp:late')).toBeDefined()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('同一批 problems 只告警一次；内容变化才再告警（去重去的是刷屏，不是问题本身）', async () => {
    const home = await mkdtemp(join(tmpdir(), 'router-quota-warn-'))
    try {
      const warns: string[] = []
      const problems: QuotaReadProblem[] = [{ file: 'bad.json', reason: 'invalid-json' }]
      let calls = 0
      const service = createQuotaService({
        home,
        now: () => NOW,
        reader: async () => {
          calls += 1
          return { snapshots: new Map(), problems: calls <= 2 ? problems : [{ file: 'other.json', reason: 'invalid-schema' }] }
        },
        warn: (m) => warns.push(m),
      })
      await service.refresh()
      await service.refresh()
      expect(warns).toHaveLength(1)
      await service.refresh()
      expect(warns).toHaveLength(2)
      expect(warns[1]).toContain('other.json')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})
