/**
 * 左侧会话树形列表的数据源条目（设计文档 §4.5 / §5.2 / §5.3）。
 *
 * 槽位契约（与 threadharbor 的树形浏览器对齐，只依赖字符串常量与 props 形状，不 import threadharbor 包）：
 *   - 孔名：'threadharbor.sessionTree.sources'（list / root；由树形浏览器声明）
 *   - 条目：id = 'dsh-router'，不渲染可见内容（组件返回 null）
 *   - props（树形浏览器经 renderSlot 传入）：
 *       sourceId: string
 *       publish(rows: readonly RouterChildRow[] | null): void   // null = 撤回本来源的数据
 *   - RouterChildRow（§4.5）：
 *       childSessionId, parentSessionId?, roleName, workLabel, createdAt, updatedAt
 *
 * 取数：同源 GET /router/collaboration/dispatched-sessions（覆盖全部根会话的汇总，不按会话行逐个请求）。
 *   - 先按官方会话清单快照（ctx.sessions.list）判断有没有 subagent 子会话（origin === 'subagent'）：
 *     没有就不拉、不轮询，只订阅清单等变化；有子会话才拉取，行非空时每 4 秒轮询；
 *     拉到 0 行时停轮询，回到等清单变化的待命状态；
 *   - 清单里 subagent 会话出现时去抖 250ms 拉一次；清单里 subagent 会话都没了时 publish([]) 并停表；
 *   - 页面不可见时暂停，恢复可见立即拉一次（有待拉取的子会话时）；
 *   - 清单变化时去抖 250ms 立即拉一次（派发后不用等轮询）；
 *   - 同一时刻只有一个在途请求（期间再次触发记一次待刷新，结束后补拉）；
 *   - 失败保留上一次的好数据、每次失败序列只 warn 一次，重试间隔指数退避到最长 30 秒；
 *   - 卸载时停表、退订、撤回数据（publish(null)），丢弃迟到响应。
 *   - 推送前补父会话：行里缺 parentSessionId 时（旧记录），用会话清单 `byId[childId].parentId` 补；
 *     补不到就不补，由树形浏览器回退到目录推导。
 *
 * 缺席：槽位没被声明（threadharbor 未装 / 旧版 / fork 关闭）时 `slots.inject` 静默等待，
 * 不注册、不取数、不报错。
 */

import { useEffect, useRef } from 'react'

import type { DispatchedSessionsApi, RouterChildRow } from './collaboration-api.ts'

/** 数据源槽位孔名（与 threadharbor 的树形浏览器声明逐字一致）。 */
export const SESSION_TREE_SOURCES_SLOT = 'threadharbor.sessionTree.sources'
/** 本插件在数据源槽位里的条目 id。 */
export const SESSION_TREE_SOURCE_ID = 'dsh-router'

/** 轮询间隔（毫秒）。 */
export const SESSION_TREE_POLL_MS = 4000
/** 会话清单变化后的去抖（毫秒）。 */
export const SESSION_TREE_DEBOUNCE_MS = 250
/** 失败重试退避上限（毫秒）。 */
export const SESSION_TREE_MAX_BACKOFF_MS = 30000

/** 树形浏览器传给条目的 props（§4.5）。 */
export interface SessionTreeSourceProps {
  readonly sourceId: string
  readonly publish: (rows: readonly RouterChildRow[] | null) => void
}

/** 会话清单快照的最小面（`ctx.sessions.list`，SnapshotStore：subscribe + getSnapshot）。 */
export interface SessionsListFace {
  subscribe?(listener: () => void): unknown
  getSnapshot?(): unknown
}

/** 文档可见性最小面（测试可注入）。 */
export interface VisibilityDocument {
  readonly visibilityState?: string
  addEventListener?(type: string, listener: () => void): void
  removeEventListener?(type: string, listener: () => void): void
}

