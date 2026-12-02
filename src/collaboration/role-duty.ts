/**
 * 子会话角色职责的解析与缓存（职责进系统提示词，2026-11-26 起）。
 *
 * 职责不再拼进派发初始指令，而是由上下文行按会话贡献：被派发的子会话在组装系统提示词时
 * 拿到「你的角色与职责」段。角色归属从记录反查——分工记录（assignment）的 sessions[].label
 * 就是角色名，找到 sessions 含当前会话 id 的那条分工记录即得角色。
 *
 * 反查要先知道根会话（records.list 按根会话列），所以派发时把「子会话 → 根会话/任务」的
 * 映射落到盘上：collaboration/sessions/<sha256(sessionId)>.json。子会话跨宿主重启后仍能
 * 反查——盘上是事实源，内存缓存只是加速层。
 *
 * text() 是同步回调，不能 await：命中缓存即渲染；没有就后台解析一次（fire-and-forget），
 * 这一拍宁缺勿错（不渲染职责段），绝不抛、绝不出声。
 *
 * **会话种类**（2026-11-30 增补）：除职责外，本服务还回答「这个会话是不是被派发的子会话」——
 * 判据是盘上的会话绑定文件（collaboration/sessions/<sha256(sessionId)>.json）：文件在＝子会话，
 * 确认不在＝根会话，查不出来＝unknown。职责缓存未命中**不能**当判据（未命中既可能是根会话，
 * 也可能是子会话的缓存过期），否则会把根会话专属的内容注进子会话。
 */

import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { RecordStore, RoleStore } from './types.ts'

/** 协作命名空间（与 RecordStore/RoleStore 一致）。 */
const NAMESPACE = 'collaboration'
/** 会话绑定目录名（collaboration/sessions/）。 */
const SESSIONS_DIR = 'sessions'

/**
 * 会话种类（判据＝盘上的会话绑定文件）：
 * - 'child'：被派发的子会话（绑定文件在，或本进程派发过它）；
 * - 'root'：确认不是子会话（绑定文件确认不在）——根会话 / Router 会话；
 * - 'unknown'：还没查到 / 查不到（既不注入手册也不注职责，宁缺勿错）。
 */
export type SessionKind = 'child' | 'root' | 'unknown'

/** 一个会话的角色职责：角色名 + 角色模板里的职责正文。 */
export interface RoleDuty {
  /** 角色名（= 分工记录 sessions[].label）。 */
  roleName: string
  /** 角色模板的职责正文（围栏前切片；可能为空——角色没写职责说明）。 */
  description: string
}

/** 盘上的会话绑定：子会话 → 根会话/任务（反查分工记录用）。 */
export interface SessionBinding {
  sessionId: string
  rootSessionId: string
  taskId: string
}

/** 职责服务面：上下文行同步读缓存 + 后台解析；派发工具登记绑定与预热缓存。 */
export interface RoleDutyService {
  /** 同步读缓存：命中返回职责；未命中/过期返回 undefined（渲染层据此宁缺勿错）。 */
  get(sessionId: string): RoleDuty | undefined
  /** 后台解析：盘上绑定 → 分工记录 → 角色模板。任何一步失败都静默返回 undefined。 */
  refresh(sessionId: string): Promise<RoleDuty | undefined>
  /** 派发后立刻把职责放进缓存（同步，子会话首轮组装就能命中）。 */
  prime(sessionId: string, duty: RoleDuty): void
  /** 落盘「子会话 → 根会话/任务」映射（跨重启仍能反查角色）。 */
  bind(input: { sessionId: string; rootSessionId: string; taskId: string }): Promise<void>
  /**
   * 会话种类（同步，渲染期可用）：child / root / unknown。
   * 判据是绑定文件，不是职责缓存——职责缓存未命中既可能是根会话、也可能是子会话缓存过期。
   */
  kind(sessionId: string): SessionKind
  /**
   * 同步取根会话 ID（渲染期可用）：子会话（绑定文件在）读盘 parseBinding 取 rootSessionId；
   * 根会话（确认不在）、读不了、坏文件 → undefined。与 kind() 同一条 lstat 路径，
   * 同款语义：同步、宁缺勿错、绝不抛。
   */
  rootSessionId(sessionId: string): string | undefined
  /** 后台确认会话种类（读盘；失败返回 unknown）。同时刷新职责缓存。 */
  refreshKind(sessionId: string): Promise<SessionKind>
}

/** RoleDutyService 的依赖（records/roles 是存储的窄面，便于测试注入）。 */
export interface RoleDutyDeps {
  /** 插件数据根（内部拼 collaboration/sessions/）。 */
  dataDir: string
  /** 工作记录存储（按根会话列分工记录）。 */
  records: Pick<RecordStore, 'list'>
  /** 角色模板存储（按名读职责正文）。 */
  roles: Pick<RoleStore, 'read'>
  /** 命中缓存的有效期（毫秒）。 */
  ttlMs?: number
  /** 未命中（不是派生子会话/记录或角色缺失）的重试间隔（毫秒）：宁缺勿错，但要能很快补上。 */
  missTtlMs?: number
}

