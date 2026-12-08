/**
 * 子会话推理强度：**按候选模型自己声明的档位取中间档**（设计 §5）。
 *
 * 背景（2026-11-30 起多次事故）：派发时无条件带 `reasoningEffort: 'medium'`，
 * 候选模型不认这一档时宿主直接以 `UNSUPPORTED_REASONING_EFFORT` 拒绝请求，
 * 子会话第一轮就死（0ms 结束、LLM 调用 0 次、不熔断、不换候选）。
 *
 * 规则（设计 §5）：取 `resolveModelInfo(...).reasoning.efforts[].id` →
 * 按去空白、小写后的档名排序：none/off < minimal < low/light < medium < high <
 * xhigh/extra_high < max；不认识的档名排在所有已知档之后、彼此保持声明顺序
 * （稳定排序）；同 id 重复只留第一个；排序后取下标 `floor((n-1)/2)` 的那一档；
 * 空数组 → 不传；传出去的是模型自己声明的原 id（不动大小写）。
 *
 * 判定来源：**宿主模型目录的确切路由元数据**（`ctx.llm.resolveModelInfo(provider, model)`）。
 * 官方契约（docs/official/reference/subsystems/llm-streaming.md）：「单次异步 resolveModel()
 * 查询返回确切模型身份，以及…由模型持有的有序推理强度 ID」——这是「这一档强度这个模型认不认」
 * 的权威口径；模型清单（`listModels`）只给 id，不带强度档位，不能用来判定。
 *
 * 降级口径（目录缺失时怎么办）：目录拿不到（llm 服务缺席 / `resolveModelInfo` 抛错 /
 * 超时 / 元数据里没有 `reasoning` 段）→ **不传 `reasoningEffort`**，
 * 由该模型/通道用自己的默认强度。理由：不传最坏只是强度不是中间档；传错则子会话当场死。
 * 「不确定就不传」比「不确定就传」安全得多。
 */

/**
 * 推理强度的类型：宿主侧 ReasoningEffortId 不做校验（brandString），
 * 所以这里放宽为 string（只要模型目录里声明了就能传）。
 */
export type ChildReasoningEffort = string

/** 派发/回退想要的那一档强度（用户口径：中等）。只有候选支持它时才真的传。 */
export const CHILD_REASONING_EFFORT: ChildReasoningEffort = 'medium'

/** 已知强度档的排序权重（越小越靠前；未知档归到 MAX_KNOWN 之后保持声明序）。 */
const EFFORT_ORDER: Record<string, number> = {
  'none': 0, 'off': 0, '关闭': 0,
  'minimal': 1,
  'low': 2, 'light': 2,
  'medium': 3,
  'high': 4,
  'xhigh': 5, 'extra_high': 5,
  'max': 6,
}
const UNKNOWN_RANK = 7 // 未知档排在所有已知档之后

/**
 * 取强度档名（去空白、小写）的排序权重。未知档返回 UNKNOWN_RANK。
 */
function effortRank(id: string): number {
  const normalized = id.trim().toLowerCase()
  return EFFORT_ORDER[normalized] ?? UNKNOWN_RANK
}

/**
 * 从模型声明的推理强度列表里取中间档（设计 §5 纯函数）。
 *
 * 规则：去空白后按 `none/off < minimal < low/light < medium < high < xhigh/extra_high < max`
 * 排序；未知档名在已知之后保持声明顺序（稳定排序）；同 id 去重留首；
 * 取 `floor((n-1)/2)`（0 基）；空数组 → undefined。
 * 返回的是输入列表里的原始 id（不动大小写）。
 */
export function pickMidReasoningEffort(ids: readonly string[]): string | undefined {
  if (ids.length === 0) return undefined
  // 去重（按 trim 后的小写比较），保留第一个出现的原始 id。
  const seen = new Set<string>()
  const deduped: string[] = []
  for (const id of ids) {
    const key = id.trim().toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(id)
  }
  if (deduped.length === 0) return undefined
  // 稳定排序：已知档按权重，未知档保持声明序（sort 在 V8 是稳定的）。
  const sorted = [...deduped].sort((a, b) => {
    const ra = effortRank(a)
    const rb = effortRank(b)
    return ra - rb
  })
  const mid = Math.floor((sorted.length - 1) / 2)
  return sorted[mid]
}

/**
 * 宿主模型目录的最小面（可选依赖）：只有 `resolveModelInfo` 用于判定强度支持。
 * 缺席这个方法 → 目录读不到 → 一律按「未确认支持」处理。
 */
export interface ModelCatalogFace {
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<unknown>
}

/**
 * 取宿主模型目录面的取用器（可选）：**调用时取值**，llm 晚注入也能取到最新的一份。
 */
export type ModelCatalogLookup = () => ModelCatalogFace | undefined

/**
 * 模型目录查询面（listProviders + listModels）：判定候选是否仍在目录里。
 * 与 resolveModelInfo 分开，让需要目录清单的调用方（派发 / 模型切换）不必具备
 * resolveModelInfo。host 侧 `listProviders`/`listModels` 返回 Promise 或同步数组都接受。
 */
export interface ModelListedLlm {
  listProviders(): Promise<ReadonlyArray<{ id?: string }>> | ReadonlyArray<{ id?: string }>
  listModels(provider: string): Promise<ReadonlyArray<{ id?: string }>> | ReadonlyArray<{ id?: string }>
}

/** 查目录的超时（毫秒）：目录是辅助信息，不值得为它拖住派发。 */
const LOOKUP_TIMEOUT_MS = 2000

/**
 * 查一次确切路由元数据，带超时。超时/失败都算「读不到」（不抛给调用方）。
 * 竞速用的 promise 一律不 reject（错误先被吃掉再判），避免留下没人接的 rejection。
 */
async function lookupModelInfo(
  llm: ModelCatalogFace,
  provider: string,
  model: string,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const settled = llm
    .resolveModelInfo!(provider, model, signal)
    .then((value: unknown) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<{ ok: false; error: unknown }>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: new Error('model catalog lookup timed out') }), LOOKUP_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()
  })
  try {
    const result = await Promise.race([settled, expired])
    if (result.ok) return result.value
    throw result.error
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 派发/回退要用的强度选项：查目录取该模型声明的档位列表 → `pickMidReasoningEffort` 取中间档。
 * 目录读不到（llm 缺席 / resolveModelInfo 抛错 / 超时 / 无 reasoning 段 / 空档位表）→ `undefined`
 * （调用方据此**不出现** `reasoningEffort` 键，按该模型/通道自己的默认走）。
 *
 * 返回的是模型自己声明的原 id（不动大小写），不是归一后的名字。
 */
export async function childReasoningEffortOption(
  llm: ModelCatalogFace | undefined,
  candidate: { provider: string; model: string },
  signal?: AbortSignal,
): Promise<ChildReasoningEffort | undefined> {
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return undefined
  let info: unknown
  try {
    info = await lookupModelInfo(llm, candidate.provider, candidate.model, signal)
  } catch {
    return undefined
  }
  if (typeof info !== 'object' || info === null) return undefined
  const reasoning = (info as { reasoning?: unknown }).reasoning
  if (typeof reasoning !== 'object' || reasoning === null) return undefined
  const efforts = (reasoning as { efforts?: unknown }).efforts
  if (!Array.isArray(efforts)) return undefined
  const ids = efforts
    .map((entry) => (typeof entry === 'object' && entry !== null ? (entry as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === 'string')
  return pickMidReasoningEffort(ids)
}
