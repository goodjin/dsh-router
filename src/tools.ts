/**
 * 预设树工具行入口（`@goodjin2/dsh-router/tools`，派发工具版）。
 *
 * inject ['tools', 'routerCollaboration', 'subagents']：从根实例取记录/模板存储单实例，
 * 另注入宿主子代理服务（base 全局提供 spawn 后端）——router_dispatch 经它创建子会话。
 * 注册恰好八条工具定义（buildCollaborationTools）。只 register 不 provide：工具行是
 * 纯副作用。无角色配置/角色闸；存储与服务为字段校验与执行的最终权威，失败原样
 * 成为 tool error。
 */

import Schema from '@deepseek-ai/schemastery'

import { buildCollaborationTools, type ToolDefinition } from './collaboration/tools.ts'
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
    /** 角色职责服务（共享单实例）：派发后预热缓存与落盘会话绑定。 */
    roleDuties?: Parameters<typeof buildCollaborationTools>[0]['roleDuties']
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
  /** 宿主 agents 注册表（机会式读取，见 apply）：fork 接力取来源子会话 live agent 用。 */
  get?(name: string): unknown
}

/** dataDir 缺失的告警只出一次（进程内）：配置级问题用启动级告警，不在每次派发时刷屏。 */
let warnedMissingDataDir = false

/** 注册八条协作工具；返回联合注销器交给宿主 effect 生命周期。disposal 干净。 */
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
    // fork 接力：取来源子会话当前 live（resident）的 agent。机会式读宿主 agents 服务
    // （与 entry.ts 名额看护同款）；取不到就是「来源不在运行」，由 dispatch 拒绝并说明。
    liveAgent: (childId) => {
      const registry = (ctx as { get?: (name: string) => unknown }).get?.('agents') as { get?: (id: string) => unknown } | undefined
      return registry?.get?.(childId)
    },
    // 写记录后同步刷新活跃任务视图：下一步装配上下文段时已是最新（零滞后）。
    afterWrite: ctx.routerCollaboration.activeTasks === undefined
      ? undefined
      : async (rootSessionId) => {
          await ctx.routerCollaboration.activeTasks!.refresh(rootSessionId)
        },
    childModelRuns: ctx.routerCollaboration.childModelRuns,
    roleDuties: ctx.routerCollaboration.roleDuties,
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
  })
  const disposers = definitions.map((definition) => ctx.tools.register(definition))
  return () => {
    for (const dispose of disposers) {
      (dispose as (() => void) | undefined)?.()
    }
  }
}
