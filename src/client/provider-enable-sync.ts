/**
 * 插件家（acp: 模型行插件）启用同步适配器——第二轮接入，第三轮按插件仓 handler 修正载荷。
 *
 * 统一语义（覆盖各家原生两派差异，**主动勾选才可用**）：
 *  - 勾上 = 该家全部模型**显式全选**：POST 明确的全量清单（用 GET 拿到的该家全部模型 id），
 *    绝不调各家「恢复默认」的缺省分支（不带 ids 的 POST 各家语义不一：回默认 / clear）；
 *  - 取消 = 该家全部模型**全不选**：空名单 / 整组隐藏，没有任何「未勾却可用」；
 *  - 部分勾选 = load 返回 'partial'，勾选框渲染半选（indeterminate）；
 *  - 落盘走各家原生路由与格式，面板侧统一语义，不改任何插件仓。
 *
 * 全量集合 = GET 的 declared ∪ models ∪ default（去重保序）。第三轮按各家 handler 核对过：
 *  - workbuddy / qwen-office：GET `models` 是站点清单，未登录为空；运行时发布集是
 *    `runtimeModelsOf ?? declaredModels`，声明清单只出现在 GET 的 `default`
 *    （dsh-workbuddy workbuddy-login.ts checklistAnswer；dsh-qwen-office qwen-office-login.ts
 *    checklistAnswer）。并上 default 才和运行时集合对齐。
 *  - grok：GET models 来自 loadCatalog，读不到缓存就回落 BUILTIN_MODELS，正常不为空
 *    （dsh-grok grok/catalog.ts）。运行时同样用这份清单，空了才是真的没有。
 *  - opencode：GET models 就是 catalog.ensure 的候选，与运行时 visibleModels 同源
 *    （dsh-opencode opencode-routes.ts catalogReply）。磁盘是黑名单（hidden + groupOff），
 *    但接口边界 POST `{ids}` 就是可见集：取消 `{ids:[]}` → groupOff；勾上全量 ids 会清掉逐条
 *    屏蔽。这是用户裁定的「勾上 = 全部显式全选」，不是缺陷。
 *  - openrouter：GET `models` 是 extrasOf() 去掉 declared 的增选；运行时可见集 =
 *    applyAdditiveSelection(declared, extrasOf(), selected)。declared ∪ models 与候选全集同集
 *    （dsh-openrouter openrouter-routes.ts GET、registry.ts visibleModelsOf）。
 *  - trae-cn / minimax / zcode：GET modelsOf() 在运行时清单为空时回落 declaredModels，与发布同源。
 *  - qoder / qodercn：站点清单拉不到就空着，没有声明清单兜底（qoder-login.ts GET 注释）。
 * 全量仍为空时 load 返回「不可用」（不是未勾选），save(true) 拒写、不发 POST——
 * 否则 `{ids:[]}` 会被各家当成撤路由，点「启用」反而关掉这家。
 *
 * 路由表（provider 路由 id = acp:<presetId>，与各家 cordis.patch.yml 挂载行核对过）：
 *   acp:acp-workbuddy    /acp-agent/workbuddy/models   ids 派（POST {ids}）
 *   acp:acp-qoder-global /acp-agent/qoder-global/models visible 派（POST {ids, visible}；
 *                        插件只认 record['visible']，不认 hidden——dsh-qoder qoder-login.ts
 *                        readSelectionBody；dsh-qodercn 同名函数同形）
 *   acp:acp-qodercn      /acp-agent/qodercn/models     同上
 *   acp:acp-qwen-office  /qwen-office/models           ids 派
 *   acp:acp-trae-cn      /trae-cn/selection            ids 派
 *   acp:acp-minimax      /minimax/selection            ids 派（GET 带迁移 notice，忽略取实际状态）
 *   acp:acp-zcode        /zcode/selection              ids 派（同上）
 *   acp:grok-global      /acp-grok-global/models       ids 派
 *   acp:acp-codex-global /acp-codex/models             visible 派（POST {visible} + {ids}；
 *                        codex 见到 visible 会早返回，必须分两次发）
 *   acp:acp-antigravity  /acp-antigravity/models       ids 派（GET 给折叠行 id；POST 传行 id，
 *                        路由侧自己展开成 wire id）
 *   acp:opencode-global  /dsh-opencode/models          见上：磁盘黑名单 / 接口可见集
 *   acp:acp-openrouter   /openrouter/selection         visible 派（见上：declared ∪ models）
 *
 * key 型 provider（dsh-model-enable）不在这张表里，走面板自己的 POST /model-enable/state。
 * 保存成功后调用方负责触发全局模型目录刷新。
 */

