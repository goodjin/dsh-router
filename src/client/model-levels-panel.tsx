/**
 * 模型能力级别面板（settings.models.footer 插槽，order=200，统一面板）。
 *
 * 口径（2026-12-09 起）：能力级别是**模型的属性**，与哪家 provider 提供它无关。
 * 因此这里一行一个模型（不再按 provider 分组），保存一次对全 provider 生效。
 *
 * 数据源 = GET /router/collaboration/model-levels 快照（按模型聚合：每行带 providers 全部来源家），
 * 不是逐 provider 再拉。每行显示模型名/模型 id 与提供它的家（providerName 拼成一句）。
 * 行级别与保存状态由面板本地状态承载：选择即乐观更新 → PUT `{ model, level }` → 失败回滚并标 failed。
 *
 * 工具栏：关键字搜索（匹配模型名 / 模型 id / 提供它的家）、按能力级别筛选（全部/高/中/低）。
 * 失败提示（problem / 某行 save failed）在面板内可见；router 未就绪（快照 404/网络/401/403）
 * 时整面板给一条说明、不画下拉。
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

/** 一行的本地状态（乐观值 / 保存中 / 失败回滚）。 */
interface RowState {
  level: ModelLevel
  source: ModelLevelSource
  /** 模型权重乐观值（null = 未改过 / 回默认显示 5）。 */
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

/** 右侧那句「提供它的家」：多个家用 providerName（host 已拼好）或 provider id 串起来。 */
function familyLabel(entry: LevelEntry): string {
  const homes = homesOf(entry)
  if (homes.length === 0) return '未接入可路由目录'
  return entry.providerName !== '' ? entry.providerName : homes.join('、')
}

/** 面板主体：一行一个模型。 */
export function ModelLevelsPanel(props: ModelLevelsPanelProps): ReactNode {
  const [snapshot, setSnapshot] = useState<CollaborationModelLevelsSnapshot | undefined>(undefined)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all')
  // 行状态按模型 id 存：显示、筛选、保存反馈同源。
  const [rows, setRows] = useState<Record<string, RowState>>({})
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  // 每个模型一条保存序号：旧请求晚到时不覆盖新结果。
  const saveSerials = useRef(new Map<string, number>())
  // 每家并发上限快照与保存状态。
  const [concurrency, setConcurrency] = useState<CollaborationProviderConcurrencySnapshot | undefined>(undefined)
  const [concurrencyState, setConcurrencyState] = useState<ConcurrencyState>({})

  // 拉快照（用户可见的打开动作 + 刷新）；失败可见、不冒充空。
  const reload = useCallback(async (): Promise<void> => {
    try {
      const snap = await props.api.readModelLevels()
      setSnapshot(snap)
      // 刷新后以新快照为准：清掉已落定的乐观值；失败行保留提示（值已回滚，与新快照一致）。
      setRows((prev) => {
        const next: Record<string, RowState> = {}
        for (const [model, state] of Object.entries(prev)) if (state.state !== undefined) next[model] = state
        return next
      })
      setLoadError(null)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    }
  }, [props.api])

  useEffect(() => { void reload() }, [reload])

  // 拉并发快照（失败可见但不拖垮模型清单：区块内单独提示）。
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

  /** 改某行权重：乐观更新 → PUT { model, weight } → 失败回滚 + 标 failed（可重试）。 */
  const saveWeight = useCallback(async (entry: LevelEntry, weight: number | null): Promise<void> => {
    const model = entry.model
    const serial = (saveSerials.current.get(model) ?? 0) + 1
    saveSerials.current.set(model, serial)
    const current = rowsRef.current[model]
    const rollbackWeight = current?.weight !== undefined ? current.weight : (entry.weight ?? DEFAULT_WEIGHT)
    setRows((prev) => ({ ...prev, [model]: { ...(prev[model] ?? { level: entry.level, source: entry.source }), weight, state: 'saving' } }))
    try {
      const saved = await props.api.saveModelWeight(model, weight)
      if (saveSerials.current.get(model) !== serial) return
      setRows((prev) => ({ ...prev, [model]: { ...(prev[model] ?? { level: entry.level, source: entry.source }), weight: saved.weight ?? DEFAULT_WEIGHT } }))
    } catch (error) {
      if (saveSerials.current.get(model) !== serial) return
      setRows((prev) => ({
        ...prev,
        [model]: { ...(prev[model] ?? { level: entry.level, source: entry.source }), weight: rollbackWeight, state: 'failed', reason: error instanceof Error ? error.message : String(error) },
      }))
      // 失败回滚：输入框拉回回滚后的值（用户输入的值没保存成功）。
      const input = document.querySelector<HTMLInputElement>(`input[data-router-model-levels-weight="${entry.model}"]`)
      if (input !== null) input.value = String(rollbackWeight)
    }
  }, [props.api])

  /** 权重输入的 blur 提交：改一次只发一次 PUT（number 输入逐键触发 change，不在 change 上发）。 */
  const commitWeight = useCallback((entry: LevelEntry, raw: string): void => {
    const current = rows[entry.model]?.weight ?? entry.weight ?? DEFAULT_WEIGHT
    if (raw.trim() === '') return
    const value = Number(raw)
    if (!Number.isInteger(value) || value < WEIGHT_MIN || value > WEIGHT_MAX) {
      // 非法输入不发 PUT，输入框拉回当前生效值。
      const input = document.querySelector<HTMLInputElement>(`input[data-router-model-levels-weight="${entry.model}"]`)
      if (input !== null) input.value = String(current)
      return
    }
    if (value === current) return
    void saveWeight(entry, value)
  }, [rows, saveWeight])

  /** 选择即保存：乐观更新 → PUT { model, level } → 失败回滚 + 标 failed。 */
  const save = useCallback(async (entry: LevelEntry, level: ModelLevel): Promise<void> => {
    const model = entry.model
    const serial = (saveSerials.current.get(model) ?? 0) + 1
    saveSerials.current.set(model, serial)
    const current = rowsRef.current[model]
    const rollback: { level: ModelLevel; source: ModelLevelSource } = {
      level: current?.level ?? entry.level,
      source: current?.source ?? entry.source,
    }
    setRows((prev) => ({ ...prev, [model]: { level, source: 'explicit', state: 'saving' } }))
    try {
      const saved = await props.api.saveModelLevel(model, level)
      if (saveSerials.current.get(model) !== serial) return
      setRows((prev) => ({ ...prev, [model]: { level: saved.level, source: saved.source } }))
    } catch (error) {
      if (saveSerials.current.get(model) !== serial) return
      setRows((prev) => ({
        ...prev,
        [model]: { ...rollback, state: 'failed', reason: error instanceof Error ? error.message : String(error) },
      }))
    }
  }, [props.api])

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)

