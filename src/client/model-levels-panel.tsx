/**
 * 模型能力级别面板（settings.models.footer 插槽，order=200，统一面板）。
 *
 * 口径（2026-12-09 起）：
 *  - 能力级别是**模型的属性**，与哪家 provider 提供它无关：改一处，所有 provider 分组里
 *    同名模型的行一起变；保存只发 `{ model, level }`。
 *  - 权重是 **provider + model** 的属性：同一模型在不同家可以不同；保存发
 *    `{ provider, model, weight }`。
 *
 * 界面结构（用户口径：provider + model 列表）：
 *  - 外层按 provider 分区（顺序 = entries 里 providers 出现的顺序），每个分组一个标题行；
 *  - 标题行：provider 名 + 当前占用/上限（满了标红注「满」）+ 该家并发数输入（{ provider, limit }）；
 *  - 分组内每个模型一行：模型名/模型 id + 该家权重输入 + 能力级别下拉；
 *  - 顶部保留一处默认并发上限（{ default }）。
 *
 * 数据源 = GET /router/collaboration/model-levels 快照（每行带 providers 与 weights），
 * 并发数据来自 GET /router/collaboration/provider-concurrency。乐观更新，失败回滚并标 failed。
 * 工具栏：关键字搜索、按能力级别筛选、刷新；损坏与加载失败提示都保留。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'

import type { CollaborationApi, CollaborationModelLevelsSnapshot, CollaborationProviderConcurrencySnapshot } from './collaboration-api.ts'

const PANEL_ID = 'router-model-levels'
const ORDER = 200

const DEFAULT_WEIGHT = 5
const WEIGHT_MIN = 0
const WEIGHT_MAX = 10
const CONCURRENCY_MIN = 1
const CONCURRENCY_MAX = 64

/** 面板向宿主 slots 注册的最小面（与 model-enable 同款）。 */
export interface SlotFace {
  inject(key: string, prepare: () => unknown): unknown
  register(options: { name: string; id?: string; order?: number; label?: string | (() => string); inject?: () => unknown }, component: unknown): unknown
}

/** 面板 props：统一走 CollaborationApi（GET 快照 + PUT 保存），不再需要 per-provider controller。 */
export interface ModelLevelsPanelProps {
  api: CollaborationApi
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

const LEVEL_FILTERS = ['all', 'high', 'medium', 'low'] as const
type LevelFilter = (typeof LEVEL_FILTERS)[number]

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

const GROUP_STYLE: CSSProperties = {
  marginTop: 8,
  border: '1px solid var(--dsw-alias-border-l2, #e4e7ec)',
  borderRadius: 6,
  padding: '0 8px 4px',
}

const PROVIDER_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '6px 0 4px',
  fontSize: 12,
}

const ROW_LABEL_STYLE: CSSProperties = {
  flex: 1,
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
      .filter((group) => group.entries.length > 0 || (unfiltered && group.provider !== UNROUTABLE_GROUP && !hasRoutable.has(group.provider)))
  }, [snapshot, concurrency, entryVisible, terms, levelFilter])

  const visibleRowCount = groups.reduce((total, group) => total + group.entries.length, 0)

  return (
    <div data-router-model-levels-panel style={PANEL_STYLE}>
      <div style={HEAD_STYLE}>
        <span style={{ flex: 1 }}>模型能力级别</span>
        <button
          type="button"
          data-router-model-levels-refresh
          style={SELECT_STYLE}
          onClick={() => { void reload(); void reloadConcurrency() }}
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

      {snapshot === undefined && loadError === null
        ? <div data-router-model-levels-loading style={{ ...MUTED_STYLE, marginTop: 8 }}>加载中…</div>
        : null}

      {concurrency !== undefined ? (
        <div data-router-model-levels-default-row style={{ ...ROW_STYLE, marginTop: 8 }}>
          <span style={ROW_LABEL_STYLE}>默认并发上限（未单独设置的家）</span>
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
            style={{ ...SELECT_STYLE, width: 64, flex: 'none' }}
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
          const limit = routable && concurrency !== undefined ? (concurrency.limits[provider] ?? concurrency.default) : undefined
          const active = routable && concurrency !== undefined ? (concurrency.active[provider] ?? 0) : 0
          const full = limit !== undefined && active >= limit
          return (
            <div
              key={`group-${provider}`}
              data-router-model-levels-group
              data-router-model-levels-provider={provider}
              style={GROUP_STYLE}
            >
              <div data-router-model-levels-provider-row style={PROVIDER_ROW_STYLE}>
                <span data-router-model-levels-provider-name style={{ flex: 1, fontWeight: 600 }}>{label}</span>
                {limit !== undefined ? (
                  <>
                    <span
                      data-router-model-levels-usage
                      data-router-provider-concurrency-usage
                      style={{ ...MUTED_STYLE, ...(full ? { color: '#b91c1c' } : {}) }}
                    >
                      {active}/{limit}{full ? '（满）' : ''}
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
                      style={{ ...SELECT_STYLE, width: 64, flex: 'none' }}
                      title="该家并发上限 1–64（失焦 / Enter 提交）"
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
              </div>
              {group.entries.map((entry) => {
                const level = levelRows[entry.model]?.level ?? entry.level
                const source = levelRows[entry.model]?.source ?? entry.source
                const levelState = levelRows[entry.model]?.state
                const levelReason = levelRows[entry.model]?.reason
                const weightKeyOfRow = weightKey(provider, entry.model)
                const weightState = weightRows[weightKeyOfRow]
                const weight = weightState?.weight ?? weightOf(entry, provider)
                const providerSuffix = routable ? ` · ${label}` : ''
                return (
                  <div
                    key={`row-${provider}-${entry.model}`}
                    data-router-model-levels-row
                    data-router-model-levels-provider={provider}
                    data-router-model-levels-model={entry.model}
                    data-router-model-levels-level={level}
                    data-router-model-levels-source={source}
                    style={ROW_STYLE}
                  >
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
                      style={{ ...SELECT_STYLE, width: 64, flex: 'none' }}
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
                      style={SELECT_STYLE}
                      onChange={(event) => { void save(entry, event.target.value as ModelLevel) }}
                    >
                      <option value="high">高</option>
                      <option value="medium">中</option>
                      <option value="low">低</option>
                    </select>
                    {levelState === 'failed' ? <span data-router-model-levels-save-failed role="alert" style={{ ...MUTED_STYLE, color: '#b91c1c' }}>保存失败，已回滚</span> : null}
                    {weightState?.state === 'failed' ? <span data-router-model-levels-weight-failed role="alert" style={{ ...MUTED_STYLE, color: '#b91c1c' }}>权重保存失败，已回滚</span> : null}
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

/** 把面板注册进「设置 → 模型」栏底部的插槽（order=200，统一面板，排在 key-type 面板之后）。 */
export function registerModelLevelsPanel(slots: SlotFace, props: ModelLevelsPanelProps): void {
  slots.inject('settings.models.footer', () => slots.register(
    {
      name: 'settings.models.footer',
      id: PANEL_ID,
      order: ORDER,
      label: () => '模型能力级别',
      inject: () => props,
    },
    ModelLevelsPanel,
  ))
}
