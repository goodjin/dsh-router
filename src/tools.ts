/**
 * 预设树工具行入口（`@goodjin2/dsh-router/tools`，派发工具版）。
 *
 * inject ['tools', 'routerCollaboration', 'subagents']：从根实例取记录/模板存储单实例，
 * 另注入宿主子代理服务（base 全局提供 spawn 后端）——router_dispatch 经它创建子会话。
 * 注册工具定义（buildCollaborationTools）：派发 + 记录/角色 CRUD + 压缩 + 无关新任务分流
 * router_open_session。只 register 不 provide：工具行是纯副作用。无角色配置/角色闸；存储与服务为
 * 字段校验与执行的最终权威，失败原样成为 tool error。
 *
 * router_open_session 依赖的宿主服务（userQuestions、sessionController、workspaceRegistry）不进
 * 必需 inject：宿主不保证它们存在，进了就会让整条工具行（含其余九条工具）装载失败。它们在 apply
 * 里各自 ctx.inject 回调，捕获成可变引用——服务晚注入也取得到，卸载置 undefined（身份守卫），
 * 工具执行时才读引用；缺服务时该工具以明确错误码拒绝，其余工具照常注册。
 */

import Schema from '@deepseek-ai/schemastery'

import { buildCollaborationTools, type ToolDefinition } from './collaboration/tools.ts'
import type { OpenSessionDeps, SessionControllerFace, SessionKind, UserQuestionsFace, WorkspaceRegistryFace } from './collaboration/open-session.ts'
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
export const Config: ReturnType<typeof Schema.object> = Schema.object({})

