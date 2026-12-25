/**
 * 左侧会话树形列表数据源条目测试（设计文档 §4.5 / §5.2 / §5.3 / §8）。
 *
 * 覆盖：
 *  - 注册：槽位已声明时经 slots.inject 注册条目（name=threadharbor.sessionTree.sources，id=dsh-router）；
 *    槽位未声明时不注册、不取数、不报错（静默等待）；
 *  - 门控：先按会话清单快照（byId 里 origin === 'subagent'）判断有无子会话，有才拉取；
 *    无子会话不拉不轮询，清单出现子会话去抖 250ms 拉一次；0 行停轮询；子会话消失 publish([]) 并停表；
 *  - 主路径：挂载立即拉一次并 publish(rows)；卸载 publish(null)、停表、丢弃迟到响应；
 *  - 缺 parentSessionId 的行用会话清单 byId[childId].parentId 补；已有不覆盖；补不到保持缺省；
 *  - 页面不可见暂停、恢复可见立即拉一次；会话清单变化去抖 250ms 立即拉一次；
 *  - 失败保留旧数据、每次失败序列只 warn 一次、重试间隔指数退避到 30 秒上限；
 *  - 单在途请求（期间再次触发记待刷新，结束后补拉）；304 notModified 不重复 publish；
 *  - 组件挂载（jsdom）不渲染可见内容，挂载驱动取数、卸载撤回。
 */

// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'

import {
  SESSION_TREE_DEBOUNCE_MS,
  SESSION_TREE_MAX_BACKOFF_MS,
  SESSION_TREE_POLL_MS,
  SESSION_TREE_SOURCES_SLOT,
  SESSION_TREE_SOURCE_ID,
  createRouterSessionTreeSourceComponent,
  registerSessionTreeSource,
  startSessionTreeSource,
  type SessionsListFace,
  type SessionTreeSourceFace,
  type SessionTreeSourceProps,
} from '../../src/client/sidebar-tree-source.ts'
import type { DispatchedSessionsResult, DispatchedSessionsApi, RouterChildRow } from '../../src/client/collaboration-api.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface ScheduledTimer {
  id: number
  fn: () => void
  ms: number
  cleared: boolean
}

/** 假定时器：可手动触发下一个未取消的定时器，并记录延时。 */
function fakeTimers(): {
  setTimeout: (fn: () => void, ms: number) => number
  clearTimeout: (id: unknown) => void
  pending(): ScheduledTimer[]
  fireNext(): ScheduledTimer | undefined
  fireByMs(ms: number): ScheduledTimer | undefined
  delays(): number[]
} {
  let seq = 0
  const timers: ScheduledTimer[] = []
  return {
    setTimeout(fn, ms) {
      seq += 1
      timers.push({ id: seq, fn, ms, cleared: false })
      return seq
    },
    clearTimeout(id) {
      const found = timers.find((t) => t.id === id)
      if (found !== undefined) found.cleared = true
    },
    pending: () => timers.filter((t) => !t.cleared),
    fireNext() {
      const next = timers.find((t) => !t.cleared)
      if (next === undefined) return undefined
      next.cleared = true
      next.fn()
      return next
    },
    fireByMs(ms: number) {
      const next = timers.find((t) => !t.cleared && t.ms === ms)
      if (next === undefined) return undefined
      next.cleared = true
      next.fn()
      return next
    },
    delays: () => timers.map((t) => t.ms),
  }
}