/** 勾选框读到的结果：三态，或「现在不能操作」（清单为空 / 由面板把抛错记成未安装）。 */
export type PluginEnableLoad =
  | boolean
  | 'partial'
  | { readonly unavailable: true; readonly reason: string }

/** provider 启用适配器（第一轮定的接缝，本轮把插件家条目种进注册表）。 */
export interface ProviderEnableAdapter {
  load(): Promise<PluginEnableLoad>
  save(enabled: boolean): Promise<void>
}

/** 模块内注册表：provider id → 适配器；key 型与插件家都从这里取。 */
export const providerEnableAdapters = new Map<string, ProviderEnableAdapter>()

/** 插件家启用语义的两派 + 黑名单特例。 */
type PluginEnableFamily = 'ids' | 'hiddenKeep' | 'visibleKeep' | 'opencode'

/** provider id → 路由与语义的静态映射（12 家，与各家 cordis.patch.yml / routes 源码核对）。唯一来源。 */
export const PLUGIN_ENABLE_ROUTES: Readonly<Record<string, { readonly path: string; readonly family: PluginEnableFamily }>> = {
  'acp:acp-workbuddy': { path: '/acp-agent/workbuddy/models', family: 'ids' },
  'acp:acp-qoder-global': { path: '/acp-agent/qoder-global/models', family: 'hiddenKeep' },
  'acp:acp-qodercn': { path: '/acp-agent/qodercn/models', family: 'hiddenKeep' },
  'acp:acp-qwen-office': { path: '/qwen-office/models', family: 'ids' },
  'acp:acp-trae-cn': { path: '/trae-cn/selection', family: 'ids' },
  'acp:acp-minimax': { path: '/minimax/selection', family: 'ids' },
  'acp:acp-zcode': { path: '/zcode/selection', family: 'ids' },
  'acp:grok-global': { path: '/acp-grok-global/models', family: 'ids' },
  'acp:acp-codex-global': { path: '/acp-codex/models', family: 'visibleKeep' },
  'acp:acp-antigravity': { path: '/acp-antigravity/models', family: 'ids' },
  'acp:opencode-global': { path: '/dsh-opencode/models', family: 'opencode' },
  'acp:acp-openrouter': { path: '/openrouter/selection', family: 'visibleKeep' },
}

/** 全量集合为空时的说明（勾选框禁用、save(true) 拒绝时共用这一句）。 */
export const EMPTY_CATALOG_REASON = '当前拿不到该家模型清单（未登录或清单为空）'

/** 已种进注册表的插件家 provider id（路由表是唯一来源；没种进去的不算）。 */
export function registeredPluginProviders(): readonly string[] {
  return Object.keys(PLUGIN_ENABLE_ROUTES).filter((provider) => providerEnableAdapters.has(provider))
}

type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init)

async function readJson(fetchImpl: FetchLike, path: string, init?: { method?: string; body?: string }): Promise<Record<string, unknown>> {
  const response = await fetchImpl(path, {
    ...(init === undefined ? {} : { method: init.method, body: init.body }),
    ...(init?.method === 'POST' ? { headers: { 'content-type': 'application/json' } } : {}),
  })
  const body = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok || body['ok'] !== true) {
    throw new Error(response.status === 404 ? 'not-installed' : typeof body['error'] === 'string' ? body['error'] : `HTTP ${response.status}`)
  }
  return body
}

