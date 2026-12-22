/**
 * 派发子会话汇总来源（左侧会话树形列表的数据源，设计文档 §5.1）。
 *
 * 职责：扫描 `<dataDir>/collaboration/roots/<sha256(root)>/tasks/<taskId>/<recordId>.json`，
 * 把全部根会话下的 `kind === 'assignment'` 记录里的 `sessions[]` 项摊平成「Router 派出的子会话」
 * 清单，供 `GET /router/collaboration/dispatched-sessions` 一次返回。
 *
 * 契约（与 threadharbor 的树形浏览器对齐，字段名逐字一致）：
 *   - 路由：GET /router/collaboration/dispatched-sessions（只读，沿用 routes.ts 的鉴权与同源约定）
 *   - 应答：{ rows, generatedAt }，带 ETag；请求带 If-None-Match 命中时 304（无体）
 *   - 每行：
 *       childSessionId  子会话 id（分工记录 sessions[].sessionId）
 *       parentSessionId 父会话 id（可选；派发时写入 sessions[].parentSessionId，旧记录缺省）
 *       roleName        角色名（sessions[].label；缺失时回退 title 里「：」前的部分）
 *       workLabel       工作状态（记录 workLabel，原样透传，未知值不拦；缺失为 ''）
 *       createdAt / updatedAt  记录时间戳（毫秒）
 *       rootSessionId / taskId 只用于排查（不属于树形浏览器的 RouterChildRow 契约）
 *
 * 缓存与并发保护：
 *   - 每个文件按「路径 + mtimeMs + size」缓存解析结果，每次扫描先 stat，只重读变化的文件；
 *   - 整次扫描 2 秒内复用同一份快照（不重复读盘）；
 *   - 同一时刻只有一个在途扫描，并发调用共享同一个 Promise；
 *   - 读盘逐目录/逐文件容错：符号链接目录或文件（沿用 records.ts 的 path-guard 口径）跳过，
 *     损坏 JSON / 结构不符 / 非 assignment 记录跳过，不让单个坏文件拖垮整次汇总。
 *
 * 只读：不写任何文件、不建目录。
 */

import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { parseRecord } from './records.ts'
import type { WorkRecord } from './types.ts'

/** 契约里的一行（树形浏览器 RouterChildRow + 两个排查字段）。 */
export interface DispatchedSessionRow {
  childSessionId: string
  parentSessionId?: string
  /** 所属根会话 id（只用于排查；树形浏览器不依赖）。 */
  rootSessionId: string
  /** 所属任务 id（只用于排查；树形浏览器不依赖）。 */
  taskId: string
  roleName: string
  workLabel: string
  createdAt: number
  updatedAt: number
}

/** 汇总快照：rows 稳定排序；etag 是 rows 的稳定哈希（带双引号的 HTTP ETag 形状）。 */
export interface DispatchedSessionsSnapshot {
  rows: DispatchedSessionRow[]
  generatedAt: number
  etag: string
}

/** 汇总来源面（路由与测试注入）。 */
export interface DispatchedSessionsSource {
  list(): Promise<DispatchedSessionsSnapshot>
}

/** 文件 stat 的最小形状（测试可注入假文件系统）。 */
export interface DispatchedSessionsStat {
  isSymbolicLink(): boolean
  isDirectory(): boolean
  isFile(): boolean
  mtimeMs: number
  size: number
}

/** 扫描需要的文件系统最小面（生产用 node:fs/promises）。 */
export interface DispatchedSessionsFs {
  readdir(path: string): Promise<string[]>
  lstat(path: string): Promise<DispatchedSessionsStat>
  readFile(path: string): Promise<string>
}

export interface DispatchedSessionsDeps {
  /** 插件数据根（不是 collaboration 子目录）；内部拼 collaboration/roots。 */
  dataDir: string
  fs?: DispatchedSessionsFs
  /** 当前时间（毫秒），供单测固定缓存窗口。 */
  now?: () => number
}

