/**
 * 轻量工作记录存储 RecordStore（计划 Task 1）。
 *
 * 模型主导的资料读写：一项记录对应一个独立 JSON 文件，文件是唯一事实源。
 * 进程内写队列串行化写入、临时文件 rename 原子替换；rename/写失败不改动原文件。
 * 不引入事件日志、序号、token、数据库或自动动作。仅依赖 node 与 ./types.ts。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile, lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'

import {
  CollaborationError,
  type CollaborationFs,
  type RecordDraft,
  type RecordKind,
  type RecordPatch,
  type RecordQuery,
  type RecordStore,
  type RecordStoreDeps,
  type SavedRecord,
  type WorkRecord,
} from './types.ts'
import { PathGuard } from './path-guard.ts'

const RECORD_KINDS = new Set<string>(['task', 'assignment', 'report', 'summary'])
const WORK_LABELS = new Set<string>(['待处理', '进行中', '受阻', '已报告'])
const RECORD_EXT = '.json'
const NAMESPACE = 'collaboration'

/** UUID v4 形态（含版本位 4、变体位 8/9/a/b）——taskId/recordId 必须匹配，拒绝任意路径。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** 进程内临时文件序号：与 pid 一起保证同目录临时名唯一，并发写不互踩。 */
let tmpSeq = 0

/** 生产用 node:fs/promises 适配器。 */
function nodeFs(): CollaborationFs {
  return {
    mkdirp: async (dir) => {
      await mkdir(dir, { recursive: true })
    },
    readFile: (p) => readFile(p, 'utf8'),
    readdir: (p) => readdir(p, { withFileTypes: false }),
    writeFile: (p, content) => writeFile(p, content, 'utf8'),
    rename: (from, to) => rename(from, to),
    remove: (p) => rm(p, { force: true }),
    lstat: (p) => lstat(p),
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT'
}

function isUuid(value: string): boolean {
  return UUID_RE.test(value)
}

/** 非空字符串判定（可选字段与必需字段共用同一规则，不 as 虚假类型掩盖检查）。 */
function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0
}

/** 非空字符串校验（title/name 等非空必需字段）。 */
function requireNonEmptyString(value: unknown, what: string): string {
  if (!isNonEmptyString(value)) {
    throw new CollaborationError('INVALID_INPUT', `${what} 必须是非空字符串`)
  }
  return value as string
}

/** UUID 校验（taskId/recordId/parentRecordId/roleId）。 */
function requireUuid(value: unknown, what: string): string {
  if (typeof value !== 'string' || !isUuid(value)) {
    throw new CollaborationError('INVALID_INPUT', `${what} 必须是 UUID`)
  }
  return value
}

/** sessions 形状：省略合法；存在须为数组，每项含非空 sessionId/label；可选 parentSessionId 出现时须非空字符串。 */
function areSessionLinksValid(links: unknown): boolean {
  if (links === undefined) return true
  if (!Array.isArray(links)) return false
  for (const link of links) {
    if (typeof link !== 'object' || link === null) return false
    const l = link as Record<string, unknown>
    if (!isNonEmptyString(l.sessionId) || !isNonEmptyString(l.label)) return false
    // parentSessionId 是只增不改的可选字段：旧记录缺省照常通过；出现时必须是字符串（空串按缺省处理更宽松，但形状校验拒绝坏类型）。
    if (l.parentSessionId !== undefined && !isNonEmptyString(l.parentSessionId)) return false
  }
  return true
}

/** 会话关联深拷贝：保留可选 parentSessionId（旧记录没有它时不凭空补字段）。 */
function copySessionLink(s: NonNullable<RecordDraft['sessions']>[number]): NonNullable<RecordDraft['sessions']>[number] {
  return {
    sessionId: s.sessionId,
    label: s.label,
    ...(s.parentSessionId === undefined ? {} : { parentSessionId: s.parentSessionId }),
  }
}

