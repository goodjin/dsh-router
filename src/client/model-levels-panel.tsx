/**
 * 模型能力级别面板（settings.section 插槽，list kind，order=200，统一面板）。
 *
 * 口径（2026-12-09 起）：
 *  - 能力级别是**模型的属性**，与哪家 provider 提供它无关：改一处，所有 provider 分组里
 *    同名模型的行一起变；保存只发 `{ model, level }`。
 *  - 权重是 **provider + model** 的属性：同一模型在不同家可以不同；保存发
 *    `{ provider, model, weight }`。
 *
 * 界面结构（用户口径 2026-12-09 起：一屏 provider 卡片；2026-12-11 起样式先行第一轮）：
 *  - 每个 provider 一张卡片；卡片顶部是一条**浅色背景横条**（独占一行、贴卡片上缘、圆角随卡片）：
 *    启用勾选框（每家都画）+ provider 名（flex:1）+ 并发占用「并发 a/b（满）」+ 并发上限输入
 *    （{ provider, limit }）+ 收起/展开按钮。横条底色两种：key 型淡蓝、插件家淡黄
 *    （KEY_PROVIDER_BAR_COLOR / PLUGIN_PROVIDER_BAR_COLOR）。
 *  - **启用勾选框每家都画**：key 型走 /model-enable/state；插件家走注册表里的适配器
 *    （provider → { load, save }），注册与否只看这一张表；
 *  - 卡片体内每个模型一行：模型勾选（仅 key 型 provider 有）+ 模型名/模型 id +
 *    该家权重输入 + 能力级别下拉；表头与数据行共用同一套 CSS grid 列（rowGridStyle，
 *    key 型多一列启用），表头带第三种更浅的中性底色（HEADER_BAR_COLOR）；
 *  - 顶部保留一处默认并发上限（{ default }）。
 *  - 卡片收起状态记在 localStorage（router 前缀键），打开时按记忆恢复，没记忆默认展开；
 *    收起时不渲染模型行、不发任何请求。
 *
 * key 型 provider 启用清单来自宿主 dsh-model-enable 插件（同源 GET/POST /model-enable/state，
 * 不引它的包）：disabled 是禁用清单；provider 出现在它的 providers 里 = key 型，启用开关可用、
 * 模型行有勾选。插件家（acp:）勾选框第二轮（2026-12-11）已点亮：统一「主动勾选才可用」语义
 * （勾上 = 显式全选、取消 = 全不选、部分 = 半选），12 家路由/语义映射与特例见 provider-enable-sync.ts。
 * 清单为空时勾选框禁用并注明拿不到清单，避免点「启用」写成空名单把这家关掉；
 * 整家关掉、目录里不再出现时，仍留一张只有横条的卡片，方便再打开。
 * 接口 404 时勾选框禁用并注明「该插件未安装或接口不可用」；保存失败回滚并在横条下写出原因。
 * 保存成功后经 props.onRefreshCatalog 失效重载全局模型目录快照。
 * provider 被禁用时其模型行勾选置灰但保留原值。该接口失败只影响这部分控件（卡片上提示），
 * 不拖垮 Router 自己的数据。
 *
 * 数据源 = GET /router/collaboration/model-levels 快照（每行带 providers 与 weights），
 * 并发数据来自 GET /router/collaboration/provider-concurrency。乐观更新，失败回滚并标 failed。
 * 工具栏：关键字搜索、按能力级别筛选、刷新；损坏与加载失败提示都保留。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'

import type { CollaborationApi, CollaborationModelLevelsSnapshot, CollaborationProviderConcurrencySnapshot, ModelEnableState } from './collaboration-api.ts'
import { providerEnableAdapters, registeredPluginProviders, seedPluginEnableAdapters } from './provider-enable-sync.ts'

/** 第二轮起把 12 家插件家的启用适配器种进注册表（幂等；key 型条目不受影响）。 */
seedPluginEnableAdapters()

const PANEL_ID = 'router-model-levels'
const ORDER = 200

const DEFAULT_WEIGHT = 5
const WEIGHT_MIN = 0
const WEIGHT_MAX = 10
const CONCURRENCY_MIN = 0
const CONCURRENCY_MAX = 20

/** 收起状态（收起的 provider id 清单）记在浏览器本地；键名带 router 前缀。 */
const COLLAPSED_STORAGE_KEY = 'router:model-levels:collapsed'

/** 面板向宿主 slots 注册的最小面（与 model-enable 同款）。 */
export interface SlotFace {
  inject(key: string, prepare: () => unknown): unknown
  register(options: { name: string; id?: string; order?: number; label?: string | (() => string); inject?: () => unknown }, component: unknown): unknown
}

/** 面板 props：统一走 CollaborationApi（GET 快照 + PUT 保存），不再需要 per-provider controller。 */
export interface ModelLevelsPanelProps {
  api: CollaborationApi
  /** 插件家启用保存成功后失效重载宿主全局模型目录快照（缺失时降级：目录晚点才更新）。 */
  onRefreshCatalog?: (() => void) | undefined
}

type ModelLevel = 'high' | 'medium' | 'low'
type ModelLevelSource = 'explicit' | 'preset' | 'default'
type LevelEntry = CollaborationModelLevelsSnapshot['entries'][number]

/** 一个模型的本地级别状态（乐观值 / 保存中 / 失败回滚）；所有 provider 分组共用。 */
interface LevelRowState {
  level: ModelLevel
  source: ModelLevelSource
  state?: 'saving' | 'failed'
  reason?: string
}

/** 一条 (provider, model) 的本地权重状态。 */
interface WeightRowState {
  /** 乐观值 / 保存成功后的值。 */
  weight?: number | null
  state?: 'saving' | 'failed'
  reason?: string
}

/** 并发区块的保存状态（默认值 / 某家）：saving 或失败原因。 */
interface ConcurrencyState {
  state?: 'saving' | 'failed'
  reason?: string
}

/** key 型启用开关的保存状态（provider 级 / 模型级）：saving 或失败原因。 */
interface EnableSaveState {
  state?: 'saving' | 'failed'
  reason?: string
}

/** 读收起状态：localStorage 里 JSON 数组；读不到 / 损坏 → 空（默认全展开）。 */
function readCollapsed(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_STORAGE_KEY)
    if (raw === null) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((item): item is string => typeof item === 'string'))
  } catch {
    return new Set()
  }
}

