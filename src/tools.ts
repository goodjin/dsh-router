/**
 * 预设树工具行入口（`@goodjin2/dsh-router/tools`，派发工具版）。
 *
 * inject ['tools', 'routerCollaboration', 'subagents']：从根实例取记录/模板存储单实例，
 * 另注入宿主子代理服务（base 全局提供 spawn 后端）——router_dispatch 经它创建子会话。
 * 注册工具定义（buildCollaborationTools）：派发 + 记录/角色 CRUD + 压缩 + 无关新任务分流
 * router_open_session。只 register 不 provide：工具行是纯副作用。无角色配置/角色闸；存储与服务为
 * 字段校验与执行的最终权威，失败原样成为 tool error。
 */

import Schema from '@deepseek-ai/schemastery'

import { buildCollaborationTools, type ToolDefinition } from './collaboration/tools.ts'
import type { OpenSessionDeps, SessionKind } from './collaboration/open-session.ts'
import { createChildIdReserver } from './collaboration/child-id.ts'
import type { ChildModelRun } from './collaboration/model-switch.ts'
import type { BreakerTable } from './collaboration/circuit-breaker.ts'
import type { ModelCatalogLookup } from './collaboration/reasoning-effort.ts'
import type { QuotaService } from './collaboration/quota.ts'

/** 本入口的插件名（诊断显示用；装载行的 name 是带子路径说明符）。 */
export const name = 'router-tools'

export const inject = ['tools', 'routerCollaboration', 'subagents'] as const

/**
 * 行配置：无。保留 Config（空对象）以与宿主行校验一致（check-host-rows 对无 config 行
 * 按「跳过校验」处理，但导出 Config 让形状显式、可测）。
 */
export const Config = Schema.object({})

/** 本入口需要的宿主面（窄接口）。 */
interface ToolsContext {
  tools: {
    register(definition: ToolDefinition): unknown
  }
  routerCollaboration: {
    records: Parameters<typeof buildCollaborationTools>[0]['records']
    roles: Parameters<typeof buildCollaborationTools>[0]['roles']
    /** 活跃任务视图缓存（共享单实例）；缺席时写后不刷新，上下文段靠后台刷新自愈。 */
    activeTasks?: { refresh(rootSessionId: string): Promise<unknown> }
    /** 本次入口 apply 的子会话候选游标；缺席时派发不登记自动切换。 */
    childModelRuns?: Map<string, ChildModelRun>
    /** 派发起点随机源（共享单实例）：混入单调计数 + 时间戳 + Math.random。 */
    nextDispatchRandom?: () => number
    /** 模型熔断表（共享单实例）：派发时跳过熔断中的候选。 */
    modelBreakers?: BreakerTable
    /** 角色职责服务（共享单实例）：派发后预热缓存与落盘会话绑定；另提供 kind() 会话种类判据。 */
    roleDuties?: Parameters<typeof buildCollaborationTools>[0]['roleDuties'] & {
      kind(sessionId: string): 'child' | 'root' | 'unknown'
    }
    /** 插件数据根（共享）：按它建子会话 ID 发号器；读不到就不预分配。 */
    dataDir?: string
    /**
     * 宿主模型目录（可选）：派发时判定候选是否支持中等推理强度。
     * 取用器形式——调用时取值，llm 晚注入也能取到；缺席/读不到就不传强度。
     */
    getLlm?: ModelCatalogLookup
    /** 宿主模型目录（可选）：派发按级别选模型的候选全集；读不到就拒绝派发并说明。 */
    modelCatalog?: () => import('./collaboration/model-catalog.ts').ModelCatalogReaderFace | undefined
    /** 模型能力级别标签存储（可选）：显式标签 + 预填；缺席按「无显式标签、无预填」处理。 */
    modelLevels?: { read(): Promise<import('./collaboration/model-levels.ts').ModelLevelsRead> }
    /** 额度快照服务（共享单实例，可选）：派发时把「额度不足」的候选剔掉；缺席就不做额度过滤。 */
    modelQuotas?: QuotaService
  }
  subagents?: Parameters<typeof buildCollaborationTools>[0]['subagents']
  /**
   * 宿主提问浮窗服务（可选）：router_open_session 弹窗用它；缺席时该工具以 NO_QUESTIONS 拒绝。
   * 取用器形式——调用时取值，服务晚注入/重启后也能取到；卸载置 undefined 不留旧引用。
   */
  userQuestions?: () => import('./collaboration/open-session.ts').UserQuestionsFace | undefined
  /**
   * 宿主会话控制器（可选）：router_open_session 建会话/改标题/投消息用它；缺席时以 NO_CONTROLLER 拒绝。
   * 取用器形式，调用时取值；卸载置 undefined 不留旧引用。
   */
  sessionController?: () => import('./collaboration/open-session.ts').SessionControllerFace | undefined
  /**
   * 宿主工作区注册表（可选）：router_open_session 判定新会话落在哪个工作区；缺席时退回默认 cwd。
   * 取用器形式，调用时取值；卸载置 undefined 不留旧引用。
   */
  workspaceRegistry?: () => import('./collaboration/open-session.ts').WorkspaceRegistryFace | undefined
}

