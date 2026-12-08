/**
 * 模型能力级别面板（settings.models.footer 插槽，order=200，统一面板）。
 *
 * 与 key-type 那类「一 provider 一清单」的面板不同：这张面板要**跨多个 provider** 统一配置
 * 能力级别（high/medium/low）。共享包的数据接入 `useModelLevels` 绑定单一 provider，用不到——
 * 这里直接用与 React 无关的 `createModelLevelsController`（注入 fetch），按清单里出现过的每个
 * provider id 各建一个 controller，读同一份 GET 快照、组合出视图层要的 `ModelLevelPickerProps`
 * （onChange 闭包各自的 provider），行 id = 模型 id。
 *
 * 数据源 = GET /router/collaboration/model-levels 快照（一次拉齐显式∪可路由∪预填、含 key-type 提供方），
 * 不是逐 provider 再拉。清单 = 快照按 provider 分组（目录里有就带名称；只有显式标签、不在目录的
 * provider 也照列，标「未接入可路由目录」）。行级别来自各自 controller 的 `getRow(modelId)`，
 * 保存走 controller 的乐观更新 + 失败回滚（PUT 非 200 该行标 failed）。
 *
 * 工具栏：关键字搜索（匹配 provider/model 的名称与 id）、按能力级别筛选（全部/高/中/低）。
 * 失败提示（problem / 某行 save failed）在面板内可见；router 未就绪（快照 404/网络/401/403）
 * 时整面板给一条说明、不画下拉。
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'

import {
  createModelLevelsController,
  type ModelLevelEntry,
  type ModelLevelPickerProps,
  type ModelLevelsSnapshot,
} from '@goodjin2/dsh-model-settings-ui'
import type { CollaborationApi, CollaborationModelLevelsSnapshot } from './collaboration-api.ts'

const PANEL_ID = 'router-model-levels'
const ORDER = 200

/** 面板向宿主 slots 注册的最小面（与 model-enable 同款）。 */
export interface SlotFace {
  inject(key: string, prepare: () => unknown): unknown
  register(options: { name: string; id?: string; order?: number; label?: string | (() => string); inject?: () => unknown }, component: unknown): unknown
}

/** 注入 fetch 的 api（与 collaboration-store 同源：同源 fetch、沿用宿主 transport）。 */
export interface ModelLevelsPanelProps {
  api: CollaborationApi
  fetchImpl?: (input: string, init?: Readonly<{ headers?: Record<string, string>; body?: string }>) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>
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

const GROUP_STYLE: CSSProperties = {
  marginTop: 10,
  paddingTop: 8,
  borderTop: '1px solid var(--dsw-alias-border-l2, #eef0f4)',
}

const GROUP_HEAD_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: 6,
  fontSize: 12,
  fontWeight: 500,
  marginBottom: 6,
}

const ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '4px 0',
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

/** 把宿主 api 的快照（GET）转成共享包 controller 认的 ModelLevelsSnapshot 形状。 */
function toControllerSnapshot(snap: CollaborationModelLevelsSnapshot): ModelLevelsSnapshot {
  return {
    path: snap.path,
    catalogUnavailable: snap.catalogUnavailable,
    entries: snap.entries.map((e) => ({
      provider: e.provider,
      providerName: e.providerName,
      model: e.model,
      modelName: e.modelName,
      level: e.level,
      source: e.source,
      routable: e.routable,
    })),
    problem: snap.problem,
  }
}

/**
 * 每个 provider 一个 controller（缓存复用，避免每次渲染重建）。用 Map 按 provider id 存。
 *
 * 关键（审查 P1-9）：controller 必须真正 load 一次，否则 getRow 恒返回 medium/default、
 * 保存后的乐观/失败态也看不到（面板订阅对比恒 0 不重渲染）。这里让每个 controller 的 GET
 * **复用面板已取到的快照**（不再各发网络请求），PUT 走真实 fetchImpl（共享包 save 带 method:'PUT'）。
 * controller 缓存按 provider id；快照变化时（刷新）对受影响的 controller 重新 load，使显示与筛选一致。
 */
