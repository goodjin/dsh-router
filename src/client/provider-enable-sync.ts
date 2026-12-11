/**
 * 插件家（acp: 模型行插件）启用同步适配器——第二轮（taskId bb724068，用户 2026-12-11 定）。
 *
 * 统一语义（覆盖各家原生两派差异，**主动勾选才可用**）：
 *  - 勾上 = 该家全部模型**显式全选**：POST 明确的全量清单（用 GET 拿到的该家全部模型 id），
 *    绝不调各家「恢复默认」的缺省分支（不带 ids 的 POST 各家语义不一：回默认 / clear）；
 *  - 取消 = 该家全部模型**全不选**：空名单 / 整组隐藏，没有任何「未勾却可用」；
 *  - 部分勾选 = load 返回 'partial'，勾选框渲染半选（indeterminate）；
 *  - 落盘走各家原生路由与格式，面板侧统一语义，不改任何插件仓。
 *
 * 路由表（provider 路由 id = acp:<presetId>，与各家 cordis.patch.yml 挂载行核对过）：
 *   acp:acp-workbuddy    /acp-agent/workbuddy/models   ids 派（POST {ids}）
 *   acp:acp-qoder-global /acp-agent/qoder-global/models hidden 派（POST {ids, hidden}）
 *   acp:acp-qodercn      /acp-agent/qodercn/models     hidden 派
 *   acp:acp-qwen-office  /qwen-office/models           ids 派
 *   acp:acp-trae-cn      /trae-cn/selection            ids 派
 *   acp:acp-minimax      /minimax/selection            ids 派（GET 带迁移 notice，忽略取实际状态）
 *   acp:acp-zcode        /zcode/selection              ids 派（同上）
 *   acp:grok-global      /acp-grok-global/models       ids 派
 *   acp:acp-codex-global /acp-codex/models             visible 派（POST {visible} + {ids}）
 *   acp:acp-antigravity  /acp-antigravity/models       ids 派（GET 给折叠行 id；POST 传行 id，
 *                                                      路由侧自己展开成 wire id——antigravity-routes.ts
 *                                                      的 expandIds，面板不用展开，与调研报告的说法不同，以源码为准）
 *   acp:opencode-global  /dsh-opencode/models          黑名单派（POST {ids}=可见集；ids:[] = groupOff 全不选；
 *                                                      GET 的 groupOff/stale 等特有字段按语义取用）
 *   acp:acp-openrouter   /openrouter/selection         visible 派（GET 的 models 只是增选，全量要并上 declared）
 *
 * key 型 provider（dsh-model-enable）不在这张表里，走面板自己的 POST /model-enable/state。
 * 保存成功后调用方负责触发全局模型目录刷新（refreshGlobalCatalogSnapshot 同款机制）。
 */

/** provider 启用适配器（第一轮定的接缝，本轮把插件家条目种进注册表）。 */
export interface ProviderEnableAdapter {
  load(): Promise<boolean | 'partial'>
  save(enabled: boolean): Promise<void>
}

/** 模块内注册表：provider id → 适配器；key 型与插件家都从这里取。 */
export const providerEnableAdapters = new Map<string, ProviderEnableAdapter>()

/** 插件家启用语义的两派 + 黑名单特例。 */
type PluginEnableFamily = 'ids' | 'hiddenKeep' | 'visibleKeep' | 'opencode'

/** provider id → 路由与语义的静态映射（12 家，与各家 cordis.patch.yml / routes 源码核对）。 */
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

type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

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

function idListOf(body: Record<string, unknown>, keys: readonly string[]): string[] {
  for (const key of keys) {
    const value = body[key]
    if (Array.isArray(value)) return value.filter((id): id is string => typeof id === 'string')
  }
  return []
}

/** 候选 id 既可能是字符串数组（selected），也可能是对象数组（models/declared）。 */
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