/** GET 的 selected：缺这一键 = 调用方按「全部可见」理解；有这一键（含空数组）就按名单算。 */
function selectedIdsOf(body: Record<string, unknown>): string[] | undefined {
  const value = body['selected']
  if (!Array.isArray(value)) return undefined
  return value.filter((id): id is string => typeof id === 'string')
}

/** 候选 id 既可能是字符串数组（selected / default），也可能是对象数组（models / declared）。 */
function candidateIdsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry): string[] => {
    if (typeof entry === 'string') return entry === '' ? [] : [entry]
    if (entry !== null && typeof entry === 'object' && typeof (entry as Record<string, unknown>)['id'] === 'string') {
      const id = (entry as Record<string, unknown>)['id'] as string
      return id === '' ? [] : [id]
    }
    return []
  })
}

/**
 * GET 应答里的全部候选 id。
 * openrouter 的 models 只是增选，要并上 declared；
 * workbuddy / qwen-office 未登录时 models 为空，声明清单在 default。
 */
function allIdsOf(body: Record<string, unknown>): string[] {
  const merged = [...candidateIdsOf(body['declared']), ...candidateIdsOf(body['models']), ...candidateIdsOf(body['default'])]
  const seen = new Set<string>()
  return merged.filter((id) => (seen.has(id) ? false : (seen.add(id), true)))
}

/** 三态：可见数 = 0 → false，= 全部 → true，其余 → 'partial'。调用方保证 allIds 非空。 */
function triState(allIds: readonly string[], visibleIds: readonly string[] | undefined): boolean | 'partial' {
  const visible = new Set(visibleIds ?? allIds)
  const count = allIds.filter((id) => visible.has(id)).length
  if (count === 0) return false
  return count === allIds.length ? true : 'partial'
}

/** 读某家当前的三态；清单为空时不伪装成「未勾选」。 */
async function loadFamily(fetchImpl: FetchLike, path: string, family: PluginEnableFamily): Promise<PluginEnableLoad> {
  const body = await readJson(fetchImpl, path)
  const allIds = allIdsOf(body)
  if (allIds.length === 0) return { unavailable: true, reason: EMPTY_CATALOG_REASON }
  const selected = selectedIdsOf(body)
  if (family === 'opencode') {
    if (body['groupOff'] === true) return false
    return triState(allIds, selected)
  }
  if (family === 'hiddenKeep' || family === 'visibleKeep') {
    if (body['hidden'] === true) return false
    return triState(allIds, selected)
  }
  return triState(allIds, selected)
}

/** 勾上之前先拿到非空全量；拿不到就抛错，调用方不得再发 POST。 */
async function allIdsForEnable(fetchImpl: FetchLike, path: string): Promise<string[]> {
  const allIds = allIdsOf(await readJson(fetchImpl, path))
  if (allIds.length === 0) throw new Error(EMPTY_CATALOG_REASON)
  return allIds
}