function useProviderControllers(
  fetchImpl: ModelLevelsPanelProps['fetchImpl'],
  providerIds: readonly string[],
  snapshot: CollaborationModelLevelsSnapshot | undefined,
): Map<string, ReturnType<typeof createModelLevelsController>> {
  const cacheRef = useRef(new Map<string, ReturnType<typeof createModelLevelsController>>())
  // R1（独立评审 d6e7001c）：seedFetch 旧实现闭包冻住**首次**快照——controller 缓存命中后不再
  // 重建，seedFetch 仍返回旧快照，refresh/save 后 load() 拉到的还是旧数据。改用 ref 每次读最新
  // 快照：cache 命中也拿到当前 snapshot，load() 据此刷新内部快照（显示与筛选一致）。
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot
  const controllers = useMemo(() => {
    const map = new Map<string, ReturnType<typeof createModelLevelsController>>()
    for (const id of providerIds) {
      let controller = cacheRef.current.get(id)
      if (controller === undefined) {
        // GET 复用面板已取的快照（不发网络）；PUT 走真实 fetchImpl。seedFetch 每次读最新快照（ref）。
        const seedFetch = (async (input: string, init?: Readonly<{ headers?: Record<string, string>; body?: string }>) => {
          if (init?.body !== undefined) return (fetchImpl ?? defaultFetch)(input, init)
          const current = snapshotRef.current
          return {
            ok: true,
            status: 200,
            json: async () => current ?? { path: undefined, catalogUnavailable: true, entries: [], problem: undefined },
          }
        }) as NonNullable<ModelLevelsPanelProps['fetchImpl']>
        controller = createModelLevelsController({ provider: id, fetch: seedFetch })
        cacheRef.current.set(id, controller)
      }
      map.set(id, controller)
    }
    return map
  }, [fetchImpl, providerIds, snapshot])
  // 面板拿到新快照时（首次 / 刷新）让各 controller 重新 load 一次：getRow 反映真实级别，
  // 保存/刷新后的显示与筛选一致。load 是异步 GET，emit 经稳定快照触发重渲染（共享包 0.2.1）。
  useEffect(() => {
    for (const controller of controllers.values()) void controller.load()
  }, [controllers])
  return controllers
}

/** 缺 fetch 实现时的默认实现：用全局 fetch；没有就抛（测试要注入）。 */
function defaultFetch(input: string, init?: Readonly<{ headers?: Record<string, string>; body?: string }>): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> {
  const globalFetch = globalThis.fetch
  if (typeof globalFetch !== 'function') throw new Error('model-levels panel: no fetch implementation; pass fetchImpl')
  return globalFetch(input, init as RequestInit) as unknown as Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>
}

/** 一个 provider 组：目录里有就带 provider 名称，没有就标「未接入可路由目录」。 */
interface ProviderGroup {
  providerId: string
  providerName: string
  routable: boolean
  entries: readonly ModelLevelEntry[]
}

/** 按 provider 分组（保持首次出现顺序），供面板逐组渲染。 */
function groupByProvider(entries: readonly ModelLevelEntry[]): ProviderGroup[] {
  const order: string[] = []
  const byProvider = new Map<string, ProviderGroup>()
  for (const entry of entries) {
    let group = byProvider.get(entry.provider)
    if (group === undefined) {
      group = {
        providerId: entry.provider,
        providerName: entry.providerName,
        routable: entry.routable,
        entries: [],
      }
      byProvider.set(entry.provider, group)
      order.push(entry.provider)
    }
    group.entries = [...group.entries, entry]
  }
  return order.map((id) => byProvider.get(id)!)
}

/** 搜索 + 级别筛选：命中 = （关键字空 或 provider/model 名或 id 命中）且（级别=all 或该行级别命中）。 */