/** 本入口需要的宿主面（窄接口）。 */
interface ToolsContext {
  tools: {
    register(definition: ToolDefinition): unknown
  }
  routerCollaboration: {
    records: Parameters<typeof buildCollaborationTools>[0]['records']
    roles: Parameters<typeof buildCollaborationTools>[0]['roles']
    /** 会话级规则快照服务（共享单实例）；缺席时派发/分流不写快照（留给懒生成）。 */
    sessionRules?: Parameters<typeof buildCollaborationTools>[0]['sessionRules']
    /** 前缀统计（共享单实例）：自交接因 <50% 被拒与 compactionId 登记。 */
    prefixStats?: {
      noteSelfHandoffRejected(sessionId: string | undefined): void
      noteSelfCompactionId(sessionId: string | undefined, compactionId: string): void
    }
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
    /** 设置新建子会话的固定标题（可选）；失败只随派发结果说明，不拦派发。 */
    renameChildTitle?: Parameters<typeof buildCollaborationTools>[0]['renameChildTitle']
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
}

/** dataDir 缺失的告警只出一次（进程内）：配置级问题用启动级告警，不在每次派发时刷屏。 */
let warnedMissingDataDir = false

/**
 * router_open_session 的三个宿主服务（机会式依赖）：用 ctx.inject 回调捕获成可变引用。
 * cordis 的 ctx.inject(deps, cb) 是 plugin({inject, apply: cb})——依赖全部就绪才回调；宿主不保证
 * 它们存在，所以不能进工具行的必需 inject（否则缺任一就整行装载失败、十个工具全注册不上），
 * 也不能直接读 ctx 未注入属性（cordis 会抛 cannot get property without inject）。
 * 照 entry.ts 对 sessionController 的写法：每个服务一个 inject fiber，回调里把 live 值写进闭包；
 * fiber 卸载（服务消失/切换）时按身份守卫置空；服务晚注入（重启后宿主注册）也取得到。
 * 工具执行时读引用：缺 userQuestions → NO_QUESTIONS；缺 sessionController → NO_CONTROLLER；
 * 缺 workspaceRegistry → 退回只用 cwd；缺 kindOf → 按 unknown 处理（KIND_UNKNOWN，不跳过判定）。
 */
interface OpenSessionFaces {
  userQuestions: UserQuestionsFace | undefined
  sessionController: SessionControllerFace | undefined
  workspaceRegistry: WorkspaceRegistryFace | undefined
}

/** 注册十条协作工具（含 router_open_session）；返回联合注销器交给宿主 effect 生命周期。disposal 干净。 */
export function apply(ctx: ToolsContext): () => void {
  const dataDir = ctx.routerCollaboration.dataDir
  if (typeof dataDir !== 'string' || dataDir === '') {
    if (!warnedMissingDataDir) {
      warnedMissingDataDir = true
      console.warn('[dsh-router] collaboration dataDir 未配置：子会话 ID 与规则快照无法在启动前落盘，派发会被拒绝。')
    }
  }
  // router_open_session 的三个宿主服务：机会式注入。每个服务一个 inject fiber，回调里把 live
  // 值写进闭包 faces；fiber 卸载时按身份守卫置空（不误清新注入的引用）。服务缺席时 face 保持
  // undefined——工具执行时才报 NO_QUESTIONS / NO_CONTROLLER / 退回 cwd，注册不受影响。
  const faces: OpenSessionFaces = { userQuestions: undefined, sessionController: undefined, workspaceRegistry: undefined }
  const openSessionFibers: Array<{ dispose?: () => void | Promise<void> }> = []
  const inject = (ctx as { inject?: (deps: string[], cb: (child: unknown) => unknown) => unknown }).inject
  type ServiceKey = 'userQuestions' | 'sessionController' | 'workspaceRegistry'
  for (const key of ['userQuestions', 'sessionController', 'workspaceRegistry'] as ServiceKey[]) {
    const fiber = inject?.([key], (child) => {
      const value = (child as Record<string, unknown>)[key]
      if (value !== undefined && value !== null) faces[key] = value as never
      // per-inject 清理：挂在这个 inject 回调自己的 child 上（照 entry.ts 对 sessionController 的
      // 写法）——fiber 随服务消失/切换而卸载，disposer 随之执行；身份守卫避免误清新注入的引用。
      const injected = value
      const childCtx = child as { effect?: (factory: () => unknown) => unknown }
      childCtx.effect?.(() => () => {
        if ((faces[key] as unknown) === injected) faces[key] = undefined
      })
    })
    if (typeof fiber === 'object' && fiber !== null) openSessionFibers.push(fiber as { dispose?: () => void | Promise<void> })
  }

  // tokenMeter 是可选宿主服务（router_compact 的缩减估算优先用它；缺席用本地 cjk-4 估算）。
  let tokenMeterFace: { estimateMessage?: (message: unknown) => number } | undefined
  const meterFiber = inject?.(['tokenMeter'], (child) => {
    const value = (child as { tokenMeter?: { estimateMessage?: (message: unknown) => number } }).tokenMeter
    if (value !== undefined && typeof value.estimateMessage === 'function') tokenMeterFace = value
    const injected = value
    const childCtx = child as { effect?: (factory: () => unknown) => unknown }
    childCtx.effect?.(() => () => {
      if (tokenMeterFace === injected) tokenMeterFace = undefined
    })
  })
  if (typeof meterFiber === 'object' && meterFiber !== null) openSessionFibers.push(meterFiber as { dispose?: () => void | Promise<void> })

  const definitions = buildCollaborationTools({
    records: ctx.routerCollaboration.records,
    roles: ctx.routerCollaboration.roles,
    subagents: ctx.subagents,
    sessionRules: ctx.routerCollaboration.sessionRules,
    onBelowThresholdRejected: (sessionId) => { ctx.routerCollaboration.prefixStats?.noteSelfHandoffRejected(sessionId) },
    onSelfCompaction: (sessionId, compactionId) => { ctx.routerCollaboration.prefixStats?.noteSelfCompactionId(sessionId, compactionId) },
    tokenMeter: () => tokenMeterFace,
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
    renameChildTitle: ctx.routerCollaboration.renameChildTitle,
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
    // 无关新任务分流工具（router_open_session）：服务在上方三个 ctx.inject 回调里捕获，
    // 这里只给不依赖宿主服务的那些面（records / kindOf / 新建后冻结根会话规则快照 / faces 取值器）。
    openSession: {
      records: ctx.routerCollaboration.records,
      kindOf: (sessionId: string): SessionKind =>
        ctx.routerCollaboration.roleDuties?.kind(sessionId) ?? 'unknown',
      onSessionCreated: async (sessionId: string) => {
        const rules = ctx.routerCollaboration.sessionRules
        if (rules === undefined) return
        try {
          const result = await rules.freezeRoot(sessionId)
          if (!result.ok) {
            console.warn('[dsh-router] open-session root rules freeze failed (lazy generation will retry):', result.message ?? 'unknown')
          }
        } catch (error) {
          console.warn('[dsh-router] open-session root rules freeze failed (lazy generation will retry):', error instanceof Error ? error.message : String(error))
        }
      },
      faces: faces,
    },
  })
  const disposers = definitions.map((definition) => ctx.tools.register(definition))

  return () => {
    for (const dispose of disposers) {
      (dispose as (() => void) | undefined)?.()
    }
    // 机会式注入的 fiber 随工具行一并卸载（照 entry.ts 的 fibers 收尾）；fiber 卸载时它上面的
    // child effect disposer 逆序执行，faces 不留旧引用。
    for (const fiber of openSessionFibers) {
      try {
        const result = fiber.dispose?.()
        if (result !== undefined) void Promise.resolve(result).catch(() => { /* 异步卸载失败不影响其余清理 */ })
      } catch {
        /* 清理失败不影响其余注销器 */
      }
    }
  }
}