/** 写某家的启用（各家 POST 形状差异收在这里；enabled=true 必发显式全量清单）。 */
async function saveFamily(fetchImpl: FetchLike, path: string, family: PluginEnableFamily, enabled: boolean): Promise<void> {
  if (family === 'ids') {
    // ids 派：开 = POST 显式全量（先 GET 拿全量，绝不用「缺省=回默认」分支）；关 = 显式空名单。
    const ids = enabled ? await allIdsForEnable(fetchImpl, path) : []
    await readJson(fetchImpl, path, { method: 'POST', body: JSON.stringify({ ids }) })
    return
  }
  if (family === 'hiddenKeep') {
    // qoder / qodercn 只认 visible（readSelectionBody 的 record['visible']）。
    // hidden 字段会被丢掉，然后沿用盘上现状——所以必须发 visible，不能发 hidden。
    // 勾上 { ids: 全量, visible: true }；取消 { ids: [], visible: false }。
    const ids = enabled ? await allIdsForEnable(fetchImpl, path) : []
    await readJson(fetchImpl, path, { method: 'POST', body: JSON.stringify({ ids, visible: enabled }) })
    return
  }
  if (family === 'visibleKeep') {
    // codex / openrouter：visible:false = 整组隐藏；开 = 先确认全量非空，再去隐藏、再显式全量。
    // 全量检查放在任何 POST 之前，避免清单为空时先把 hidden 清掉。
    if (!enabled) {
      await readJson(fetchImpl, path, { method: 'POST', body: JSON.stringify({ visible: false }) })
      return
    }
    const allIds = await allIdsForEnable(fetchImpl, path)
    await readJson(fetchImpl, path, { method: 'POST', body: JSON.stringify({ visible: true }) })
    await readJson(fetchImpl, path, { method: 'POST', body: JSON.stringify({ ids: allIds }) })
    return
  }
  // opencode：POST {ids} = 可见集（saveVisible）；ids:[] = groupOff。勾上 = 全量，会清掉逐条屏蔽，
  // 这是「勾上 = 全部显式全选」的用户口径。
  const ids = enabled ? await allIdsForEnable(fetchImpl, path) : []
  await readJson(fetchImpl, path, { method: 'POST', body: JSON.stringify({ ids }) })
}

/** 给某家造适配器（挂进注册表的条目）。 */
export function pluginEnableAdapter(fetchImpl: FetchLike, spec: { readonly path: string; readonly family: PluginEnableFamily }): ProviderEnableAdapter {
  return {
    load: () => loadFamily(fetchImpl, spec.path, spec.family),
    save: (enabled) => saveFamily(fetchImpl, spec.path, spec.family, enabled),
  }
}

/** 把 12 家插件适配器种进注册表（幂等：已有条目不覆盖，key 型条目也不动）。 */
export function seedPluginEnableAdapters(fetchImpl: FetchLike = defaultFetch): void {
  for (const [provider, spec] of Object.entries(PLUGIN_ENABLE_ROUTES)) {
    if (providerEnableAdapters.has(provider)) continue
    providerEnableAdapters.set(provider, pluginEnableAdapter(fetchImpl, spec))
  }
}

/**
 * 测试用：丢掉已种的插件家条目再按给定 fetch 重种。
 * key 型条目不在路由表里，不会被删。面板测试会 clear() 整张表，之后用这个入口种回来。
 */
export function resetPluginEnableAdapters(fetchImpl: FetchLike = defaultFetch): void {
  for (const provider of Object.keys(PLUGIN_ENABLE_ROUTES)) providerEnableAdapters.delete(provider)
  seedPluginEnableAdapters(fetchImpl)
}

/**
 * 保存成功后失效重载宿主全局模型目录快照（与各插件设置页的 refreshGlobalCatalogSnapshot 同款：
 * `getModelDirectories` 现取服务，服务缺席 / 形状变化静默降级——老宿主里至多重开一次页面后更新）。
 */
export function refreshGlobalCatalog(getModelDirectories: () => unknown): void {
  try {
    const service = getModelDirectories()
    if (typeof service !== 'object' || service === null) return
    // Cordis 每次读都给新的调用方代理；落到底层实例上找共享 catalog。
    const original = (service as Record<symbol, unknown>)[Symbol.for('cordis.original')]
    const instance = typeof original === 'object' && original !== null ? original : service
    const catalog = (instance as { catalog?: unknown }).catalog
    if (typeof catalog !== 'object' || catalog === null) return
    const refresh = (catalog as { refresh?: unknown }).refresh
    if (typeof refresh !== 'function') return
    ;(refresh as () => unknown).call(catalog)
  } catch {
    // 守卫降级：不抛错、不阻塞。
  }
}
