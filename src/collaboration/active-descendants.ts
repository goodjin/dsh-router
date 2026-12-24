/**
 * 同一根任务树的活跃下属总并发（Router 插件自管，默认 10）。
 *
 * 用户口径（2026-12-24）：并行度按「同一根任务树活跃下属总数」算，不按每层相乘。
 * 本模块只在插件进程内存里按**可信根树标识**（宿主 rootOf(parent) 的根会话 id，其次会话绑定表，
 * 最后才退回调用方传入的 rootSessionId）计数：派发启动子会话时占一个名额，continue 唤醒非活跃
 * 成员时也占一个名额（给已活跃成员发消息不重复占）；宿主 activation.result 结算、子会话状态
 * 转 idle（entry 监听 agent/status → slotKeeper 释放）或名额看护回收时释放。计数不落盘，宿主
 * 重启即清空（活着的子会话也随之消失）。
 *
 * 宿主硬上限：桌面宿主 0.3.0-rc.5 的 dsh-subagent 有全局配置 maxActiveSubagents（默认 8），
 * 按单棵树共享容量池硬限制（第 9 个活跃子会话直接 ACTIVATION_LIMIT_REACHED）。插件不改宿主
 * 全局设置，而是把宿主 capacityOf(caller).limit 当作硬上限：实际生效上限 = min(插件配置, 宿主上限)，
 * 被宿主截低时不静默——错误信息与派发诊断都会写明两者与生效值。活跃数取插件占额与宿主
 * capacityOf(caller).running 的较大值（不重复相加）：后者覆盖 continue 唤醒的既有子会话。
 *
 * 旧宿主降级（无 capacityOf / 无 activation.result）：
 * - 无 capacityOf：宿主上限/在跑数读不到，插件只按配置上限与本插件占额计数，实际并发由宿主
 *   自身硬上限兜底；诊断里没有宿主截低值。
 * - activation.result 缺席：派发成功即释放名额（与 provider 并发门同口径，宁可少限流也不漏回），
 *   在途期间树并发上限无法由插件约束，仍由宿主硬上限兜底。
 */
import { CollaborationError } from './types.ts'

export const DEFAULT_MAX_ACTIVE_DESCENDANTS = 10
export const MIN_MAX_ACTIVE_DESCENDANTS = 1

/** 插件配置 + 宿主硬上限（+ 宿主当前在跑数）的输入。 */
export interface ActiveDescendantLimits {
  /** Router 插件配置的上限（工具行 config.maxActiveDescendants，默认 10）。 */
  configured: number
  /** 宿主当前单树容量上限（capacityOf(caller).limit）；读不到或旧宿主缺席时为 undefined。 */
  hostLimit?: number
  /**
   * 宿主当前单树在跑子会话数（capacityOf(caller).running）：包括 continue 冷恢复唤醒的
   * 既有子会话。与插件占额取较大值判定活跃数（不重复相加）。
   */
  hostRunning?: number
}

function isHostLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isHostRunning(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** 判定用的活跃数：插件占额与宿主观察到的在跑数取较大值（后者覆盖 continue 唤醒的既有子会话）。 */
function activeCountOf(rootSessionId: string, limits: ActiveDescendantLimits, own: number): number {
  return isHostRunning(limits.hostRunning) ? Math.max(own, limits.hostRunning) : own
}

/** 校验插件配置的并发上限；undefined 取默认 10，非法值拒绝。 */
export function normalizeMaxActiveDescendants(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_ACTIVE_DESCENDANTS
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < MIN_MAX_ACTIVE_DESCENDANTS) {
    throw new CollaborationError('INVALID_INPUT', `maxActiveDescendants 必须是 ≥ ${MIN_MAX_ACTIVE_DESCENDANTS} 的整数（当前 ${String(value)}）`)
  }
  return value
}

/**
 * 实际生效上限：插件配置与宿主单树容量硬上限取更小值；宿主上限读不到时按插件配置
 * （宿主仍会在启动时按自己的硬上限拒绝，插件不绕过、也不擅自调高宿主设置）。
 */
export function effectiveActiveDescendantsLimit(limits: ActiveDescendantLimits): number {
  const configured = normalizeMaxActiveDescendants(limits.configured)
  return isHostLimit(limits.hostLimit) ? Math.min(configured, limits.hostLimit) : configured
}

/** 并发满时的拒绝说明（点明插件配置、宿主硬上限与实际生效值，不静默截低）。 */
export function activeDescendantLimitMessage(input: {
  rootSessionId: string
  active: number
  limits: ActiveDescendantLimits
}): string {
  const configured = normalizeMaxActiveDescendants(input.limits.configured)
  const effective = effectiveActiveDescendantsLimit(input.limits)
  const hostNote = isHostLimit(input.limits.hostLimit) && input.limits.hostLimit < configured
    ? `；宿主单树容量硬上限为 ${input.limits.hostLimit}，低于 Router 配置的 ${configured}，实际生效上限为 ${effective}（未改宿主全局设置）`
    : `（Router 配置上限 ${configured}）`
  return `派发已拒绝：同一根任务树（${input.rootSessionId}）当前已有 ${input.active} 个活跃下属，已达并发上限 ${effective}${hostNote}。请等已有子会话结束或名额回收后重试。`
}

