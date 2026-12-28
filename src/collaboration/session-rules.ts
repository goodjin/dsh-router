/**
 * 会话级固定规则快照（方案 B，2026-12-22 起）。
 *
 * 每个会话一份固定不变的规则正文（+ 已采纳的安全收紧文本），写入
 * `<dataDir>/collaboration/sessions/<sha256(sessionId)>.rules.json`（version 1）：
 * 系统提示词的唯一 complete 段 `router-rules` 只返回这里的最终文本，组装期不再读手册 /
 * 角色 / 任务 / 绑定，也不再每步重渲染。
 *
 * 关键口径（设计 v2）：
 * - **写**：原子写（同目录临时文件带随机后缀再 rename，写前过 PathGuard 校验目录链）。
 *   懒生成「目标已存在就改为改读、不覆盖」；显式刷新 / 创建时冻结允许覆盖。
 * - **读**：解析失败、version !== 1、正文为空、contentHash 对不上 → 都当成没有文件；
 *   进程内已有用过的文本就继续用，没有才懒生成一次；再失败返回固定常量。
 * - **同步**：`text()` 是同步回调，角色目录用启动时同步读的缓存（roleCatalog），不 await。
 * - **两把锁**：懒生成同一 sessionId 只开一份写（后来的组装直接返回已决定的内存文本）；
 *   刷新是单独的串行队列，先等该会话的懒生成写结束，再覆盖文件并读回校验，绝不因「有人
 *   正在写」就跳过或报成功。
 * - **安全层**：读 `collaboration/security.json`（revokedToolNames / notices），按规范化
 *   内容的 sha256 判断变化（不看 mtime）；已采纳集合的真超集才更新该会话 `.safety.json`
 *   与最终文本（只增不减，改写旧通知正文不算收紧）；空安全文本不产出额外系统消息。
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { isValidSessionId, PathGuard } from './path-guard.ts'
import type { CollaborationFs } from './types.ts'
import type { RoleDuty, SessionBinding, SessionKind } from './role-duty.ts'
import type { RoleCatalogCache } from './roles.ts'
import {
  buildCollaborationContext,
  RULES_TOOL_USAGE_LINES,
  unavailableRulesText,
} from './context.ts'

const NAMESPACE = 'collaboration'
const SESSIONS_DIR = 'sessions'
const PROMPTS_REL = 'prompts/router.md'
const RULES_VERSION = 1 as const
/**
 * 快照内容协议号：
 * - v2 起根会话不再内联角色目录（改由 router_role_list 按需查）；
 * - v3（2026-12-28）起子会话快照的共享头之后带任务树共享背景（跨会话前缀缓存共用）。
 * 旧协议根快照读盘时自动重建一次（带入当前手册与最新正文）；子会话快照由新派发生成。
 */
const RULES_PROTOCOL_TAG = 'router-rules-v3'
const SAFETY_FILE = '.safety.json'
const RULES_SUFFIX = '.rules.json'

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export { isValidSessionId } from './path-guard.ts'

/** 规则快照来源哈希（只供人排查，不参与组装比较）。 */
export interface SessionRulesSources {
  protocol: string
  handbook: string | null
  roleCatalog: string | null
  duty: string | null
  toolNotes: string
}

/** 盘上的规则快照文件（version 1）。 */
export interface SessionRulesFile {
  version: 1
  sessionId: string
  kind: 'root' | 'child'
  frozenAt: number
  contentHash: string
  sources: SessionRulesSources
  text: string
  parentSessionId?: string
}

/** 子会话冻结输入（派发时已知）。 */
export interface ChildSnapshotInput {
  sessionId: string
  rootSessionId: string
  parentSessionId?: string
  taskId: string
  roleName: string
  description: string
  /**
   * 任务树共享任务背景块（可选；派发时或刷新时从顶层任务记录读出，已拼好的文本）。
   * 写进子会话快照的共享头之后、当前会话 ID 之前：同一任务树的子会话前缀到这里逐字节一致，
   * 兄弟会话的前缀缓存能共用这段背景。读不到（缺省）就不渲染这一段。
   */
  sharedBackground?: string
}

export interface SessionRulesFreezeResult {
  ok: boolean
  contentHash?: string
  message?: string
}

export interface SessionRulesRefreshResult {
  ok: boolean
  contentHash?: string
  previousHash?: string
  code?: string
  message?: string
}

