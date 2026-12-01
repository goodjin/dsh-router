/**
 * 推理强度判定（共享模块 reasoning-effort.ts）：
 *   支持 → 传 medium；不支持 / 目录缺失 → 不传（不出现 reasoningEffort 键）。
 */

import { describe, expect, it, vi } from 'vitest'

import {
  CHILD_REASONING_EFFORT,
  childReasoningEffortOption,
  resolveEffortSupport,
  type ModelCatalogFace,
} from '../../src/collaboration/reasoning-effort.ts'

function catalog(efforts: string[] | undefined): ModelCatalogFace {
  return {
    async resolveModelInfo(provider: string, model: string) {
      if (efforts === undefined) throw new Error('catalog down')
      return {
        provider,
        id: model,
        name: model,
        reasoning: { efforts: efforts.map((id) => ({ id, name: id })) },
      }
    },
  }
}

describe('resolveEffortSupport — 三分支', () => {
  it('支持：目录里列出了 medium', async () => {
    await expect(resolveEffortSupport(catalog(['low', 'medium', 'high']), 'p', 'm', 'medium')).resolves.toBe('supported')
  })

  it('不支持：目录里没有 medium（强度 id 由适配器自定，不做别名猜测）', async () => {
    await expect(resolveEffortSupport(catalog(['low', 'high', 'max']), 'p', 'm', 'medium')).resolves.toBe('unsupported')
    await expect(resolveEffortSupport(catalog(['off', 'low', 'high']), 'p', 'm', 'medium')).resolves.toBe('unsupported')
  })

  it('目录缺失：llm 缺席 / 查询抛错 / 元数据没有 reasoning 段 → unknown', async () => {
    await expect(resolveEffortSupport(undefined, 'p', 'm', 'medium')).resolves.toBe('unknown')
    await expect(resolveEffortSupport({}, 'p', 'm', 'medium')).resolves.toBe('unknown')
    await expect(resolveEffortSupport(catalog(undefined), 'p', 'm', 'medium')).resolves.toBe('unknown')
    await expect(
      resolveEffortSupport({ resolveModelInfo: async () => ({ provider: 'p', id: 'm', name: 'm' }) }, 'p', 'm', 'medium'),
    ).resolves.toBe('unknown')
  })

  it('空档位表 = 这个模型不认任何强度 → unsupported', async () => {
    await expect(resolveEffortSupport(catalog([]), 'p', 'm', 'medium')).resolves.toBe('unsupported')
  })

  it('查询超时按「读不到」处理（判不了就不传）', async () => {
    const slow: ModelCatalogFace = {
      resolveModelInfo: () => new Promise(() => {}),
    }
    await expect(resolveEffortSupport(slow, 'p', 'm', 'medium')).resolves.toBe('unknown')
  }, 10_000)
})

describe('childReasoningEffortOption — 支持才给强度', () => {
  it('支持 → medium', async () => {
    await expect(childReasoningEffortOption(catalog(['medium']), { provider: 'p', model: 'm' })).resolves.toBe('medium')
    expect(CHILD_REASONING_EFFORT).toBe('medium')
  })

  it('不支持 / 目录缺失 → undefined（调用方据此不出现该键）', async () => {
    await expect(childReasoningEffortOption(catalog(['low']), { provider: 'p', model: 'm' })).resolves.toBeUndefined()
    await expect(childReasoningEffortOption(undefined, { provider: 'p', model: 'm' })).resolves.toBeUndefined()
  })

  it('查询失败不会把 rejection 留在外面（没人接的 rejection 会让宿主进程退出）', async () => {
    const failing: ModelCatalogFace = {
      resolveModelInfo: vi.fn(async () => { throw new Error('boom') }),
    }
    await expect(childReasoningEffortOption(failing, { provider: 'p', model: 'm' })).resolves.toBeUndefined()
  })
})