/** 绑定文件路径：会话 id 哈希做文件名（只用于文件名，不产生权限）。 */
function bindingPath(dataDir: string, sessionId: string): string {
  const hash = createHash('sha256').update(sessionId).digest('hex')
  return join(dataDir, NAMESPACE, SESSIONS_DIR, `${hash}.json`)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/** 解析绑定文件正文：形状不对返回 undefined（文件在 ≠ 绑定可用，但**仍是子会话**）。 */
function parseBinding(text: string): SessionBinding | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  if (!isNonEmptyString(record.sessionId)) return undefined
  if (!isNonEmptyString(record.rootSessionId)) return undefined
  if (!isNonEmptyString(record.taskId)) return undefined
  return { sessionId: record.sessionId, rootSessionId: record.rootSessionId, taskId: record.taskId }
}

/**
 * 异步读绑定文件：**文件在就是子会话**（哪怕内容坏了），确认不在才是根会话，
 * 读不出来（权限/盘坏）一律 unknown——宁缺勿错，绝不把「读不到」当成「不是子会话」。
 */
async function readBindingState(
  dataDir: string,
  sessionId: string,
): Promise<{ kind: SessionKind; binding?: SessionBinding }> {
  let text: string
  try {
    text = await readFile(bindingPath(dataDir, sessionId), 'utf8')
  } catch (error) {
    if (isEnoent(error)) return { kind: 'root' }
    return { kind: 'unknown' }
  }
  return { kind: 'child', binding: parseBinding(text) }
}

/**
 * 同步判绑定文件在不在（渲染期用：text() 是同步回调，不能 await）。
 * 在＝子会话；确认不在＝根会话；读不了＝unknown。
 */
function syncBindingKind(dataDir: string, sessionId: string): SessionKind {
  try {
    lstatSync(bindingPath(dataDir, sessionId))
    return 'child'
  } catch (error) {
    if (isEnoent(error)) return 'root'
    return 'unknown'
  }
}

/**
 * 同步读绑定文件里的 rootSessionId（渲染期用）：先走 syncBindingKind 同款 lstat 判存在，
 * 在（子会话）才读盘 parseBinding 取值；确认不在（根会话）/读不了/坏文件 → undefined。
 * 与 syncBindingKind 同款语义：同步、宁缺勿错、绝不抛。
 */
function syncBindingRootSessionId(dataDir: string, sessionId: string): string | undefined {
  const path = bindingPath(dataDir, sessionId)
  try {
    lstatSync(path)
  } catch {
    return undefined // 确认不在（root）或读不了（unknown）：没有可给的根
  }
  try {
    return parseBinding(readFileSync(path, 'utf8'))?.rootSessionId
  } catch {
    return undefined // lstat 后文件被删 / 读失败：宁缺勿错
  }
}

