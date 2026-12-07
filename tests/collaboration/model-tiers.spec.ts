/**
 * 模型档位表与角色档位推导（model-tiers.ts）测试：固定两张表与推导的四种边界。
 *
 * - 族表/别名表：池内 id 逐个解析到「重」；显式排除项（同前缀但不是重）必须解析为「非重」；
 *   大小写不敏感精确匹配，不做前缀/包含匹配。
 * - roleTier：候选为空 → 轻（不告警）；全重 → 重；重轻混配 → 轻 + 每角色只告警一次；
 *   全部未知 id → 轻 + 告警一次；提供方是否隐藏不参与判定。
 * - DEGRADE_POOL：5 项、跨多家、opencode-global 恰 1 个名额。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { DEGRADE_POOL, isHeavyModel, resetTierWarnings, roleTier } from '../../src/collaboration/model-tiers.ts'

afterEach(() => {
  resetTierWarnings()
  vi.restoreAllMocks()
})

describe('isHeavyModel：族表与别名表（精确匹配，大小写不敏感）', () => {
  it('池内 id 逐个判重（含两套拼写）', () => {
    for (const id of [
      'glm-5.3', 'GLM-5.3', 'glm-5.4', 'gpt-6-astra', 'minimax-m4', 'MiniMax-M4',
      'kimi-k3.1-pro', 'grok-4.7',
    ]) {
      expect(isHeavyModel(id), id).toBe(true)
    }
  })

  it('qoder 别名对号：gmodel/gmodel_latest/kmodel_latest/mmodel_latest 是重', () => {
    expect(isHeavyModel('gmodel')).toBe(true)
    expect(isHeavyModel('gmodel_latest')).toBe(true)
    expect(isHeavyModel('kmodel_latest')).toBe(true)
    expect(isHeavyModel('mmodel_latest')).toBe(true)
  })

  it('显式排除项：同前缀但不是重模型（全是轻）', () => {
    for (const id of ['mmodel', 'qmodel_latest', 'jmodel', 'gfmodel', 'kmodel']) {
      expect(isHeavyModel(id), id).toBe(false)
    }
  })

  it('gpt-6.2-astra 不在族表（本机目录不保证有，等重启后复核再补）', () => {
    expect(isHeavyModel('gpt-6.2-astra')).toBe(false)
  })

  it('精确匹配，不做前缀/包含匹配；未知 id 非重', () => {
    expect(isHeavyModel('GLM-5.3-Flash')).toBe(false)
    expect(isHeavyModel('glm-5.3-flash')).toBe(false)
    expect(isHeavyModel('kimi-k2.8-preview')).toBe(false)
    expect(isHeavyModel('step-5')).toBe(false)
    expect(isHeavyModel('')).toBe(false)
  })
})

describe('roleTier：从候选推导档位（不维护角色名表）', () => {
  it('候选为空 → 轻，不告警', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(roleTier(undefined, '空角色')).toBe('light')
    expect(roleTier([], '空角色2')).toBe('light')
    expect(warn).not.toHaveBeenCalled()
  })

  it('全部候选属于重模型池 → 重（含隐藏提供方的重候选：隐藏不参与档位判定）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(roleTier([
      { provider: 'acp:acp-zcode', model: 'GLM-5.3' },
      { provider: 'acp:acp-codex-global', model: 'gpt-6-astra' },
      { provider: 'acp:acp-qodercn', model: 'kmodel_latest' },
      { provider: 'acp:acp-qoder-global', model: 'gmodel' }, // 该提供方当前被隐藏，仍算重档意图
    ], '重档角色')).toBe('heavy')
    expect(warn).not.toHaveBeenCalled()
  })

  it('重轻混配 → 轻 + 告警一次（同一角色只喊一次）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const models = [
      { provider: 'acp:acp-zcode', model: 'GLM-5.3' },
      { provider: 'acp:opencode-global', model: 'step-5' },
    ]
    expect(roleTier(models, '混配角色')).toBe('light')
    expect(roleTier(models, '混配角色')).toBe('light')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('混配角色')
    expect(warn.mock.calls[0]?.[0]).toContain('step-5')
  })

  it('全部候选都是未知 id → 轻 + 告警一次（提示族表可能漏了新模型）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const models = [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }]
    expect(roleTier(models, '未知角色')).toBe('light')
    expect(roleTier(models, '未知角色')).toBe('light')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('档位表')
  })

  it('已知轻模型候选 → 轻，不告警', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(roleTier([
      { provider: 'acp:opencode-global', model: 'step-5' },
      { provider: 'iquest', model: 'IQuest-Q1' },
      { provider: 'acp:acp-qodercn', model: 'jmodel' },
      { provider: 'acp:acp-qoder-global', model: 'qmodel_latest' },
    ], '轻档角色')).toBe('light')
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('DEGRADE_POOL：内置轻模型降级池', () => {
  it('5 项、跨多家、opencode-global 恰 1 个名额', () => {
    expect(DEGRADE_POOL).toHaveLength(5)
    const providers = new Set(DEGRADE_POOL.map((row) => row.provider))
    expect(providers.size).toBeGreaterThanOrEqual(4)
    expect(DEGRADE_POOL.filter((row) => row.provider === 'acp:opencode-global')).toHaveLength(1)
  })

  it('池内模型 id 全部能解析（属已知轻表，不会被判重）', () => {
    for (const row of DEGRADE_POOL) {
      expect(isHeavyModel(row.model), row.model).toBe(false)
    }
  })
})