export interface SessionRulesService {
  /** 系统提示词 section.text 的同步入口：返回该会话最终规则文本（快照 + 已采纳安全文本）。 */
  textFor(sessionId: string): string
  /** 工作台显式刷新：重读手册/角色缓存（根）或绑定职责（子），覆盖并读回校验。 */
  refresh(sessionId: string): Promise<SessionRulesRefreshResult>
  /** 新建根会话（open_session 等）后立即冻结快照；失败只返回原因，留给懒补。 */
  freezeRoot(sessionId: string): Promise<SessionRulesFreezeResult>
  /** 派发子会话前冻结快照（用本次职责/父会话/根会话）。 */
  freezeChild(input: ChildSnapshotInput): Promise<SessionRulesFreezeResult>
  /** 撤销预留 / 派发失败时删除该会话的规则与安全文件（并清进程内状态）。 */
  remove(sessionId: string): Promise<void>
  /** 角色目录同步缓存重读（router_role_save / 工作台保存成功后调用）。 */
  refreshRoleCatalog(): ReturnType<RoleCatalogCache['refresh']>
  /** 测试用：等待所有在途懒写完成。 */
  flush(): Promise<void>
}

export interface SessionRulesDeps {
  dataDir: string
  /** 当前 Router 手册文本（同步，来自 routerPrompt.get()）。 */
  handbook: () => string
  /** 刷新已缓存的 Router 手册（刷新路由用；可选）。 */
  refreshHandbook?: () => Promise<unknown>
  /** 同步角色目录缓存（启动时读、角色保存后重读）。 */
  roleCatalog: RoleCatalogCache
  /** 同步判会话种类（root / child / unknown）。 */
  kindOf?: (sessionId: string) => SessionKind
  /** 同步读子会话职责缓存（懒生成旧子会话用）。 */
  childDutyOf?: (sessionId: string) => RoleDuty | undefined
  /** 同步读子会话绑定（懒生成旧子会话 / 刷新用）。 */
  bindingOf?: (sessionId: string) => SessionBinding | undefined
  /** 触发子会话职责后台解析（懒生成时缓存未命中）。 */
  kickChildDuty?: (sessionId: string) => void
  /** 刷新子会话时异步解析完整快照输入（绑定 + 职责 + 父会话）。 */
  resolveChildForRefresh?: (sessionId: string) => Promise<ChildSnapshotInput | undefined>
  now?: () => number
  /** 启动初始化是否完成（角色迁移/种入 + 手册种入/旧段替换/读盘）；默认 true。未就绪不懒生成/不冻结。 */
  ready?: () => boolean
  /** 规则快照 / 安全收紧导致最终文本变化（前缀统计用来把变化点归到 rules / safety）。 */
  onRulesTextChanged?: (sessionId: string, change: 'rules' | 'safety') => void
  /** 测试钩子：写入前的机会（便于模拟在途懒写）。 */
  hooks?: { beforeWrite?: (target: string, kind: 'lazy' | 'refresh' | 'freeze') => Promise<void> | void }
}

interface SafetyState {
  adoptedIds: string[]
  text: string
}

interface SessionState {
  snap: SessionRulesFile
  safety: SafetyState
  finalText: string
  securityHash: string | undefined
}

function rulesPath(dataDir: string, sessionId: string): string {
  return join(dataDir, NAMESPACE, SESSIONS_DIR, `${sha256(sessionId)}${RULES_SUFFIX}`)
}

function safetyPath(dataDir: string, sessionId: string): string {
  return join(dataDir, NAMESPACE, SESSIONS_DIR, `${sha256(sessionId)}${SAFETY_FILE}`)
}

function securityPath(dataDir: string): string {
  return join(dataDir, NAMESPACE, 'security.json')
}

function sessionsDir(dataDir: string): string {
  return join(dataDir, NAMESPACE, SESSIONS_DIR)
}

/** 生产用 node:fs/promises 适配器（模块级单实例）。 */
const NODE_FS: CollaborationFs = {
  mkdirp: async (dir) => { await mkdir(dir, { recursive: true }) },
  readFile: (p) => readFile(p, 'utf8'),
  readdir: async () => [],
  writeFile: (p, content) => writeFile(p, content, 'utf8'),
  rename: (from, to) => rename(from, to),
  remove: (p) => rm(p, { force: true }),
  lstat: (p) => lstat(p),
}

