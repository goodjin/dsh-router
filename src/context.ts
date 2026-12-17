/**
 * 预设树上下文行入口（`@goodjin2/dsh-router/context`，轻量协作版，计划 Task 2B）。
 *
 * inject ['systemPrompt', 'routerCollaboration']：经官方 systemPrompt.context 注册一段
 * 动态上下文「router-collaboration」，text 回调在组装期收当次 AssembleContext（dsh-agent
 * 注入当前 agent）。当前会话 ID 取自 `assembly.agent.id`（真实 Agent 公共上下文，不猜
 * ctx.agent/根 id、不扫历史、不建可变全局 currentSession）；与共享 dataDir 一起交给纯
 * 构建器 buildCollaborationContext 产出面向模型的文本。
 *
 * 这一段还按会话贡献「你的角色与职责」：被派发的子会话在这里拿到自己的角色职责（职责
 * 不再拼在派发初始指令里）。职责解析是异步的（盘上会话绑定 → 分工记录 → 角色模板），
 * text() 是同步回调：命中缓存即渲染，没有就后台解析一次、这一拍宁缺勿错（不渲染）。
 *
 * 根会话 ID 同步取（roleDuties.rootSessionId，盘上绑定文件；与 kind() 同一条 lstat 路径）：
 * 子会话注入真值（「你的根；本会话 ID」），根会话注入「rootSessionId = 本会话 ID」，
 * 取不到宁缺勿错——交给纯构建器按会话种类渲染（见 collaboration/context.ts）。
 *
 * 活跃任务视图按**根会话 ID**取：视图缓存以根会话 ID 为键，子会话与 Router 查的是同一份
 * （子会话按自己的会话 ID 查不到，会显示「没有活跃任务」）。根会话的本会话 ID 就是根会话 ID，
 * 行为不变；会话种类还没查清时按本会话 ID 查（宁缺勿错）。
 *
 * 没有职责段的会话（根会话 / Router 会话）拿的是 **Router 手册**：内容来自固定名文件
 * `<dataDir>/collaboration/prompts/router.md`（用户可改，改完 TTL 内或重启后生效），
 * 读文件失败就用内存里的内置默认渲染、不改盘（见 collaboration/router-prompt.ts）。
 *
 * 缺少宿主 agent 面（assembly.agent 缺席）时不臆造会话身份：产出一段诊断说明（列出工具
 * 与协作目录、提示当前会话 ID 不可用），绝不抛（组装路径抛错会炸整轮对话）。
 *
 * 注意宿主 SystemPrompt.context 对非有限 order 直接 TypeError，order 必须给。
 */

import Schema from '@deepseek-ai/schemastery'

import { buildCollaborationContext } from './collaboration/context.ts'
import type { ActiveTaskCache, ActiveTaskView } from './collaboration/active-tasks.ts'
import type { RoleDuty, SessionKind } from './collaboration/role-duty.ts'
import { createRouterPromptService, type RouterPromptService } from './collaboration/router-prompt.ts'

/** 本入口的插件名（诊断显示用）。 */
export const name = 'router-context'

export const inject = ['systemPrompt', 'routerCollaboration'] as const

/** 行配置：上下文段在 runtime context 里的排序 + 角色清单缓存刷新间隔。 */
export interface RouterContextConfig {
  order?: number
  rolesTtlMs?: number
}

export const Config = Schema.object({
  // order 是行加载时一次性给定的静态值，不做运行时更新，故不用 .volatile()
  // （volatile 会把值包成 { get(), [write]() } 引用对象，导致 typeof number 检查
  // 永远失败、order 被回退到默认 100）。
  order: Schema.number().default(100),
  // 角色清单缓存的刷新间隔（毫秒）：text() 是同步回调，不能 await 异步 list()——
  // 采用缓存 + 过期后台刷新；0 表示每次组装都 kick 一次刷新（测试用）。
  rolesTtlMs: Schema.number().default(30_000),
})

/** 官方 AssembleContext 的最小面：dsh-agent 注入当前 agent（含公开只读 id）。 */
interface AssembleContextLike {
  agent?: { id?: unknown }
}

interface ContextEntry {
  name: string
  order: number
  text(assembly?: unknown): string
  /**
   * 整段当字面文本、不参与宿主变量插值（宿主 `interpolate === false` 即不解析 `{{…}}`）。
   * 本段注入了会话 ID、任务描述、角色摘要等不可信动态文本，其中任一字段都可能混入
   * `{{…}}`（如接口配置输出 `{{InterfaceName: tun0 …}}`），被宿主当成非法变量引用来解析
   * 会抛致命错、炸掉整轮组装。本段没有任何 `{{…}}` 变量占位意图，故一律关插值兜住。
   */
  interpolate?: false
}

