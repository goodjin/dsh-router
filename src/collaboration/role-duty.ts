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
   * 撤销本进程为该会话写下的绑定（派发在启动前失败时用）：清掉职责预热与进程内状态，
   * 绑定文件还原成写入前的样子（本来没有就删掉）。本进程没 bind 过、或文件之后被别人改过
   * → 一个字节都不动。
   */
  unbind(sessionId: string): Promise<void>
  /**
   * 会话种类（同步，渲染期可用）：child / root / unknown。
   * 判据是绑定文件，不是职责缓存——职责缓存未命中既可能是根会话、也可能是子会话缓存过期。
   */
  kind(sessionId: string): SessionKind
  /**
   * 同步读盘上的会话绑定（子会话绑定文件在才返回；根会话、读不了、坏文件 → undefined）。
   * 与 rootSessionId 同款语义：同步、宁缺勿错、绝不抛。
   */
  binding?(sessionId: string): SessionBinding | undefined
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

/** 原子写文本：临时文件 + rename 替换（半截文件不算绑定）。 */
async function writeTextAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}`
  try {
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, path)
  } catch (error) {
    await rmQuiet(tmp)
    throw error
  }
}

/** 读绑定文件原文：确认不在 → undefined；读不出来（权限/盘坏）→ 抛错（不猜里面是什么）。 */
async function readBindingText(dataDir: string, sessionId: string): Promise<string | undefined> {
  try {
    return await readFile(bindingPath(dataDir, sessionId), 'utf8')
  } catch (error) {
    if (isEnoent(error)) return undefined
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
  const cache = new Map<string, { duty: RoleDuty | undefined; at: number; primed?: boolean }>()
  const loading = new Set<string>()
  /** 后台确认过的会话种类（'child' / 'root'）。 */
  const kinds = new Map<string, SessionKind>()
  /**
   * 本进程派发过的子会话（绑定文件写盘前的窗口用）。子会话一旦派发就永远是子会话；
   * 只有「派发在启动前失败、撤销预留」时（unbind）才移除。上限 512 条，超了丢最旧的
   * （只影响内存里的兜底，不影响盘上事实）。
   */
  const children = new Map<string, true>()
  /**
   * 本进程写下的绑定（撤销时用）：写入前的原文 + 写入的原文。只记最近 512 条；
   * 记不到的不敢动盘上的文件（unbind 遇到没有记录的会话一个字节都不改）。
   */
  const ownBindings = new Map<string, { before: string | undefined; written: string }>()

  const rememberChild = (sessionId: string): void => {
    if (!children.has(sessionId)) {
      children.set(sessionId, true)
      if (children.size > 512) {
        const oldest = children.keys().next()
        if (!oldest.done) children.delete(oldest.value)
      }
    }
  }

  /**
   * 写入一次解析结果。**「记录侧还没落定」的空结果不覆盖仍在有效期内的预热值**：派发在启动前
   * prime 了职责，而子会话第一轮的后台解析可能先于分工记录落盘（记录是启动成功后才写的），
   * 这时解析出「没有职责」，覆盖掉预热值就会让首轮拿不到职责段。
   * 定论（角色模板读不到等确定失败）照常写入——角色被删后不该继续渲染旧职责；
   * 过了有效期（或本来就没有预热值）也照常写入。
   */
  const storeResolved = (sessionId: string, duty: RoleDuty | undefined, settled: boolean): void => {
    const current = cache.get(sessionId)
    if (!settled && duty === undefined && current?.primed === true && Date.now() - current.at < ttlMs) return
    cache.set(sessionId, { duty, at: Date.now() })
  }

  /**
   * 反查职责：绑定 → 分工记录（sessions[].label = 角色名）→ 角色模板正文。
   * settled=false 表示「记录侧还没落定」（分工记录还没关联到这个会话，或记录读不到）：
   * 这时「没有职责」不是定论；角色模板读不到则直接抛给调用方（确定失败）。
   */
  const resolveDutyFrom = async (
    sessionId: string,
    binding: SessionBinding,
  ): Promise<{ duty: RoleDuty | undefined; settled: boolean }> => {
    let assignments: Awaited<ReturnType<RecordStore['list']>>
    try {
      assignments = await deps.records.list(binding.rootSessionId, { taskId: binding.taskId, kind: 'assignment' })
    } catch {
      return { duty: undefined, settled: false }
    }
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
    if (roleName === undefined) return { duty: undefined, settled: false }
    const role = await deps.roles.read(roleName)
    return { duty: { roleName, description: role.description.trim() }, settled: true }
  }

  /** 一次读盘同时定「种类」与「职责」。 */
  const resolve = async (sessionId: string): Promise<{ kind: SessionKind; duty: RoleDuty | undefined; settled: boolean }> => {
    const state = await readBindingState(deps.dataDir, sessionId)
    if (state.kind === 'child') rememberChild(sessionId)
    if (state.binding === undefined) return { kind: state.kind, duty: undefined, settled: true }
    const { duty, settled } = await resolveDutyFrom(sessionId, state.binding)
    return { kind: state.kind, duty, settled }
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
        storeResolved(sessionId, resolved.duty, resolved.settled)
        return resolved.duty
      } catch {
        // 角色模板读不到（文件缺失、盘坏了）：静默降级为「没有职责」，种类留 unknown。
        kinds.set(sessionId, 'unknown')
        storeResolved(sessionId, undefined, true)
        return undefined
      } finally {
        loading.delete(sessionId)
      }
    },
    prime(sessionId: string, duty: RoleDuty): void {
      cache.set(sessionId, { duty, at: Date.now(), primed: true })
      // 派发出来的就是子会话：绑定文件写盘前也必须认得出来（否则会被当成根会话）。
      rememberChild(sessionId)
      kinds.set(sessionId, 'child')
    },
    async bind(input: { sessionId: string; rootSessionId: string; taskId: string }): Promise<void> {
      // 先记下写入前的原文：撤销（unbind）时要还原成原样，而不是删掉别人的绑定。
      // 读不出来就不写——不知道里面是什么就覆盖，等于把别人的绑定弄丢。
      const before = await readBindingText(deps.dataDir, input.sessionId)
      const written = JSON.stringify({ sessionId: input.sessionId, rootSessionId: input.rootSessionId, taskId: input.taskId }, null, 2)
      await mkdir(join(deps.dataDir, NAMESPACE, SESSIONS_DIR), { recursive: true })
      await writeTextAtomic(bindingPath(deps.dataDir, input.sessionId), written)
      // 同一会话被本进程 bind 两次时，保留第一次写入前的原文（撤销要还原到本进程动手之前）。
      ownBindings.set(input.sessionId, { before: ownBindings.get(input.sessionId)?.before ?? before, written })
      if (ownBindings.size > 512) {
        const oldest = ownBindings.keys().next()
        if (!oldest.done) ownBindings.delete(oldest.value)
      }
      rememberChild(input.sessionId)
      kinds.set(input.sessionId, 'child')
    },
    async unbind(sessionId: string): Promise<void> {
      const own = ownBindings.get(sessionId)
      ownBindings.delete(sessionId)
      cache.delete(sessionId)
      children.delete(sessionId)
      kinds.delete(sessionId)
      // 本进程没 bind 过：盘上的绑定是别人的，一个字节都不动。
      if (own === undefined) return
      let current: string | undefined
      try {
        current = await readBindingText(deps.dataDir, sessionId)
      } catch (error) {
        if (!isEnoent(error)) throw error
      }
      // 写完之后被别人改过（或已经不在）：不覆盖别人的现状。
      if (current !== own.written) return
      if (own.before === undefined) {
        await rm(bindingPath(deps.dataDir, sessionId), { force: true })
      } else {
        await writeTextAtomic(bindingPath(deps.dataDir, sessionId), own.before)
      }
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
    binding(sessionId: string): SessionBinding | undefined {
      const path = bindingPath(deps.dataDir, sessionId)
      try {
        lstatSync(path)
      } catch {
        return undefined
      }
      try {
        return parseBinding(readFileSync(path, 'utf8'))
      } catch {
        return undefined
      }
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
        storeResolved(sessionId, resolved.duty, resolved.settled)
        return resolved.kind
      } catch {
        kinds.set(sessionId, 'unknown')
        storeResolved(sessionId, undefined, true)
        return 'unknown'
      }
    },
  }
}