/** 同步校验 collaboration/sessions 目录链不得有符号链接（懒生成同步路径兜底）。 */
function assertSessionsDirSync(dataDir: string): void {
  const base = join(dataDir, NAMESPACE)
  for (const dir of [base, sessionsDir(dataDir)]) {
    try {
      const stat = lstatSync(dir)
      if (stat.isSymbolicLink()) throw new Error(`会话规则目录不接受符号链接目录: ${dir}`)
    } catch (error) {
      if (isEnoent(error)) continue
      throw error
    }
  }
}

function writeFileAtomicSync(target: string, content: string): void {
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, target)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // 清临时文件失败不掩盖原始错误。
    }
    throw error
  }
}

/** 校验并解析规则文件；任何形状/版本/哈希不对都返回 undefined（当成没有文件）。 */
export function parseRulesFile(text: string): SessionRulesFile | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (obj.version !== RULES_VERSION) return undefined
  if (typeof obj.sessionId !== 'string' || obj.sessionId.trim() === '') return undefined
  if (obj.kind !== 'root' && obj.kind !== 'child') return undefined
  if (typeof obj.text !== 'string' || obj.text.trim() === '') return undefined
  if (typeof obj.contentHash !== 'string' || obj.contentHash !== sha256(obj.text)) return undefined
  const frozenAt = typeof obj.frozenAt === 'number' && Number.isFinite(obj.frozenAt) ? obj.frozenAt : 0
  const sourcesRaw = typeof obj.sources === 'object' && obj.sources !== null && !Array.isArray(obj.sources)
    ? obj.sources as Record<string, unknown>
    : {}
  const str = (value: unknown): string | null => (typeof value === 'string' ? value : null)
  const sources: SessionRulesSources = {
    protocol: str(sourcesRaw.protocol) ?? '',
    handbook: str(sourcesRaw.handbook),
    roleCatalog: str(sourcesRaw.roleCatalog),
    duty: str(sourcesRaw.duty),
    toolNotes: str(sourcesRaw.toolNotes) ?? '',
  }
  const file: SessionRulesFile = {
    version: RULES_VERSION,
    sessionId: obj.sessionId,
    kind: obj.kind,
    frozenAt,
    contentHash: obj.contentHash,
    sources,
    text: obj.text,
  }
  if (typeof obj.parentSessionId === 'string' && obj.parentSessionId !== '') file.parentSessionId = obj.parentSessionId
  return file
}

function readRulesFileSync(dataDir: string, sessionId: string): SessionRulesFile | undefined {
  let text: string
  try {
    text = readFileSync(rulesPath(dataDir, sessionId), 'utf8')
  } catch {
    return undefined
  }
  const parsed = parseRulesFile(text)
  if (parsed === undefined || parsed.sessionId !== sessionId) return undefined
  return parsed
}

function readSafetyFileSync(dataDir: string, sessionId: string): SafetyState {
  try {
    const raw = JSON.parse(readFileSync(safetyPath(dataDir, sessionId), 'utf8')) as unknown
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { adoptedIds: [], text: '' }
    const obj = raw as Record<string, unknown>
    const adoptedIds = Array.isArray(obj.adoptedIds) ? obj.adoptedIds.filter((id): id is string => typeof id === 'string') : []
    const text = typeof obj.text === 'string' ? obj.text : ''
    return { adoptedIds: [...new Set(adoptedIds)].sort(), text }
  } catch {
    return { adoptedIds: [], text: '' }
  }
}

function writeSafetyFileSync(dataDir: string, sessionId: string, safety: SafetyState): void {
  assertSessionsDirSync(dataDir)
  const path = safetyPath(dataDir, sessionId)
  writeFileAtomicSync(path, `${JSON.stringify({ adoptedIds: safety.adoptedIds, text: safety.text }, null, 2)}\n`)
}

interface NormalizedSecurity {
  ids: string[]
  tools: string[]
  notices: Array<{ id: string; text: string }>
  hash: string
}