/** artifacts 形状：省略合法；存在须为数组，每项含非空 location/label。 */
function areArtifactRefsValid(refs: unknown): boolean {
  if (refs === undefined) return true
  if (!Array.isArray(refs)) return false
  for (const ref of refs) {
    if (typeof ref !== 'object' || ref === null) return false
    const r = ref as Record<string, unknown>
    if (!isNonEmptyString(r.location) || !isNonEmptyString(r.label)) return false
  }
  return true
}

function validateSessionLinks(links: RecordDraft['sessions']): void {
  if (!areSessionLinksValid(links)) {
    throw new CollaborationError('INVALID_INPUT', 'sessions 必须是数组且每项含非空 sessionId 与 label')
  }
}

function validateArtifactRefs(refs: RecordDraft['artifacts']): void {
  if (!areArtifactRefsValid(refs)) {
    throw new CollaborationError('INVALID_INPUT', 'artifacts 必须是数组且每项含非空 location 与 label')
  }
}

/** 校验新建记录入参（种类、字段类型、枚举、父记录编号）。 */
function validateDraft(input: RecordDraft): void {
  if (!RECORD_KINDS.has(input.kind)) {
    throw new CollaborationError('INVALID_INPUT', `未知记录种类: ${String(input.kind)}`)
  }
  requireNonEmptyString(input.title, 'title')
  if (typeof input.body !== 'string') {
    throw new CollaborationError('INVALID_INPUT', 'body 必须是字符串')
  }
  if (input.workLabel !== undefined && !WORK_LABELS.has(input.workLabel)) {
    throw new CollaborationError('INVALID_INPUT', `未知工作标签: ${input.workLabel}`)
  }
  validateSessionLinks(input.sessions)
  validateArtifactRefs(input.artifacts)
  if (input.parentRecordId !== undefined) requireUuid(input.parentRecordId, 'parentRecordId')
}

/** 校验更新补丁（只允许 title/body/workLabel/sessions/artifacts，且各自合法）。 */
function validatePatch(patch: RecordPatch): void {
  if (patch === null || typeof patch !== 'object') {
    throw new CollaborationError('INVALID_INPUT', 'patch 必须是对象')
  }
  if (patch.title !== undefined) requireNonEmptyString(patch.title, 'title')
  if (patch.body !== undefined && typeof patch.body !== 'string') {
    throw new CollaborationError('INVALID_INPUT', 'body 必须是字符串')
  }
  if (patch.workLabel !== undefined && !WORK_LABELS.has(patch.workLabel)) {
    throw new CollaborationError('INVALID_INPUT', `未知工作标签: ${patch.workLabel}`)
  }
  if (patch.sessions !== undefined) validateSessionLinks(patch.sessions)
  if (patch.artifacts !== undefined) validateArtifactRefs(patch.artifacts)
}

/** 落库记录的形状校验：JSON 合法但结构不符也算损坏。复用与入参同一套字段规则。 */
function isWorkRecordShape(value: unknown): value is WorkRecord {
  if (typeof value !== 'object' || value === null) return false
  const r = value as Record<string, unknown>
  return (
    typeof r.id === 'string' &&
    typeof r.taskId === 'string' &&
    typeof r.rootSessionId === 'string' &&
    isNonEmptyString(r.title) &&
    typeof r.body === 'string' &&
    typeof r.createdAt === 'number' &&
    typeof r.updatedAt === 'number' &&
    RECORD_KINDS.has(r.kind as RecordKind) &&
    (r.workLabel === undefined || WORK_LABELS.has(r.workLabel as string)) &&
    areSessionLinksValid(r.sessions) &&
    areArtifactRefsValid(r.artifacts) &&
    (r.parentRecordId === undefined || (typeof r.parentRecordId === 'string' && isUuid(r.parentRecordId)))
  )
}

export function parseRecord(text: string, path: string): WorkRecord {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new CollaborationError('CORRUPT_RECORD', `记录 JSON 损坏: ${path}`, { cause: error })
  }
  if (!isWorkRecordShape(raw)) {
    throw new CollaborationError('CORRUPT_RECORD', `记录结构不符: ${path}`)
  }
  return raw
}

/**
 * 核验磁盘记录与实际路径身份一致：编号对文件名、归属对所在目录、会话对路径；
 * 任务记录编号必须等于任务号。不符视为坏盘数据（CORRUPT_RECORD），不可用盘 id 选写路径。
 */
