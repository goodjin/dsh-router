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

  it('越界值被拒（0 / 65 / 小数）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-concurrency-'))
    try {
      const store = createProviderConcurrencyStore(dir)
      await expect(store.set({ default: 0 })).rejects.toThrow()
      await expect(store.set({ provider: 'p', limit: 65 })).rejects.toThrow()
      await expect(store.set({ provider: 'p', limit: 2.5 })).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