/** 面板主体。 */
export function ModelLevelsPanel(props: ModelLevelsPanelProps): ReactNode {
  const [snapshot, setSnapshot] = useState<CollaborationModelLevelsSnapshot | undefined>(undefined)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all')

  // 拉快照（用户可见的打开动作 + 刷新）；失败可见、不冒充空。
  const reload = useCallback(async (): Promise<void> => {
    try {
      const snap = await props.api.readModelLevels()
      setSnapshot(snap)
      setLoadError(null)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    }
  }, [props.api])

  useEffect(() => { void reload() }, [reload])

  // 清单里的 provider id（去重、保序）→ 每 provider 一个 controller，共享同一份 fetch。
  const providerIds = useMemo(() => {
    if (snapshot === undefined || !Array.isArray(snapshot.entries)) return []
    const seen = new Set<string>()
    const ids: string[] = []
    for (const entry of snapshot.entries) {
      if (!seen.has(entry.provider)) {
        seen.add(entry.provider)
        ids.push(entry.provider)
      }
    }
    return ids
  }, [snapshot])
  const controllers = useProviderControllers(props.fetchImpl, providerIds, snapshot)

  // 订阅所有 controller：任一 emit（load 落定 / 保存乐观 / 失败回滚）都重渲染面板。
  // getSnapshot 必须返回**会变**的引用——旧实现返回常量 0，useSyncExternalStore 认为快照
  // 恒不变，保存后 saving/failed 永远不刷新（审查 P1-9）。用一个在 emit 时自增的版本号。
  const versionRef = useRef(0)
  const bump = useCallback(() => { versionRef.current += 1 }, [])
  useSyncExternalStore(
    (listener) => {
      const unsubs = [...controllers.values()].map((c) => c.subscribe(() => { bump(); listener() }))
      return () => { for (const u of unsubs) u() }
    },
    () => versionRef.current,
  )

  // 组合视图层要的 picker：每 provider 一份，onChange 闭包各自 provider，行 id = model id。
  const pickerByProvider = useMemo(() => {
    const map = new Map<string, ModelLevelPickerProps>()
    for (const [id, controller] of controllers) {
      map.set(id, {
        onChange: (modelId, level) => { void controller.save(modelId, level) },
      })
    }
    return map
  }, [controllers])

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)

  // R1（独立评审 d6e7001c）：筛选与显示必须同源——都从 controller.getRow 取级别（保存/刷新后
  // 的当前值），不能读裸 snapshot.entry.level（保存后显示更新、筛选不更新 → 按新级别筛选时该行
  // 消失）。controller 缺失时回落到 entry.level（首次快照未 load 完前的兜底）。
  const rowLevelOf = (entry: { provider: string; model: string; level: string }): string => {
    const controller = controllers.get(entry.provider)
    const row = controller?.getRow(entry.model)
    return row?.value ?? entry.level
  }
  const entryMatchesRow = (entry: { provider: string; providerName: string; model: string; modelName: string; level: string }, terms: readonly string[], levelFilter: LevelFilter): boolean => {
    if (levelFilter !== 'all' && rowLevelOf(entry) !== levelFilter) return false
    if (terms.length === 0) return true
    const fields = [entry.provider, entry.providerName, entry.model, entry.modelName].map((f) => f.toLowerCase())
    return terms.every((term) => fields.some((field) => field.includes(term)))
  }

  const groups = useMemo(() => {
    if (snapshot === undefined || !Array.isArray(snapshot.entries)) return []
    return groupByProvider(snapshot.entries)
      .map((group) => ({
        ...group,
        entries: group.entries.filter((entry) => entryMatchesRow(entry, terms, levelFilter)),
      }))
      .filter((group) => group.entries.length > 0)
  }, [snapshot, terms, levelFilter, controllers])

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
          placeholder="搜索 provider / model（名称或 ID）"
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

      {snapshot !== undefined && loadError === null && groups.length === 0
        ? <div data-router-model-levels-empty style={{ ...MUTED_STYLE, marginTop: 8 }}>没有匹配的模型</div>
        : null}

      {groups.map((group) => {
        const picker = pickerByProvider.get(group.providerId)
        return (
          <div key={group.providerId} data-router-model-levels-group data-router-model-levels-provider={group.providerId} style={GROUP_STYLE}>
            <div style={GROUP_HEAD_STYLE}>
              <span>{group.providerName}</span>
              <span style={MUTED_STYLE}>（{group.providerId}）</span>
              {!group.routable ? <span style={MUTED_STYLE}>· 未接入可路由目录</span> : null}
            </div>
            {group.entries.map((entry) => {
              const controller = controllers.get(group.providerId)
              const row = controller?.getRow(entry.model)
              const level = row?.value ?? entry.level
              const source = row?.source ?? entry.source
              const state = row?.state
              const reason = row?.reason
              return (
                <div
                  key={`${group.providerId}\0${entry.model}`}
                  data-router-model-levels-row
                  data-router-model-levels-model={entry.model}
                  data-router-model-levels-level={level}
                  data-router-model-levels-source={source}
                  style={ROW_STYLE}
                >
                  <span style={ROW_LABEL_STYLE}>
                    <span style={{ fontWeight: 500 }}>{entry.modelName}</span>
                    <span style={MUTED_STYLE}>（{entry.model}）</span>
                  </span>
                  {picker !== undefined ? (
                    <>
                      <select
                        data-router-model-levels-select
                        aria-label={`能力级别（${entry.modelName}）`}
                        aria-invalid={state === 'failed'}
                        value={level}
                        disabled={state === 'saving'}
                        title={reason}
                        style={SELECT_STYLE}
                        onChange={(event) => { void controller!.save(entry.model, event.target.value as 'high' | 'medium' | 'low') }}
                      >
                        <option value="high">高</option>
                        <option value="medium">中</option>
                        <option value="low">低</option>
                      </select>
                      {state === 'failed' ? <span data-router-model-levels-save-failed role="alert" style={{ ...MUTED_STYLE, color: '#b91c1c' }}>保存失败，已回滚</span> : null}
                    </>
                  ) : (
                    <span style={MUTED_STYLE}>{source === 'explicit' ? '高' : '中'}</span>
                  )}
                </div>
              )
            })}
          </div>
        )
      })}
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