/** 整次扫描的复用窗口（毫秒）：2 秒内重复请求不再扫盘。 */
export const SCAN_REUSE_MS = 2000

/** 汇总快照里 rows 的稳定哈希 → HTTP ETag（带双引号）。 */
export function etagOfRows(rows: readonly DispatchedSessionRow[]): string {
  const digest = createHash('sha256').update(JSON.stringify(rows)).digest('hex')
  return `"${digest}"`
}

/** 空清单快照（来源缺席时的兜底；etag 与空 rows 一致）。 */
export function emptyDispatchedSessionsSnapshot(generatedAt = 0): DispatchedSessionsSnapshot {
  const rows: DispatchedSessionRow[] = []
  return { rows, generatedAt, etag: etagOfRows(rows) }
}

function nodeFs(): DispatchedSessionsFs {
  return {
    readdir: (path) => readdir(path),
    lstat: async (path) => {
      const stat = await lstat(path)
      return {
        isSymbolicLink: () => stat.isSymbolicLink(),
        isDirectory: () => stat.isDirectory(),
        isFile: () => stat.isFile(),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      }
    },
    readFile: (path) => readFile(path, 'utf8'),
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 角色名：sessions[].label；缺失时回退 title 里「：」（或半角冒号）前的部分。 */
function roleNameOf(label: unknown, title: string): string {
  if (typeof label === 'string' && label.trim() !== '') return label
  const trimmed = title.trim()
  const sep = trimmed.search(/[：:]/)
  const head = sep >= 0 ? trimmed.slice(0, sep).trim() : trimmed
  return head !== '' ? head : trimmed
}

/** 把一条 assignment 记录摊平成行（每条 sessions[] 项一行）。 */
function rowsOfRecord(record: WorkRecord): DispatchedSessionRow[] {
  if (record.kind !== 'assignment') return []
  const sessions = record.sessions ?? []
  const rows: DispatchedSessionRow[] = []
  for (const link of sessions) {
    if (!isRecord(link)) continue
    const childSessionId = typeof link.sessionId === 'string' ? link.sessionId : ''
    if (childSessionId === '') continue
    const parentSessionId = typeof link.parentSessionId === 'string' && link.parentSessionId !== ''
      ? link.parentSessionId
      : undefined
    rows.push({
      childSessionId,
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
      rootSessionId: record.rootSessionId,
      taskId: record.taskId,
      roleName: roleNameOf(link.label, record.title),
      workLabel: typeof record.workLabel === 'string' ? record.workLabel : '',
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    })
  }
  return rows
}

/** 同一子会话出现多次（续派、多次分工）时取 updatedAt 最大者；并列时取 createdAt 大者、再按路径序。 */
function preferRow(current: DispatchedSessionRow | undefined, next: DispatchedSessionRow): DispatchedSessionRow {
  if (current === undefined) return next
  if (next.updatedAt !== current.updatedAt) return next.updatedAt > current.updatedAt ? next : current
  if (next.createdAt !== current.createdAt) return next.createdAt > current.createdAt ? next : current
  return current
}

/** 稳定排序：createdAt 升序，再按 childSessionId。 */
function sortRows(rows: DispatchedSessionRow[]): DispatchedSessionRow[] {
  return rows.sort((a, b) => (
    a.createdAt - b.createdAt
    || (a.childSessionId < b.childSessionId ? -1 : a.childSessionId > b.childSessionId ? 1 : 0)
  ))
}

interface CachedFile {
  mtimeMs: number
  size: number
  record: WorkRecord | null
}

interface CachedScan {
  at: number
  snapshot: DispatchedSessionsSnapshot
}

/** 创建汇总来源（缓存 + 并发保护；无 IO 直到首次 list()）。 */
export function createDispatchedSessionsSource(deps: DispatchedSessionsDeps): DispatchedSessionsSource {
  const fs = deps.fs ?? nodeFs()
  const now = deps.now ?? (() => Date.now())
  const base = join(deps.dataDir, 'collaboration')
  const rootsDir = join(base, 'roots')

  /** 文件缓存：路径 → { mtimeMs, size, record }（record 为 null = 坏文件/非 assignment，跳过）。 */
  let fileCache = new Map<string, CachedFile>()
  let lastScan: CachedScan | undefined
  let inFlight: Promise<DispatchedSessionsSnapshot> | undefined

  /** 目录链上的组件不得是符号链接（沿用 PathGuard 口径）；返回 false 表示跳过该项。 */
  const dirSafe = async (path: string): Promise<boolean> => {
    try {
      const stat = await fs.lstat(path)
      return !stat.isSymbolicLink() && stat.isDirectory()
    } catch (error) {
      if (isEnoent(error)) return false
      return false
    }
  }

  const readFileCached = async (path: string): Promise<WorkRecord | null> => {
    let stat: DispatchedSessionsStat
    try {
      stat = await fs.lstat(path)
    } catch {
      return null
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    const cached = fileCache.get(path)
    if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.record
    }
    let record: WorkRecord | null = null
    try {
      const text = await fs.readFile(path)
      record = parseRecord(text, path)
    } catch {
      // 坏 JSON / 结构不符 / 读失败：跳过该文件，不拖垮整次汇总。
      record = null
    }
    fileCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, record })
    return record
  }

  const scan = async (at: number): Promise<DispatchedSessionsSnapshot> => {
    const nextCache = new Map<string, CachedFile>()
    const byChild = new Map<string, DispatchedSessionRow>()

    let rootNames: string[] = []
    try {
      if (!(await dirSafe(base)) || !(await dirSafe(rootsDir))) {
        // 还没有任何根会话目录：空清单（不建目录）。
        fileCache = nextCache
        const rows: DispatchedSessionRow[] = []
        return { rows, generatedAt: at, etag: etagOfRows(rows) }
      }
      rootNames = await fs.readdir(rootsDir)
    } catch {
      rootNames = []
    }
    rootNames.sort()

    for (const rootName of rootNames) {
      // 目录结构：roots/<sha256(root)>/tasks/<taskId>/<recordId>.json
      const rootDir = join(rootsDir, rootName)
      const tasksDir = join(rootDir, 'tasks')
      if (!(await dirSafe(rootDir)) || !(await dirSafe(tasksDir))) continue
      let taskNames: string[] = []
      try {
        taskNames = await fs.readdir(tasksDir)
      } catch {
        continue
      }
      taskNames.sort()
      for (const taskName of taskNames) {
        const taskDir = join(tasksDir, taskName)
        if (!(await dirSafe(taskDir))) continue
        let fileNames: string[] = []
        try {
          fileNames = await fs.readdir(taskDir)
        } catch {
          continue
        }
        fileNames.sort()
        for (const fileName of fileNames) {
          if (!fileName.endsWith('.json')) continue
          const filePath = join(taskDir, fileName)
          const record = await readFileCached(filePath)
          // 缓存里已有的条目沿用（命中即同一对象），新读的已在 readFileCached 里写入 fileCache。
          const fresh = fileCache.get(filePath)
          if (fresh !== undefined) nextCache.set(filePath, fresh)
          if (record === null || record.kind !== 'assignment') continue
          for (const row of rowsOfRecord(record)) {
            byChild.set(row.childSessionId, preferRow(byChild.get(row.childSessionId), row))
          }
        }
      }
    }

    fileCache = nextCache
    const rows = sortRows([...byChild.values()])
    return { rows, generatedAt: at, etag: etagOfRows(rows) }
  }

  const list = (): Promise<DispatchedSessionsSnapshot> => {
    const at = now()
    if (lastScan !== undefined && at - lastScan.at < SCAN_REUSE_MS) {
      return Promise.resolve(lastScan.snapshot)
    }
    if (inFlight !== undefined) return inFlight
    const run = scan(at)
      .then((snapshot) => {
        lastScan = { at, snapshot }
        return snapshot
      })
      .finally(() => {
        inFlight = undefined
      })
    inFlight = run
    return run
  }

  return { list }
}
