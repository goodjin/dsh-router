/**
 * 推理强度中位选择（reasoning-effort.ts）：
 *   pickMidReasoningEffort 纯函数：按设计 §5 排序规则取中间档。
 *   childReasoningEffortOption：查目录取档位 → pickMidReasoningEffort 取中间档。
 */

import { describe, expect, it, vi } from 'vitest'

import {
  CHILD_REASONING_EFFORT,
  childReasoningEffortOption,
  pickMidReasoningEffort,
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

describe('pickMidReasoningEffort — 纯函数', () => {
  it('ZCode 四档 [none,low,high,max] → low', () => {
    expect(pickMidReasoningEffort(['none', 'low', 'high', 'max'])).toBe('low')
  })

  it('Grok-4.7 乱序 [xhigh,high,medium,low] → medium', () => {
    expect(pickMidReasoningEffort(['xhigh', 'high', 'medium', 'low'])).toBe('medium')
  })

  it('Codex 五档 [low,medium,high,xhigh,max] → high', () => {
    expect(pickMidReasoningEffort(['low', 'medium', 'high', 'xhigh', 'max'])).toBe('high')
  })

  it('Trae CN [light,high,extra_high] → high', () => {
    expect(pickMidReasoningEffort(['light', 'high', 'extra_high'])).toBe('high')
  })

  it('MiniMax [low,medium,high,xhigh,max] → high', () => {
    expect(pickMidReasoningEffort(['low', 'medium', 'high', 'xhigh', 'max'])).toBe('high')
  })

  it('Qoder/QoderCN [low,medium,high,max,xhigh] → high', () => {
    expect(pickMidReasoningEffort(['low', 'medium', 'high', 'max', 'xhigh'])).toBe('high')
  })

  it('OpenRouter [low,medium,high] → medium', () => {
    expect(pickMidReasoningEffort(['low', 'medium', 'high'])).toBe('medium')
  })

  it('Antigravity [medium,high,low] → medium', () => {
    expect(pickMidReasoningEffort(['medium', 'high', 'low'])).toBe('medium')
  })

  it('DeepSeek 官方 [off,low,high,max] → low', () => {
    expect(pickMidReasoningEffort(['off', 'low', 'high', 'max'])).toBe('low')
  })

  it('两档 [关闭,high] → 关闭档（偶数偏低，下标 0）', () => {
    expect(pickMidReasoningEffort(['关闭', 'high'])).toBe('关闭')
  })

  it('空数组 → undefined', () => {
    expect(pickMidReasoningEffort([])).toBeUndefined()
  })

  it('单档 → 该档', () => {
    expect(pickMidReasoningEffort(['medium'])).toBe('medium')
  })

  it('未知档名排在所有已知之后（保持声明序）', () => {
    // turbo 是未知档，排在高之后：sorted = [low(2), high(4), turbo(7)]，n=3 mid=1 → 'high'
    expect(pickMidReasoningEffort(['low', 'turbo', 'high'])).toBe('high')
  })

  it('重复档名去重留首', () => {
    expect(pickMidReasoningEffort(['low', 'medium', 'medium', 'high'])).toBe('medium')
  })

  it('大小写不敏感排序（去空白、小写后比较权重）', () => {
    // HIGH(4), Low(2), Medium(3) → sorted: Low, Medium, HIGH → n=3 mid=1 → 'Medium'
    expect(pickMidReasoningEffort(['HIGH', ' Low ', 'Medium'])).toBe('Medium')
  })

  it('off 和 none 同权重（0），排序稳定', () => {
    // [off, none, low] → off/none 同权重 0，stable sort 保持声明序 → [off, none, low]
    // n=3, mid=1 → 'none'
    expect(pickMidReasoningEffort(['off', 'none', 'low'])).toBe('none')
  })

  it('xhigh 和 extra_high 同权重（5）', () => {
    // [low, xhigh, extra_high, max] → [low(2), xhigh(5), extra_high(5), max(6)]
    // n=4, mid=floor(3/2)=1 → 'xhigh'
    expect(pickMidReasoningEffort(['low', 'xhigh', 'extra_high', 'max'])).toBe('xhigh')
  })

  it('传出去的是模型自己声明的原 id（不动大小写）', () => {
    expect(pickMidReasoningEffort(['LOW', 'Medium', 'HIGH'])).toBe('Medium')
  })

  it('全部未知档 → 保持声明序取中间', () => {
    expect(pickMidReasoningEffort(['alpha', 'beta', 'gamma'])).toBe('beta')
  })
})

describe('childReasoningEffortOption — 查目录取中间档', () => {
  it('ZCode 目录 [none,low,high,max] → low', async () => {
    await expect(childReasoningEffortOption(catalog(['none', 'low', 'high', 'max']), { provider: 'p', model: 'm' })).resolves.toBe('low')
  })

  it('Codex 目录 [low,medium,high,xhigh,max] → high', async () => {
    await expect(childReasoningEffortOption(catalog(['low', 'medium', 'high', 'xhigh', 'max']), { provider: 'p', model: 'm' })).resolves.toBe('high')
  })

  it('Trae CN 目录 [light,high,extra_high] → high', async () => {
    await expect(childReasoningEffortOption(catalog(['light', 'high', 'extra_high']), { provider: 'p', model: 'm' })).resolves.toBe('high')
  })

  it('Grok-4.7 目录乱序 [xhigh,high,medium,low] → medium', async () => {
    await expect(childReasoningEffortOption(catalog(['xhigh', 'high', 'medium', 'low']), { provider: 'p', model: 'm' })).resolves.toBe('medium')
  })

  it('单档目录 → 该档', async () => {
    await expect(childReasoningEffortOption(catalog(['medium']), { provider: 'p', model: 'm' })).resolves.toBe('medium')
  })

  it('空档位表 → undefined（不传 reasoningEffort）', async () => {
    await expect(childReasoningEffortOption(catalog([]), { provider: 'p', model: 'm' })).resolves.toBeUndefined()
  })

  it('目录缺失（llm 缺席）→ undefined', async () => {
    await expect(childReasoningEffortOption(undefined, { provider: 'p', model: 'm' })).resolves.toBeUndefined()
  })

  it('目录无 resolveModelInfo 方法 → undefined', async () => {
    await expect(childReasoningEffortOption({}, { provider: 'p', model: 'm' })).resolves.toBeUndefined()
  })

  it('元数据没有 reasoning 段 → undefined', async () => {
    const face: ModelCatalogFace = {
      async resolveModelInfo() {
        return { provider: 'p', id: 'm', name: 'm' }
      },
    }
    await expect(childReasoningEffortOption(face, { provider: 'p', model: 'm' })).resolves.toBeUndefined()
  })

  it('reasoning 段不是对象 → undefined', async () => {
    const face: ModelCatalogFace = {
      async resolveModelInfo() {
        return { provider: 'p', id: 'm', name: 'm', reasoning: 'bad' }
      },
    }
    await expect(childReasoningEffortOption(face, { provider: 'p', model: 'm' })).resolves.toBeUndefined()
  })

  it('efforts 不是数组 → undefined', async () => {
    const face: ModelCatalogFace = {
      async resolveModelInfo() {
        return { provider: 'p', id: 'm', name: 'm', reasoning: { efforts: 'bad' } }
      },
    }
    await expect(childReasoningEffortOption(face, { provider: 'p', model: 'm' })).resolves.toBeUndefined()
  })

  it('efforts 条目不是对象 → 跳过', async () => {
    const face: ModelCatalogFace = {
      async resolveModelInfo() {
        return { provider: 'p', id: 'm', name: 'm', reasoning: { efforts: [42, null, { id: 'medium' }, { id: 'high' }] } }
      },
    }
    await expect(childReasoningEffortOption(face, { provider: 'p', model: 'm' })).resolves.toBe('medium')
  })

  it('查询抛错 → undefined（不 rejection 外泄）', async () => {
    const failing: ModelCatalogFace = {
      resolveModelInfo: vi.fn(async () => { throw new Error('boom') }),
    }
    await expect(childReasoningEffortOption(failing, { provider: 'p', model: 'm' })).resolves.toBeUndefined()
  })

  it('查询超时按「读不到」处理（判不了就不传）', async () => {
    const slow: ModelCatalogFace = {
      resolveModelInfo: () => new Promise(() => {}),
    }
    await expect(childReasoningEffortOption(slow, { provider: 'p', model: 'm' })).resolves.toBeUndefined()
  }, 10_000)

  it('CHILD_REASONING_EFFORT 仍导出（值为 medium，兼容旧引用）', () => {
    expect(CHILD_REASONING_EFFORT).toBe('medium')
  })
})