interface SystemPromptFace {
  context(entry: ContextEntry): unknown
}

interface RouterCollaborationFace {
  dataDir: string
  /** 角色模板存储（共享单实例）；缺席或不可调用时角色段降级为「暂不可用」。 */
  roles?: { list(): Promise<Array<{ name: string; description: string }>> }
  /** 活跃任务视图缓存（共享单实例）；缺席时任务段降级为「加载中」。 */
  activeTasks?: ActiveTaskCache
  /**
   * 角色职责缓存（共享单实例）：被派发的子会话按会话取自己的角色职责，注入系统提示词。
   * 缺席时不注入职责段（非派发会话本来就没有职责段）。
   */
  roleDuties?: {
    get(sessionId: string): RoleDuty | undefined
    refresh(sessionId: string): Promise<RoleDuty | undefined>
    /** 会话种类（判据＝盘上的会话绑定文件）：child / root / unknown。 */
    kind(sessionId: string): SessionKind
    refreshKind?(sessionId: string): Promise<SessionKind>
    /**
     * 同步取根会话 ID（渲染期可用）：子会话读盘上绑定文件；根会话（绑定文件确认不在）、
     * 读不了、坏文件 → undefined。与 kind() 同款语义：同步、宁缺勿错、绝不抛。
     */
    rootSessionId?(sessionId: string): string | undefined
  }
  /**
   * Router 手册服务（共享单实例）：固定名文件 collaboration/prompts/router.md 的内容
   * 与 TTL 缓存。缺席时本行按 dataDir 自建一份（读不到就渲染内置默认）。
   */
  routerPrompt?: RouterPromptService
}

