/**
 * 协作工作台独立宿主入口（`@goodjin2/dsh-router/workbench`，修复工作台路由未挂载）。
 *
 * 背景（2026-11-26 实测）：工作台「角色」列表走 GET /router/collaboration/roles，
 * 桌面宿主对这条路径返回 404（路由根本没挂上），而别家插件同款接口返回 401（路由在、
 * 只是未登录）。原因：这五条路由原先挂在根服务 src/entry.ts 的可选注入
 * `ctx.inject?.(['webServer','connection'], …)` 上——可选链号 + 零日志，走不通就静默
 * 跳过，宿主不报错、日志无痕。
 *
 * 修复：把工作台路由拆成**独立一行**，模块级声明 `inject = ['webServer', 'connection',
 * 'routerCollaboration']`（必需依赖，缺失即 PENDING/失败，可见而非静默），由宿主装载器
 * 接线。路由与模型工具行共用同一 RecordStore/RoleStore 单实例（routes_reuse_store 语义
 * 不变）。sessionController 是可选依赖（models 路由用），用 ctx.inject?.(['sessionController'], …)
 * 捕获并缓存，取不到时 models 路由返回 unavailable:true（降级不致命）。
 */

import Schema from '@deepseek-ai/schemastery'

import {
  registerCollaborationRoutes,
  wrapCatalogReader,
  type CollaborationRouteContext,
  type CollaborationSessionController,
  type CollaborationLlm,
  type CollaborationModelCatalog,
} from './collaboration/routes.ts'
import type { RecordStore, RoleStore } from './collaboration/types.ts'
import type { RouterPromptService } from './collaboration/router-prompt.ts'
import type { SessionRulesService } from './collaboration/session-rules.ts'
import type { PrefixStatsService } from './collaboration/prefix-stats.ts'
import { createModelLevelsStore } from './collaboration/model-levels.ts'
import { createDispatchedSessionsSource } from './collaboration/dispatched-sessions.ts'

/** 本入口的插件名（诊断显示用）。 */
export const name = 'router-workbench'

/** 必需依赖：webServer/connection 挂路由，routerCollaboration 取共享存储单实例。 */
export const inject = ['webServer', 'connection', 'routerCollaboration'] as const

/** 行配置：无（与 tools 行同款空对象，让形状显式、可测）。 */
export const Config: ReturnType<typeof Schema.object> = Schema.object({})

/** 本入口需要的宿主面（注入后都必然在）。 */
interface WorkbenchContext {
  effect(factory: () => unknown, label?: string): unknown
  webServer: NonNullable<CollaborationRouteContext['webServer']>
  connection: NonNullable<CollaborationRouteContext['connection']>
  routerCollaboration: {
    records: RecordStore
    roles: RoleStore
    routerPrompt: RouterPromptService
    sessionRules?: Pick<SessionRulesService, 'refresh' | 'refreshRoleCatalog'>
    prefixStats?: Pick<PrefixStatsService, 'snapshot'>
    dataDir: string
    /** 模型能力级别存储（GET/PUT model-levels 用）。 */
    modelLevels: ReturnType<typeof createModelLevelsStore>
    /** 模型权重存储（GET model-levels 带出 + PUT model-weights）。 */
    modelWeights: ReturnType<typeof import('./collaboration/model-weights.ts').createModelWeightsStore>
    /** 每家并发上限（GET/PUT provider-concurrency）：store 落盘、gate 内存门。 */
    providerConcurrency: {
      store: ReturnType<typeof import('./collaboration/provider-concurrency.ts').createProviderConcurrencyStore>
      gate: ReturnType<typeof import('./collaboration/provider-concurrency.ts').createProviderConcurrencyGate>
    }
    /** 坏角色文件清单（GET role-problems 用）。 */
    roleProblems: () => Promise<import('./collaboration/types.ts').RoleProblem[]>
  }
  inject?(deps: string[], body: (child: unknown) => unknown): unknown
}

/**
 * 注册五条工作台路由（records / record / roles / models / prompt），与工具行共享同一
 * RecordStore/RoleStore 单实例。sessionController 可选注入（models 路由用）；取不到时
 * models 路由返回 unavailable:true。返回联合注销器交给宿主 effect 生命周期。
 */