/** 写收起状态（损坏 / 不可写就放弃，不影响界面）。 */
function writeCollapsed(collapsed: ReadonlySet<string>): void {
  try {
    localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify([...collapsed]))
  } catch { /* 本地记忆只是体验，写不进就算了。 */ }
}

const LEVEL_FILTERS = ['all', 'high', 'medium', 'low'] as const
type LevelFilter = (typeof LEVEL_FILTERS)[number]

/**
 * provider 启用适配器的类型与注册表现在住在 provider-enable-sync.ts（上方 re-export 保持对外形状）。
 * key 型 provider（宿主 dsh-model-enable）的现有逻辑经这个注册表走；插件家（acp: 模型行插件）
 * 第二轮已接入：12 家路由/语义映射与统一「主动勾选才可用」语义见 provider-enable-sync.ts 的头注释。
 */

const PANEL_STYLE: CSSProperties = {
  border: '1px solid var(--dsw-alias-border-l2, #e4e7ec)',
  borderRadius: 8,
  background: 'var(--dsw-alias-bg-layer-2, #fff)',
  padding: 12,
  marginTop: 8,
}

const HEAD_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  marginBottom: 8,
  fontSize: 13,
  fontWeight: 500,
}

const INPUT_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 160,
  boxSizing: 'border-box',
  padding: '5px 8px',
  borderRadius: 6,
  border: '1px solid var(--dsw-alias-border-l2, #d0d4dd)',
  background: 'var(--dsw-alias-bg-layer-2, #fff)',
  color: 'var(--dsw-alias-label-primary, inherit)',
  fontSize: 12,
}

const SELECT_STYLE: CSSProperties = {
  padding: '5px 8px',
  borderRadius: 6,
  border: '1px solid var(--dsw-alias-border-l2, #d0d4dd)',
  background: 'var(--dsw-alias-bg-layer-2, #fff)',
  color: 'var(--dsw-alias-label-primary, inherit)',
  fontSize: 12,
}

const ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '5px 0',
  borderTop: '1px solid var(--dsw-alias-border-l2, #eef0f4)',
  fontSize: 12,
}

/** provider 卡片：独立边框 + 轻微阴影 + 卡片间距，每家一眼可辨。 */
const GROUP_STYLE: CSSProperties = {
  marginTop: 12,
  border: '1px solid var(--dsw-alias-border-l2, #dfe3ea)',
  borderRadius: 10,
  padding: '0 10px 6px',
  background: 'var(--dsw-alias-bg-layer-2, #fff)',
  boxShadow: '0 1px 2px rgba(16, 24, 40, 0.04)',
}

/**
 * provider 横条底色（本轮定，用户确认「一条横条放全部」）：
 * - key 型 provider（宿主 dsh-model-enable 管的）淡蓝；
 * - 插件家（acp: 等模型行插件的 provider）淡黄。
 * 两种浅色互斥可辨，token 不存在时退 hex 兜底，浅色下都可读。
 */
const KEY_PROVIDER_BAR_COLOR = 'var(--dsw-alias-bg-info-soft, #e8f0fe)'
const PLUGIN_PROVIDER_BAR_COLOR = 'var(--dsw-alias-bg-warn-soft, #fdf6e3)'
/** 模型列表表头底色：第三种更浅的中性色，与横条区分。 */
const HEADER_BAR_COLOR = 'var(--dsw-alias-bg-layer-1, #f7f8fa)'

/** provider 横条：贴卡片上缘独占一行（负 margin 抵消卡片 padding，圆角随卡片），底边分隔出模型区。 */
const PROVIDER_BAR_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '8px 10px',
  margin: '0 -10px 6px',
  borderRadius: '9px 9px 0 0',
  borderBottom: '1px solid var(--dsw-alias-border-l2, #e6e8ee)',
  fontSize: 12,
}

/** 网格列宽（表头与数据行共用同一组固定宽度，列间距统一，两态逐列对齐）。 */
const ENABLE_COL = '22px'
const WEIGHT_COL = '64px'
const LEVEL_COL = '72px'
const ROW_COLUMN_GAP = 8

/** 模型行 / 表头行共用的网格列：表头与数据列严格对齐（key 型多一列启用勾选）。 */
function rowGridStyle(keyProvider: boolean): CSSProperties {
  return {
    display: 'grid',
    gridTemplateColumns: keyProvider
      ? `${ENABLE_COL} minmax(0, 1fr) ${WEIGHT_COL} ${LEVEL_COL}`
      : `minmax(0, 1fr) ${WEIGHT_COL} ${LEVEL_COL}`,
    columnGap: ROW_COLUMN_GAP,
    alignItems: 'center',
    padding: '5px 0',
    borderTop: '1px solid var(--dsw-alias-border-l2, #eef0f4)',
    fontSize: 12,
  }
}

/** 数字输入框（权重 / 并发）：统一盒模型与宽度，固定列内不溢出；上下箭头由面板内 CSS 稳定显示。 */
const NUMBER_INPUT_STYLE: CSSProperties = {
  ...SELECT_STYLE,
  boxSizing: 'border-box',
  minWidth: 0,
  flex: 'none',
}

/** macOS Safari 默认隐藏 type=number 的步进箭头：显式恢复 appearance 并强制可见（不改自定义按钮）。 */
const PANEL_CSS = `
[data-router-model-levels-panel] input[type="number"] {
  -webkit-appearance: auto;
  -moz-appearance: auto;
  appearance: auto;
}
[data-router-model-levels-panel] input[type="number"]::-webkit-outer-spin-button,
[data-router-model-levels-panel] input[type="number"]::-webkit-inner-spin-button {
  -webkit-appearance: inner-spin-button;
  appearance: auto;
  opacity: 1;
  display: block;
  height: auto;
  margin: 0 0 0 2px;
  cursor: pointer;
}
`

const ROW_LABEL_STYLE: CSSProperties = {
  minWidth: 0,
  overflowWrap: 'anywhere',
}

const MUTED_STYLE: CSSProperties = {
  color: '#6b7078',
  fontSize: 11,
}

const NOTICE_STYLE: CSSProperties = {
  marginTop: 8,
  padding: '6px 8px',
  borderRadius: 6,
  border: '1px solid var(--dsw-alias-state-error-primary, #d93025)',
  background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 8%, transparent)',
  color: 'var(--dsw-alias-state-error-primary, #d93025)',
  fontSize: 12,
}

