import { describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createProviderConcurrencyGate,
  createProviderConcurrencyStore,
  DEFAULT_PROVIDER_CONCURRENCY,
} from '../../src/collaboration/provider-concurrency.ts'

describe('provider 并发门', () => {
  it('默认上限 5；占满后 hasRoom=false，释放后恢复', () => {
    const gate = createProviderConcurrencyGate({ default: DEFAULT_PROVIDER_CONCURRENCY })
    expect(gate.limitOf('p1')).toBe(5)
    const releases = Array.from({ length: 5 }, () => gate.acquire('p1'))
    expect(gate.activeOf('p1')).toBe(5)
    expect(gate.hasRoom('p1')).toBe(false)
    releases[0]!()
    expect(gate.hasRoom('p1')).toBe(true)
    // 重复释放不会把计数压成负数
    releases[0]!()
    expect(gate.activeOf('p1')).toBe(4)
  })

  it('不同 provider 各自计数，互不影响', () => {
    const gate = createProviderConcurrencyGate({ default: 1 })
    gate.acquire('p1')
    expect(gate.hasRoom('p1')).toBe(false)
    expect(gate.hasRoom('p2')).toBe(true)
  })

  it('按家覆盖上限；配置落盘后能读回并刷新内存门', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-concurrency-'))
    try {
      const store = createProviderConcurrencyStore(dir)
      const gate = createProviderConcurrencyGate({ default: 5 })
      await store.set({ default: 3, provider: 'acp:acp-zcode', limit: 2 }, gate)
      expect(gate.limitOf('acp:acp-zcode')).toBe(2)
      expect(gate.limitOf('other')).toBe(3)
      const read = await store.read(gate)
      expect(read.default).toBe(3)
      expect(read.limits['acp:acp-zcode']).toBe(2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('越界值被拒（21 / 64 / 小数）；0 与 20 是合法边界', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-concurrency-'))
    try {
      const store = createProviderConcurrencyStore(dir)
      await expect(store.set({ provider: 'p', limit: 21 })).rejects.toThrow()
      await expect(store.set({ provider: 'p', limit: 64 })).rejects.toThrow()
      await expect(store.set({ provider: 'p', limit: 2.5 })).rejects.toThrow()
      await expect(store.set({ default: -1 })).rejects.toThrow()
      // 0 合法：该家一个名额都不给。
      await expect(store.set({ default: 0 })).resolves.toBeDefined()
      // 20 是合法上界。
      await expect(store.set({ provider: 'p', limit: 20 })).resolves.toBeDefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('limit = 0 时 hasRoom 恒 false（该家永不接收新派发）', () => {
    const gate = createProviderConcurrencyGate({ default: 5, limits: { p0: 0 } })
    expect(gate.hasRoom('p0')).toBe(false)
    expect(gate.limitOf('p0')).toBe(0)
    expect(gate.hasRoom('other')).toBe(true)
  })
})