/** GET 应答里的全部候选 id（openrouter 的 models 只是增选，要并上 declared）。 */
function allIdsOf(body: Record<string, unknown>): string[] {
  const merged = [...candidateIdsOf(body['declared']), ...candidateIdsOf(body['models'])]
  const seen = new Set<string>()
  return merged.filter((id) => (seen.has(id) ? false : (seen.add(id), true)))
}

/** 三态：可见数 = 0 → false，= 全部 → true，其余 → 'partial'。 */
function triState(allIds: readonly string[], visibleIds: readonly string[] | undefined): boolean | 'partial' {
  if (allIds.length === 0) return false
  const visible = new Set(visibleIds ?? allIds)
  const count = allIds.filter((id) => visible.has(id)).length
  if (count === 0) return false
  return count === allIds.length ? true : 'partial'
}

/** 读某家当前的三态（各家 GET 形状差异收在这里）。 */
async function loadFamily(fetchImpl: FetchLike, path: string, family: PluginEnableFamily): Promise<boolean | 'partial'> {
  const body = await readJson(fetchImpl, path)
  const allIds = allIdsOf(body)
  const selected = Array.isArray(body['selected']) ? idListOf(body, ['selected']) : undefined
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

/** 写某家的启用（各家 POST 形状差异收在这里；enabled=true 必发显式全量清单）。 */
async function saveFamily(fetchImpl: FetchLike, path: string, family: PluginEnableFamily, enabled: boolean): Promise<void> {
  if (family === 'ids') {
    // ids 派：开 = POST 显式全量（先 GET 拿全量，绝不用「缺省=回默认」分支）；关 = 显式空名单。
    const allIds = allIdsOf(await readJson(fetchImpl, path))
    await readJson(fetchImpl, path, { method: 'POST', body: JSON.stringify({ ids: enabled ? allIds : [] }) })
    return
  }
  if (family === 'hiddenKeep') {
    // qoder 系：hidden 与 ids 一条 POST 同时给死，不留「沿用盘上现状」的模糊空间。
    const allIds = allIdsOf(await readJson(fetchImpl, path))
    await readJson(fetchImpl, path, { method: 'POST', body: JSON.stringify({ ids: enabled ? allIds : [], hidden: !enabled }) })
    return
  }
  if (family === 'visibleKeep') {
    // codex / openrouter：visible:false = 整组隐藏（没有「未勾却可用」）；开 = 先去隐藏再显式全量。
    if (!enabled) {
      await readJson(fetchImpl, path, { method: 'POST', body: JSON.stringify({ visible: false }) })
      return
    }
    await readJson(fetchImpl, path, { method: 'POST', body: JSON.stringify({ visible: true }) })
    const allIds = allIdsOf(await readJson(fetchImpl, path))
    await readJson(fetchImpl, path, { method: 'POST', body: JSON.stringify({ ids: allIds }) })
    return
  }
  // opencode 黑名单派：POST {ids} = 可见集；ids:[] = groupOff（全不选），语义正好两条都够。
  const allIds = allIdsOf(await readJson(fetchImpl, path))
  await readJson(fetchImpl, path, { method: 'POST', body: JSON.stringify({ ids: enabled ? allIds : [] }) })
}

/** 给某家造适配器（挂进注册表的条目）。 */
export function pluginEnableAdapter(fetchImpl: FetchLike, spec: { readonly path: string; readonly family: PluginEnableFamily }): ProviderEnableAdapter {
  return {
    load: () => loadFamily(fetchImpl, spec.path, spec.family),
    save: (enabled) => saveFamily(fetchImpl, spec.path, spec.family, enabled),
  }
}

/** 把 12 家插件适配器种进注册表（幂等：已有条目不覆盖，key 型条目也不动）。 */
export function seedPluginEnableAdapters(fetchImpl: FetchLike = ((input, init) => globalThis.fetch(input, init)) as FetchLike): void {
  for (const [provider, spec] of Object.entries(PLUGIN_ENABLE_ROUTES)) {
    if (providerEnableAdapters.has(provider)) continue
    providerEnableAdapters.set(provider, pluginEnableAdapter(fetchImpl, spec))
  }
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