/** 数据源条目需要的业务面（apply 组装后经闭包交给组件）。 */
export interface SessionTreeSourceFace {
  api: DispatchedSessionsApi
  sessionsList?: SessionsListFace
  report?: (message: string) => void
  document?: VisibilityDocument
  setTimeout?: (handler: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
}

/** 数据源控制器句柄。 */
export interface SessionTreeSourceHandle {
  stop(): void
}

/** 注册到 slots 的最小面（与 collaboration-view / model-levels-panel 同款）。 */
export interface SessionTreeSlotsHost {
  inject(key: string, prepare: () => unknown): unknown
  register(options: { name: string; id?: string; order?: number }, component: unknown): unknown
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 从会话清单快照里取 byId 表（守卫：任何一环缺失/抛错都返回空表）。 */
function readSessionsById(list: SessionsListFace | undefined): Record<string, unknown> {
  if (list === undefined || typeof list.getSnapshot !== 'function') return {}
  try {
    const snapshot = list.getSnapshot()
    if (snapshot === null || typeof snapshot !== 'object') return {}
    const byId = (snapshot as { byId?: unknown }).byId
    if (byId === null || typeof byId !== 'object') return {}
    return byId as Record<string, unknown>
  } catch {
    return {}
  }
}

/** 会话清单快照里是否有 subagent 来源的会话（Router 派出的子会话就是这种来源）。 */
function hasSubagentSession(list: SessionsListFace | undefined): boolean {
  const byId = readSessionsById(list)
  for (const summary of Object.values(byId)) {
    if (summary !== null && typeof summary === 'object' && (summary as { origin?: unknown }).origin === 'subagent') {
      return true
    }
  }
  return false
}

/** 用会话清单补父会话 id：只给缺 parentSessionId 的行补；补不到保持缺省。 */
function fillParentSessionIds(
  rows: readonly RouterChildRow[],
  list: SessionsListFace | undefined,
): RouterChildRow[] {
  let byId: Record<string, unknown> | undefined
  return rows.map((row) => {
    if (row.parentSessionId !== undefined && row.parentSessionId !== '') return row
    byId ??= readSessionsById(list)
    const summary = byId[row.childSessionId]
    const parentId = summary !== null && typeof summary === 'object'
      ? (summary as { parentId?: unknown }).parentId
      : undefined
    if (typeof parentId !== 'string' || parentId === '') return row
    return { ...row, parentSessionId: parentId }
  })
}

/** 契约字段的稳定序列化（用于判断 rows 是否变化，避免无谓地重复 publish）。 */
function rowsSignature(rows: readonly RouterChildRow[]): string {
  return JSON.stringify(rows.map((row) => [
    row.childSessionId,
    row.parentSessionId ?? null,
    row.roleName,
    row.workLabel,
    row.createdAt,
    row.updatedAt,
  ]))
}

/**
 * 启动数据源控制器（不依赖 React；组件挂载时调用、卸载时 stop）。
 * 主路径：挂载立即拉取并 publish(rows) → 轮询/会话变化触发 → 卸载 publish(null)。
 */
export function startSessionTreeSource(input: {
  face: SessionTreeSourceFace
  props: SessionTreeSourceProps
}): SessionTreeSourceHandle {
  const { face, props } = input
  const report = face.report ?? (() => {})
  const scheduleTimeout = face.setTimeout ?? ((handler, ms) => globalThis.setTimeout(handler, ms))
  const cancelTimeout = face.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>))
  const doc = face.document ?? (typeof document === 'undefined' ? undefined : document)

  let stopped = false
  let inFlight = false
  let pendingRefresh = false
  let failureStreak = 0
  let lastEtag: string | undefined
  let lastPublishedSignature: string | undefined
  let pollTimer: unknown
  let debounceTimer: unknown
  /** 当前会话清单里是否有 subagent 来源的子会话（没有就不拉取、不轮询）。 */
  let subagentPresent = hasSubagentSession(face.sessionsList)
  /** 最近一次成功拉取/已发布的行是否非空（304 时沿用上一次判断）。 */
  let rowsNonEmpty = false

  const isHidden = (): boolean => doc?.visibilityState === 'hidden'

  const clearPollTimer = (): void => {
    if (pollTimer !== undefined) {
      cancelTimeout(pollTimer)
      pollTimer = undefined
    }
  }
  const clearDebounceTimer = (): void => {
    if (debounceTimer !== undefined) {
      cancelTimeout(debounceTimer)
      debounceTimer = undefined
    }
  }

  const publish = (rows: readonly RouterChildRow[] | null): void => {
    try {
      props.publish(rows)
    } catch (error) {
      report(`session tree source publish failed: ${errorMessage(error)}`)
    }
  }

  /** 只在内容变化时 publish，返回是否真的推了。 */
  const publishIfChanged = (rows: readonly RouterChildRow[]): void => {
    const signature = rowsSignature(rows)
    if (signature === lastPublishedSignature) return
    lastPublishedSignature = signature
    publish(rows)
  }

  /** 子会话从清单里消失：撤回已发布的行、清掉 ETag，回到等清单变化的待命状态。 */
  const retractPublishedRows = (): void => {
    clearPollTimer()
    clearDebounceTimer()
    lastEtag = undefined
    rowsNonEmpty = false
    if (lastPublishedSignature !== undefined && lastPublishedSignature !== rowsSignature([])) {
      lastPublishedSignature = rowsSignature([])
      publish([])
    }
  }

  const schedulePoll = (delayMs: number): void => {
    clearPollTimer()
    if (stopped) return
    pollTimer = scheduleTimeout(() => {
      pollTimer = undefined
      if (stopped) return
      // 页面不可见时暂停：不拉取、不再排下一次；恢复可见时由 visibilitychange 立即拉一次。
      if (isHidden()) return
      void fetchNow()
    }, delayMs)
  }

  const failureDelay = (): number => {
    const exponent = Math.max(0, failureStreak - 1)
    return Math.min(SESSION_TREE_POLL_MS * 2 ** exponent, SESSION_TREE_MAX_BACKOFF_MS)
  }