/** 从当次组装上下文取真实当前会话 ID（agent.id）；取不到返回 undefined。 */
function currentSessionId(assembly: unknown): string | undefined {
  if (typeof assembly !== 'object' || assembly === null) return undefined
  const agent = (assembly as AssembleContextLike).agent
  if (typeof agent !== 'object' || agent === undefined) return undefined
  const id = (agent as { id?: unknown }).id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * 缺 agent 面时的诊断文本：不臆造会话身份，仍给出工具与协作目录。
 *
 * **不注入手册**：判据是「这个会话有没有绑定文件」，缺 agent 面就不知道当前会话是谁，
 * 无法确认它是根会话——按宁缺勿错不注入（宁可少一段，也别把 Router 手册注进子会话）。
 */
function diagnosticText(dataDir: string): string {
  // 复用纯构建器的目录/工具段：以占位 sessionId 调用，再把「当前会话 ID」改写成不可用。
  const base = buildCollaborationContext({ sessionId: 'unknown', dataDir })
  return base.replace('当前会话 ID：unknown', '当前会话 ID：不可用（宿主未在本次组装中提供 agent 面；不要臆造 rootSessionId，向上级会话询问）')
}

/** 注册协作上下文；返回注销器交给宿主 effect 生命周期。 */
export function apply(ctx: ContextHost, config: RouterContextConfig): () => void {
  const order = typeof config.order === 'number' && Number.isFinite(config.order) ? config.order : 100
  const ttlMs = typeof config.rolesTtlMs === 'number' && Number.isFinite(config.rolesTtlMs) && config.rolesTtlMs >= 0
    ? config.rolesTtlMs
    : 30_000
  const dataDir = ctx.routerCollaboration.dataDir

  // Router 手册服务：优先用共享单实例（根服务行建的那份，缓存唯一）；缺席时按 dataDir
  // 自建一份（读不到文件就用内存里的内置默认渲染，不改盘）。
  const routerPrompt: RouterPromptService =
    ctx.routerCollaboration.routerPrompt ?? createRouterPromptService({ dataDir })

  // 角色清单缓存：text() 是同步回调，不能 await list()——过期即后台刷新（fire-and-forget
  // 就地兜底，绝不留 unhandled rejection），本轮先用缓存值渲染。
  const cache: {
    value: ReadonlyArray<{ name: string; description: string }> | undefined
    at: number
    loading: boolean
  } = { value: undefined, at: -Infinity, loading: false }
  const refresh = async (): Promise<void> => {
    if (cache.loading) return
    cache.loading = true
    try {
      const list = ctx.routerCollaboration.roles?.list
      if (typeof list !== 'function') {
        // 角色存储缺席：保持 undefined（「暂不可用」），但仍记录时间避免每次组装空转。
        cache.at = Date.now()
        return
      }
      cache.value = await list.call(ctx.routerCollaboration.roles)
      cache.at = Date.now()
    } catch {
      // 读取失败：保留上一份缓存（没有则维持「暂不可用」），退避到当前时刻。
      cache.at = Date.now()
    } finally {
      cache.loading = false
    }
  }
  const kickIfStale = (): void => {
    if (cache.loading) return
    if (Date.now() - cache.at < ttlMs) return
    void refresh()
  }
  kickIfStale()

  const dispose = ctx.systemPrompt.context({
    name: 'router-collaboration',
    order,
    interpolate: false,
    text: (assembly: unknown) => {
      kickIfStale()
      // Router 手册：过期就后台刷新一次（fire-and-forget 就地兜底），本轮仍用缓存值渲染。
      if (routerPrompt.isStale()) {
        void routerPrompt.refresh().catch(() => {})
      }
      const sessionId = currentSessionId(assembly)
      if (sessionId === undefined) return diagnosticText(dataDir)
      // 角色职责（被派发的子会话才有）：同步读缓存；没有就后台解析一次（fire-and-forget），
      // 这一拍宁缺勿错——不渲染职责段，绝不穿透组装路径。
      let duty: RoleDuty | undefined
      try {
        duty = ctx.routerCollaboration.roleDuties?.get(sessionId)
        if (duty === undefined && ctx.routerCollaboration.roleDuties !== undefined) {
          void ctx.routerCollaboration.roleDuties.refresh(sessionId).catch(() => {})
        }
      } catch {
        duty = undefined
      }
      // 会话种类（判据＝盘上的会话绑定文件，不是职责缓存）：'root' 才注入手册，
      // 'child'/'unknown' 一律不注入手册——子会话一个字都不许看到 Router 手册。
      let kind: SessionKind = 'unknown'
      try {
        kind = ctx.routerCollaboration.roleDuties?.kind(sessionId) ?? 'unknown'
        if (kind === 'unknown' && ctx.routerCollaboration.roleDuties !== undefined) {
          const refreshKind = ctx.routerCollaboration.roleDuties.refreshKind
          if (typeof refreshKind === 'function') {
            void refreshKind.call(ctx.routerCollaboration.roleDuties, sessionId).catch(() => {})
          }
        }
      } catch {
        kind = 'unknown'
      }
      // 根会话 ID（同步读盘上绑定文件；只有子会话有绑定文件才有值）：根会话 / unknown /
      // 读盘失败都取不到 → 传 undefined，由纯构建器按会话种类宁缺勿错渲染（root 注入
      // 「rootSessionId = 本会话 ID」，取不到的不臆造根）。绝不穿透组装路径。
      let rootSessionId: string | undefined
      try {
        rootSessionId = ctx.routerCollaboration.roleDuties?.rootSessionId?.(sessionId)
      } catch {
        rootSessionId = undefined
      }
      // 活跃任务视图：同步读缓存；写操作后由 tools/dispatch 行刷新过，通常已是最新。
      // **子会话按 rootSessionId 查**（视图缓存以根会话 ID 为键，与 Router 查的是同一份，
      // 否则子会话按自己的会话 ID 查不到、只能显示「没有活跃任务」）；根会话与还没查清的
      // 仍按本会话 ID 查（根会话的本会话 ID 就是根会话 ID，行为不变）。
      // 缓存没有（刚启动/首次装配）就后台刷一次（fire-and-forget 就地兜底），本轮渲染「加载中」。
      const taskKey =
        kind === 'child' && typeof rootSessionId === 'string' && rootSessionId !== ''
          ? rootSessionId
          : sessionId
      let tasks: readonly ActiveTaskView[] | undefined
      try {
        tasks = ctx.routerCollaboration.activeTasks?.get(taskKey)
        if (tasks === undefined && ctx.routerCollaboration.activeTasks !== undefined) {
          ctx.routerCollaboration.activeTasks.refresh(taskKey).catch(() => {})
        }
      } catch {
        tasks = undefined // 读缓存失败按「加载中」渲染，绝不穿透组装路径
      }
      const isRoot = kind === 'root'
      return buildCollaborationContext({
        sessionId,
        dataDir,
        roles: cache.value,
        tasks,
        duty,
        sessionKind: kind,
        rootSessionId,
        // Router 手册：**只有确认是根会话（kind === 'root'）才注入**。
        // 子会话（'child'）与还没查清的（'unknown'）一律不注入。
        routerPrompt: isRoot ? routerPrompt.get() : undefined,
        routerPromptPath: isRoot ? routerPrompt.path : undefined,
      })
    },
  })
  return () => {
    (dispose as (() => void) | undefined)?.()
  }
}

interface ContextHost {
  systemPrompt: SystemPromptFace
  routerCollaboration: RouterCollaborationFace
}
