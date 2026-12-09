import { describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createModelWeightsStore, DEFAULT_MODEL_WEIGHT, weightOf } from '../../src/collaboration/model-weights.ts'
import { weightedOrder } from '../../src/collaboration/role-models.ts'

describe('模型权重', () => {
  it('缺省权重 5；写入后读回；null 删除回到默认', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-weights-'))
    try {
      const store = createModelWeightsStore(dir)
      expect((await store.read()).entries).toEqual([])
      await store.set({ model: 'GLM-5.3', weight: 9 })
      // 键按模型小写归一：查询用任意大小写都能命中
      const weights = new Map((await store.read()).entries.map((entry) => [entry.model, entry.weight]))
      expect(weightOf('glm-5.3', weights)).toBe(9)
      expect(weightOf('GLM-5.3', weights)).toBe(9)
      expect(weightOf('unknown-model', weights)).toBe(DEFAULT_MODEL_WEIGHT)
      await store.set({ model: 'glm-5.3', weight: null })
      expect((await store.read()).entries).toEqual([])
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
    const ordered = weightedOrder(candidates, new Map([['a', 0], ['b', 3]]), () => 0)
    expect(ordered).toEqual([{ provider: 'p2', model: 'b' }])
  })

  it('概率按权重：权重 9:1 时，低权重那条几乎不会被排到第一位', () => {
    const weights = new Map([['a', 9], ['b', 1]])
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
    const ordered = weightedOrder(candidates, new Map([['a', 5], ['b', 5]]), Math.random)
    expect(ordered.map((c) => c.model).sort()).toEqual(['a', 'b'])
  })
})