  const fetchNow = async (): Promise<void> => {
    if (stopped) return
    if (!subagentPresent) return
    if (inFlight) {
      pendingRefresh = true
      return
    }
    inFlight = true
    try {
      const result = await face.api.listDispatchedSessions(lastEtag)
      if (stopped) return
      if (!subagentPresent) return
      failureStreak = 0
      if (result.etag !== undefined && result.etag !== '') lastEtag = result.etag
      if (!result.notModified) {
        const rows = fillParentSessionIds(result.rows, face.sessionsList)
        rowsNonEmpty = rows.length > 0
        publishIfChanged(rows)
      }
      // 行非空才轮询（接住 workLabel 这类只改记录、不改会话清单的变化）；0 行回到等清单变化。
      if (rowsNonEmpty) schedulePoll(SESSION_TREE_POLL_MS)
      else clearPollTimer()
    } catch (error) {
      if (stopped) return
      failureStreak += 1
      // 保留上一次的好数据（不 publish、不清空）；每次失败序列只 warn 一次。
      if (failureStreak === 1) {
        report(`session tree source fetch failed: ${errorMessage(error)}`)
      }
      schedulePoll(failureDelay())
    } finally {
      inFlight = false
      if (!stopped && pendingRefresh) {
        pendingRefresh = false
        void fetchNow()
      }
    }
  }

  const onListChange = (): void => {
    if (stopped) return
    const present = hasSubagentSession(face.sessionsList)
    if (!present) {
      // 子会话都没了（或本来就没有）：撤回已发布的行、停表，回到等清单变化。
      subagentPresent = false
      retractPublishedRows()
      return
    }
    subagentPresent = true
    if (isHidden()) return
    clearDebounceTimer()
    debounceTimer = scheduleTimeout(() => {
      debounceTimer = undefined
      if (stopped) return
      if (!subagentPresent) return
      void fetchNow()
    }, SESSION_TREE_DEBOUNCE_MS)
  }

  const onVisibilityChange = (): void => {
    if (stopped) return
    if (isHidden()) {
      // 暂停轮询（清掉已排的定时器；在途请求回来后不会再排新的）。
      clearPollTimer()
      return
    }
    // 恢复可见：重新看一眼清单有没有子会话；有才立即拉一次（随后按正常节奏轮询）。
    const present = hasSubagentSession(face.sessionsList)
    if (!present) {
      subagentPresent = false
      retractPublishedRows()
      return
    }
    subagentPresent = true
    clearPollTimer()
    void fetchNow()
  }

  // 会话清单快照变化 → 去抖后立即拉一次。
  let unsubscribeList: (() => void) | undefined
  try {
    const subscribe = face.sessionsList?.subscribe
    if (typeof subscribe === 'function') {
      const maybe = subscribe.call(face.sessionsList, onListChange)
      if (typeof maybe === 'function') unsubscribeList = maybe as () => void
    }
  } catch (error) {
    report(`session tree source list subscribe failed: ${errorMessage(error)}`)
  }

  // 页面可见性变化 → 暂停 / 恢复。
  try {
    doc?.addEventListener?.('visibilitychange', onVisibilityChange)
  } catch {
    // 文档不可用：按始终可见处理。
  }

  // 挂载：清单里已有 subagent 子会话才拉一次（页面不可见也拉一次，保证首次有数据）；
  // 没有子会话时不拉、不轮询，只等清单变化。
  if (subagentPresent) void fetchNow()

  return {
    stop(): void {
      if (stopped) return
      stopped = true
      clearPollTimer()
      clearDebounceTimer()
      try {
        unsubscribeList?.()
      } catch {
        // 退订失败不挡卸载。
      }
      try {
        doc?.removeEventListener?.('visibilitychange', onVisibilityChange)
      } catch {
        // 移除失败不挡卸载。
      }
      lastPublishedSignature = undefined
      publish(null)
    },
  }
}

/** 构造数据源条目组件（组件不渲染可见内容，只用 effect 驱动控制器）。 */
export function createRouterSessionTreeSourceComponent(face: SessionTreeSourceFace): (props: SessionTreeSourceProps) => null {
  return function RouterSessionTreeSource(props: SessionTreeSourceProps): null {
    const publishRef = useRef(props.publish)
    publishRef.current = props.publish
    const sourceId = props.sourceId
    useEffect(() => {
      const handle = startSessionTreeSource({
        face,
        props: {
          sourceId,
          publish: (rows) => publishRef.current(rows),
        },
      })
      return () => handle.stop()
    }, [face, sourceId])
    return null
  }
}

/**
 * 往数据源孔注册条目：槽位未声明时 `slots.inject` 静默等待（不注册、不取数、不报错）；
 * 槽位声明后注册；插件卸载 / 槽位撤销时随 inject 的 effect 一并清理。
 */
export function registerSessionTreeSource(slots: SessionTreeSlotsHost, face: SessionTreeSourceFace): void {
  const inject = slots?.inject
  const register = slots?.register
  if (typeof inject !== 'function' || typeof register !== 'function') return
  const component = createRouterSessionTreeSourceComponent(face)
  slots.inject(SESSION_TREE_SOURCES_SLOT, () => slots.register({ name: SESSION_TREE_SOURCES_SLOT, id: SESSION_TREE_SOURCE_ID }, component))
}