/** 读 security.json 并规范化（缺文件/坏文件按没有收紧处理）。 */
function readSecuritySync(dataDir: string): NormalizedSecurity {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(securityPath(dataDir), 'utf8'))
  } catch {
    raw = undefined
  }
  const obj = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const rawTools = Array.isArray(obj.revokedToolNames) ? obj.revokedToolNames : []
  const tools = [...new Set(rawTools
    .filter((name): name is string => typeof name === 'string')
    .map((name) => name.trim())
    .filter((name) => name !== ''))].sort()
  const notices = new Map<string, string>()
  for (const item of Array.isArray(obj.notices) ? obj.notices : []) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as { id?: unknown; text?: unknown }
    if (typeof entry.id !== 'string' || entry.id.trim() === '' || typeof entry.text !== 'string') continue
    if (!notices.has(entry.id)) notices.set(entry.id, entry.text)
  }
  const sortedNotices = [...notices.entries()]
    .map(([id, text]) => ({ id, text }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const ids = [
    ...tools.map((name) => `tool:${name}`),
    ...sortedNotices.map((notice) => `notice:${notice.id}:${sha256(notice.text).slice(0, 16)}`),
  ].sort()
  const hash = sha256(JSON.stringify({ revokedToolNames: tools, notices: sortedNotices }))
  return { ids, tools, notices: sortedNotices, hash }
}

function buildSafetyText(security: NormalizedSecurity): string {
  const parts: string[] = []
  if (security.tools.length > 0) parts.push(`已撤销的工具：${security.tools.join('、')}`)
  for (const notice of security.notices) parts.push(`- ${notice.text}`)
  if (parts.length === 0) return ''
  return `## 安全收紧（立即生效）\n${parts.join('\n')}`
}

/** 严格真超集：已采纳的每个 id 都在新集合里，且新集合更大。 */
function isProperSuperset(next: readonly string[], adopted: readonly string[]): boolean {
  if (next.length <= adopted.length) return false
  const set = new Set(next)
  return adopted.every((id) => set.has(id))
}

function combineText(snapshotText: string, safetyText: string): string {
  return safetyText.trim() === '' ? snapshotText : `${snapshotText}\n\n${safetyText}`
}

function makeRulesFile(input: {
  sessionId: string
  kind: 'root' | 'child'
  text: string
  sources: SessionRulesSources
  parentSessionId?: string
  now: number
}): SessionRulesFile {
  const file: SessionRulesFile = {
    version: RULES_VERSION,
    sessionId: input.sessionId,
    kind: input.kind,
    frozenAt: input.now,
    contentHash: sha256(input.text),
    sources: input.sources,
    text: input.text,
  }
  if (input.parentSessionId !== undefined && input.parentSessionId !== '') file.parentSessionId = input.parentSessionId
  return file
}

async function writeRulesFile(
  deps: SessionRulesDeps,
  sessionId: string,
  file: SessionRulesFile,
  options: { overwrite: boolean; kind: 'lazy' | 'refresh' | 'freeze' },
): Promise<void> {
  const base = join(deps.dataDir, NAMESPACE)
  const guard = new PathGuard(NODE_FS, base)
  await guard.assertDirectory(sessionsDir(deps.dataDir))
  const target = rulesPath(deps.dataDir, sessionId)
  await guard.assertDirChain(target)
  await deps.hooks?.beforeWrite?.(target, options.kind)
  await mkdir(dirname(target), { recursive: true })
  if (!options.overwrite && existsSync(target)) return
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  const content = `${JSON.stringify(file, null, 2)}\n`
  try {
    await writeFile(tmp, content, 'utf8')
    if (!options.overwrite && existsSync(target)) {
      await rm(tmp, { force: true })
      return
    }
    await rename(tmp, target)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** 创建会话级规则服务。 */
export function createSessionRulesService(deps: SessionRulesDeps): SessionRulesService {
  const now = deps.now ?? (() => Date.now())
  const isReady = (): boolean => deps.ready?.() ?? true
  /** 内存状态上限（LRU 近似：每次访问移到末尾，超限淘汰最久未用；磁盘快照仍是事实源）。 */
  const MAX_STATES = 256
  const states = new Map<string, SessionState>()
  /** 懒生成在途写：同一 sessionId 只开一份。 */
  const lazyWrites = new Map<string, Promise<void>>()
  /** 同一会话的全部写（懒写 / 刷新 / 冻结 / 删除）共用一条串行队列：刷新永远排在已入队的懒写之后。 */
  const writeChains = new Map<string, Promise<unknown>>()
  const getState = (sessionId: string): SessionState | undefined => {
    const state = states.get(sessionId)
    if (state !== undefined) {
      states.delete(sessionId)
      states.set(sessionId, state)
    }
    return state
  }
  const setState = (sessionId: string, state: SessionState): void => {
    states.delete(sessionId)
    states.set(sessionId, state)
    while (states.size > MAX_STATES) {
      const oldest = states.keys().next().value as string | undefined
      if (oldest === undefined || oldest === sessionId) break
      states.delete(oldest)
    }
  }
  /** 以内存状态为准的最近已知能否写入安全文件（失败只告警）。 */
  const warn = (what: string, error: unknown): void => {
    console.warn(`[dsh-router] ${what}:`, errorText(error))
  }

  function buildRootFile(sessionId: string): SessionRulesFile {
    const handbook = deps.handbook()
    const catalog = deps.roleCatalog.get()
    const roles = catalog.status === 'ok'
      ? catalog.entries.map((entry) => ({ name: entry.name, description: entry.description }))
      : undefined
    const text = buildCollaborationContext({
      sessionId,
      dataDir: deps.dataDir,
      sessionKind: 'root',
      roles,
      roleCatalogFailed: catalog.status === 'failed',
      routerPrompt: handbook,
      routerPromptPath: join(deps.dataDir, NAMESPACE, PROMPTS_REL),
    })
    return makeRulesFile({
      sessionId,
      kind: 'root',
      text,
      now: now(),
      sources: {
        protocol: sha256(RULES_PROTOCOL_TAG),
        handbook: sha256(handbook),
        roleCatalog: sha256(JSON.stringify(catalog)),
        duty: null,
        toolNotes: sha256(RULES_TOOL_USAGE_LINES),
      },
    })
  }

  function buildChildFile(input: ChildSnapshotInput): SessionRulesFile {
    const text = buildCollaborationContext({
      sessionId: input.sessionId,
      dataDir: deps.dataDir,
      sessionKind: 'child',
      rootSessionId: input.rootSessionId,
      parentSessionId: input.parentSessionId,
      taskId: input.taskId,
      duty: { roleName: input.roleName, description: input.description },
      ...(input.sharedBackground === undefined ? {} : { sharedBackground: input.sharedBackground }),
    })
    return makeRulesFile({
      sessionId: input.sessionId,
      kind: 'child',
      text,
      parentSessionId: input.parentSessionId,
      now: now(),
      sources: {
        protocol: sha256(RULES_PROTOCOL_TAG),
        handbook: null,
        roleCatalog: null,
        duty: sha256(`${input.roleName}\n${input.description}`),
        toolNotes: sha256(RULES_TOOL_USAGE_LINES),
      },
    })
  }

  function enqueueWrite<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = writeChains.get(sessionId) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(() => undefined, () => undefined)
    writeChains.set(sessionId, tail)
    void tail.finally(() => {
      if (writeChains.get(sessionId) === tail) writeChains.delete(sessionId)
    })
    return run
  }

  function startLazyWrite(sessionId: string, file: SessionRulesFile): Promise<void> {
    const existing = lazyWrites.get(sessionId)
    if (existing !== undefined) return existing
    let run: Promise<void>
    run = enqueueWrite(sessionId, async () => {
      try {
        await writeRulesFile(deps, sessionId, file, { overwrite: false, kind: 'lazy' })
      } catch (error) {
        warn('session rules lazy write failed', error)
      }
    }).finally(() => {
      if (lazyWrites.get(sessionId) === run) lazyWrites.delete(sessionId)
    })
    lazyWrites.set(sessionId, run)
    return run
  }

  function startProtocolRewrite(sessionId: string, file: SessionRulesFile): void {
    const existing = lazyWrites.get(sessionId)
    if (existing !== undefined) return
    let run: Promise<void>
    run = enqueueWrite(sessionId, async () => {
      try {
        await writeRulesFile(deps, sessionId, file, { overwrite: true, kind: 'refresh' })
      } catch (error) {
        warn('protocol snapshot rewrite failed', error)
      }
    }).finally(() => {
      if (lazyWrites.get(sessionId) === run) lazyWrites.delete(sessionId)
    })
    lazyWrites.set(sessionId, run)
  }

  function stateFromSnapshot(snap: SessionRulesFile, safety: SafetyState): SessionState {
    return {
      snap,
      safety,
      finalText: combineText(snap.text, safety.text),
      securityHash: undefined,
    }
  }

  function applySecurity(state: SessionState, sessionId: string): string {
    const security = readSecuritySync(deps.dataDir)
    if (state.securityHash === security.hash) return state.finalText
    if (isProperSuperset(security.ids, state.safety.adoptedIds)) {
      const safetyText = buildSafetyText(security)
      const previous = state.finalText
      state.safety = { adoptedIds: [...security.ids], text: safetyText }
      state.finalText = combineText(state.snap.text, safetyText)
      if (state.finalText !== previous) {
        try { deps.onRulesTextChanged?.(sessionId, 'safety') } catch { /* 统计回调失败不影响组装 */ }
      }
      try {
        writeSafetyFileSync(deps.dataDir, sessionId, state.safety)
      } catch (error) {
        warn('session safety write failed', error)
      }
    }
    state.securityHash = security.hash
    return state.finalText
  }

  function textFor(sessionId: string): string {
    try {
      if (!isValidSessionId(sessionId)) return unavailableRulesText(deps.dataDir)
      let state = getState(sessionId)
      if (state === undefined) {
        const file = readRulesFileSync(deps.dataDir, sessionId)
        if (file !== undefined && file.kind === 'root' && file.sources.protocol !== sha256(RULES_PROTOCOL_TAG)) {
          // 协议升级（旧协议 → 当前协议）：就绪后用最新手册重建根快照一次并落盘。
          if (!isReady()) return unavailableRulesText(deps.dataDir)
          const rebuilt = buildRootFile(sessionId)
          state = stateFromSnapshot(rebuilt, { adoptedIds: [], text: '' })
          setState(sessionId, state)
          startProtocolRewrite(sessionId, rebuilt)
          return applySecurity(state, sessionId)
        }
        if (file !== undefined) {
          state = stateFromSnapshot(file, readSafetyFileSync(deps.dataDir, sessionId))
          setState(sessionId, state)
        } else {
          // 启动初始化未完成（角色迁移/种入、手册种入/旧段替换/读盘）时不懒生成、不落盘快照，
          // 先返回固定常量；就绪后下一次组装再生成完整快照并冻结（避免把空目录/默认手册永久冻进去）。
          if (!isReady()) return unavailableRulesText(deps.dataDir)
          const kind = deps.kindOf?.(sessionId)
          if (kind === 'root') {
            const generated = buildRootFile(sessionId)
            state = stateFromSnapshot(generated, { adoptedIds: [], text: '' })
            setState(sessionId, state)
            void startLazyWrite(sessionId, generated)
          } else if (kind === 'child') {
            const binding = deps.bindingOf?.(sessionId)
            const duty = deps.childDutyOf?.(sessionId)
            if (binding === undefined || duty === undefined) {
              deps.kickChildDuty?.(sessionId)
              return unavailableRulesText(deps.dataDir)
            }
            const generated = buildChildFile({
              sessionId,
              rootSessionId: binding.rootSessionId,
              taskId: binding.taskId,
              roleName: duty.roleName,
              description: duty.description,
            })
            state = stateFromSnapshot(generated, { adoptedIds: [], text: '' })
            setState(sessionId, state)
            void startLazyWrite(sessionId, generated)
          } else {
            return unavailableRulesText(deps.dataDir)
          }
        }
      }
      return applySecurity(state, sessionId)
    } catch (error) {
      warn('session rules text failed', error)
      return getState(sessionId)?.finalText ?? unavailableRulesText(deps.dataDir)
    }
  }

  async function refresh(sessionId: string): Promise<SessionRulesRefreshResult> {
    if (!isValidSessionId(sessionId)) {
      return { ok: false, code: 'INVALID_INPUT', message: 'sessionId 必须是非空字符串，且不含路径分隔符或空字节' }
    }
    if (!isReady()) {
      return { ok: false, code: 'IO_ERROR', message: '启动初始化尚未完成，暂不能刷新规则快照，请稍后重试' }
    }
    return enqueueWrite(sessionId, async () => {
      try {
        const previousHash = readRulesFileSync(deps.dataDir, sessionId)?.contentHash
        const previousFinal = getState(sessionId)?.finalText
        const kind = deps.kindOf?.(sessionId) ?? 'unknown'
        let file: SessionRulesFile
        if (kind === 'child') {
          const resolved = await deps.resolveChildForRefresh?.(sessionId)
          if (resolved === undefined) {
            return { ok: false, code: 'NOT_FOUND', message: '子会话的绑定或角色职责不可用，无法刷新规则' }
          }
          file = buildChildFile({ ...resolved, sessionId })
        } else if (kind === 'root') {
          try {
            await deps.refreshHandbook?.()
          } catch (error) {
            warn('refresh handbook failed', error)
          }
          deps.roleCatalog.refresh()
          file = buildRootFile(sessionId)
        } else {
          return { ok: false, code: 'KIND_UNKNOWN', message: '无法确认该会话是根会话还是子会话，未刷新规则' }
        }
        await writeRulesFile(deps, sessionId, file, { overwrite: true, kind: 'refresh' })
        // 读回校验：以落盘后再读回来算出的哈希为准；不一致明确报错，不装成功。
        let readBack: SessionRulesFile | undefined
        try {
          readBack = parseRulesFile(readFileSync(rulesPath(deps.dataDir, sessionId), 'utf8'))
        } catch (error) {
          readBack = undefined
          warn('session rules read-back failed', error)
        }
        if (readBack === undefined || readBack.sessionId !== sessionId || readBack.text !== file.text || sha256(readBack.text) !== file.contentHash) {
          return { ok: false, code: 'IO_ERROR', message: '规则快照落盘后校验失败：读回内容与写入不一致' }
        }
        const safety = getState(sessionId)?.safety ?? readSafetyFileSync(deps.dataDir, sessionId)
        setState(sessionId, stateFromSnapshot(file, safety))
        const nextFinal = getState(sessionId)!.finalText
        if (previousFinal !== undefined && previousFinal !== nextFinal) {
          try { deps.onRulesTextChanged?.(sessionId, 'rules') } catch { /* 统计回调失败不影响刷新结果 */ }
        }
        return {
          ok: true,
          contentHash: file.contentHash,
          ...(previousHash === undefined ? {} : { previousHash }),
        }
      } catch (error) {
        return { ok: false, code: 'IO_ERROR', message: `刷新规则快照失败：${errorText(error)}` }
      }
    })
  }

  async function freezeRoot(sessionId: string): Promise<SessionRulesFreezeResult> {
    if (!isValidSessionId(sessionId)) return { ok: false, message: 'sessionId 非法' }
    if (!isReady()) return { ok: false, message: '启动初始化尚未完成，暂不冻结根会话规则快照（就绪后按懒生成补齐）' }
    return enqueueWrite(sessionId, async () => {
      try {
        const file = buildRootFile(sessionId)
        await writeRulesFile(deps, sessionId, file, { overwrite: true, kind: 'freeze' })
        const safety = getState(sessionId)?.safety ?? readSafetyFileSync(deps.dataDir, sessionId)
        setState(sessionId, stateFromSnapshot(file, safety))
        return { ok: true, contentHash: file.contentHash }
      } catch (error) {
        return { ok: false, message: `冻结根会话规则快照失败：${errorText(error)}` }
      }
    })
  }

  async function freezeChild(input: ChildSnapshotInput): Promise<SessionRulesFreezeResult> {
    if (!isValidSessionId(input.sessionId)) return { ok: false, message: 'sessionId 非法' }
    // 子会话快照只含本次职责/绑定与任务树共享背景（派发时读出），不依赖角色目录与手册缓存，
    // 启动初始化期间也可安全冻结。
    return enqueueWrite(input.sessionId, async () => {
      try {
        const file = buildChildFile(input)
        await writeRulesFile(deps, input.sessionId, file, { overwrite: true, kind: 'freeze' })
        setState(input.sessionId, stateFromSnapshot(file, { adoptedIds: [], text: '' }))
        return { ok: true, contentHash: file.contentHash }
      } catch (error) {
        return { ok: false, message: `冻结子会话规则快照失败：${errorText(error)}` }
      }
    })
  }

  async function remove(sessionId: string): Promise<void> {
    if (!isValidSessionId(sessionId)) return
    states.delete(sessionId)
    try {
      await enqueueWrite(sessionId, async () => {
        await rm(rulesPath(deps.dataDir, sessionId), { force: true })
        await rm(safetyPath(deps.dataDir, sessionId), { force: true })
      })
    } catch (error) {
      warn('session rules remove failed', error)
    }
  }

  return {
    textFor,
    refresh,
    freezeRoot,
    freezeChild,
    remove,
    refreshRoleCatalog: () => deps.roleCatalog.refresh(),
    async flush() {
      await Promise.all([...lazyWrites.values()].map((task) => task.catch(() => {})))
      await Promise.all([...writeChains.values()].map((task) => task.catch(() => {})))
    },
  }
}
