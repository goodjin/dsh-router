import { describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createModelWeightsStore, DEFAULT_MODEL_WEIGHT, weightIndex, weightOf } from '../../src/collaboration/model-weights.ts'
import { weightedOrder } from '../../src/collaboration/role-models.ts'

describe('模型权重', () => {
  it('缺省权重 5；写入后读回；null 删除回到默认', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-weights-'))
    try {
      const store = createModelWeightsStore(dir)
      expect((await store.read()).entries).toEqual([])
      // 权重按 (provider, model)：同一模型在两家可以不同
      await store.set({ provider: 'acp:acp-zcode', model: 'GLM-5.3', weight: 9 })
      await store.set({ provider: 'acp:acp-qwen-office', model: 'glm-5.3', weight: 2 })
      const weights = weightIndex((await store.read()).entries)
      expect(weightOf('acp:acp-zcode', 'glm-5.3', weights)).toBe(9)
      expect(weightOf('acp:acp-qwen-office', 'GLM-5.3', weights)).toBe(2)
      // 没配过的家 → 默认 5；模型大小写不影响命中
      expect(weightOf('other-provider', 'glm-5.3', weights)).toBe(DEFAULT_MODEL_WEIGHT)
      await store.set({ provider: 'acp:acp-zcode', model: 'glm-5.3', weight: null })
      expect(weightIndex((await store.read()).entries).has('acp:acp-zcode\0glm-5.3')).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('模型级（provider 省略）作为「所有家共用」的兜底', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-weights-'))
    try {
      const store = createModelWeightsStore(dir)
      await store.set({ model: 'glm-5.3', weight: 7 })
      const weights = weightIndex((await store.read()).entries)
      expect(weightOf('any-provider', 'glm-5.3', weights)).toBe(7)
      // 按家的显式值优先于模型级
      await store.set({ provider: 'p1', model: 'glm-5.3', weight: 1 })
      const after = weightIndex((await store.read()).entries)
      expect(weightOf('p1', 'glm-5.3', after)).toBe(1)
      expect(weightOf('p2', 'glm-5.3', after)).toBe(7)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('越界权重被拒（11 / -1 / 小数）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-weights-'))
    try {
      const store = createModelWeightsStore(dir)
      await expect(store.set({ model: 'm', weight: 11 })).rejects.toThrow()
      await expect(store.set({ model: 'm', weight: -1 })).rejects.toThrow()
      await expect(store.set({ model: 'm', weight: 2.5 })).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('加权排序（weightedOrder）', () => {
  const candidates = [
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
  ]

  it('权重 0 的候选被剔除', () => {
    const ordered = weightedOrder(candidates, new Map([['p1\0a', 0], ['p2\0b', 3]]), () => 0)
    expect(ordered).toEqual([{ provider: 'p2', model: 'b' }])
  })

  it('概率按权重：权重 9:1 时，低权重那条几乎不会被排到第一位', () => {
    const weights = new Map([['p1\0a', 9], ['p2\0b', 1]])
    let firstIsB = 0
    for (let i = 0; i < 1000; i++) {
      const [first] = weightedOrder(candidates, weights, Math.random)
      if (first?.model === 'b') firstIsB += 1
    }
    // 理论 10%；允许较宽的区间，只要远低于一半即可证明不是均匀
    expect(firstIsB).toBeGreaterThan(20)
    expect(firstIsB).toBeLessThan(200)
  })

  it('两个候选都在结果里（只是顺序不同）', () => {
    const ordered = weightedOrder(candidates, new Map([['p1\0a', 5], ['p2\0b', 5]]), Math.random)
    expect(ordered.map((c) => c.model).sort()).toEqual(['a', 'b'])
  })
})
