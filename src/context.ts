/**
 * 预设树上下文行入口（`@goodjin2/dsh-router/context`，方案 B 会话级固定规则，2026-12-22 起）。
 *
 * inject ['systemPrompt', 'routerCollaboration']：经官方 systemPrompt.section 注册**唯一一条**
 * complete 段 `router-rules`（order 沿用行配置，默认 100，interpolate:false）。它不再走
 * systemPrompt.context（那是每步重算的运行时快照）；也不再每步读手册 / 角色 / 任务 / 绑定。
 *
 * 组装回调只做一件事：按当次组装的当前会话 ID（`assembly.agent.id`）取该会话的固定规则快照
 * 最终文本（快照正文 + 已采纳的安全收紧文本），由 session-rules 服务同步返回：
 * - 快照不存在时由 session-rules 懒生成一次（只用启动时同步缓存的手册与角色目录），写盘后固定；
 * - 安全收紧文本只在收紧集合变大时更新一次；
 * - 缺 agent.id 或快照不可用时返回固定常量（协作目录 + 「规则快照不可用，用工具查记录」）。
 *
 * 因为是 complete 段，宿主组装结果只保留这一段（同预设的根会话与子会话一样）；预设 persona 行
 * 已去掉 complete:true，中性身份句写进了快照正文。段文本正常步骤不变 → 宿主不会追加新系统消息；
 * 刷新或安全收紧时宿主走整段替换（带 supersession 通知），该会话前缀失效一次后重新稳定。
 */

import Schema from '@deepseek-ai/schemastery'

import { unavailableRulesText } from './collaboration/context.ts'

/** 本入口的插件名（诊断显示用）。 */
export const name = 'router-context'

export const inject = ['systemPrompt', 'routerCollaboration'] as const

/** 行配置：规则段在系统提示词里的排序。 */
export interface RouterContextConfig {
  order?: number
}

export const Config: ReturnType<typeof Schema.object> = Schema.object({
  // order 是行加载时一次性给定的静态值，不做运行时更新，故不用 .volatile()
  // （volatile 会把值包成 { get(), [write]() } 引用对象，导致 typeof number 检查
  // 永远失败、order 被回退到默认 100）。
  order: Schema.number().default(100),
})

/** 官方 AssembleContext 的最小面：dsh-agent 注入当前 agent（含公开只读 id）。 */
interface AssembleContextLike {
  agent?: { id?: unknown }
}

interface SectionEntry {
  name: string
  order: number
  complete: true
  /**
   * 整段当字面文本、不参与宿主变量插值（宿主 `interpolate === false` 即不解析 `{{…}}`）。
   * 快照里含会话 ID、手册、角色目录等不可信动态文本，其中可能混入 `{{…}}`，被宿主当成
   * 非法变量引用会抛致命错、炸掉整轮组装。本段没有任何 `{{…}}` 占位意图，故一律关插值。
   */
  interpolate: false
  text(assembly?: unknown): string
}

interface SystemPromptFace {
  section(entry: SectionEntry): unknown
}

interface RouterCollaborationFace {
  dataDir: string
  /** 会话级规则快照服务（共享单实例）：textFor 同步返回最终文本。缺席时降级为固定常量。 */
  sessionRules?: SessionRulesFace
  /** 前缀与缓存统计服务（共享单实例）；监听只在本预设作用域注册，不挂根服务。 */
  prefixStats?: PrefixStatsFace
}

/** prefix-stats 的窄面（测试可注入同形状假对象）。 */
interface PrefixStatsFace {
  observeRequest(options: unknown): void
  observeSessionEvent(session: unknown, event: unknown): void
}

/** session-rules 的窄面（测试可注入同形状假对象）。 */
interface SessionRulesFace {
  textFor(sessionId: string): string
}

/** 从当次组装上下文取真实当前会话 ID（agent.id）；取不到返回 undefined。 */
function currentSessionId(assembly: unknown): string | undefined {
  if (typeof assembly !== 'object' || assembly === null) return undefined
  const agent = (assembly as AssembleContextLike).agent
  if (typeof agent !== 'object' || agent === undefined) return undefined
  const id = (agent as { id?: unknown }).id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/** 注册固定规则段 + 预设作用域的前缀统计监听；返回注销器交给宿主 effect 生命周期。 */
export function apply(ctx: ContextHost, config: RouterContextConfig): () => void {
  const order = typeof config.order === 'number' && Number.isFinite(config.order) ? config.order : 100
  const dataDir = ctx.routerCollaboration.dataDir
  const fallback = unavailableRulesText(dataDir)
  const listenerOffs: Array<() => void> = []
  const stats = ctx.routerCollaboration.prefixStats
  if (stats !== undefined && typeof ctx.on === 'function') {
    try {
      const offStream = ctx.on('llm/stream', (options: unknown, next: () => unknown) => {
        try { stats.observeRequest(options) } catch { /* 统计失败不影响模型调用 */ }
        return next()
      })
      if (typeof offStream === 'function') listenerOffs.push(offStream as () => void)
    } catch { /* 宿主不支持该事件：跳过统计监听，不影响规则段 */ }
    try {
      const offEvent = ctx.on('session/event', (session: unknown, event: unknown) => {
        try { stats.observeSessionEvent(session, event) } catch { /* 统计失败不影响会话事件 */ }
      })
      if (typeof offEvent === 'function') listenerOffs.push(offEvent as () => void)
    } catch { /* 同上 */ }
  }

  const dispose = ctx.systemPrompt.section({
    name: 'router-rules',
    order,
    complete: true,
    interpolate: false,
    text: (assembly: unknown) => {
      const sessionId = currentSessionId(assembly)
      if (sessionId === undefined) return fallback
      try {
        return ctx.routerCollaboration.sessionRules?.textFor(sessionId) ?? fallback
      } catch {
        return fallback
      }
    },
  })
  return () => {
    for (const off of listenerOffs) {
      try { off() } catch { /* 注销失败不影响其余清理 */ }
    }
    (dispose as (() => void) | undefined)?.()
  }
}

interface ContextHost {
  systemPrompt: SystemPromptFace
  routerCollaboration: RouterCollaborationFace
  /** Cordis 事件订阅（预设作用域）：llm/stream 与 session/event。缺席时跳过统计监听。 */
  on?(event: string, listener: (...args: any[]) => unknown, options?: unknown): unknown
}

