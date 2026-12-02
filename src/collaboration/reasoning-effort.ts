/**
 * 子会话推理强度：**候选支持才传，不支持（查不到支持证据）就不出现该键**。
 *
 * 背景（2026-11-30 起多次事故）：派发时无条件带 `reasoningEffort: 'medium'`，
 * 候选模型不认这一档时宿主直接以 `UNSUPPORTED_REASONING_EFFORT` 拒绝请求，
 * 子会话第一轮就死（0ms 结束、LLM 调用 0 次、不熔断、不换候选）。
 *
 * 判定来源：**宿主模型目录的确切路由元数据**（`ctx.llm.resolveModelInfo(provider, model)`）。
 * 官方契约（docs/official/reference/subsystems/llm-streaming.md）：「单次异步 resolveModel()
 * 查询返回确切模型身份，以及…由模型持有的有序推理强度 ID」——这是「这一档强度这个模型认不认」
 * 的权威口径；模型清单（`listModels`）只给 id，不带强度档位，不能用来判定。
 * 强度 id 由适配器自定（DeepSeek 是 off/low/high/max，别的通道可能是 medium 或别的词），
 * 所以按 id 精确比对，不做别名映射、不做大小写归一。
 *
 * 降级口径（目录缺失时怎么办）：目录拿不到（llm 服务缺席 / `resolveModelInfo` 抛错 /
 * 超时 / 元数据里没有 `reasoning` 段）→ 判为**未确认支持** → **不传 `reasoningEffort`**，
 * 由该模型/通道用自己的默认强度。理由：不传最坏只是强度不是 medium；传错则子会话当场死。
 * 「不确定就不传」比「不确定就传」安全得多。
 */

/** 推理强度的窄字面量联合（宿主只认自己那套 id；这里只用到 medium 一档）。 */
export type ChildReasoningEffort = 'low' | 'medium' | 'high'

/** 派发/回退想要的那一档强度（用户口径：中等）。只有候选支持它时才真的传。 */
export const CHILD_REASONING_EFFORT: ChildReasoningEffort = 'medium'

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

/** 判定结果：支持 / 不支持 / 目录缺失（读不到，判不了）。 */
export type EffortSupport = 'supported' | 'unsupported' | 'unknown'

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
 * 判定某个候选是否支持某一档推理强度。
 *
 * - `supported`：确切路由元数据里列出了这一档 id → 可以传。
 * - `unsupported`：元数据读到了、但没有这一档 → 不能传（传了会被宿主拒绝）。
 * - `unknown`：目录缺失/读不到/超时 → 判不了 → 按不支持处理（不传）。
 */
export async function resolveEffortSupport(
  llm: ModelCatalogFace | undefined,
  provider: string,
  model: string,
  effort: ChildReasoningEffort,
  signal?: AbortSignal,
): Promise<EffortSupport> {
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return 'unknown'
  let info: unknown
  try {
    info = await lookupModelInfo(llm, provider, model, signal)
  } catch {
    return 'unknown'
  }
  if (typeof info !== 'object' || info === null) return 'unknown'
  const reasoning = (info as { reasoning?: unknown }).reasoning
  if (typeof reasoning !== 'object' || reasoning === null) return 'unknown'
  const efforts = (reasoning as { efforts?: unknown }).efforts
  if (!Array.isArray(efforts)) return 'unknown'
  const ids = efforts
    .map((entry) => (typeof entry === 'object' && entry !== null ? (entry as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === 'string')
  // 空档位表 = 这个模型不认任何强度 id → 不传。
  if (ids.length === 0) return 'unsupported'
  return ids.includes(effort) ? 'supported' : 'unsupported'
}

/**
 * 派发/回退要用的强度选项：支持 → `'medium'`；不支持或判不了 → `undefined`
 * （调用方据此**不出现** `reasoningEffort` 键，按该模型/通道自己的默认走）。
 */
export async function childReasoningEffortOption(
  llm: ModelCatalogFace | undefined,
  candidate: { provider: string; model: string },
  signal?: AbortSignal,
): Promise<ChildReasoningEffort | undefined> {
  const support = await resolveEffortSupport(
    llm,
    candidate.provider,
    candidate.model,
    CHILD_REASONING_EFFORT,
    signal,
  )
  return support === 'supported' ? CHILD_REASONING_EFFORT : undefined
}