export function apply(ctx: WorkbenchContext): () => void {
  // sessionController 是可选依赖：捕获并缓存，models 路由在请求时再读。捕获不到
  // （ctx.inject 不可用，或注入回调里 sessionController 缺 modelCatalog）就打一次性警告
  // （只打一次、不刷屏），说明 models 路由会返回 unavailable:true；路由仍注册、models
  // 降级不致命。
  let scFace: CollaborationSessionController | undefined
  let mcFace: { catalog: () => Promise<CollaborationModelCatalog> | CollaborationModelCatalog } | undefined
  let scWarned = false
  const warnScUnavailable = (): void => {
    if (scWarned) return
    scWarned = true
    console.warn('[dsh-router] workbench: sessionController.modelCatalog 不可用，models 路由将返回 unavailable:true')
  }

  // llm 面（listProviders/listModels）：model-levels GET 用它取「已安装 provider」名单
  // （与 dispatch 同源）。可选依赖，捕获不到（宿主没注入 llm 或方法缺失）就置 undefined，
  // GET 降级为只用 catalog.groups，不 500、不扩可路由集合。
  let llmFace: CollaborationLlm | undefined

  const fibers: Array<{ dispose?: () => void | Promise<void> }> = []
  const track = (fiber: unknown): void => {
    if (typeof fiber === 'object' && fiber !== null) fibers.push(fiber as { dispose?: () => void | Promise<void> })
  }
  const injectFn = ctx.inject
  if (typeof injectFn !== 'function') {
    // 宿主没有 inject 通道：sessionController 必然捕获不到，models 路由只能 unavailable。
    warnScUnavailable()
  } else {
    track(injectFn(['sessionController'], (child) => {
      const sc = (child as { sessionController?: CollaborationSessionController }).sessionController
      if (sc !== undefined && typeof sc.modelCatalog === 'function') scFace = sc
      else if (mcFace === undefined) warnScUnavailable()
    }))
    // dsh 0.4 起目录服务移到 modelController.catalog()（0.3 及更早只有 sessionController.modelCatalog()）。
    track(injectFn(['modelController'], (child) => {
      const mc = (child as { modelController?: { catalog?: () => Promise<CollaborationModelCatalog> | CollaborationModelCatalog } }).modelController
      if (mc !== undefined && typeof mc.catalog === 'function') mcFace = { catalog: () => mc.catalog!() }
    }))
    // llm 与 sessionController 分开注入：缺 llm 不影响 models 路由降级、缺 sessionController 不影响 llm。
    track(injectFn(['llm'], (child) => {
      const llm = (child as { llm?: CollaborationLlm }).llm
      if (llm !== undefined && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
        llmFace = llm
      }
    }))
  }

  // 注册路由；失败（例如宿主 webServer 契约不匹配）打警告日志——不再静默。
  try {
    registerCollaborationRoutes(ctx, {
      records: ctx.routerCollaboration.records,
      roles: ctx.routerCollaboration.roles,
      routerPrompt: ctx.routerCollaboration.routerPrompt,
      sessionRules: ctx.routerCollaboration.sessionRules,
      prefixStats: ctx.routerCollaboration.prefixStats,
      sessionController: wrapCatalogReader(() => scFace, () => mcFace),
      llm: () => llmFace,
      modelLevels: ctx.routerCollaboration.modelLevels,
      modelWeights: ctx.routerCollaboration.modelWeights,
      concurrency: ctx.routerCollaboration.providerConcurrency,
      roleProblems: ctx.routerCollaboration.roleProblems,
      // 左侧会话树形列表的数据源（§5.1）：覆盖全部根会话的派发子会话汇总。
      dispatchedSessions: createDispatchedSessionsSource({ dataDir: ctx.routerCollaboration.dataDir }),
    })
    console.log(
      '[dsh-router] workbench routes registered: /router/collaboration/records, /router/collaboration/record, /router/collaboration/roles, /router/collaboration/models, /router/collaboration/prompt, /router/collaboration/model-levels, /router/collaboration/model-weights, /router/collaboration/provider-concurrency, /router/collaboration/role-problems, /router/collaboration/dispatched-sessions, /router/collaboration/session-rules/refresh, /router/collaboration/prefix-stats',
    )
  } catch (error) {
    console.warn(
      '[dsh-router] workbench routes registration failed:',
      error instanceof Error ? error.message : String(error),
    )
  }

  return () => {
    for (const fiber of fibers) {
      try {
        const result = fiber.dispose?.()
        if (result !== undefined && typeof (result as Promise<void>).then === 'function') {
          void (result as Promise<void>).catch(() => {})
        }
      } catch {
        // 注销失败不挡卸载
      }
    }
  }
}