/** 写绑定文件：临时文件 + rename 原子替换（半截文件不算绑定）。 */
async function writeBinding(dataDir: string, binding: SessionBinding): Promise<void> {
  const path = bindingPath(dataDir, binding.sessionId)
  await mkdir(join(dataDir, NAMESPACE, SESSIONS_DIR), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}`
  try {
    await writeFile(tmp, JSON.stringify(binding, null, 2), 'utf8')
    await rename(tmp, path)
  } catch (error) {
    await rmQuiet(tmp)
    throw error
  }
}

async function rmQuiet(path: string): Promise<void> {
  try {
    await rm(path, { force: true })
  } catch {
    // 清临时文件失败不掩盖原始错误。
  }
}

/**
 * 创建职责服务。缓存是加速层：盘上绑定 + 分工记录 + 角色模板才是事实源。
 */
export function createRoleDutyService(deps: RoleDutyDeps): RoleDutyService {
  const ttlMs = typeof deps.ttlMs === 'number' && Number.isFinite(deps.ttlMs) && deps.ttlMs >= 0 ? deps.ttlMs : 30_000
  const missTtlMs = typeof deps.missTtlMs === 'number' && Number.isFinite(deps.missTtlMs) && deps.missTtlMs >= 0 ? deps.missTtlMs : 5_000
  const cache = new Map<string, { duty: RoleDuty | undefined; at: number }>()
  const loading = new Set<string>()
  /** 后台确认过的会话种类（'child' / 'root'）。 */
  const kinds = new Map<string, SessionKind>()
  /**
   * 本进程派发过的子会话（绑定文件写盘前的窗口用）。子会话一旦派发就永远是子会话，
   * 所以这里只增不减；上限 512 条，超了丢最旧的（只影响内存里的兜底，不影响盘上事实）。
   */
  const children = new Map<string, true>()

  const rememberChild = (sessionId: string): void => {
    if (!children.has(sessionId)) {
      children.set(sessionId, true)
      if (children.size > 512) {
        const oldest = children.keys().next()
        if (!oldest.done) children.delete(oldest.value)
      }
    }
  }

  /** 反查职责：绑定 → 分工记录（sessions[].label = 角色名）→ 角色模板正文。 */
  const resolveDutyFrom = async (
    sessionId: string,
    binding: SessionBinding | undefined,
  ): Promise<RoleDuty | undefined> => {
    if (binding === undefined) return undefined
    const assignments = await deps.records.list(binding.rootSessionId, { taskId: binding.taskId, kind: 'assignment' })
    let roleName: string | undefined
    for (const record of assignments) {
      for (const link of record.sessions ?? []) {
        if (link.sessionId === sessionId) {
          roleName = link.label
          break
        }
      }
      if (roleName !== undefined) break
    }
    if (roleName === undefined) return undefined
    const role = await deps.roles.read(roleName)
    return { roleName, description: role.description.trim() }
  }

  /** 一次读盘同时定「种类」与「职责」。 */
  const resolve = async (sessionId: string): Promise<{ kind: SessionKind; duty: RoleDuty | undefined }> => {
    const state = await readBindingState(deps.dataDir, sessionId)
    if (state.kind === 'child') rememberChild(sessionId)
    const duty = await resolveDutyFrom(sessionId, state.binding)
    return { kind: state.kind, duty }
  }

  return {
    get(sessionId: string): RoleDuty | undefined {
      const entry = cache.get(sessionId)
      if (entry === undefined) return undefined
      const age = Date.now() - entry.at
      const limit = entry.duty === undefined ? missTtlMs : ttlMs
      return age < limit ? entry.duty : undefined
    },
    async refresh(sessionId: string): Promise<RoleDuty | undefined> {
      if (loading.has(sessionId)) return this.get(sessionId)
      loading.add(sessionId)
      try {
        const resolved = await resolve(sessionId)
        kinds.set(sessionId, resolved.kind)
        cache.set(sessionId, { duty: resolved.duty, at: Date.now() })
        return resolved.duty
      } catch {
        // 记录/角色读不到（文件缺失、盘坏了）：静默降级为「没有职责」，种类留 unknown。
        kinds.set(sessionId, 'unknown')
        cache.set(sessionId, { duty: undefined, at: Date.now() })
        return undefined
      } finally {
        loading.delete(sessionId)
      }
    },
    prime(sessionId: string, duty: RoleDuty): void {
      cache.set(sessionId, { duty, at: Date.now() })
      // 派发出来的就是子会话：绑定文件写盘前也必须认得出来（否则会被当成根会话）。
      rememberChild(sessionId)
      kinds.set(sessionId, 'child')
    },
    async bind(input: { sessionId: string; rootSessionId: string; taskId: string }): Promise<void> {
      await writeBinding(deps.dataDir, {
        sessionId: input.sessionId,
        rootSessionId: input.rootSessionId,
        taskId: input.taskId,
      })
      rememberChild(input.sessionId)
      kinds.set(input.sessionId, 'child')
    },
    kind(sessionId: string): SessionKind {
      // 1) 本进程派发过 / 职责刚解析出来 → 必是子会话（不看缓存是否过期）。
      if (children.has(sessionId)) return 'child'
      const entry = cache.get(sessionId)
      if (entry !== undefined && entry.duty !== undefined && Date.now() - entry.at < ttlMs) return 'child'
      // 2) 同步判绑定文件（渲染期是同步回调）：在＝子会话；确认不在＝根会话；读不了＝unknown。
      const sync = syncBindingKind(deps.dataDir, sessionId)
      if (sync !== 'root') return sync
      // 3) 后台确认过是子会话的仍按子会话算（绑定写盘失败等异常路径的兜底）。
      return kinds.get(sessionId) === 'child' ? 'child' : 'root'
    },
    rootSessionId(sessionId: string): string | undefined {
      // 与 kind() 同一条 lstat 路径：绑定文件在（子会话）才读盘取 rootSessionId；
      // 确认不在（根会话）/读不了/坏文件 → undefined（宁缺勿错，绝不抛）。
      return syncBindingRootSessionId(deps.dataDir, sessionId)
    },
    async refreshKind(sessionId: string): Promise<SessionKind> {
      try {
        const resolved = await resolve(sessionId)
        kinds.set(sessionId, resolved.kind)
        cache.set(sessionId, { duty: resolved.duty, at: Date.now() })
        return resolved.kind
      } catch {
        kinds.set(sessionId, 'unknown')
        cache.set(sessionId, { duty: undefined, at: Date.now() })
        return 'unknown'
      }
    },
  }
}
