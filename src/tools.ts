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
import { DEFAULT_MAX_DEPTH } from './collaboration/dispatch.ts'
import {
  DEFAULT_MAX_ACTIVE_DESCENDANTS,
  MIN_MAX_ACTIVE_DESCENDANTS,
  createActiveDescendantGate,
  type ActiveDescendantGate,
} from './collaboration/active-descendants.ts'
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
 * 工具行配置（Router 自管的委托边界，写在本仓 cordis.patch.yml 的 tools 行 config 里）：
 * - maxDepth：传给宿主 startActivation 的绝对深度上限（默认 3；0 禁止再委托）；
 * - maxActiveDescendants：同一根任务树活跃下属总并发上限（默认 10；不按每层相乘）。
 * 宿主单树容量硬上限（dsh-subagent maxActiveSubagents，默认 8）另由宿主强制，插件实际按
 * min(配置, 宿主播报上限) 生效并明确告知，不修改宿主全局设置。
 */
export const Config: ReturnType<typeof Schema.object> = Schema.object({
  maxDepth: Schema.number().min(0).step(1).default(DEFAULT_MAX_DEPTH),
  maxActiveDescendants: Schema.number().min(MIN_MAX_ACTIVE_DESCENDANTS).step(1).default(DEFAULT_MAX_ACTIVE_DESCENDANTS),
})

/** 解析工具行配置（宿主装载已过 Config 校验；这里再兜底默认值，非法值显式报错不静默）。 */
function readToolLimits(rawConfig: unknown): { maxDepth: number; maxActiveDescendants: number } {
  const raw = (rawConfig ?? {}) as { maxDepth?: unknown; maxActiveDescendants?: unknown }
  const maxDepth = raw.maxDepth === undefined ? DEFAULT_MAX_DEPTH : raw.maxDepth
  if (typeof maxDepth !== 'number' || !Number.isSafeInteger(maxDepth) || maxDepth < 0 || Object.is(maxDepth, -0)) {
    throw new Error(`[dsh-router] tools 行 config.maxDepth 必须是非负整数（当前 ${String(maxDepth)}）`)
  }
  const maxActiveDescendants = raw.maxActiveDescendants === undefined ? DEFAULT_MAX_ACTIVE_DESCENDANTS : raw.maxActiveDescendants
  if (typeof maxActiveDescendants !== 'number' || !Number.isSafeInteger(maxActiveDescendants) || maxActiveDescendants < MIN_MAX_ACTIVE_DESCENDANTS) {
    throw new Error(`[dsh-router] tools 行 config.maxActiveDescendants 必须是 ≥ ${MIN_MAX_ACTIVE_DESCENDANTS} 的整数（当前 ${String(maxActiveDescendants)}）`)
  }
  return { maxDepth, maxActiveDescendants }
}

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
      rootSessionId?(sessionId: string): string | undefined
    }
    /** 设置新建子会话的固定标题（可选）；失败只随派发结果说明，不拦派发。 */
    renameChildTitle?: Parameters<typeof buildCollaborationTools>[0]['renameChildTitle']
    /** 子会话当前标题探针（可选；continue 补标题前先看它有没有）。 */
    childTitleOf?: Parameters<typeof buildCollaborationTools>[0]['childTitleOf']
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
    /** 同一根任务树活跃下属总并发门（共享单实例）：按 rootSessionId 计数；缺席时本行自建内存门兜底。 */
    activeDescendants?: ActiveDescendantGate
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
export function apply(ctx: ToolsContext, rawConfig?: unknown): () => void {
  const limits = readToolLimits(rawConfig)
  // 共享根服务上的并发门优先（跨根/子会话汇总计数）；单测旧装配缺席时本行自建一份兜底。
  const activeDescendants = ctx.routerCollaboration.activeDescendants ?? createActiveDescendantGate()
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
      // 派发侧用 prime/bind/unbind 与可信根树标识 rootOf（子会话读绑定 rootSessionId，确认根会话返回自身）。
      return {
        prime: duties.prime.bind(duties),
        bind: duties.bind.bind(duties),
        unbind: duties.unbind?.bind(duties),
        rootOf: (sessionId: string) => {
          const bound = duties.rootSessionId?.(sessionId)
          if (bound !== undefined && bound.trim() !== '') return bound
          return duties.kind(sessionId) === 'root' ? sessionId : undefined
        },
      }
    })(),
    renameChildTitle: ctx.routerCollaboration.renameChildTitle,
    childTitleOf: ctx.routerCollaboration.childTitleOf,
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
    maxDepth: limits.maxDepth,
    activeDescendants,
    maxActiveDescendants: limits.maxActiveDescendants,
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