  /** 一行当前级别：本地状态（乐观 / 失败回滚）优先，否则快照值。 */
  const rowLevelOf = (entry: LevelEntry): ModelLevel => rows[entry.model]?.level ?? entry.level

  const entries = useMemo(() => {
    if (snapshot === undefined || !Array.isArray(snapshot.entries)) return []
    return snapshot.entries.filter((entry) => {
      if (levelFilter !== 'all' && rowLevelOf(entry) !== levelFilter) return false
      if (terms.length === 0) return true
      const fields = [entry.model, entry.modelName, entry.providerName, ...homesOf(entry)].map((field) => field.toLowerCase())
      return terms.every((term) => fields.some((field) => field.includes(term)))
    })
  }, [snapshot, terms, levelFilter, rows])

  return (
    <div data-router-model-levels-panel style={PANEL_STYLE}>
      <div style={HEAD_STYLE}>
        <span style={{ flex: 1 }}>模型能力级别</span>
        <button
          type="button"
          data-router-model-levels-refresh
          style={SELECT_STYLE}
          onClick={() => { void reload() }}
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

      {snapshot === undefined && loadError === null
        ? <div data-router-model-levels-loading style={{ ...MUTED_STYLE, marginTop: 8 }}>加载中…</div>
        : null}

      {snapshot !== undefined && loadError === null && entries.length === 0
        ? <div data-router-model-levels-empty style={{ ...MUTED_STYLE, marginTop: 8 }}>没有匹配的模型</div>
        : null}

      {snapshot !== undefined
        ? entries.map((entry) => {
          const row = rows[entry.model]
          const level = row?.level ?? entry.level
          const source = row?.source ?? entry.source
          const state = row?.state
          const reason = row?.reason
          const family = familyLabel(entry)
          return (
            <div
              key={entry.model}
              data-router-model-levels-row
              data-router-model-levels-model={entry.model}
              data-router-model-levels-level={level}
              data-router-model-levels-source={source}
              data-router-model-levels-providers={homesOf(entry).join(',')}
              style={ROW_STYLE}
            >
              <span style={ROW_LABEL_STYLE}>
                <span style={{ fontWeight: 500 }}>{entry.modelName}</span>
                <span style={MUTED_STYLE}>（{entry.model}）</span>
              </span>
              <span data-router-model-levels-homes style={MUTED_STYLE}>{family}</span>
              <input
                type="number"
                data-router-model-levels-weight={entry.model}
                aria-label={`权重（${entry.modelName}）`}
                min={WEIGHT_MIN}
                max={WEIGHT_MAX}
                step={1}
                defaultValue={String(row?.weight ?? entry.weight ?? DEFAULT_WEIGHT)}
                key={`weight-${row?.weight ?? entry.weight ?? DEFAULT_WEIGHT}`}
                title="权重 0–10；0 = 派发时永不选；留默认 5"
                disabled={state === 'saving'}
                aria-invalid={state === 'failed'}
                style={{ ...SELECT_STYLE, width: 64, flex: 'none' }}
                onBlur={(event) => { commitWeight(entry, event.currentTarget.value) }}
                onKeyDown={(event) => { if (event.key === 'Enter') (event.currentTarget as HTMLInputElement).blur() }}
              />
              <select
                data-router-model-levels-select
                aria-label={`能力级别（${entry.modelName}）`}
                aria-invalid={state === 'failed'}
                value={level}
                disabled={state === 'saving'}
                title={reason}
                style={SELECT_STYLE}
                onChange={(event) => { void save(entry, event.target.value as ModelLevel) }}
              >
                <option value="high">高</option>
                <option value="medium">中</option>
                <option value="low">低</option>
              </select>
              {state === 'failed' ? <span data-router-model-levels-save-failed role="alert" style={{ ...MUTED_STYLE, color: '#b91c1c' }}>保存失败，已回滚</span> : null}
            </div>
          )
        })
        : null}

      <div data-router-provider-concurrency style={{ marginTop: 12, borderTop: '1px solid var(--dsw-alias-border-l2, #e4e7ec)', paddingTop: 8 }}>
        <div style={{ ...HEAD_STYLE, marginBottom: 4 }}>
          <span style={{ flex: 1 }}>每家并发上限</span>
          <button
            type="button"
            data-router-provider-concurrency-refresh
            style={SELECT_STYLE}
            onClick={() => { void reloadConcurrency() }}
          >
            刷新
          </button>
        </div>
        {concurrencyState.state === 'failed' ? (
          <div data-router-provider-concurrency-error role="alert" style={{ ...NOTICE_STYLE, marginTop: 0, marginBottom: 8 }}>
            并发上限读取失败：{concurrencyState.reason}
            <button type="button" style={SELECT_STYLE} onClick={() => { void reloadConcurrency() }}>重试</button>
          </div>
        ) : null}
        {concurrency === undefined && concurrencyState.state !== 'failed'
          ? <div style={{ ...MUTED_STYLE, marginTop: 4 }}>加载中…</div>
          : null}
        {concurrency !== undefined ? (
          <>
            <div style={ROW_STYLE} data-router-provider-concurrency-default-row>
              <span style={ROW_LABEL_STYLE}>默认上限（未单独设置的家）</span>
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
            {/* 列出的家 = 配置过的 ∪ 当前有占用的 ∪ 模型清单里出现过的：
                后一条很重要——没跑过、也没配过的家（比如一直没被选中的 iquest）也要能提前设上限，
                否则用户只能等它被用过才看得见这一行。 */}
            {Object.keys({
              ...concurrency.active,
              ...concurrency.limits,
              ...Object.fromEntries((snapshot?.entries ?? []).flatMap((entry) => (entry.providers ?? []).map((provider) => [provider, true]))),
            }).sort().map((provider) => {
              const limit = concurrency.limits[provider] ?? concurrency.default
              const active = concurrency.active[provider] ?? 0
              const full = active >= limit
              return (
                <div key={provider} data-router-provider-concurrency-row data-router-provider-concurrency-provider={provider} style={ROW_STYLE}>
                  <span style={ROW_LABEL_STYLE}>{provider}</span>
                  <span data-router-provider-concurrency-usage style={{ ...MUTED_STYLE, ...(full ? { color: '#b91c1c' } : {}) }}>
                    {active}/{limit}{full ? '（满）' : ''}
                  </span>
                  <input
                    type="number"
                    data-router-provider-concurrency-limit={provider}
                    aria-label={`并发上限（${provider}）`}
                    min={CONCURRENCY_MIN}
                    max={CONCURRENCY_MAX}
                    step={1}
                    defaultValue={String(limit)}
                    key={`cc-${provider}-${limit}`}
                    disabled={concurrencyState.state === 'saving'}
                    style={{ ...SELECT_STYLE, width: 64, flex: 'none' }}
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
                </div>
              )
            })}
          </>
        ) : null}
      </div>
    </div>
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
