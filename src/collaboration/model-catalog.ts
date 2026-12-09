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

/**
 * 模型目录查询的三种结果（判定核心见下）：present = 在目录里；missing = 提供方可路由
 * 但清单不含该模型；unlisted = 提供方不在可路由名单里（可能被隐藏）；unreadable =
 * 目录本身读不到（判不了）。判定「在名单但清单里没有」是 missing 与 unlisted 的分界：
 * 前者说明用户主动取消勾选/移除、后者说明提供方当前没被路由，两者的提示口径不同。
 */
export type ModelListed = 'missing' | 'present' | 'unlisted' | 'unreadable'

/** 可路由分组（groups 里的一项）：提供方 id 与它的模型条目。 */
export interface CatalogGroup {
  id: string
  name?: string
  models: ReadonlyArray<{ id?: string; name?: string; description?: string }>
}

/** 一次读目录的结果（派发选级别用）：分组 / 可路由提供方名单 / 失败清单 / 问题说明。 */
export interface ModelCatalogRead {
  groups: CatalogGroup[]
  routableProviders: ReadonlyArray<string>
  failures: ReadonlyArray<{ id?: string; name?: string }>
  /** 目录形状不对（不是对象、缺字段）；超时/抛错由调用方单独标原因。 */
  problem?: 'shape'
}

/** 目录里某个 (provider, model) 对的三态判定：present / missing / unlisted。 */
export type RoutableVerdict = 'present' | 'missing' | 'unlisted'

/** 模型目录（sessionController.modelCatalog() 的最小面）：一次调用拿全量。 */
export interface ModelCatalogReaderFace {
  modelCatalog(): Promise<unknown>
}

/**
 * 规范化一次 modelCatalog() 结果；形状不对返回 problem='shape'（调用方按「读不到目录」处理）。
 * 只读可路由分组（模型数为 0 的提供方不进 groups，宿主已过滤）与 failures，其余字段不关心。
 */
export function parseModelCatalog(value: unknown): ModelCatalogRead | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { groups: [], routableProviders: [], failures: [], problem: 'shape' }
  const record = value as { groups?: unknown; routableProviders?: unknown; failures?: unknown }
  if (!Array.isArray(record.groups) || !Array.isArray(record.routableProviders)) {
    return { groups: [], routableProviders: [], failures: [], problem: 'shape' }
  }
  const groups: CatalogGroup[] = []
  for (const group of record.groups) {
    if (typeof group !== 'object' || group === null || Array.isArray(group)) continue
    const g = group as { id?: unknown; name?: unknown; models?: unknown }
    if (typeof g.id !== 'string' || g.id.trim() === '') continue
    const models = Array.isArray(g.models)
      ? g.models.filter((m): m is { id?: string; name?: string; description?: string } => typeof m === 'object' && m !== null && !Array.isArray(m))
      : []
    groups.push({ id: g.id, name: typeof g.name === 'string' ? g.name : undefined, models })
  }
  const routableProviders = record.routableProviders.filter((id): id is string => typeof id === 'string')
  const failures = Array.isArray(record.failures)
    ? record.failures.filter((f): f is { id?: string; name?: string } => typeof f === 'object' && f !== null && !Array.isArray(f))
    : []
  return { groups, routableProviders, failures }
}

/** provider 是否在可路由名单里（groups 非空的提供方）。 */
export function routable(providers: ReadonlyArray<{ id?: string }> | undefined, provider: string): boolean {
  return providerListed(providers, provider)
}

/**
 * 判定核心（唯一口径）：拿预取到的 providers / models 判 present / missing / unlisted。
 * 调用方只有拿到 providers 与某 provider 的 models 后才调（派发按级别筛成员时用），
 * 判定口径与 judgeListed 一致：provider 不在名单 = unlisted；名单在而模型不在 = missing。
 */
export function judgeRoutable(
  providers: ReadonlyArray<{ id?: string }> | undefined,
  models: ReadonlyArray<{ id?: string }> | undefined,
  provider: string,
  model: string,
): RoutableVerdict {
  if (!routable(providers, provider)) return 'unlisted'
  if (models === undefined) return 'unlisted'
  return models.some((item) => item?.id === model) ? 'present' : 'missing'
}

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

/**
 * 用宿主 llm 面现拼一份目录（sessionController 的目录面拿不到时的兜底）。
 *
 * 为什么不叠在 modelCatalog() 上做容错：目录面是**会话作用域**的服务，运行中换实例/短暂缺席
 * 都会让取用器返回 undefined（2026-12-09 现场：同一进程 11:14 起能派，11:32 起持续报「目录为空」）；
 * 而 llm 是全局服务，listProviders + listModels 就是目录的来源本身。取不到目录面时直接向它要，
 * 比等宿主把目录面还回来可靠。
 *
 * 形状与 modelCatalog() 的结果一致（groups / routableProviders），调用方 parseModelCatalog 可直接吃。
 * 单个 provider 的清单读失败只跳过它，不让整份目录失败。
 */
export async function buildCatalogFromLlm(llm: ModelListedLlm): Promise<{
  groups: CatalogGroup[]
  routableProviders: string[]
  failures: Array<{ id?: string; name?: string }>
}> {
  const providers = await fetchProviders(llm)
  if (providers === undefined) throw new Error('llm.listProviders returned no list')
  const groups: CatalogGroup[] = []
  const routableProviders: string[] = []
  for (const provider of providers) {
    const id = typeof provider?.id === 'string' ? provider.id : undefined
    if (id === undefined || id === '') continue
    routableProviders.push(id)
    const models = await fetchModels(llm, id)
    if (models === undefined) continue
    const named = models.flatMap((model) => {
      const modelId = typeof model?.id === 'string' ? model.id : undefined
      if (modelId === undefined || modelId === '') return []
      return [{ id: modelId, name: modelId }]
    })
    if (named.length === 0) continue
    groups.push({ id, name: id, models: named })
  }
  return { groups, routableProviders, failures: [] }
}