function assertRecordIdentity(
  record: WorkRecord,
  rootSessionId: string,
  taskId: string,
  recordId: string,
  path: string,
): void {
  if (record.id !== recordId) {
    throw new CollaborationError('CORRUPT_RECORD', `记录编号与路径不符: ${path}`)
  }
  if (record.taskId !== taskId) {
    throw new CollaborationError('CORRUPT_RECORD', `记录归属与路径不符: ${path}`)
  }
  if (record.rootSessionId !== rootSessionId) {
    throw new CollaborationError('CORRUPT_RECORD', `记录会话与路径不符: ${path}`)
  }
  if (record.kind === 'task' && record.id !== record.taskId) {
    throw new CollaborationError('CORRUPT_RECORD', `任务记录编号不等于任务号: ${path}`)
  }
}

/** 原子写：同目录临时文件 → rename 覆盖；目录准备也纳入 IO_ERROR 包装。 */
async function atomicWrite(fs: CollaborationFs, target: string, content: string): Promise<void> {
  const tmp = `${target}.tmp-${process.pid}-${++tmpSeq}`
  try {
    await fs.mkdirp(dirname(target))
    await fs.writeFile(tmp, content)
    await fs.rename(tmp, target)
  } catch (error) {
    await fs.remove(tmp).catch(() => {})
    throw new CollaborationError('IO_ERROR', `写入失败: ${target}`, { cause: error })
  }
}