/** 假文档：可切换 visibilityState 并手动触发 visibilitychange。 */
function fakeDocument(): {
  doc: { visibilityState: string; addEventListener(type: string, l: () => void): void; removeEventListener(type: string, l: () => void): void }
  setVisible(visible: boolean): void
  listenerCount(): number
} {
  const listeners = new Set<() => void>()
  const doc = {
    visibilityState: 'visible',
    addEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange') listeners.add(listener)
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange') listeners.delete(listener)
    },
  }
  return {
    doc,
    setVisible(visible: boolean) {
      doc.visibilityState = visible ? 'visible' : 'hidden'
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

function row(childSessionId: string, overrides: Partial<RouterChildRow> = {}): RouterChildRow {
  return {
    childSessionId,
    roleName: '执行者',
    workLabel: '待处理',
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  }
}

/** 静默的会话清单快照（含一个 subagent 会话，满足门控）。 */
function subagentSessionsList(): SessionsListFace {
  let listener: (() => void) | undefined
  return {
    subscribe: (fn: () => void) => {
      listener = fn
      return () => { if (listener === fn) listener = undefined }
    },
    getSnapshot: () => ({ byId: { 'sub-flag': { origin: 'subagent' } } }),
  }
}

/** 可变会话清单：可替换 byId 并可手动通知订阅者（测清单变化门控）。 */
function mutableSessionsList(initialById: Record<string, unknown>): {
  list: SessionsListFace
  replace(byId: Record<string, unknown>): void
  notify(): void
  listenerCount(): number
} {
  let byId = initialById
  const listeners = new Set<() => void>()
  return {
    list: {
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
      getSnapshot: () => ({ byId }),
    },
    replace(next: Record<string, unknown>) { byId = next },
    notify() { for (const listener of [...listeners]) listener() },
    listenerCount: () => listeners.size,
  }
}

const SUBAGENT_ROW = { origin: 'subagent' } as const
const NORMAL_ROW = { origin: 'user' } as const

/** 可编排的假 API：按序返回结果（Promise 可手动 settle 以测并发）。 */
function scriptedApi(script: Array<DispatchedSessionsResult | Error | Promise<DispatchedSessionsResult>>): {
  api: DispatchedSessionsApi
  calls: Array<string | undefined>
} {
  const calls: Array<string | undefined> = []
  let index = 0
  const api: DispatchedSessionsApi = {
    async listDispatchedSessions(ifNoneMatch?: string): Promise<DispatchedSessionsResult> {
      calls.push(ifNoneMatch)
      const next = script[Math.min(index, script.length - 1)] ?? new Error('script exhausted')
      index += 1
      if (next instanceof Error) throw next
      return await next
    },
  }
  return { api, calls }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function mount(face: SessionTreeSourceFace): {
  publish: ReturnType<typeof vi.fn>
  handle: ReturnType<typeof startSessionTreeSource>
  stop: () => void
} {
  const publish = vi.fn()
  const props: SessionTreeSourceProps = { sourceId: SESSION_TREE_SOURCE_ID, publish }
  const handle = startSessionTreeSource({ face, props })
  return { publish, handle, stop: () => handle.stop() }
}

describe('sidebar-tree-source — 主路径：挂载拉取并 publish，卸载撤回', () => {
  it('挂载立即拉一次并 publish(rows)；成功后按 4 秒排下一次轮询', async () => {
    const timers = fakeTimers()
    const { doc } = fakeDocument()
    const rows = [row('child-1', { parentSessionId: 'parent-1' })]
    const { api, calls } = scriptedApi([{ notModified: false, rows, generatedAt: 10, etag: '"e1"' }])
    const { publish, stop } = mount({ api, sessionsList: subagentSessionsList(), document: doc, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
    await flush()
    expect(calls).toHaveLength(1)
    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenLastCalledWith(rows)
    expect(timers.pending().map((t) => t.ms)).toEqual([SESSION_TREE_POLL_MS])
    stop()
  })

  it('卸载：publish(null)、取消定时器、移除可见性监听、丢弃迟到响应', async () => {
    const timers = fakeTimers()
    const docHandle = fakeDocument()
    let resolveFetch!: (value: DispatchedSessionsResult) => void
    const pending = new Promise<DispatchedSessionsResult>((resolve) => { resolveFetch = resolve })
    const { api } = scriptedApi([pending])
    const { publish, stop } = mount({ api, sessionsList: subagentSessionsList(), document: docHandle.doc, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
    expect(docHandle.listenerCount()).toBe(1)
    stop()
    expect(publish).toHaveBeenLastCalledWith(null)
    expect(timers.pending()).toHaveLength(0)
    expect(docHandle.listenerCount()).toBe(0)
    // 迟到的响应到达：不再 publish 新数据。
    resolveFetch({ notModified: false, rows: [row('child-late')], generatedAt: 1, etag: '"late"' })
    await flush()
    expect(publish).toHaveBeenCalledTimes(1) // 只有 stop 的 publish(null)
    expect(publish).toHaveBeenLastCalledWith(null)
  })

  it('rows 未变化时不重复 publish；304 notModified 带上次 ETag 且不 publish', async () => {
    const timers = fakeTimers()
    const { doc } = fakeDocument()
    const rows = [row('child-1')]
    const { api, calls } = scriptedApi([
      { notModified: false, rows, generatedAt: 1, etag: '"e1"' },
      { notModified: false, rows, generatedAt: 2, etag: '"e1"' },
      { notModified: true, rows: [], generatedAt: 0, etag: '"e1"' },
    ])
    const { publish, stop } = mount({ api, sessionsList: subagentSessionsList(), document: doc, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
    await flush()
    expect(publish).toHaveBeenCalledTimes(1)
    // 第一次轮询：内容一样 → 不再 publish；带上次 ETag。
    timers.fireNext()
    await flush()
    expect(calls).toEqual([undefined, '"e1"'])
    expect(publish).toHaveBeenCalledTimes(1)
    // 第二次轮询：304 → 不 publish。
    timers.fireNext()
    await flush()
    expect(publish).toHaveBeenCalledTimes(1)
    stop()
  })
})

describe('sidebar-tree-source — 父会话 id 补齐', () => {
  it('缺 parentSessionId 的行用会话清单 byId[childId].parentId 补；已有不覆盖；补不到保持缺省', async () => {
    const timers = fakeTimers()
    const { doc } = fakeDocument()
    const rows = [
      row('child-missing', { parentSessionId: undefined }),
      row('child-present', { parentSessionId: 'parent-from-record' }),
      row('child-unknown'),
    ]
    const { api } = scriptedApi([{ notModified: false, rows, generatedAt: 1, etag: '"e"' }])
    const sessionsList = {
      subscribe: () => () => {},
      getSnapshot: () => ({
        byId: {
          'sub-flag': { origin: 'subagent' },
          'child-missing': { parentId: 'parent-from-list' },
          'child-present': { parentId: 'parent-should-not-overwrite' },
        },
      }),
    }
    const { publish, stop } = mount({ api, sessionsList, document: doc, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
    await flush()
    const published = publish.mock.calls[0]![0] as RouterChildRow[]
    expect(published.find((r) => r.childSessionId === 'child-missing')!.parentSessionId).toBe('parent-from-list')
    expect(published.find((r) => r.childSessionId === 'child-present')!.parentSessionId).toBe('parent-from-record')
    expect('parentSessionId' in published.find((r) => r.childSessionId === 'child-unknown')!).toBe(false)
    stop()
  })
})

describe('sidebar-tree-source — 页面可见性与会话清单变化触发', () => {
  it('页面不可见时暂停轮询；恢复可见立即拉一次', async () => {
    const timers = fakeTimers()
    const docHandle = fakeDocument()
    const { api, calls } = scriptedApi([{ notModified: false, rows: [row('child-1')], generatedAt: 1, etag: '"e"' }])
    const { stop } = mount({ api, sessionsList: subagentSessionsList(), document: docHandle.doc, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
    await flush()
    expect(calls).toHaveLength(1)
    // 隐藏：清掉已排的定时器，不再排。
    docHandle.setVisible(false)
    expect(timers.pending()).toHaveLength(0)
    // 恢复可见：立即拉一次并重新排 4 秒轮询。
    docHandle.setVisible(true)
    await flush()
    expect(calls).toHaveLength(2)
    expect(timers.pending().map((t) => t.ms)).toEqual([SESSION_TREE_POLL_MS])
    stop()
  })

  it('会话清单变化去抖 250ms 立即拉一次；多次变化只拉一次', async () => {
    const timers = fakeTimers()
    const { doc } = fakeDocument()
    let listListener: (() => void) | undefined
    const sessionsList = {
      subscribe: (listener: () => void) => {
        listListener = listener
        return () => { listListener = undefined }
      },
      getSnapshot: () => ({ byId: { 'sub-flag': { origin: 'subagent' } } }),
    }
    const { api, calls } = scriptedApi([{ notModified: false, rows: [row('child-1')], generatedAt: 1, etag: '"e"' }])
    const { stop } = mount({ api, sessionsList, document: doc, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
    await flush()
    expect(calls).toHaveLength(1)
    // 连续三次变化 → 只排一个 250ms 去抖定时器（4 秒轮询定时器仍在）。
    listListener?.()
    listListener?.()
    listListener?.()
    expect(timers.pending().map((t) => t.ms)).toEqual([SESSION_TREE_POLL_MS, SESSION_TREE_DEBOUNCE_MS])
    timers.fireByMs(SESSION_TREE_DEBOUNCE_MS)
    await flush()
    expect(calls).toHaveLength(2)
    stop()
    expect(listListener).toBeUndefined()
  })

  it('页面不可见时清单变化不触发拉取', async () => {
    const timers = fakeTimers()
    const docHandle = fakeDocument()
    let listListener: (() => void) | undefined
    const sessionsList = {
      subscribe: (listener: () => void) => { listListener = listener; return () => {} },
      getSnapshot: () => ({ byId: { 'sub-flag': { origin: 'subagent' } } }),
    }
    const { api, calls } = scriptedApi([{ notModified: false, rows: [], generatedAt: 1, etag: '"e"' }])
    const { stop } = mount({ api, sessionsList, document: docHandle.doc, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
    await flush()
    docHandle.setVisible(false)
    listListener?.()
    expect(timers.pending()).toHaveLength(0)
    await flush()
    expect(calls).toHaveLength(1)
    stop()
  })
})

describe('sidebar-tree-source — 失败保留旧数据、退避与单在途请求', () => {
  it('失败保留上一次好数据、每次失败序列只 warn 一次、退避 4s→8s→16s→30s→30s；成功后回到 4s', async () => {
    const timers = fakeTimers()
    const { doc } = fakeDocument()
    const goodRows = [row('child-good')]
    const reports: string[] = []
    const { api } = scriptedApi([
      { notModified: false, rows: goodRows, generatedAt: 1, etag: '"e"' },
      new Error('boom-1'),
      new Error('boom-2'),
      new Error('boom-3'),
      new Error('boom-4'),
      { notModified: false, rows: goodRows, generatedAt: 2, etag: '"e"' },
    ])
    const { publish, stop } = mount({
      api,
      sessionsList: subagentSessionsList(),
      document: doc,
      report: (message) => reports.push(message),
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    })
    await flush()
    expect(publish).toHaveBeenCalledTimes(1)
    // 先到点的是正常轮询（4 秒）→ 第一次失败，下一次重试 4 秒。
    const delays: number[] = []
    for (let i = 0; i < 5; i += 1) {
      const next = timers.fireNext()!
      delays.push(next.ms)
      await flush()
    }
    // 轮询 4s → 失败 1 重试 4s → 8s → 16s → 30s（封顶）；最后一次是成功恢复。
    expect(delays).toEqual([4000, 4000, 8000, 16000, SESSION_TREE_MAX_BACKOFF_MS])
    // 只 warn 一次（首次失败）；数据未被清空/撤回。
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('boom-1')
    expect(publish).toHaveBeenCalledTimes(1)
    // 恢复成功：下一次轮询回到 4 秒。
    expect(timers.pending().map((t) => t.ms)).toEqual([SESSION_TREE_POLL_MS])
    stop()
  })

  it('同一时刻只有一个在途请求：期间再次触发记待刷新，结束后补拉一次', async () => {
    const timers = fakeTimers()
    const { doc } = fakeDocument()
    let resolveFirst!: (value: DispatchedSessionsResult) => void
    const first = new Promise<DispatchedSessionsResult>((resolve) => { resolveFirst = resolve })
    let calls = 0
    const api: DispatchedSessionsApi = {
      async listDispatchedSessions() {
        calls += 1
        if (calls === 1) return await first
        return { notModified: false, rows: [row('child-2')], generatedAt: 2, etag: '"e2"' }
      },
    }
    let listListener: (() => void) | undefined
    const sessionsList = {
      subscribe: (listener: () => void) => { listListener = listener; return () => {} },
      getSnapshot: () => ({ byId: { 'sub-flag': { origin: 'subagent' } } }),
    }
    const { publish, stop } = mount({ api, sessionsList, document: doc, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
    expect(calls).toBe(1)
    // 在途期间会话清单变化 → 去抖触发，但此时仍在途 → 只记待刷新，不并发。
    listListener?.()
    timers.fireNext() // 去抖定时器
    await flush()
    expect(calls).toBe(1)
    // 第一个请求返回后，自动补拉一次。
    resolveFirst({ notModified: false, rows: [row('child-1')], generatedAt: 1, etag: '"e1"' })
    await flush()
    await flush()
    expect(calls).toBe(2)
    expect(publish).toHaveBeenLastCalledWith([row('child-2')])
    stop()
  })
})

describe('sidebar-tree-source — 会话清单门控：有 subagent 子会话才拉取与轮询', () => {
  it('无 subagent 会话：挂载不发请求、不排定时器、不 publish；清单出现 subagent 后去抖 250ms 拉一次并开始轮询', async () => {
    const timers = fakeTimers()
    const { doc } = fakeDocument()
    const list = mutableSessionsList({ 'normal-1': NORMAL_ROW })
    const rows = [row('child-1', { parentSessionId: 'parent-1' })]
    const { api, calls } = scriptedApi([{ notModified: false, rows, generatedAt: 1, etag: '"e"' }])
    const { publish, stop } = mount({
      api,
      sessionsList: list.list,
      document: doc,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    })
    await flush()
    expect(calls).toHaveLength(0)
    expect(publish).not.toHaveBeenCalled()
    expect(timers.pending()).toHaveLength(0)
    // 清单出现 subagent：多次通知只排一个 250ms 去抖。
    list.replace({ 'normal-1': NORMAL_ROW, 'sub-1': SUBAGENT_ROW })
    list.notify()
    list.notify()
    expect(timers.pending().map((t) => t.ms)).toEqual([SESSION_TREE_DEBOUNCE_MS])
    timers.fireByMs(SESSION_TREE_DEBOUNCE_MS)
    await flush()
    expect(calls).toHaveLength(1)
    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenLastCalledWith(rows)
    expect(timers.pending().map((t) => t.ms)).toEqual([SESSION_TREE_POLL_MS])
    stop()
  })

  it('非 subagent 来源（side / 无 origin / 普通会话）不触发拉取', async () => {
    const timers = fakeTimers()
    const { doc } = fakeDocument()
    const list = mutableSessionsList({
      'normal-1': NORMAL_ROW,
      'side-1': { origin: 'side' },
      'plain-1': {},
    })
    const { api, calls } = scriptedApi([{ notModified: false, rows: [row('child-1')], generatedAt: 1, etag: '"e"' }])
    const { publish, stop } = mount({
      api,
      sessionsList: list.list,
      document: doc,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    })
    await flush()
    expect(calls).toHaveLength(0)
    expect(publish).not.toHaveBeenCalled()
    expect(timers.pending()).toHaveLength(0)
    stop()
  })

  it('有 subagent 但路由返回 0 行：拉一次后不再轮询；清单再变化才再次拉取', async () => {
    const timers = fakeTimers()
    const { doc } = fakeDocument()
    const list = mutableSessionsList({ 'sub-1': SUBAGENT_ROW })
    const rows = [row('child-1')]
    const { api, calls } = scriptedApi([
      { notModified: false, rows: [], generatedAt: 1, etag: '"empty"' },
      { notModified: false, rows, generatedAt: 2, etag: '"filled"' },
    ])
    const { publish, stop } = mount({
      api,
      sessionsList: list.list,
      document: doc,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    })
    await flush()
    expect(calls).toHaveLength(1)
    expect(publish).toHaveBeenLastCalledWith([])
    expect(timers.pending()).toHaveLength(0)
    // 清单变化（仍存在 subagent，比如新派出一个）→ 去抖后再次拉取。
    list.notify()
    expect(timers.pending().map((t) => t.ms)).toEqual([SESSION_TREE_DEBOUNCE_MS])
    timers.fireByMs(SESSION_TREE_DEBOUNCE_MS)
    await flush()
    expect(calls).toHaveLength(2)
    expect(publish).toHaveBeenLastCalledWith(rows)
    expect(timers.pending().map((t) => t.ms)).toEqual([SESSION_TREE_POLL_MS])
    stop()
  })

  it('行非空时每 4 秒轮询照旧；拉到 0 行后停止轮询', async () => {
    const timers = fakeTimers()
    const { doc } = fakeDocument()
    const rows = [row('child-1')]
    const { api, calls } = scriptedApi([
      { notModified: false, rows, generatedAt: 1, etag: '"e1"' },
      { notModified: false, rows: [], generatedAt: 2, etag: '"e2"' },
    ])
    const { publish, stop } = mount({
      api,
      sessionsList: subagentSessionsList(),
      document: doc,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    })
    await flush()
    expect(calls).toHaveLength(1)
    expect(timers.pending().map((t) => t.ms)).toEqual([SESSION_TREE_POLL_MS])
    timers.fireByMs(SESSION_TREE_POLL_MS)
    await flush()
    expect(calls).toHaveLength(2)
    expect(publish).toHaveBeenLastCalledWith([])
    expect(timers.pending()).toHaveLength(0)
    stop()
  })

  it('清单里 subagent 会话消失：publish([]) 并停轮询；再次出现后去抖重拉并重新发布', async () => {
    const timers = fakeTimers()
    const { doc } = fakeDocument()
    const list = mutableSessionsList({ 'sub-1': SUBAGENT_ROW })
    const rows = [row('child-1')]
    const { api, calls } = scriptedApi([
      { notModified: false, rows, generatedAt: 1, etag: '"e1"' },
      { notModified: false, rows: [row('child-2')], generatedAt: 2, etag: '"e2"' },
    ])
    const { publish, stop } = mount({
      api,
      sessionsList: list.list,
      document: doc,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    })
    await flush()
    expect(publish).toHaveBeenLastCalledWith(rows)
    expect(timers.pending().map((t) => t.ms)).toEqual([SESSION_TREE_POLL_MS])
    // 子会话都没了：撤回、停表。
    list.replace({ 'normal-1': NORMAL_ROW })
    list.notify()
    expect(publish).toHaveBeenLastCalledWith([])
    expect(timers.pending()).toHaveLength(0)
    expect(calls).toHaveLength(1)
    // 重新出现 subagent：去抖后带完整请求（无 ETag）重拉，恢复发布与轮询。
    list.replace({ 'sub-2': SUBAGENT_ROW })
    list.notify()
    expect(timers.pending().map((t) => t.ms)).toEqual([SESSION_TREE_DEBOUNCE_MS])
    timers.fireByMs(SESSION_TREE_DEBOUNCE_MS)
    await flush()
    expect(calls).toEqual([undefined, undefined])
    expect(publish).toHaveBeenLastCalledWith([row('child-2')])
    expect(timers.pending().map((t) => t.ms)).toEqual([SESSION_TREE_POLL_MS])
    stop()
  })
})

describe('sidebar-tree-source — 注册：槽位声明时注册、未声明时静默等待', () => {
  it('槽位已声明 → slots.inject 回调立即执行并 register 条目（name / id）', () => {
    const registered: Array<{ options: unknown; component: unknown }> = []
    let injectKey: string | undefined
    const disposer = () => {}
    const slots = {
      inject(key: string, prepare: () => unknown) {
        injectKey = key
        return prepare()
      },
      register(options: { name: string; id?: string }, component: unknown) {
        registered.push({ options, component })
        return disposer
      },
    }
    const face: SessionTreeSourceFace = { api: scriptedApi([]).api }
    registerSessionTreeSource(slots, face)
    expect(injectKey).toBe(SESSION_TREE_SOURCES_SLOT)
    expect(registered).toHaveLength(1)
    expect(registered[0]!.options).toEqual({ name: SESSION_TREE_SOURCES_SLOT, id: SESSION_TREE_SOURCE_ID })
    expect(typeof registered[0]!.component).toBe('function')
  })

  it('槽位未声明 → 只登记等待，不 register、不取数、不报错', () => {
    let prepareCalls = 0
    const registerCalls: unknown[] = []
    const slots = {
      inject(_key: string, _prepare: () => unknown) {
        // 槽位核心在孔未声明时静默等待：不调用 prepare。
        return () => {}
      },
      register(options: { name: string; id?: string }, component: unknown) {
        registerCalls.push({ options, component })
        return () => {}
      },
    }
    expect(() => registerSessionTreeSource(slots, { api: scriptedApi([]).api })).not.toThrow()
    expect(prepareCalls).toBe(0)
    expect(registerCalls).toHaveLength(0)
  })

  it('slots 缺 inject/register 时不抛（守卫跳过）', () => {
    expect(() => registerSessionTreeSource({} as never, { api: scriptedApi([]).api })).not.toThrow()
  })

  it('inject/register 依赖 this（读 this.ctx）时仍按方法调用，不摘方法丢失 this', () => {
    const ctx = { name: 'slots-ctx' }
    const seenThis: unknown[] = []
    const registered: Array<{ name: string; id?: string }> = []
    const slots = {
      ctx,
      inject(this: { ctx: unknown }, key: string, prepare: () => unknown) {
        if (this.ctx !== ctx) throw new TypeError("Cannot read properties of undefined (reading 'ctx')")
        seenThis.push(this)
        return prepare()
      },
      register(this: { ctx: unknown }, options: { name: string; id?: string }, _component: unknown) {
        if (this.ctx !== ctx) throw new TypeError("Cannot read properties of undefined (reading 'ctx')")
        seenThis.push(this)
        registered.push(options)
        return () => {}
      },
    }
    expect(() => registerSessionTreeSource(slots, { api: scriptedApi([]).api })).not.toThrow()
    expect(seenThis).toEqual([slots, slots])
    expect(registered).toEqual([{ name: SESSION_TREE_SOURCES_SLOT, id: SESSION_TREE_SOURCE_ID }])
  })
})

describe('sidebar-tree-source — 组件（jsdom）：不渲染可见内容，挂载取数、卸载撤回', () => {
  it('挂载后 publish(rows)，卸载后 publish(null)；渲染输出为 null', async () => {
    const publish = vi.fn()
    const rows = [row('child-1', { parentSessionId: 'parent-1' })]
    const api = scriptedApi([{ notModified: false, rows, generatedAt: 1, etag: '"e"' }]).api
    const Component = createRouterSessionTreeSourceComponent({ api, sessionsList: subagentSessionsList() })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(Component, { sourceId: SESSION_TREE_SOURCE_ID, publish }))
    })
    await act(async () => { await flush() })
    expect(publish).toHaveBeenCalled()
    expect(publish.mock.calls.at(-1)![0]).toEqual(rows)
    expect(container.innerHTML).toBe('')
    await act(async () => { root.unmount() })
    expect(publish).toHaveBeenLastCalledWith(null)
    container.remove()
  })
})
