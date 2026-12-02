/**
 * 模型目录查询的唯一口径：判定某个模型是否仍在宿主模型目录里（present / missing / unreadable）。
 *
 * 派发（dispatch.ts 过滤「不在目录里的候选」）与失败回退（model-switch.ts 判 INVALID_REQUEST
 * 该不该换模型）共用这一份判定，不各写一份。与 reasoning-effort.ts 的 resolveModelInfo 是两回事：
 * 后者查单模型的确切路由元数据（强度支持），这里查 provider/model 是否在目录清单
 * （用户是否还在用这个模型）。
 *
 * 结果口径（判定核心 judgeListed，见下）：
 * - `present`：provider 与 model 都能在目录里读到 → 确认在目录里。
 * - `missing`：provider 在名单里、但 model 不在该 provider 的模型清单里 → 用户已取消勾选/移除。
 * - `unreadable`：llm 缺席 / listProviders 抛错 / provider 不在名单 / listModels 抛错
 *   / 返回值非数组 → 判不了（不是「不在目录里」）。调用方据此「判不了就不判」，
 *   不误把候选剔光（目录查询失败时派发照常进行、模型切换留在原模型）。
 *
 * 宿主 llm 面（listProviders / listModels）返回 Promise 或同步数组都接受。
 */

/** 模型目录查询的最小面（listProviders + listModels）。 */
export interface ModelListedLlm {
  listProviders(): Promise<ReadonlyArray<{ id?: string }>> | ReadonlyArray<{ id?: string }>
  listModels(provider: string): Promise<ReadonlyArray<{ id?: string }>> | ReadonlyArray<{ id?: string }>
}

/** 目录查询的三种结果：present / missing / unreadable（见 modelListed）。 */
export type ModelListed = 'missing' | 'present' | 'unreadable'

/** provider 是否在目录名单里（判定的第一步；带缓存的取数方也用它决定要不要继续查该 provider 的清单）。 */
export function providerListed(
  providers: ReadonlyArray<{ id?: string }> | undefined,
  provider: string,
): boolean {
  return providers !== undefined && providers.some((item) => item?.id === provider)
}

/**
 * 判定核心（唯一口径）：拿**预取到的** providers / models 判 present / missing / unreadable。
 * modelListed 取完数据走它；dispatch.ts 的 filterByCatalog 带缓存逐候选调它——两处共用同一份
 * 判定，不各写一份。undefined = 那份数据没取到（抛错 / 非数组 / 挂起超时）→ 判不了 → unreadable。
 */
export function judgeListed(
  providers: ReadonlyArray<{ id?: string }> | undefined,
  models: ReadonlyArray<{ id?: string }> | undefined,
  provider: string,
  model: string,
): ModelListed {
  if (!providerListed(providers, provider)) return 'unreadable'
  if (models === undefined) return 'unreadable'
  return models.some((item) => item?.id === model) ? 'present' : 'missing'
}

/** 取 provider 名单：抛错 / 非数组 → undefined（判不了）。 */
async function fetchProviders(llm: ModelListedLlm): Promise<ReadonlyArray<{ id?: string }> | undefined> {
  try {
    const listed = await llm.listProviders()
    return Array.isArray(listed) ? listed : undefined
  } catch {
    return undefined
  }
}

/** 取某 provider 的模型清单：抛错 / 非数组 → undefined（判不了）。 */
async function fetchModels(llm: ModelListedLlm, provider: string): Promise<ReadonlyArray<{ id?: string }> | undefined> {
  try {
    const listed = await llm.listModels(provider)
    return Array.isArray(listed) ? listed : undefined
  } catch {
    return undefined
  }
}

/**
 * 判定某个模型是否仍在宿主模型目录里。唯一口径，派发与失败回退共用。
 * 一次判一个、无缓存的调用方走这里；带缓存的调用方（dispatch.ts 的 filterByCatalog）
 * 预取 providers / models 后逐候选走 judgeListed——判定仍是这一份。
 */
export async function modelListed(
  llm: ModelListedLlm | undefined,
  provider: string,
  model: string,
): Promise<ModelListed> {
  if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return 'unreadable'
  const providers = await fetchProviders(llm)
  // provider 不在名单 → 判不了，也不必再查该 provider 的清单（与 judgeListed 的第一步同一判定）。
  if (!providerListed(providers, provider)) return 'unreadable'
  const models = await fetchModels(llm, provider)
  return judgeListed(providers, models, provider, model)
}