/** 创建 RecordStore。dataDir 为插件数据根，内部拼一次 collaboration 命名空间。 */
export function createRecordStore(dataDir: string, deps: RecordStoreDeps = {}): RecordStore {
  const base = join(dataDir, NAMESPACE)
  const now = deps.now ?? (() => Date.now())
  const uuid = deps.uuid ?? randomUUID
  const fs = deps.fs ?? nodeFs()
  const guard = new PathGuard(fs, base)

  const tasksDir = (rootSessionId: string): string =>
    join(base, 'roots', createHash('sha256').update(rootSessionId).digest('hex'), 'tasks')
  const recordPath = (rootSessionId: string, taskId: string, recordId: string): string =>
    join(tasksDir(rootSessionId), taskId, `${recordId}${RECORD_EXT}`)

  /** 进程内写队列：完整写操作（读/检查/写）从调用入口排队，按提交顺序而非 IO 完成时刻排序。 */
  let writeChain: Promise<unknown> = Promise.resolve()
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(task, task)
    writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  const readRecordFile = async (path: string): Promise<WorkRecord> => {
    await guard.assertDirChain(path)
    await guard.assertRegularFile(path, '记录')
    let text: string
    try {
      text = await fs.readFile(path)
    } catch (error) {
      if (isEnoent(error)) throw new CollaborationError('NOT_FOUND', `记录不存在: ${path}`)
      throw new CollaborationError('IO_ERROR', `记录读取失败: ${path}`, { cause: error })
    }
    return parseRecord(text, path)
  }

  /** 校验某任务记录存在且确为任务（非任务记录须引用已存在任务）。走同一读取器并核路径身份。 */
  const requireTask = async (rootSessionId: string, taskId: string): Promise<void> => {
    const path = recordPath(rootSessionId, taskId, taskId)
    const record = await readRecordFile(path)
    assertRecordIdentity(record, rootSessionId, taskId, taskId, path)
    if (record.kind !== 'task') {
      throw new CollaborationError('CORRUPT_RECORD', `任务记录种类不符: ${path}`)
    }
  }

  /** 校验父记录存在且同任务（parentRecordId 只核同任务记录存在，不校验权限/任务图）。 */
  const requireParent = async (rootSessionId: string, taskId: string, parentRecordId: string): Promise<void> => {
    const path = recordPath(rootSessionId, taskId, parentRecordId)
    const record = await readRecordFile(path)
    assertRecordIdentity(record, rootSessionId, taskId, parentRecordId, path)
  }

  return {
    async create(rootSessionId: string, input: RecordDraft): Promise<SavedRecord> {
      requireNonEmptyString(rootSessionId, 'rootSessionId')
      validateDraft(input)
      // 同步快照实际使用字段（含 sessions/artifacts 元素深拷贝）：调用方在 await 后
      // 复用/修改入参对象不能改变已提交内容。validateDraft 已先跑，快照只搬运已校验值。
      const kind = input.kind
      const title = input.title
      const body = input.body
      const workLabel = input.workLabel
      const sessions =
        input.sessions === undefined ? undefined : input.sessions.map(copySessionLink)
      const artifacts =
        input.artifacts === undefined
          ? undefined
          : input.artifacts.map((a) => ({ location: a.location, label: a.label }))
      const parentRecordId = input.parentRecordId
      const recordId = uuid()
      const nowMs = now()
      let taskId: string
      if (kind === 'task') {
        taskId = recordId
      } else {
        if (input.taskId === undefined) {
          throw new CollaborationError('INVALID_INPUT', '非任务记录必须提供 taskId')
        }
        requireUuid(input.taskId, 'taskId')
        taskId = input.taskId
      }
      const path = recordPath(rootSessionId, taskId, recordId)
      return enqueue(async () => {
        // 读/检查/写全部从调用入口排队，按提交顺序执行。
        if (kind !== 'task') await requireTask(rootSessionId, taskId)
        // parentRecordId 的语义按种类分：任务的父只能是另一个任务（跨任务层级，
        // 如派发时自动建的子任务挂在主任务下）→ 核父任务存在；非任务记录的父是
        // 同任务内的记录（如报告挂在分工下）→ 核同任务记录存在。
        if (parentRecordId !== undefined) {
          if (kind === 'task') await requireTask(rootSessionId, parentRecordId)
          else await requireParent(rootSessionId, taskId, parentRecordId)
        }
        const record: WorkRecord = {
          kind,
          taskId,
          rootSessionId,
          id: recordId,
          title,
          body,
          createdAt: nowMs,
          updatedAt: nowMs,
          ...(workLabel === undefined ? {} : { workLabel }),
          ...(sessions === undefined ? {} : { sessions }),
          ...(artifacts === undefined ? {} : { artifacts }),
          ...(parentRecordId === undefined ? {} : { parentRecordId }),
        }
        await guard.assertDirChain(path)
        await atomicWrite(fs, path, JSON.stringify(record, null, 2))
        return { record, path }
      })
    },

    async read(rootSessionId: string, taskId: string, recordId: string): Promise<SavedRecord> {
      requireNonEmptyString(rootSessionId, 'rootSessionId')
      requireUuid(taskId, 'taskId')
      requireUuid(recordId, 'recordId')
      const path = recordPath(rootSessionId, taskId, recordId)
      const record = await readRecordFile(path)
      assertRecordIdentity(record, rootSessionId, taskId, recordId, path)
      return { record, path }
    },

    async list(rootSessionId: string, query?: RecordQuery): Promise<WorkRecord[]> {
      requireNonEmptyString(rootSessionId, 'rootSessionId')
      if (query?.taskId !== undefined) requireUuid(query.taskId, 'taskId')
      if (query?.kind !== undefined && !RECORD_KINDS.has(query.kind)) {
        throw new CollaborationError('INVALID_INPUT', `未知记录种类: ${query.kind}`)
      }
      const dir = tasksDir(rootSessionId)
      let taskNames: string[]
      try {
        await guard.assertDirectory(dir) // readdir 前校验目录自身链，符号链接目录不当空目录
        taskNames = await fs.readdir(dir)
      } catch (error) {
        if (isEnoent(error)) return []
        if (error instanceof CollaborationError) throw error
        throw new CollaborationError('IO_ERROR', `列举任务失败: ${rootSessionId}`, { cause: error })
      }
      const records: WorkRecord[] = []
      for (const taskName of taskNames) {
        if (!isUuid(taskName)) continue
        if (query?.taskId !== undefined && taskName !== query.taskId) continue
        let fileNames: string[]
        try {
          await guard.assertDirectory(join(dir, taskName))
          fileNames = await fs.readdir(join(dir, taskName))
        } catch (error) {
          if (isEnoent(error)) continue
          if (error instanceof CollaborationError) throw error
          throw new CollaborationError('IO_ERROR', `列举记录失败: ${taskName}`, { cause: error })
        }
        for (const fileName of fileNames) {
          if (!fileName.endsWith(RECORD_EXT)) continue
          const recordId = fileName.slice(0, -RECORD_EXT.length)
          if (!isUuid(recordId)) continue
          const filePath = join(dir, taskName, fileName)
          const record = await readRecordFile(filePath)
          assertRecordIdentity(record, rootSessionId, taskName, recordId, filePath)
          if (query?.kind !== undefined && record.kind !== query.kind) continue
          records.push(record)
        }
      }
      records.sort(
        (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
      return records
    },

    async update(
      rootSessionId: string,
      taskId: string,
      recordId: string,
      patch: RecordPatch,
    ): Promise<SavedRecord> {
      requireNonEmptyString(rootSessionId, 'rootSessionId')
      requireUuid(taskId, 'taskId')
      requireUuid(recordId, 'recordId')
      validatePatch(patch)
      // 同步快照实际使用字段（含 sessions/artifacts 元素深拷贝），再入队；
      // 队列内在快照上读改写，不能 await 后读调用方原对象。
      const snapshot: RecordPatch = {
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.body !== undefined ? { body: patch.body } : {}),
        ...(patch.workLabel !== undefined ? { workLabel: patch.workLabel } : {}),
        ...(patch.sessions !== undefined
          ? { sessions: patch.sessions.map(copySessionLink) }
          : {}),
        ...(patch.artifacts !== undefined
          ? { artifacts: patch.artifacts.map((a) => ({ location: a.location, label: a.label })) }
          : {}),
      }
      const path = recordPath(rootSessionId, taskId, recordId)
      return enqueue(async () => {
        const current = await readRecordFile(path)
        assertRecordIdentity(current, rootSessionId, taskId, recordId, path)
        const applied: Record<string, unknown> = {}
        for (const key of ['title', 'body', 'workLabel', 'sessions', 'artifacts'] as const) {
          if (snapshot[key] !== undefined) applied[key] = snapshot[key]
        }
        // 种类、归属与创建时间不可更新：显式保持原值。
        const record: WorkRecord = {
          ...current,
          ...applied,
          id: current.id,
          taskId: current.taskId,
          rootSessionId: current.rootSessionId,
          createdAt: current.createdAt,
          updatedAt: now(),
        }
        await guard.assertDirChain(path)
        await atomicWrite(fs, path, JSON.stringify(record, null, 2))
        return { record, path }
      })
    },

    async removeTask(rootSessionId: string, taskId: string): Promise<boolean> {
      requireNonEmptyString(rootSessionId, 'rootSessionId')
      requireUuid(taskId, 'taskId')
      const dir = join(tasksDir(rootSessionId), taskId)
      const path = recordPath(rootSessionId, taskId, taskId)
      return enqueue(async () => {
        let record: WorkRecord
        try {
          record = await readRecordFile(path)
        } catch (error) {
          if (error instanceof CollaborationError && error.code === 'NOT_FOUND') return false
          throw error
        }
        assertRecordIdentity(record, rootSessionId, taskId, taskId, path)
        if (record.kind !== 'task') {
          throw new CollaborationError('CORRUPT_RECORD', `任务记录种类不符: ${path}`)
        }
        // 任务下已有别的记录就不清理：只删「刚自动新建、还没有任何子记录」的任务，绝不连带删除。
        await guard.assertDirectory(dir)
        const others = (await fs.readdir(dir)).filter((name) => name !== `${taskId}${RECORD_EXT}`)
        if (others.length > 0) {
          throw new CollaborationError('INVALID_INPUT', `任务下已有记录，不能清理: ${path}`)
        }
        try {
          await fs.remove(path)
        } catch (error) {
          throw new CollaborationError('IO_ERROR', `删除失败: ${path}`, { cause: error })
        }
        return true
      })
    },
  }
}