/** 派发诊断里的并发边界（宿主硬上限低于插件配置时给模型看）。 */
export interface ActiveDescendantLimitDiagnostic {
  configured: number
  hostLimit: number
  effective: number
}

export function activeDescendantDiagnostic(limits: ActiveDescendantLimits): ActiveDescendantLimitDiagnostic | undefined {
  const configured = normalizeMaxActiveDescendants(limits.configured)
  const effective = effectiveActiveDescendantsLimit(limits)
  if (!isHostLimit(limits.hostLimit) || effective >= configured) return undefined
  return { configured, hostLimit: limits.hostLimit, effective }
}

/**
 * 一个已占用的活跃名额。spawn 在子会话启动成功后用 bindChild 关联实际 childId
 * （continue 据此判断「已活跃→不重复占用」）；release 幂等。
 */
export interface ActiveDescendantSlot {
  readonly rootSessionId: string
  readonly childId?: string
  /** 绑定子会话 ID（幂等；已释放或空 id 忽略；同一 childId 已有别的活跃名额时不覆盖）。 */
  bindChild(childId: string): void
  /** 释放名额（幂等）。 */
  release(): void
}

/** 活跃下属并发门（按可信根树标识分桶，共享单实例）。 */
export interface ActiveDescendantGate {
  /** 当前某根任务树上由本插件占用、尚未释放的名额数（只读）。 */
  activeOf(rootSessionId: string): number
  /** 判定用的活跃数：插件占用数与宿主观察在跑数取较大值。 */
  activeCount(rootSessionId: string, limits: ActiveDescendantLimits): number
  /** 是否还有名额（按实际生效上限判定）。 */
  hasRoom(rootSessionId: string, limits: ActiveDescendantLimits): boolean
  /** 某子会话是否已在该根树下占着活跃名额（continue 给已活跃者发消息不重复占）。 */
  isActive(rootSessionId: string, childId: string): boolean
  /** 占一个名额；满时抛 INVALID_INPUT（message 说明实际生效上限）；可同时关联 childId。 */
  acquire(rootSessionId: string, limits: ActiveDescendantLimits, childId?: string): ActiveDescendantSlot
  /** 当前占用快照（测试/诊断用）。 */
  snapshot(): Record<string, number>
  /** 清空全部计数（卸载/测试用）。 */
  clear(): void
}

interface SlotRecord {
  rootSessionId: string
  childId?: string
  released: boolean
}

export function createActiveDescendantGate(): ActiveDescendantGate {
  const rootSlots = new Map<string, Set<SlotRecord>>()
  const byChild = new Map<string, SlotRecord>()
  const activeOf = (rootSessionId: string): number => rootSlots.get(rootSessionId)?.size ?? 0

  const releaseSlot = (slot: SlotRecord): void => {
    if (slot.released) return
    slot.released = true
    const set = rootSlots.get(slot.rootSessionId)
    if (set !== undefined) {
      set.delete(slot)
      if (set.size === 0) rootSlots.delete(slot.rootSessionId)
    }
    if (slot.childId !== undefined && byChild.get(slot.childId) === slot) byChild.delete(slot.childId)
  }

  const bind = (slot: SlotRecord, rawChildId: unknown): void => {
    if (slot.released || typeof rawChildId !== 'string' || rawChildId.trim() === '') return
    const existing = byChild.get(rawChildId)
    if (existing !== undefined && existing !== slot && !existing.released) return
    slot.childId = rawChildId
    byChild.set(rawChildId, slot)
  }

  const toSlot = (slot: SlotRecord): ActiveDescendantSlot => ({
    rootSessionId: slot.rootSessionId,
    get childId() { return slot.childId },
    bindChild(childId: string) { bind(slot, childId) },
    release() { releaseSlot(slot) },
  })

  return {
    activeOf,
    activeCount(rootSessionId, limits) {
      return activeCountOf(rootSessionId, limits, activeOf(rootSessionId))
    },
    hasRoom(rootSessionId, limits) {
      return activeCountOf(rootSessionId, limits, activeOf(rootSessionId)) < effectiveActiveDescendantsLimit(limits)
    },
    isActive(rootSessionId, childId) {
      const slot = byChild.get(childId)
      return slot !== undefined && !slot.released && slot.rootSessionId === rootSessionId
    },
    acquire(rootSessionId, limits, childId) {
      const own = activeOf(rootSessionId)
      const current = activeCountOf(rootSessionId, limits, own)
      if (current >= effectiveActiveDescendantsLimit(limits)) {
        throw new CollaborationError('INVALID_INPUT', activeDescendantLimitMessage({ rootSessionId, active: current, limits }))
      }
      const slot: SlotRecord = { rootSessionId, released: false }
      let set = rootSlots.get(rootSessionId)
      if (set === undefined) {
        set = new Set()
        rootSlots.set(rootSessionId, set)
      }
      set.add(slot)
      if (childId !== undefined) bind(slot, childId)
      return toSlot(slot)
    },
    snapshot() {
      return Object.fromEntries([...rootSlots.entries()].map(([root, set]) => [root, set.size]))
    },
    clear() {
      rootSlots.clear()
      byChild.clear()
    },
  }
}