/** dataDir 缺失的告警只出一次（进程内）：配置级问题用启动级告警，不在每次派发时刷屏。 */
let warnedMissingDataDir = false

/** 注册十条协作工具（含 router_open_session）；返回联合注销器交给宿主 effect 生命周期。disposal 干净。 */
export function apply(ctx: ToolsContext): () => void {
  const dataDir = ctx.routerCollaboration.dataDir
  if (typeof dataDir !== 'string' || dataDir === '') {
    if (!warnedMissingDataDir) {
      warnedMissingDataDir = true
      console.warn('[dsh-router] collaboration dataDir 未配置：子会话 ID 不预分配，职责绑定退回「启动后绑定」时序（子会话首轮不保证拿到职责段）。')
    }
  }
  const definitions = buildCollaborationTools({
    records: ctx.routerCollaboration.records,
    roles: ctx.routerCollaboration.roles,
    subagents: ctx.subagents,
    // 写记录后同步刷新活跃任务视图：下一步装配上下文段时已是最新（零滞后）。
    afterWrite: ctx.routerCollaboration.activeTasks === undefined
      ? undefined
      : async (rootSessionId) => {
          await ctx.routerCollaboration.activeTasks!.refresh(rootSessionId)
        },
    childModelRuns: ctx.routerCollaboration.childModelRuns,
    roleDuties: (() => {
      const duties = ctx.routerCollaboration.roleDuties
      if (duties === undefined) return undefined
      // 派发侧只用 binding 的 prime/bind/unbind；kind() 是协作上下文面独有的判据。
      return {
        prime: duties.prime.bind(duties),
        bind: duties.bind.bind(duties),
        unbind: duties.unbind?.bind(duties),
      }
    })(),
    // 子会话 ID 预分配：绑定与职责赶在启动前落定（序号落盘，只增不复用）。
    childIds: typeof dataDir === 'string' && dataDir !== ''
      ? createChildIdReserver({ dataDir })
      : undefined,
    modelBreakers: ctx.routerCollaboration.modelBreakers,
    llm: ctx.routerCollaboration.getLlm,
    modelCatalog: ctx.routerCollaboration.modelCatalog,
    modelLevels: ctx.routerCollaboration.modelLevels,
    modelWeights: (ctx.routerCollaboration as { modelWeights?: Parameters<typeof buildCollaborationTools>[0]['modelWeights'] }).modelWeights,
    concurrency: (ctx.routerCollaboration as { providerConcurrency?: { gate: Parameters<typeof buildCollaborationTools>[0]['concurrency'] } }).providerConcurrency?.gate,
    slotKeeper: (ctx.routerCollaboration as { slotKeeper?: Parameters<typeof buildCollaborationTools>[0]['slotKeeper'] }).slotKeeper,
    modelQuotas: ctx.routerCollaboration.modelQuotas,
    // 派发起点随机源：混入实例级单调计数 + 时间戳 + Math.random，让连续多次派发落到
    // 不同起点（默认 Math.random 只是兜底；测试注入自己的 random 钉死起点）。
    random: ctx.routerCollaboration.nextDispatchRandom,
    // 无关新任务分流工具（router_open_session）的机会式依赖：取用器形式，调用时读 live 值。
    openSession: {
      records: ctx.routerCollaboration.records,
      afterWrite: ctx.routerCollaboration.activeTasks === undefined
        ? undefined
        : async (rootSessionId: string) => {
            await ctx.routerCollaboration.activeTasks!.refresh(rootSessionId)
          },
      kindOf: (sessionId: string): SessionKind =>
        ctx.routerCollaboration.roleDuties?.kind(sessionId) ?? 'unknown',
      userQuestions: ctx.userQuestions?.(),
      sessionController: ctx.sessionController?.(),
      workspaceRegistry: ctx.workspaceRegistry?.(),
    },
  })
  const disposers = definitions.map((definition) => ctx.tools.register(definition))
  return () => {
    for (const dispose of disposers) {
      (dispose as (() => void) | undefined)?.()
    }
  }
}
