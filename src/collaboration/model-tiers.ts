/**
 * 模型档位表与角色档位推导（不维护角色名表——角色档位从候选列表推导）。
 *
 * 重模型池（用户决策）：glm-5.3 / glm-5.4、astra-6 / astra-6.2、minimax-4、
 * kimi-3.1-pro、grok-4.7。族表与别名表按设计最终版校正：
 * - zcode 同一家两种拼写并存（声明 `GLM-5.3` 大写、网关新到型号 `glm-5.4` 小写），
 *   两写法都在表内；匹配本身大小写不敏感，列两份是给维护者看的提醒；
 * - `MiniMax-M4` 大写；`gpt-6-astra` 在表内，`gpt-6.2-astra` **不在**（本机目录不保证有，
 *   等桌面重启后复核再补）；
 * - qoder 系上游把「最新/推荐」编成别名（gmodel / gmodel_latest / kmodel_latest /
 *   mmodel_latest），必须显式对号，不能靠前缀或包含匹配；
 * - 同前缀但**不是**重模型的 id（mmodel / qmodel_latest / jmodel / gfmodel / kmodel）
 *   显式列进排除项，防止别名表扩展时误认。上游换绑（如 gmodel 换成别家）是静默错档
 *   的源头，靠派发返回的 quota/降级说明与这里的注释对账。
 *
 * 角色档位（roleTier）从候选推导：
 * - 候选为空 → 轻（空候选走宿主默认模型，不存在「重模型全不可用」的场景）；
 * - 全部候选都解析为重族 → 重；
 * - 重轻混配 → 轻 + 告警一次（按角色名记忆，同一角色只喊一次，不报错——报错会挡派发）；
 * - 全部候选都是未知 id（既不在重族也不在已知轻表）→ 轻 + 告警一次。
 * 提供方是否被隐藏**不参与**档位判定：档位是「这个角色的意图」，模板里写了重候选
 * 就是重档意图；跟着运行时的行状态飘会让降级行为抖动。
 *
 * 降级池（DEGRADE_POOL）：判为重档的角色，经过熔断 → 目录 → 额度三道过滤后一个候选
 * 都不剩时才启用；5 项、跨多家（opencode-global 恰 1 个——本机无法确认它的调用密钥是否
 * 已配）。模板里的角色候选永远优先；轻档角色不用降级池。
 */

import type { RoleModelCandidate } from './types.ts'

/** 重模型族表：族名 → 该族的模型 id（大小写不敏感精确匹配，不做前缀/包含匹配）。 */
export const HEAVY_MODEL_FAMILIES = {
  'glm-5.3': ['glm-5.3', 'GLM-5.3'],
  'glm-5.4': ['glm-5.4'],
  'astra-6': ['gpt-6-astra'],
  'minimax-4': ['minimax-m4', 'MiniMax-M4'],
  'kimi-3.1-pro': ['kimi-k3.1-pro'],
  'grok-4.7': ['grok-4.7'],
} as const

export type HeavyModelFamily = keyof typeof HEAVY_MODEL_FAMILIES

/**
 * 行内别名 → 族（qoder 系上游定义；2026-12-07 对照 ~/.dsh/qodercn daily-catalog 核对）。
 * 显式排除项（同前缀但不是重模型）不在表内，见 NON_HEAVY_EXCLUSIONS。
 */
const HEAVY_ALIASES: Record<string, HeavyModelFamily> = {
  gmodel: 'glm-5.3',
  gmodel_latest: 'glm-5.4',
  kmodel_latest: 'kimi-3.1-pro',
  mmodel_latest: 'minimax-4',
}

/**
 * 同前缀但**不是**重模型的 id，必须显式排除，免得被误认成重候选：
 * mmodel = MiniMax-M3.1-Flash、qmodel_latest = Qwen4-Max、jmodel = Step-5、
 * gfmodel = GLM-5.3-Flash、kmodel = Kimi-K2.8-preview（全部轻档）。
 */
const NON_HEAVY_EXCLUSIONS: ReadonlySet<string> = new Set([
  'mmodel',
  'qmodel_latest',
  'jmodel',
  'gfmodel',
  'kmodel',
])

/**
 * 已知轻模型 id（用于区分「混配告警」与「全未知告警」）：内置降级池 + 设计里四个
 * 轻档组的候选 id，外加 workbuddy 的 hy4free（免费档 Hy4，不在设计轻档组、但同为
 * 已知轻模型，出现时不应触发「全未知」告警）。命中与否只影响要不要告警，
 * 不影响档位（不进重族一律按轻处理）。
 */
