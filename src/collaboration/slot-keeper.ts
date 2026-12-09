/**
 * 并发名额的看护：按用户口径（2026-12-09）定期回收「已经不在了 / 闲了太久」的名额。
 *
 * 规则：
 * - 每 30 分钟扫一次；
 * - 子会话在宿主注册表里已经找不到 → 立刻释放（它不在了）；
 * - 子会话状态 idle 且「最后一次活动」超过 5 分钟 → 释放（它闲着，不该继续占着并发）；
 * - 正常路径仍然是宿主那份结果承诺落定时立刻释放（这条只是兜底与补充）。
 *
 * 「最后一次活动」= 我们派发它的时刻 ∪ 每次观察到它 status=running 的时刻 ∪ 我们给它发消息的时刻。
 * 只依赖公开契约：ctx.agents.get(id) 返回带 status（'idle' | 'running'）的 Agent；事件 agent/status 带同样的信息。
 */

export const SLOT_SWEEP_INTERVAL_MS = 30 * 60 * 1000
export const SLOT_IDLE_RELEASE_MS = 5 * 60 * 1000

export interface SlotKeeperAgent {
  readonly status: 'idle' | 'running'
}

export interface SlotKeeperDeps {
  /** 按 childId 取活着的 agent（宿主 ctx.agents.get）；取不到 = 已经不在了。 */
  agentOf(childId: string): SlotKeeperAgent | undefined
  /** 时钟（测试注入）。 */
  now?(): number
  /** 告警日志（默认 console.warn）。 */
  warn?(message: string): void
}

interface Slot {
  childId: string
  provider: string
  model: string
  startedAt: number
  lastActiveAt: number
  release(): void
}

export interface SlotKeeper {
  /** 登记一个已占用的名额；同一 childId 重复登记以最后一次为准。 */
  track(slot: { childId: string; provider: string; model: string; release(): void }): void
  /** 记一次活动（派发、投递消息、观察到 running）。 */
  markActive(childId: string): void
  /** 释放并移除（幂等）。 */
  forget(childId: string): void
  /** 扫一遍：返回本次释放的 childId 列表（便于日志与测试）。 */
  sweep(): string[]
  /** 当前在册名额（只读快照，给面板/诊断用）。 */
  snapshot(): Array<{ childId: string; provider: string; model: string; startedAt: number; lastActiveAt: number }>
  size(): number
  dispose(): void
}

export function createSlotKeeper(deps: SlotKeeperDeps): SlotKeeper {
  const slots = new Map<string, Slot>()
  const clock = deps.now ?? (() => Date.now())
  const warn = deps.warn ?? ((message: string) => { console.warn(message) })

  const forget = (childId: string): void => {
    const slot = slots.get(childId)
    if (slot === undefined) return
    slots.delete(childId)
    slot.release()
  }

  return {
    track(slot) {
      const at = clock()
      slots.set(slot.childId, {
        childId: slot.childId,
        provider: slot.provider,
        model: slot.model,
        startedAt: at,
        lastActiveAt: at,
        release: slot.release,
      })
    },
    markActive(childId) {
      const slot = slots.get(childId)
      if (slot !== undefined) slot.lastActiveAt = clock()
    },
    forget,
    sweep() {
      const now = clock()
      const released: string[] = []
      for (const [childId, slot] of [...slots.entries()]) {
        const agent = deps.agentOf(childId)
        if (agent === undefined) {
          warn(`[dsh-router] 并发名额回收：子会话 ${childId}（${slot.provider}/${slot.model}）已不在宿主注册表，释放名额`)
          forget(childId)
          released.push(childId)
          continue
        }
        if (agent.status === 'running') {
          // 还在跑：算一次活动，不释放。
          slot.lastActiveAt = now
          continue
        }
        const idleFor = now - slot.lastActiveAt
        if (idleFor >= SLOT_IDLE_RELEASE_MS) {
          warn(`[dsh-router] 并发名额回收：子会话 ${childId}（${slot.provider}/${slot.model}）已空闲 ${Math.round(idleFor / 1000)} 秒超过阈值，释放名额`)
          forget(childId)
          released.push(childId)
        }
      }
      return released
    },
    snapshot: () => [...slots.values()].map(({ childId, provider, model, startedAt, lastActiveAt }) => ({ childId, provider, model, startedAt, lastActiveAt })),
    size: () => slots.size,
    dispose() { slots.clear() },
  }
}
