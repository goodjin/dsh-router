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

import type { CollaborationApi, CollaborationModelLevelsSnapshot } from './collaboration-api.ts'

const PANEL_ID = 'router-model-levels'
const ORDER = 200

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