/** 提供这个模型的全部家（host 已按模型聚合；providers 缺失时退回单家）。 */
function homesOf(entry: LevelEntry): string[] {
  const providers = entry.providers ?? []
  if (providers.length > 0) return providers
  return entry.provider !== '' ? [entry.provider] : []
}

/** 某家下这个模型的权重：该家的显式值 → 兼容字段 weight → 默认 5。 */
function weightOf(entry: LevelEntry, provider: string): number {
  const perProvider = entry.weights?.[provider]
  if (typeof perProvider === 'number') return perProvider
  return typeof entry.weight === 'number' ? entry.weight : DEFAULT_WEIGHT
}

/** 权重行的键：同一模型在不同家各自一份。 */
function weightKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`
}

/** 未接入可路由目录的模型（旧版模型级标签）所在分组的标题。 */
const UNROUTABLE_GROUP = ''

/** 面板主体：外层按 provider 分组，组内一行一个模型。 */
export function ModelLevelsPanel(props: ModelLevelsPanelProps): ReactNode {
  const [snapshot, setSnapshot] = useState<CollaborationModelLevelsSnapshot | undefined>(undefined)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all')
  // 级别状态按模型 id 存：所有 provider 分组里的同名模型共享同一个值（联动）。
  const [levelRows, setLevelRows] = useState<Record<string, LevelRowState>>({})
  const levelRowsRef = useRef(levelRows)
  levelRowsRef.current = levelRows
  // 权重状态按 (provider, model) 存：各家的权重互不影响。
  const [weightRows, setWeightRows] = useState<Record<string, WeightRowState>>({})
  const weightRowsRef = useRef(weightRows)
  weightRowsRef.current = weightRows
  // 每个模型 / 每条权重一条保存序号：旧请求晚到时不覆盖新结果。
  const saveSerials = useRef(new Map<string, number>())
  const weightSerials = useRef(new Map<string, number>())
  // 每家并发上限快照与保存状态。
  const [concurrency, setConcurrency] = useState<CollaborationProviderConcurrencySnapshot | undefined>(undefined)
  const [concurrencyState, setConcurrencyState] = useState<ConcurrencyState>({})
  // provider 显示名（模型目录里有就用名字，没有回落 id）；只影响展示。
  const [providerNames, setProviderNames] = useState<Record<string, string>>({})
  // key 型 provider 启用清单（宿主 dsh-model-enable 插件，/model-enable/state）。
  // disabled 是禁用清单；只影响卡片上的启用开关与模型勾选，失败不拖垮其余数据。
  const [enableState, setEnableState] = useState<ModelEnableState | undefined>(undefined)
  const [enableError, setEnableError] = useState<string | null>(null)
  const [disabledProviders, setDisabledProviders] = useState<ReadonlySet<string>>(() => new Set<string>())
  const [disabledModels, setDisabledModels] = useState<ReadonlySet<string>>(() => new Set<string>())
  const [enableProviderState, setEnableProviderState] = useState<Record<string, EnableSaveState>>({})
  const [enableModelStates, setEnableModelStates] = useState<Record<string, EnableSaveState>>({})
  // 卡片收起状态（localStorage 记忆，没记忆默认展开）；收起时不渲染模型行、不发请求。
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(readCollapsed)
  // 插件家启用三态（第二轮）：state = boolean | 'partial'；读不到（404 等）= unavailable 按家禁用。
  const [pluginEnableRows, setPluginEnableRows] = useState<Record<string, { state?: boolean | 'partial'; unavailable?: boolean; saving?: boolean; reason?: string }>>({})
  const [pluginEnableEpoch, setPluginEnableEpoch] = useState(0)

  // 拉快照（用户可见的打开动作 + 刷新）；失败可见、不冒充空。
  const reload = useCallback(async (): Promise<void> => {
    try {
      const snap = await props.api.readModelLevels()
      setSnapshot(snap)
      // 刷新后以新快照为准：清掉已落定的乐观值；失败行保留提示（值已回滚，与新快照一致）。
      setLevelRows((prev) => {
        const next: Record<string, LevelRowState> = {}
        for (const [model, state] of Object.entries(prev)) if (state.state !== undefined) next[model] = state
        return next
      })
      setWeightRows((prev) => {
        const next: Record<string, WeightRowState> = {}
        for (const [key, state] of Object.entries(prev)) if (state.state !== undefined) next[key] = state
        return next
      })
      setLoadError(null)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    }
  }, [props.api])

  useEffect(() => { void reload() }, [reload])

  // 拉并发快照（失败可见但不拖垮模型清单：分组标题行单独提示）。
  const reloadConcurrency = useCallback(async (): Promise<void> => {
    try {
      const snap = await props.api.readProviderConcurrency()
      setConcurrency(snap)
      setConcurrencyState((prev) => (prev.state === 'saving' ? prev : {}))
    } catch (error) {
      setConcurrencyState({ state: 'failed', reason: error instanceof Error ? error.message : String(error) })
    }
  }, [props.api])

  useEffect(() => { void reloadConcurrency() }, [reloadConcurrency])

  // 拉启用清单（失败可见但不拖垮其余数据：只是不画启用开关与模型勾选）。
  const reloadModelEnable = useCallback(async (): Promise<void> => {
    try {
      const state = await props.api.readModelEnableState()
      setEnableState(state)
      setDisabledProviders(new Set(state.disabled.providers))
      setDisabledModels(new Set(state.disabled.models.map((item) => weightKey(item.provider, item.model))))
      setEnableError(null)
      // 重拉后以新视图为准：清掉已落定的保存中状态；失败行保留提示（值已回滚）。
      const keepFailed = (prev: Record<string, EnableSaveState>): Record<string, EnableSaveState> => {
        const next: Record<string, EnableSaveState> = {}
        for (const [key, value] of Object.entries(prev)) if (value.state === 'failed') next[key] = value
        return next
      }
      setEnableProviderState(keepFailed)
      setEnableModelStates(keepFailed)
    } catch (error) {
      setEnableError(error instanceof Error ? error.message : String(error))
    }
  }, [props.api])

  useEffect(() => { void reloadModelEnable() }, [reloadModelEnable])

  /** key 型 provider 集合（出现在 /model-enable/state 的 providers 里）。 */
  const keyProviders = useMemo(
    () => new Set((enableState?.providers ?? []).map((provider) => provider.id)),
    [enableState],
  )

  /** 收起/展开一张卡片：写 localStorage，收起时不渲染模型行、不发请求。 */
  const toggleCollapsed = useCallback((provider: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (prev.has(provider)) next.delete(provider)
      else next.add(provider)
      writeCollapsed(next)
      return next
    })
  }, [])

  // key 型 provider 的启用适配器种进注册表（接缝就位）：load 走 /model-enable/state，save 走现有 POST。
  // 插件家（acp: 等模型行插件）第二批接入时往同一个注册表补条目即可，界面不用再改。
  useEffect(() => {
    for (const item of enableState?.providers ?? []) {
      if (providerEnableAdapters.has(item.id)) continue
      providerEnableAdapters.set(item.id, {
        load: async () => {
          const state = await props.api.readModelEnableState()
          return !state.disabled.providers.includes(item.id)
        },
        save: async (enabled) => { await props.api.saveModelEnableProvider(item.id, enabled) },
      })
    }
  }, [enableState, props.api])

  /** 开关某家 key 型 provider：乐观更新 → POST { action:'set-provider', provider, enabled } → 失败回滚 + 标 failed。 */
  const saveProviderEnabled = useCallback(async (provider: string, enabled: boolean): Promise<void> => {
    const wasDisabled = disabledProviders.has(provider)
    setEnableProviderState((prev) => ({ ...prev, [provider]: { state: 'saving' } }))
    setDisabledProviders((prev) => {
      const next = new Set(prev)
      if (enabled) next.delete(provider)
      else next.add(provider)
      return next
    })
    try {
      await props.api.saveModelEnableProvider(provider, enabled)
      setEnableProviderState((prev) => {
        const next = { ...prev }
        delete next[provider]
        return next
      })
    } catch (error) {
      setDisabledProviders((prev) => {
        const next = new Set(prev)
        if (wasDisabled) next.add(provider)
        else next.delete(provider)
        return next
      })
      setEnableProviderState((prev) => ({
        ...prev,
        [provider]: { state: 'failed', reason: error instanceof Error ? error.message : String(error) },
      }))
    }
  }, [props.api, disabledProviders])

  /** 开关某家某模型的启用：乐观更新 → POST { action:'set-model', provider, model, enabled } → 失败回滚 + 标 failed。 */
  const saveModelEnabled = useCallback(async (provider: string, model: string, enabled: boolean): Promise<void> => {
    const key = weightKey(provider, model)
    const wasDisabled = disabledModels.has(key)
    setEnableModelStates((prev) => ({ ...prev, [key]: { state: 'saving' } }))
    setDisabledModels((prev) => {
      const next = new Set(prev)
      if (enabled) next.delete(key)
      else next.add(key)
      return next
    })
    try {
      await props.api.saveModelEnableModel(provider, model, enabled)
      setEnableModelStates((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
    } catch (error) {
      setDisabledModels((prev) => {
        const next = new Set(prev)
        if (wasDisabled) next.add(key)
        else next.delete(key)
        return next
      })
      setEnableModelStates((prev) => ({
        ...prev,
        [key]: { state: 'failed', reason: error instanceof Error ? error.message : String(error) },
      }))
    }
  }, [props.api, disabledModels])

  // provider 显示名：模型目录同一份；拿不到不影响配置，回落 provider id。
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const catalog = await props.api.listModelCatalog()
        if (!alive) return
        const names: Record<string, string> = {}
        for (const provider of catalog.providers ?? []) {
          if (provider.id !== '') names[provider.id] = provider.name !== '' ? provider.name : provider.id
        }
        setProviderNames(names)
      } catch { /* 名字只是展示，失败保持 id。 */ }
    })()
    return () => { alive = false }
  }, [props.api])

  /** 改默认并发上限（作用于未单独设置的家）：立即 PUT → 重拉快照（占用/覆盖一起刷新）。 */
  const saveConcurrencyDefault = useCallback(async (value: number): Promise<void> => {
    setConcurrencyState({ state: 'saving' })
    try {
      await props.api.saveProviderConcurrencyDefault(value)
      await reloadConcurrency()
    } catch (error) {
      setConcurrencyState({ state: 'failed', reason: error instanceof Error ? error.message : String(error) })
    }
  }, [props.api, reloadConcurrency])

  /** 改某家的并发上限（null = 回到默认）：立即 PUT → 重拉快照。 */
  const saveConcurrencyLimit = useCallback(async (provider: string, limit: number | null): Promise<void> => {
    setConcurrencyState({ state: 'saving' })
    try {
      await props.api.saveProviderConcurrencyLimit(provider, limit)
      await reloadConcurrency()
    } catch (error) {
      setConcurrencyState({ state: 'failed', reason: error instanceof Error ? error.message : String(error) })
    }
  }, [props.api, reloadConcurrency])

  /** 改某家某模型的权重：乐观更新 → PUT { provider, model, weight } → 失败回滚 + 标 failed。 */
  const saveWeight = useCallback(async (entry: LevelEntry, provider: string, weight: number | null): Promise<void> => {
    const key = weightKey(provider, entry.model)
    const serial = (weightSerials.current.get(key) ?? 0) + 1
    weightSerials.current.set(key, serial)
    const current = weightRowsRef.current[key]
    const rollbackWeight = current?.weight !== undefined && current.weight !== null ? current.weight : weightOf(entry, provider)
    setWeightRows((prev) => ({ ...prev, [key]: { weight, state: 'saving' } }))
    try {
      const saved = await props.api.saveModelWeight(provider, entry.model, weight)
      if (weightSerials.current.get(key) !== serial) return
      setWeightRows((prev) => ({ ...prev, [key]: { weight: saved.weight ?? DEFAULT_WEIGHT } }))
    } catch (error) {
      if (weightSerials.current.get(key) !== serial) return
      setWeightRows((prev) => ({ ...prev, [key]: { weight: rollbackWeight, state: 'failed', reason: error instanceof Error ? error.message : String(error) } }))
      // 失败回滚：输入框拉回回滚后的值（用户输入的值没保存成功）。
      const input = containerInput(provider, entry.model)
      if (input !== null) input.value = String(rollbackWeight)
    }
  }, [props.api])

  /** 权重输入的 blur 提交：改一次只发一次 PUT（number 输入逐键触发 change，不在 change 上发）。 */
  const commitWeight = useCallback((entry: LevelEntry, provider: string, raw: string): void => {
    const key = weightKey(provider, entry.model)
    const current = weightRows[key]?.weight ?? weightOf(entry, provider)
    if (raw.trim() === '') return
    const value = Number(raw)
    if (!Number.isInteger(value) || value < WEIGHT_MIN || value > WEIGHT_MAX) {
      // 非法输入不发 PUT，输入框拉回当前生效值。
      const input = containerInput(provider, entry.model)
      if (input !== null) input.value = String(current)
      return
    }
    if (value === current) return
    void saveWeight(entry, provider, value)
  }, [weightRows, saveWeight])

  /** 选择即保存：乐观更新（同模型所有分组一起变）→ PUT { model, level } → 失败回滚 + 标 failed。 */
  const save = useCallback(async (entry: LevelEntry, level: ModelLevel): Promise<void> => {
    const model = entry.model
    const serial = (saveSerials.current.get(model) ?? 0) + 1
    saveSerials.current.set(model, serial)
    const current = levelRowsRef.current[model]
    const rollback: { level: ModelLevel; source: ModelLevelSource } = {
      level: current?.level ?? entry.level,
      source: current?.source ?? entry.source,
    }
    setLevelRows((prev) => ({ ...prev, [model]: { level, source: 'explicit', state: 'saving' } }))
    try {
      const saved = await props.api.saveModelLevel(model, level)
      if (saveSerials.current.get(model) !== serial) return
      setLevelRows((prev) => ({ ...prev, [model]: { level: saved.level, source: saved.source } }))
    } catch (error) {
      if (saveSerials.current.get(model) !== serial) return
      setLevelRows((prev) => ({
        ...prev,
        [model]: { ...rollback, state: 'failed', reason: error instanceof Error ? error.message : String(error) },
      }))
    }
  }, [props.api])

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)

  /** 一行当前级别：本地状态（乐观 / 失败回滚）优先，否则快照值。 */
  const rowLevelOf = (entry: LevelEntry): ModelLevel => levelRows[entry.model]?.level ?? entry.level

  const providerLabel = useCallback((provider: string): string => {
    if (provider === UNROUTABLE_GROUP) return '未接入可路由目录'
    return providerNames[provider] !== undefined && providerNames[provider] !== '' ? providerNames[provider]! : provider
  }, [providerNames])

  /** 过滤：搜索（模型名 / 模型 id / provider 名与 id）与级别筛选，匹配到「那一行」。 */
  const entryVisible = useCallback((entry: LevelEntry, provider: string): boolean => {
    if (levelFilter !== 'all' && rowLevelOf(entry) !== levelFilter) return false
    if (terms.length === 0) return true
    const fields = [entry.model, entry.modelName, provider, providerLabel(provider)].map((field) => field.toLowerCase())
    return terms.every((term) => fields.some((field) => field.includes(term)))
  }, [levelFilter, terms, levelRows, providerLabel])

  /**
   * 分组：顺序 = entries 里 providers 出现的顺序（host 已按模型排序，这里按出现先后收集）；
   * 并发配置里存在、但模型清单里没有的家追加在后面，保证仍能提前设上限；
   * 没有任何 provider 的模型（旧版模型级标签）落到末尾的「未接入可路由目录」组。
   */
  const groups = useMemo(() => {
    if (snapshot === undefined || !Array.isArray(snapshot.entries)) return []
    const order: string[] = []
    const seen = new Set<string>()
    const push = (provider: string): void => {
      if (seen.has(provider)) return
      seen.add(provider)
      order.push(provider)
    }
    const hasRoutable = new Set<string>()
    for (const entry of snapshot.entries) {
      const homes = homesOf(entry)
      if (homes.length === 0) { push(UNROUTABLE_GROUP); continue }
      for (const provider of homes) { push(provider); hasRoutable.add(provider) }
    }
    for (const provider of Object.keys(concurrency?.limits ?? {})) push(provider)
    for (const provider of Object.keys(concurrency?.active ?? {})) push(provider)
    // key 型 provider 即使此刻不在模型目录里（没配密钥 / 被隐藏 / 刚禁用），也要给它一张卡片：
    // 否则「启用/隐藏」开关会随它的缺席一起消失，用户再也没法把它打开回来。
    for (const provider of enableState?.providers ?? []) push(provider.id)
    // 已注册适配器的插件家同样留一张卡：整家关掉后会退出可路由目录，不能连勾选框一起消失。
    for (const provider of registeredPluginProviders()) push(provider)
    const unfiltered = terms.length === 0 && levelFilter === 'all'
    return order
      .map((provider) => ({
        provider,
        entries: snapshot.entries.filter((entry) => {
          const homes = homesOf(entry)
          const inGroup = provider === UNROUTABLE_GROUP ? homes.length === 0 : homes.includes(provider)
          return inGroup && entryVisible(entry, provider)
        }),
      }))
      // 有匹配行就画；没有模型条目的「并发专属家」在无筛选时也画（只有标题行，可设上限）。
      .filter((group) => group.entries.length > 0
        || (unfiltered && group.provider !== UNROUTABLE_GROUP && !hasRoutable.has(group.provider))
        || (keyProviders.has(group.provider) && unfiltered)
        || (unfiltered && registeredPluginProviders().includes(group.provider) && !keyProviders.has(group.provider)))
  }, [snapshot, concurrency, enableState, keyProviders, entryVisible, terms, levelFilter])

  const visibleRowCount = groups.reduce((total, group) => total + group.entries.length, 0)

  // 插件家启用三态：只问注册表里、且不是 key 型的在场的家。抛错 = 按家禁用；清单为空 = 不可用（不是未勾选）。
  const pluginProviderKey = useMemo(
    () => groups.map((group) => group.provider).filter((provider) => providerEnableAdapters.has(provider) && !keyProviders.has(provider)).join('\u0000'),
    [groups, keyProviders],
  )
  useEffect(() => {
    if (pluginProviderKey === '') return
    let alive = true
    void (async () => {
      for (const provider of pluginProviderKey.split('\u0000')) {
        const adapter = providerEnableAdapters.get(provider)
        if (adapter === undefined) continue
        try {
          const loaded = await adapter.load()
          if (!alive) return
          if (typeof loaded === 'object') {
            setPluginEnableRows((prev) => ({ ...prev, [provider]: { ...prev[provider], state: undefined, unavailable: true, reason: loaded.reason, saving: false } }))
          } else {
            setPluginEnableRows((prev) => ({ ...prev, [provider]: { ...prev[provider], state: loaded, unavailable: false, reason: undefined } }))
          }
        } catch (error) {
          if (!alive) return
          const message = error instanceof Error ? error.message : String(error)
          const reason = message === 'not-installed' ? '该插件未安装或接口不可用' : message
          setPluginEnableRows((prev) => ({ ...prev, [provider]: { ...prev[provider], unavailable: true, reason, saving: false } }))
        }
      }
    })()
    return () => { alive = false }
  }, [pluginProviderKey, pluginEnableEpoch])

  /** 开关某家插件 provider：乐观更新 → 各家原生路由 POST → 成功重读三态 + 刷新目录，失败回滚标 failed。 */
  const savePluginEnabled = useCallback(async (provider: string, enabled: boolean): Promise<void> => {
    const adapter = providerEnableAdapters.get(provider)
    if (adapter === undefined) return
    const previous = pluginEnableRows[provider]?.state
    setPluginEnableRows((prev) => ({ ...prev, [provider]: { ...prev[provider], state: enabled, saving: true, reason: undefined } }))
    try {
      await adapter.save(enabled)
      const loaded = await adapter.load()
      if (typeof loaded === 'object') {
        setPluginEnableRows((prev) => ({ ...prev, [provider]: { state: undefined, saving: false, unavailable: true, reason: loaded.reason } }))
      } else {
        setPluginEnableRows((prev) => ({ ...prev, [provider]: { state: loaded, saving: false } }))
      }
      if (props.onRefreshCatalog !== undefined) props.onRefreshCatalog()
    } catch (error) {
      setPluginEnableRows((prev) => ({
        ...prev,
        [provider]: { state: previous, saving: false, unavailable: false, reason: error instanceof Error ? error.message : String(error) },
      }))
    }
  }, [pluginEnableRows, props.onRefreshCatalog])

  return (
    <div data-router-model-levels-panel style={PANEL_STYLE}>
      <style data-router-model-levels-style>{PANEL_CSS}</style>
      <div style={HEAD_STYLE}>
        <span style={{ flex: 1 }}>模型能力级别</span>
        <button
          type="button"
          data-router-model-levels-refresh
          style={SELECT_STYLE}
          onClick={() => { void reload(); void reloadConcurrency(); void reloadModelEnable(); setPluginEnableEpoch((epoch) => epoch + 1) }}
        >
          刷新
        </button>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input
          data-router-model-levels-search
          style={INPUT_STYLE}
          placeholder="搜索模型名 / 模型 ID / 提供方"
          aria-label="搜索模型能力级别"
          value={query}
          onChange={(event) => { setQuery(event.target.value) }}
        />
        <select
          data-router-model-levels-filter
          style={SELECT_STYLE}
          aria-label="按能力级别筛选"
          value={levelFilter}
          onChange={(event) => { setLevelFilter(event.target.value as LevelFilter) }}
        >
          <option value="all">全部级别</option>
          <option value="high">高</option>
          <option value="medium">中</option>
          <option value="low">低</option>
        </select>
      </div>

      {loadError !== null ? (
        <div data-router-model-levels-load-error role="alert" style={NOTICE_STYLE}>
          <span style={{ flex: 1 }}>能力级别读取失败：{loadError}</span>
          <button type="button" style={SELECT_STYLE} onClick={() => { void reload() }}>重试</button>
        </div>
      ) : null}

      {snapshot?.problem != null ? (
        <div data-router-model-levels-corrupt role="alert" style={NOTICE_STYLE}>
          能力级别标签文件损坏，已按空表继续（你之前的显式标签暂不生效）：{snapshot.problem}
        </div>
      ) : null}

      {concurrencyState.state === 'failed' ? (
        <div data-router-provider-concurrency-error role="alert" style={NOTICE_STYLE}>
          <span style={{ flex: 1 }}>并发上限读取失败：{concurrencyState.reason}</span>
          <button type="button" style={SELECT_STYLE} onClick={() => { void reloadConcurrency() }}>重试</button>
        </div>
      ) : null}

      {enableError !== null ? (
        <div data-router-model-enable-error role="alert" style={NOTICE_STYLE}>
          <span style={{ flex: 1 }}>key 型 provider 启用状态读取失败（启用开关与模型勾选暂不可用）：{enableError}</span>
          <button type="button" data-router-model-enable-retry style={SELECT_STYLE} onClick={() => { void reloadModelEnable() }}>重试</button>
        </div>
      ) : null}

      {snapshot === undefined && loadError === null
        ? <div data-router-model-levels-loading style={{ ...MUTED_STYLE, marginTop: 8 }}>加载中…</div>
        : null}

      {concurrency !== undefined ? (
        <div data-router-model-levels-default-row style={{ ...ROW_STYLE, marginTop: 8 }}>
          <span style={ROW_LABEL_STYLE}>默认并发上限 0–20（未单独设置的家）</span>
          <input
            type="number"
            data-router-provider-concurrency-default
            aria-label="默认并发上限"
            min={CONCURRENCY_MIN}
            max={CONCURRENCY_MAX}
            step={1}
            defaultValue={String(concurrency.default)}
            key={`cc-default-${concurrency.default}`}
            disabled={concurrencyState.state === 'saving'}
            style={{ ...NUMBER_INPUT_STYLE, width: 64 }}
            onFocus={(event) => { event.currentTarget.select() }}
            onBlur={(event) => {
              const value = Number(event.currentTarget.value)
              if (Number.isInteger(value) && value >= CONCURRENCY_MIN && value <= CONCURRENCY_MAX && value !== concurrency.default) {
                void saveConcurrencyDefault(value)
              } else {
                event.currentTarget.value = String(concurrency.default)
              }
            }}
            onKeyDown={(event) => { if (event.key === 'Enter') (event.currentTarget as HTMLInputElement).blur() }}
          />
        </div>
      ) : null}

      {snapshot !== undefined && loadError === null && visibleRowCount === 0 && groups.length === 0
        ? <div data-router-model-levels-empty style={{ ...MUTED_STYLE, marginTop: 8 }}>没有匹配的模型</div>
        : null}

      {snapshot !== undefined
        ? groups.map((group) => {
          const provider = group.provider
          const label = providerLabel(provider)
          const routable = provider !== UNROUTABLE_GROUP
          // 并发上限对所有**真实 provider** 都画（包括 key 型且此刻不在目录里的：先设好，恢复后即按它限流）；
          // 只有「未接入可路由目录」那个兜底分组（provider 为空串）没有并发输入。
          const limit = provider !== UNROUTABLE_GROUP && concurrency !== undefined ? (concurrency.limits[provider] ?? concurrency.default) : undefined
          const active = provider !== UNROUTABLE_GROUP && concurrency !== undefined ? (concurrency.active[provider] ?? 0) : 0
          const full = limit !== undefined && active >= limit
          // key 型 provider（出现在 /model-enable/state 的 providers 里）才画启用开关与模型勾选。
          // 这里**不要求它此刻可路由**：模型目录里暂时没有它时，用户反而更需要这个开关把它打开。
          const keyProvider = keyProviders.has(provider)
          const providerDisabled = disabledProviders.has(provider)
          const enableSave = enableProviderState[provider]
          const cardCollapsed = collapsed.has(provider)
          // 卡片内要画的行：目录里有条目就用它；没有条目但这是 key 型 provider 时，
          // 用 /model-enable/state 给出的模型清单兜底——否则「没有目录 = 连权重都设不了」。
          const keyModels = enableState?.providers.find((item) => item.id === provider)?.models ?? []
          const cardRows: LevelEntry[] = group.entries.length > 0
            ? group.entries
            : keyModels.map((model) => ({
                provider,
                providers: [provider],
                providerName: label,
                model: model.id,
                modelName: model.name,
                level: 'medium' as const,
                source: 'default' as const,
                weight: 5,
                weights: { [provider]: 5 },
                routable: false,
              }))
          return (
            <div
              key={`group-${provider}`}
              data-router-model-levels-group
              data-router-model-levels-provider={provider}
              style={GROUP_STYLE}
            >
              <div
                data-router-model-levels-provider-row
                data-router-model-levels-provider-bar
                style={{ ...PROVIDER_BAR_STYLE, background: keyProvider ? KEY_PROVIDER_BAR_COLOR : PLUGIN_PROVIDER_BAR_COLOR }}
              >
                {keyProvider ? (
                  <input
                    type="checkbox"
                    data-router-model-enable-provider={provider}
                    aria-label={`启用（${label}）`}
                    aria-invalid={enableSave?.state === 'failed'}
                    title="key 型 provider 的启用开关（写入宿主模型启用清单）"
                    checked={!providerDisabled}
                    disabled={enableSave?.state === 'saving'}
                    onChange={(event) => { void saveProviderEnabled(provider, event.currentTarget.checked) }}
                    style={{ flex: 'none' }}
                  />
                ) : provider === UNROUTABLE_GROUP ? null : (() => {
                  const pluginRow = pluginEnableRows[provider]
                  const hasAdapter = providerEnableAdapters.has(provider)
                  const blocked = !hasAdapter || pluginRow?.unavailable === true
                  return (
                    <input
                      type="checkbox"
                      data-router-model-enable-provider={provider}
                      aria-label={`启用（${label}）`}
                      checked={pluginRow?.state === true}
                      disabled={blocked || pluginRow?.saving === true}
                      title={blocked
                        ? (pluginRow?.reason ?? '该插件未安装或接口不可用')
                        : `该家全部模型的启用开关：勾上 = 全选、取消 = 全不选（${label}）`}
                      ref={(el) => { if (el !== null) el.indeterminate = pluginRow?.state === 'partial' }}
                      onChange={(event) => { void savePluginEnabled(provider, event.currentTarget.checked) }}
                      style={{ flex: 'none' }}
                    />
                  )
                })()}
                <span data-router-model-levels-provider-name style={{ flex: 1, minWidth: 0, fontWeight: 600 }}>{label}</span>
                {limit !== undefined ? (
                  <>
                    <span
                      data-router-model-levels-usage
                      data-router-provider-concurrency-usage
                      style={{ ...MUTED_STYLE, ...(full ? { color: '#b91c1c' } : {}) }}
                    >
                      并发 {active}/{limit}{full ? '（满）' : ''}
                    </span>
                    <input
                      type="number"
                      data-router-model-levels-limit={provider}
                      data-router-provider-concurrency-limit={provider}
                      aria-label={`并发上限（${label}）`}
                      min={CONCURRENCY_MIN}
                      max={CONCURRENCY_MAX}
                      step={1}
                      defaultValue={String(limit)}
                      key={`cc-${provider}-${limit}`}
                      disabled={concurrencyState.state === 'saving'}
                      style={{ ...NUMBER_INPUT_STYLE, width: 64 }}
                      title="该家并发上限 0–20；0 = 不再派发到这家（失焦 / Enter 提交）"
                      onFocus={(event) => { event.currentTarget.select() }}
                      onBlur={(event) => {
                        const raw = event.currentTarget.value.trim()
                        if (raw === '') { event.currentTarget.value = String(limit); return }
                        const value = Number(raw)
                        if (Number.isInteger(value) && value >= CONCURRENCY_MIN && value <= CONCURRENCY_MAX && value !== limit) {
                          void saveConcurrencyLimit(provider, value)
                        } else {
                          event.currentTarget.value = String(limit)
                        }
                      }}
                      onKeyDown={(event) => { if (event.key === 'Enter') (event.currentTarget as HTMLInputElement).blur() }}
                    />
                  </>
                ) : null}
                <button
                  type="button"
                  data-router-model-levels-collapse={provider}
                  aria-expanded={!cardCollapsed}
                  aria-label={`${cardCollapsed ? '展开' : '收起'}（${label}）`}
                  title={cardCollapsed ? '展开卡片（收起状态记在浏览器本地）' : '收起卡片（收起状态记在浏览器本地）'}
                  style={SELECT_STYLE}
                  onClick={() => { toggleCollapsed(provider) }}
                >
                  {cardCollapsed ? '展开' : '收起'}
                </button>
              </div>
              {keyProvider && enableSave?.state === 'failed' ? (
                <div data-router-model-enable-provider-failed role="alert" style={{ ...MUTED_STYLE, color: '#b91c1c', paddingBottom: 2 }}>
                  启用开关保存失败，已回滚：{enableSave.reason}
                </div>
              ) : null}
              {!keyProvider && pluginEnableRows[provider]?.reason !== undefined && pluginEnableRows[provider]?.unavailable !== true ? (
                <div data-router-model-enable-provider-failed role="alert" style={{ ...MUTED_STYLE, color: '#b91c1c', paddingBottom: 2 }}>
                  启用开关保存失败，已回滚：{pluginEnableRows[provider]?.reason}
                </div>
              ) : null}
              {!cardCollapsed && cardRows.length > 0 ? (
                <div
                  data-router-model-levels-header
                  style={{ ...rowGridStyle(keyProvider), background: HEADER_BAR_COLOR, fontSize: 11, fontWeight: 600, color: '#6b7078', borderTop: 'none', borderRadius: 4, padding: '4px 0' }}
                >
                  {keyProvider ? <span>启用</span> : null}
                  <span>模型</span>
                  <span style={{ textAlign: 'right' }}>权重 0–10</span>
                  <span>级别</span>
                </div>
              ) : null}
              {cardCollapsed ? null : cardRows.map((entry) => {
                const level = levelRows[entry.model]?.level ?? entry.level
                const source = levelRows[entry.model]?.source ?? entry.source
                const levelState = levelRows[entry.model]?.state
                const levelReason = levelRows[entry.model]?.reason
                const weightKeyOfRow = weightKey(provider, entry.model)
                const weightState = weightRows[weightKeyOfRow]
                const weight = weightState?.weight ?? weightOf(entry, provider)
                const providerSuffix = routable ? ` · ${label}` : ''
                const enableModelKey = weightKey(provider, entry.model)
                const enableModelState = enableModelStates[enableModelKey]
                return (
                  <div
                    key={`row-${provider}-${entry.model}`}
                    data-router-model-levels-row
                    data-router-model-levels-provider={provider}
                    data-router-model-levels-model={entry.model}
                    data-router-model-levels-level={level}
                    data-router-model-levels-source={source}
                    style={rowGridStyle(keyProvider)}
                  >
                    {keyProvider ? (
                      <input
                        type="checkbox"
                        data-router-model-enable-model={entry.model}
                        data-router-model-enable-model-provider={provider}
                        aria-label={`启用模型（${entry.modelName}${providerSuffix}）`}
                        aria-invalid={enableModelState?.state === 'failed'}
                        title={providerDisabled ? 'provider 已禁用，勾选保留原值' : '该家此模型的启用开关'}
                        checked={!disabledModels.has(enableModelKey)}
                        disabled={providerDisabled || enableModelState?.state === 'saving'}
                        onChange={(event) => { void saveModelEnabled(provider, entry.model, event.currentTarget.checked) }}
                        style={{ flex: 'none' }}
                      />
                    ) : null}
                    <span style={ROW_LABEL_STYLE}>
                      <span style={{ fontWeight: 500 }}>{entry.modelName}</span>
                      <span style={MUTED_STYLE}>（{entry.model}）</span>
                    </span>
                    <input
                      type="number"
                      data-router-model-levels-weight={entry.model}
                      data-router-model-levels-weight-provider={provider}
                      aria-label={`权重（${entry.modelName}${providerSuffix}）`}
                      min={WEIGHT_MIN}
                      max={WEIGHT_MAX}
                      step={1}
                      defaultValue={String(weight ?? DEFAULT_WEIGHT)}
                      key={`weight-${provider}-${entry.model}-${weight ?? DEFAULT_WEIGHT}`}
                      title="该家权重 0–10；0 = 派发时永不选；留默认 5"
                      disabled={weightState?.state === 'saving'}
                      aria-invalid={weightState?.state === 'failed'}
                      style={{ ...NUMBER_INPUT_STYLE, width: '100%' }}
                      onFocus={(event) => { event.currentTarget.select() }}
                      onBlur={(event) => { commitWeight(entry, provider, event.currentTarget.value) }}
                      onKeyDown={(event) => { if (event.key === 'Enter') (event.currentTarget as HTMLInputElement).blur() }}
                    />
                    <select
                      data-router-model-levels-select
                      aria-label={`能力级别（${entry.modelName}）`}
                      aria-invalid={levelState === 'failed'}
                      value={level}
                      disabled={levelState === 'saving'}
                      title={levelReason}
                      style={{ ...SELECT_STYLE, boxSizing: 'border-box', width: '100%', minWidth: 0 }}
                      onChange={(event) => { void save(entry, event.target.value as ModelLevel) }}
                    >
                      <option value="high">高</option>
                      <option value="medium">中</option>
                      <option value="low">低</option>
                    </select>
                    {levelState === 'failed' ? <span data-router-model-levels-save-failed role="alert" style={{ ...MUTED_STYLE, color: '#b91c1c', gridColumn: '1 / -1' }}>保存失败，已回滚</span> : null}
                    {weightState?.state === 'failed' ? <span data-router-model-levels-weight-failed role="alert" style={{ ...MUTED_STYLE, color: '#b91c1c', gridColumn: '1 / -1' }}>权重保存失败，已回滚</span> : null}
                    {enableModelState?.state === 'failed' ? <span data-router-model-enable-save-failed role="alert" style={{ ...MUTED_STYLE, color: '#b91c1c', gridColumn: '1 / -1' }}>启用保存失败，已回滚</span> : null}
                  </div>
                )
              })}
            </div>
          )
        })
        : null}
    </div>
  )
}

/** 权重输入框（失败回滚时把值拉回）：按 provider + model 精确定位。 */
function containerInput(provider: string, model: string): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>(
    `input[data-router-model-levels-weight="${model}"][data-router-model-levels-weight-provider="${provider}"]`,
  )
}

/** 注册 ModelLevelsPanel 为独立的 Router model-levels 卡片，挂在 Settings → Router 栏目下（list kind）。 */
export function registerModelLevelsPanel(slots: SlotFace, props: ModelLevelsPanelProps): void {
  slots.inject('settings.section', () => slots.register(
    {
      name: 'settings.section',
      id: PANEL_ID,
      order: ORDER,
      label: () => 'Router 模型能力级别',
      inject: () => props,
    },
    ModelLevelsPanel,
  ))
}