const KNOWN_LIGHT_IDS: ReadonlySet<string> = new Set([
  'step-5',
  'step-5-preview',
  'iquest-q1',
  'qwen4-max',
  'mimo-v2.6-pro',
  'hy4std',
  'hy4free',
  'hy4',
  'gemini-4-argon',
  ...NON_HEAVY_EXCLUSIONS,
])

/** 模型 id 是否属于重模型池（别名优先 → 族表精确匹配，大小写不敏感；都不中 → 非重）。 */
export function isHeavyModel(modelId: string): boolean {
  const key = modelId.trim().toLowerCase()
  if (key === '') return false
  if (NON_HEAVY_EXCLUSIONS.has(key)) return false
  const family = HEAVY_ALIASES[key]
  if (family !== undefined) return true
  return Object.values(HEAVY_MODEL_FAMILIES).some((ids) => ids.some((id) => id.toLowerCase() === key))
}

/** 角色（候选模型列表）的档位：'heavy' 只有在「全部候选都属于重模型池」时才给出。 */
export type RoleTier = 'heavy' | 'light'

/** 已告警过的角色名（进程内记忆；同一角色只喊一次，避免每次派发刷屏）。 */
const warnedRoles = new Set<string>()

/**
 * 从候选列表推导角色档位。空候选 → 轻（不告警）；全重 → 重；重轻混配 → 轻 + 告警一次；
 * 全部未知 id → 轻 + 告警一次。提供方是否隐藏不参与判定。
 */
export function roleTier(
  models: ReadonlyArray<RoleModelCandidate> | undefined,
  roleName: string,
): RoleTier {
  const candidates = models ?? []
  if (candidates.length === 0) return 'light'
  const heavyCount = candidates.filter((c) => isHeavyModel(c.model)).length
  if (heavyCount === candidates.length) return 'heavy'
  // 到这里的都是轻档；只有两种情形要喊一声：混了重候选（重轻混配）、或整列全是
  // 表外 id（池表可能漏了新模型）。认不出的 id 一律按轻处理，不报错、不挡派发。
  const unknownCount = candidates.filter((c) => !isKnownModelId(c.model)).length
  if (heavyCount > 0 || unknownCount === candidates.length) {
    if (!warnedRoles.has(roleName)) {
      warnedRoles.add(roleName)
      const mixed = candidates
        .filter((c) => !isHeavyModel(c.model))
        .map((c) => `${c.provider}/${c.model}`)
        .join('、')
      console.warn(
        `[dsh-router] 角色候选档位异常（按轻档处理，派发不受影响）：角色=${roleName}` +
          (heavyCount > 0
            ? ` 重轻混配，非重候选：${mixed}；重候选应只出现在重档角色`
            : ` 全部候选都不在档位表里（按轻档）：${mixed}；若确属重模型请补 model-tiers.ts 族表`),
      )
    }
  }
  return 'light'
}

/** 模型 id 是否在档位表里能认出来（重族、别名或已知轻表）。 */
function isKnownModelId(modelId: string): boolean {
  const key = modelId.trim().toLowerCase()
  if (key === '') return false
  if (KNOWN_LIGHT_IDS.has(key) || NON_HEAVY_EXCLUSIONS.has(key)) return true
  if (HEAVY_ALIASES[key] !== undefined) return true
  return Object.values(HEAVY_MODEL_FAMILIES).some((ids) => ids.some((id) => id.toLowerCase() === key))
}

/** 清掉告警记忆（测试用；生产不调）。 */
export function resetTierWarnings(): void {
  warnedRoles.clear()
}

/**
 * 内置轻模型降级池（重档角色三道过滤后一个候选都不剩时的应急方案）：
 * 5 项、跨 4 家，opencode-global 恰 1 个（本机无法确认它的调用密钥是否已配，只给一个名额）。
 * 与角色模板候选的关系：模板候选永远优先，降级池只在全灭时启用；两者不共享列表、互不覆盖。
 * 池里每一项同样要过熔断 → 目录 → 额度三道过滤（dispatch.ts 统一走）。
 */
export const DEGRADE_POOL: ReadonlyArray<RoleModelCandidate> = [
  { provider: 'acp:opencode-global', model: 'step-5' },
  { provider: 'iquest', model: 'IQuest-Q1' },
  { provider: 'acp:acp-qwen-office', model: 'qwen4-max' },
  { provider: 'acp:acp-trae-cn', model: 'mimo-v2.6-pro' },
  { provider: 'acp:acp-workbuddy', model: 'hy4std' },
]
