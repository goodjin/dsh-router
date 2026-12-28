/**
 * DSH Router 宿主根服务入口（轻量协作版）。
 *
 * 裸包名行加载本文件（`name` 恰好等于包名的行既是浏览器资产行、也是宿主根服务行）。
 * 本文件只做一件事：用标准 Cordis provide/lifecycle 组装根服务 `routerCollaboration`——
 * 一次解析 dataDir、创建一条 RecordStore 与一条 RoleStore 单实例，供预设树里的 tools 行 /
 * context 行经 inject ['routerCollaboration'] 取用（记录与工具，CLI 也有），并接线模型切换
 * 与会话事件。工作台 HTTP 路由已拆到独立行 src/workbench.ts（`@goodjin2/dsh-router/workbench`），
 * 不再经本文件的可选注入挂载（见 workbench.ts 的修复说明）。
 *
 * 不再装配：旧 routerCore、旧 HTTP 路由、会话收编/监听、派发预算、摘要替换、动态预设引擎、
 * 压缩驱动、问答瀑布、紧急暂停熔断。这些是旧事务协议的控制面，本设计明确排除；旧代码与
 * 用户数据保留，但不接入新入口。浏览器半边（src/client）由协作工作台取代旧表面。
 *
 * 配置只有 dataDir（可缺省，缺省 DSH_HOME/router）。构造是纯内存的：不扫描、不建目录、
 * 不起引擎；存储真正做 IO 时才碰文件系统。
 */

import { join } from 'node:path'

import Schema from '@deepseek-ai/schemastery'
import { Context } from '@deepseek-ai/cordis'

import { createCollaborationRuntime } from './collaboration/runtime.ts'
import type { CollaborationLlm } from './collaboration/routes.ts'
import { shuffleCandidates } from './collaboration/role-models.ts'
import { createRoleCatalogCache, seedPresetRoles } from './collaboration/roles.ts'
import { createRoleDutyService, type RoleDutyService } from './collaboration/role-duty.ts'
import { createRouterPromptService, replaceLegacyFocusSection, replaceLegacyActiveTaskSection, replaceLegacyTaskBackgroundNote, type RouterPromptService } from './collaboration/router-prompt.ts'
import { createSessionRulesService, type SessionRulesService } from './collaboration/session-rules.ts'
import { createPrefixStatsService, type PrefixStatsService } from './collaboration/prefix-stats.ts'
import {
  createModelSwitch,
  type ChildModelRun,
  type ModelSwitchAgents,
  type ModelSwitchSubagents,
} from './collaboration/model-switch.ts'
import type { BreakerTable } from './collaboration/circuit-breaker.ts'
import type { ModelCatalogFace, ModelCatalogLookup } from './collaboration/reasoning-effort.ts'
import { resolveTaskBackground, type ChildTitleRenameResult } from './collaboration/dispatch.ts'
import { buildCatalogFromLlm, type ModelCatalogReaderFace, type ModelListedLlm } from './collaboration/model-catalog.ts'
import { createModelWeightsStore } from './collaboration/model-weights.ts'
import { createSlotKeeper, SLOT_SWEEP_INTERVAL_MS } from './collaboration/slot-keeper.ts'
import { createProviderConcurrencyStore, createProviderConcurrencyGate, DEFAULT_PROVIDER_CONCURRENCY } from './collaboration/provider-concurrency.ts'
import { createActiveDescendantGate, type ActiveDescendantGate } from './collaboration/active-descendants.ts'
import { createModelLevelsStore } from './collaboration/model-levels.ts'
import { createQuotaService, startQuotaRefresher, type QuotaService } from './collaboration/quota.ts'

/** 额度快照刷新 effect 的标签（host-entry 接线测试断言用）。 */
export const QUOTA_REFRESH_EFFECT_LABEL = 'dsh-router quota snapshots'

/** Loader 行与诊断里看到的插件名（裸包名，与 cordis.patch.yml 的行一致）。 */
export const name = '@goodjin2/dsh-router'

/**
 * 根服务不 require 任何旧宿主服务：它只 provide 一个纯内存运行时。llm 是模型切换的
 * 可选依赖（机会式注入），不进全局必需数组——否则缺席时整行装载失败、CLI 记录/工具
 * 服务也被拖死（brief：不能 required 使 CLI 不可用）。工作台路由所需的 webServer/connection
 * 已移到独立 workbench 行的必需 inject 里。
 */
export const inject = [] as const

/** 根配置：只有 dataDir，全部可缺省（缺省 DSH_HOME/router，运行时解析一次）。 */
export const Config: ReturnType<typeof Schema.object> = Schema.object({
  dataDir: Schema.string().default(''),
})

/**
 * 宿主 llm 面（机会式注入）：模型清单（INVALID_REQUEST 时判断模型还在不在目录里）
 * ＋ 确切路由元数据（判定候选支持哪几档推理强度）。
 */
type EntryLlmFace = CollaborationLlm & ModelCatalogFace

/** 宿主 sessionController 的最小面（可选注入；派发按级别选模型的候选全集）。 */
interface SessionControllerFace {
  modelCatalog(): Promise<unknown>
}

/** 宿主会话标题服务的最小面：rename 等价于用户改名，会固定标题；get 读当前标题快照。 */
interface SessionTitleFace {
  rename(session: unknown, title: string): Promise<{ title?: unknown }> | { title?: unknown }
  get?(session: unknown): { title?: unknown } | undefined
}

/**
 * 稳定的「取用器工厂」：face 始终暴露一个**按调用时**读取 scFace 的函数，而不是构造时
 * 把当时的 scFace（通常 undefined）冻进闭包。这样 sessionController 晚于 face 构造注入
 * （重启后模型行逐个注册的常态）也能取到目录。取用器在调用时读 live scFace：
 * - 已注入 → 返回真实目录面；
 * - 未注入 / 已被卸载置空 → 返回 undefined（派发据此拒绝，不留旧引用）。
 * 服务卸载时把 scFace 置 undefined，旧取用器随即返回 undefined，不再残留旧服务引用。
 */
const makeModelCatalogAccessor = (getSc: () => SessionControllerFace | undefined): (() => ModelCatalogReaderFace | undefined) | undefined => {
  return () => {
    const sc = getSc()
    if (sc === undefined || typeof sc.modelCatalog !== 'function') return undefined
    return { modelCatalog: () => sc.modelCatalog() }
  }
}

/** 根服务对外暴露的面（tools/context 行经作用域链取用）。 */
export interface RouterCollaborationFace {
  records: ReturnType<typeof createCollaborationRuntime>['records']
  roles: ReturnType<typeof createCollaborationRuntime>['roles']
  dataDir: string
  /**
   * 角色职责服务（共享单实例）：tools/dispatch 行预热缓存与落盘会话绑定；session-rules
   * 懒生成旧子会话快照与刷新时使用（见 role-duty.ts）。
   */
  roleDuties: RoleDutyService
  /**
   * Router 手册服务（共享单实例）：固定名文件 collaboration/prompts/router.md 的内容
   * 与 TTL 缓存；只作快照生成 / 刷新路由的来源（组装期不再每步读，见 router-prompt.ts）。
   */
  routerPrompt: RouterPromptService
  /**
   * 会话级固定规则快照服务（共享单实例）：系统提示词唯一 complete 段 router-rules 从它取
   * 最终文本；派发 / 分流 / 刷新路由经它写快照（见 session-rules.ts）。
   */
  sessionRules: SessionRulesService
  /**
   * 前缀一致性与缓存统计（共享单实例）：监听注册在 context.ts 预设作用域；
   * 自交接拒绝计数来自 tools 行；工作台 GET /router/collaboration/prefix-stats 读累计。
   */
  prefixStats: PrefixStatsService
  /** 本次 apply 的子会话候选游标。不落盘，卸载后不重建。 */
  childModelRuns: Map<string, ChildModelRun>
  /** 派发随机源（共享单实例）：均匀洗牌不需要多熵混合（洗牌本身就分散起点），
   * 每次调用就是一个 Math.random；派发工具缺席随机源时也退回 Math.random。
   * 工具行经此覆盖 deps.random。 */
  nextDispatchRandom(): number
  /**
   * 模型熔断表（共享单实例）：按提供方+模型逐个记出错后的熔断期。
   * 宿主进程内存，不落盘（重启即清空）；派发与回退共用这一份。
   */
  modelBreakers: BreakerTable
  /**
   * 额度快照缓存（共享单实例）：读 ${DSH_HOME:-~/.dsh}/model-quota/ 下各模型行插件落盘的
   * 额度快照，供派发前的额度预判取用（本分工只做读取与判定，派发接入是后续分工）。
   * 目录缺失 / 文件坏 / 过期一律判不了 → 调用方放行；「读不到」与「额度为零」分开
   * （见 quota.ts）。装载时立即读一次，后台每 5 分钟重读（effect 见 QUOTA_REFRESH_EFFECT_LABEL）。
   */
  modelQuotas: QuotaService
  /**
   * 宿主模型目录（可选，机会式注入 sessionController）：派发按级别选模型的候选全集。
   * 取用器形式——调用时取值，sessionController 晚注入也能取到；缺席/读不到就拒绝派发
   * 并说明（没有目录就没有可路由集合，不盲派）。
   */
  modelCatalog?: () => ModelCatalogReaderFace | undefined
  /** 新建子会话后设置固定标题（可选）；标题失败不影响已完成的派发。 */
  renameChildTitle?: (childId: string, title: string) => Promise<ChildTitleRenameResult> | ChildTitleRenameResult
  /**
   * 子会话当前标题探针（continue 补默认标题前先看有没有）：返回字符串 = 标题（空串 / 全空白 = 还没有标题）；
   * 返回 undefined = 现在探不到（标题服务缺席或子会话没有活 Session）——调用方据此不动、不猜。
   */
  childTitleOf?: (childId: string) => Promise<string | undefined> | string | undefined
  /** 模型能力级别标签存储（共享单实例）：显式标签 + 预填；派发按级别选候选。 */
  modelLevels: { read(): Promise<import('./collaboration/model-levels.ts').ModelLevelsRead> }
  /** 模型权重存储（路由与派发共用）。 */
  modelWeights: ReturnType<typeof createModelWeightsStore>
  /** 每家并发上限：存储（面板读写）+ 内存门（派发实时判定）。 */
  providerConcurrency: { store: ReturnType<typeof createProviderConcurrencyStore>; gate: ReturnType<typeof createProviderConcurrencyGate> }
  /** 名额看护（派发登记、投递记活动、定时回收）。 */
  slotKeeper: ReturnType<typeof createSlotKeeper>
  /** 同一根任务树活跃下属总并发门（共享单实例）：按 rootSessionId 计数，派发占用、结算/回收释放。 */
  activeDescendants: ActiveDescendantGate
  /**
   * 宿主模型目录（可选，机会式注入 llm）：判定候选支持哪几档推理强度。
   * 取用器形式——调用时取值，llm 晚注入也能取到；缺席/读不到就不传强度
   * （按模型/通道默认），绝不硬传一档模型不认的强度。
   */
  getLlm?: ModelCatalogLookup
}

/** apply 收到的 ctx 最小面：provide 必需；root 用于全局服务发布；inject 机会式。 */
interface EntryContext {
  provide(name: string, value: unknown): () => void
  root?: { provide(name: string, value: unknown): () => void }
  inject?(deps: string[], body: (child: unknown) => unknown): unknown
  effect?(factory: () => unknown, label?: string): unknown
}

/**
 * 装载入口：组装根服务并 provide，接线模型切换与会话事件。标准 Cordis 生命周期——
 * 返回注销器（存储单实例随 fiber 销毁自然回收；保留 disposer 形状）。
 */
export function apply(ctx: EntryContext, rawConfig: unknown): () => void {
  const config = (rawConfig ?? {}) as { dataDir?: unknown }
  const runtime = createCollaborationRuntime({ dataDir: typeof config.dataDir === 'string' ? config.dataDir : undefined })
  const childModelRuns = new Map<string, ChildModelRun>()
  const modelBreakers: BreakerTable = new Map()
  // 额度快照缓存（共享单实例，与熔断表同款接法）：目录缺省 DSH_HOME/model-quota。
  // 读取失败只告警，绝不影响装载；派发接入由后续分工在 dispatch 侧完成。
  const modelQuotas = createQuotaService()
  // 派发起点随机源（共享单实例）：混入实例级单调计数 + 时间戳 + Math.random，
  // 让连续多次派发落到不同起点，不再因同一时刻 + 候选顺序一致而选到同一个模型。
  // 派发随机源：均匀洗牌不需要多熵混合（洗牌本身就分散起点），直接 Math.random。
  const nextDispatchRandom = (): number => Math.random()
  const routerPrompt = createRouterPromptService({ dataDir: runtime.dataDir })
  // 宿主 llm 面（机会式注入，可能晚于本行到达）：取用器形式，用时取值。
  let llmFace: EntryLlmFace | undefined
  let scFace: SessionControllerFace | undefined
  let sessionTitleFace: SessionTitleFace | undefined
  let agentsFace: ModelSwitchAgents | undefined
  // 名额看护：每 30 分钟扫一次，子会话不在注册表或空闲超 5 分钟就回收名额。
  // agentOf 走公开的 ctx.agents.get(id)（Agent.status: 'idle' | 'running'）。
  const slotKeeper = createSlotKeeper({
    agentOf: (childId) => {
      const registry = (ctx as { get?: (name: string) => unknown }).get?.('agents') as { get?: (id: string) => { status?: string } | undefined } | undefined
      const agent = registry?.get?.(childId)
      if (agent === undefined || (agent.status !== 'idle' && agent.status !== 'running')) return undefined
      return { status: agent.status }
    },
  })
  const slotSweepTimer = setInterval(() => { try { slotKeeper.sweep() } catch (error) { console.warn('[dsh-router] 名额扫描失败（不影响派发）:', error instanceof Error ? error.message : String(error)) } }, SLOT_SWEEP_INTERVAL_MS)
  if (typeof slotSweepTimer.unref === 'function') slotSweepTimer.unref()
  // 同一根任务树活跃下属总并发门（共享单实例，跨根/子会话的各 tools 行共用这一份计数）。
  const activeDescendants = createActiveDescendantGate()
  const roleDuties = createRoleDutyService({
    dataDir: runtime.dataDir,
    records: runtime.records,
    roles: runtime.roles,
  })
  // 同步角色目录缓存：启动时同步读一遍 collaboration/roles/*.md（懒生成快照用），角色保存后再读。
  const roleCatalog = createRoleCatalogCache(runtime.dataDir)
  // 启动就绪门槛（B-1）：角色迁移/种入 + 手册种入/旧段替换/读盘都完成前，session-rules 不懒生成、
  // 不冻结根快照（返回固定常量）；就绪后下一次组装再生成完整快照并冻结，避免把空目录/默认手册永久冻进去。
  let rolesSettled = false
  let promptSettled = false
  let startupReady = false
  const maybeMarkReady = (): void => { if (rolesSettled && promptSettled) startupReady = true }
  // 前缀与缓存统计：进程内累计 + 可选 jsonl；监听由 context 行在预设作用域注册。
  const prefixStats = createPrefixStatsService({ dataDir: runtime.dataDir })
  // 会话级固定规则快照服务：组装回调同步取最终文本；派发/分流/刷新路由写快照。
  const sessionRules = createSessionRulesService({
    ready: () => startupReady,
    onRulesTextChanged: (sessionId, change) => prefixStats.noteChange(sessionId, change),
    dataDir: runtime.dataDir,
    handbook: () => routerPrompt.get(),
    refreshHandbook: async () => { await routerPrompt.refresh() },
    roleCatalog,
    kindOf: (sessionId) => roleDuties.kind(sessionId),
    childDutyOf: (sessionId) => roleDuties.get(sessionId),
    bindingOf: (sessionId) => roleDuties.binding?.(sessionId),
    kickChildDuty: (sessionId) => { void roleDuties.refresh(sessionId).catch(() => {}) },
    // 刷新子会话时异步解析绑定 + 职责 + 父会话（从分工记录的 sessions[].parentSessionId 取）。
    resolveChildForRefresh: async (sessionId) => {
      const binding = roleDuties.binding?.(sessionId)
      if (binding === undefined) return undefined
      const duty = await roleDuties.refresh(sessionId)
      if (duty === undefined) return undefined
      let parentSessionId: string | undefined
      try {
        const rows = await runtime.records.list(binding.rootSessionId, { taskId: binding.taskId, kind: 'assignment' })
        for (const row of rows) {
          const link = (row.sessions ?? []).find((item) => item.sessionId === sessionId) as { parentSessionId?: string } | undefined
          if (link?.parentSessionId !== undefined && link.parentSessionId !== '') {
            parentSessionId = link.parentSessionId
            break
          }
        }
      } catch { /* 父会话只是快照里的可选信息，读不到就不写。 */ }
      // 刷新子会话快照也带上任务树共享背景（读不到就不带）；与派发时同一来源（顶层任务记录）。
      const sharedBackground = await resolveTaskBackground(runtime.records, binding.rootSessionId, binding.taskId)
      return {
        sessionId,
        rootSessionId: binding.rootSessionId,
        ...(parentSessionId === undefined ? {} : { parentSessionId }),
        taskId: binding.taskId,
        roleName: duty.roleName,
        description: duty.description,
        ...(sharedBackground === undefined ? {} : { sharedBackground }),
      }
    },
  })
  const face: RouterCollaborationFace = {
    records: runtime.records,
    roles: runtime.roles,
    dataDir: runtime.dataDir,
    roleDuties,
    routerPrompt,
    sessionRules,
    prefixStats,
    childModelRuns,
    nextDispatchRandom,
    modelBreakers,
    modelQuotas,
    getLlm: () => llmFace,
    // 子会话已创建后再取活 Session；标题服务、Session 或 rename 任一失败都只返回原因。
    renameChildTitle: async (childId, title) => {
      if (sessionTitleFace === undefined) {
        return { ok: false, reason: '宿主会话标题服务不可用' }
      }
      const session = agentsFace?.get(childId)?.session
      if (session === undefined) {
        return { ok: false, reason: `无法取得子会话 ${childId} 的活 Session` }
      }
      try {
        const snapshot = await sessionTitleFace.rename(session, title)
        return { ok: true, ...(typeof snapshot?.title === 'string' ? { title: snapshot.title } : {}) }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    },
    // 续派前探一下子会话有没有标题：探不到（服务缺席 / 没活 Session）返回 undefined，让调用方不动；
    // 服务在而 get 不可用也按「探不到」处理；读到了就原样返回（空串 = 还没有标题）。
    childTitleOf: (childId) => {
      if (sessionTitleFace === undefined || typeof sessionTitleFace.get !== 'function') return undefined
      const session = agentsFace?.get(childId)?.session
      if (session === undefined) return undefined
      try {
        const snapshot = sessionTitleFace.get(session)
        if (snapshot === undefined) return ''
        return typeof snapshot.title === 'string' ? snapshot.title : ''
      } catch {
        return undefined
      }
    },
    // 按调用时读 live scFace：sessionController 晚注入也取得到；卸载后置 undefined → 取用器返回 undefined。
    // 取用顺序：先看注入回调维护的 scFace，再直接向 ctx 现取一次。
    // 后者是「服务在运行中被重挂/换实例」时的兜底：inject 回调没跟上（卸载与重注入之间的一瞬、
    // 或宿主热点重载插件行）时，注入回调持有的引用会短暂或长期失效，而 ctx.get 始终指向当前实例。
    // 2026-12-09 现场：跑了几十分钟后派发突然报「目录为空」，而此前同一进程内一直能派。
    modelCatalog: (() => {
      const catalogFromSc = makeModelCatalogAccessor(() => {
        if (scFace !== undefined) return scFace
        const live = (ctx as { get?: (name: string) => unknown }).get?.('sessionController') as SessionControllerFace | undefined
        if (live !== undefined && typeof live.modelCatalog === 'function') {
          scFace = live
          return live
        }
        // dsh 0.4 起宿主目录服务移到 modelController.catalog()（返回结构同 modelCatalog()）。
        const mc = (ctx as { get?: (name: string) => unknown }).get?.('modelController') as { catalog?: () => Promise<unknown> } | undefined
        if (mc !== undefined && typeof mc.catalog === 'function') {
          const mcCatalog = mc.catalog.bind(mc)
          return { modelCatalog: () => mcCatalog() }
        }
        return undefined
      })
      return () => {
        const fromSc = catalogFromSc?.()
        if (fromSc !== undefined) return fromSc
        // dsh 0.4 起模型目录在 modelController.catalog()（0.3 及更早走 sessionController.modelCatalog()）。
        const mc = (ctx as { get?: (name: string) => unknown }).get?.('modelController') as { catalog?: () => Promise<unknown> } | undefined
        if (mc !== undefined && typeof mc.catalog === 'function') {
          const mcCatalog = mc.catalog.bind(mc)
          return { modelCatalog: () => mcCatalog() }
        }
        // llm 是全局服务、也是目录的来源；目录面拿不到就现拼一份，别让派发因为一个作用域服务缺席而瘫住。
        const fallback = (llmFace as ModelListedLlm | undefined)
        if (fromSc !== undefined) return fromSc
        if (fallback === undefined) return undefined
        return { modelCatalog: () => buildCatalogFromLlm(fallback) }
      }
    })(),
    // 级别存储：唯一事实源 $DSH_HOME/model-levels/levels.json（与 dsh-model-levels 插件同一份），
    // base 在插件数据根（dataDir=$DSH_HOME/router）之外，所以 PathGuard base 也跟着用共享目录。
    // 迁移来源：旧 router 落点（只在新文件缺失时搬一次，旧文件保留不删）。
    modelLevels: (() => {
      const store = createModelLevelsStore(join(runtime.home, 'model-levels'), {
        legacyPaths: [
          join(runtime.dataDir, 'collaboration', 'model-levels.json'),
          join(runtime.dataDir, 'levels.json'),
          join(runtime.dataDir, 'model-levels', 'levels.json'),
        ],
      })
      // 就绪屏障：migrate() 在 store 暴露给调用方之前同步入队（enqueue 同步链接 writeChain），
      // 与 set() 共用同一串行写队列，因此任何后续 set 都排在迁移之后；加上 migrate 写前
      // 重新检查目标（NOT_FOUND 才搬），保证「用户先 set(high) 成功 → 迁移稍后完成」不会用
      // 旧文件内容覆盖新保存。迁移失败绝不挡装载（migrate 内部已全兜底、永不抛，这里再兜一层）。
      void store.migrate().catch((error) => {
        console.warn('[dsh-router] model-levels 迁移失败（不挡装载）:', error instanceof Error ? error.message : String(error))
      })
      return store
    })(),
    // 权重与并发上限：同样落在 dataDir 下，运行期读写（改完不需要重开桌面）。
    modelWeights: createModelWeightsStore(runtime.dataDir),
    providerConcurrency: (() => {
      const store = createProviderConcurrencyStore(runtime.dataDir)
      const gate = createProviderConcurrencyGate({ default: DEFAULT_PROVIDER_CONCURRENCY })
      // 装载时把盘上的上限读进内存门；读失败按默认值（不挡装载）。
      void store.read(gate).catch(() => undefined)
      return { store, gate }
    })(),
    slotKeeper,
    activeDescendants,
  }
  // 服务必须发布到根作用域：预设内部插件（tools/context 行）经 isolate 符号解析服务，
  // 只有根级 provide 才能让所有子上下文（含预设 realm）看见。ctx.provide 只发布到
  // 当前 fiber 的隔离作用域，预设内部 inject 永远等不到。
  // 根上下文的取法跨 cordis 版本（宿主自带的 cordis 版本与插件 devDependency 可能不同）：
  //  1. 全局符号 Symbol.for('cordis.root')——cordis 4.2 的构造器恒设、extend 原型继承，
  //     跨模块实例共享同一全局符号键（宿主 4.2 走这条）；
  //  2. 插件自带 cordis 的静态 Context.root（若版本带该静态属性）；
  //  3. 普通属性 ctx.root——cordis 4.1（0.2.2 宿主）走这条；
  //  4. 兜底 ctx 自身。
  // 第 3 步在 4.2 的未声明属性读取会抛 cannot get property "root" without inject，必须 try/catch。
  type Providable = { provide(name: string, value: unknown): () => void }
  const ctxAny = ctx as unknown as Record<PropertyKey, unknown>
  const globalRoot = ctxAny[Symbol.for('cordis.root')] as Providable | undefined
  const staticRoot = (Context as { root?: PropertyKey }).root
  const staticRootValue = staticRoot !== undefined ? ctxAny[staticRoot] as Providable | undefined : undefined
  let legacyRoot: Providable | undefined
  try {
    legacyRoot = (ctx as { root?: Providable }).root
  } catch {
    legacyRoot = undefined
  }
  const rootCtx = globalRoot ?? staticRootValue ?? legacyRoot ?? (ctx as unknown as Providable)
  const useRoot = !!(rootCtx && rootCtx.provide)
  const provideRoot = useRoot
    ? rootCtx.provide.bind(rootCtx)
    : ctx.provide.bind(ctx)
  const released = provideRoot('routerCollaboration', face)
  const disposeService = typeof released === 'function' ? released : () => {}

  // 旧 JSON 角色一次性迁成 md，再幂等种入预置角色（按名判断，不覆盖用户改动）。
  // fire-and-forget 必须就地兜底（宿主把未捕获 rejection 当致命错误）；失败只告警不挡装载。
  // 无论成功失败，finally 都重读角色目录缓存并标记这一路就绪（失败也不让启动门槛永远卡住）。
  runtime.roles.migrateLegacyJson()
    .then(() => runtime.roles.migrateToIds())
    .then((report) => {
      // 迁移只发生一次（有备份、幂等）；把备份路径打出来，用户要回滚时找得到。
      if (report.migrated > 0 || report.removed > 0) {
        console.log(
          `[dsh-router] roles migrated to id-named files: ${report.migrated} migrated, ${report.removed} leftovers removed` +
            (report.backupPath !== undefined ? `, backup: ${report.backupPath}` : ''),
        )
      }
    })
    .then(() => seedPresetRoles(runtime.roles))
    .catch((error: unknown) => {
      console.warn('[dsh-router] migrate/seed roles failed:', error instanceof Error ? error.message : String(error))
    })
    .finally(() => {
      try { roleCatalog.refresh() } catch { /* 读失败时缓存自身按 failed 处理 */ }
      rolesSettled = true
      maybeMarkReady()
    })

  // Router 手册固定名文件（collaboration/prompts/router.md）：缺失才种内置默认，
  // 已存在（哪怕用户改过）永不覆盖。fire-and-forget 必须就地兜底（宿主把未捕获
  // rejection 当致命错误）；失败只告警，不挡装载。
  // 种入 → 旧「聚焦」整节替换 → 旧「活跃任务每步注入」整段替换 → 旧「共享任务背景在初始指令」说明行替换 → 最后读盘刷新缓存；
  // 全部结束后才标记这一路就绪（失败也在 finally 读盘并标记，避免门槛永远卡住）。
  void (async () => {
    try {
      const result = await routerPrompt.seed()
      if (result.created) {
        console.log(`[dsh-router] router prompt file seeded: ${result.path}`)
      } else if (result.error !== undefined) {
        console.warn('[dsh-router] router prompt file seed failed:', result.error)
      }
      const focus = await replaceLegacyFocusSection(runtime.dataDir)
      if (focus.replaced) {
        console.log('[dsh-router] router prompt legacy focus section replaced')
      } else if (focus.warning !== undefined) {
        console.warn(`[dsh-router] router prompt ${focus.warning}`)
      }
      const active = await replaceLegacyActiveTaskSection(runtime.dataDir)
      if (active.replaced) {
        console.log('[dsh-router] router prompt legacy active-task section replaced')
      } else if (active.warning !== undefined) {
        console.warn(`[dsh-router] router prompt ${active.warning}`)
      }
      const background = await replaceLegacyTaskBackgroundNote(runtime.dataDir)
      if (background.replaced) {
        console.log('[dsh-router] router prompt legacy task-background note replaced')
      } else if (background.warning !== undefined) {
        console.warn(`[dsh-router] router prompt ${background.warning}`)
      }
    } catch (error) {
      console.warn('[dsh-router] router prompt setup failed:', error instanceof Error ? error.message : String(error))
    } finally {
      try {
        await routerPrompt.refresh()
      } catch (error) {
        console.warn('[dsh-router] router prompt refresh failed:', error instanceof Error ? error.message : String(error))
      }
      promptSettled = true
      maybeMarkReady()
    }
  })()

  // 监听与 llm/agents 都是机会式的：缺了就跳过自动切换或清单，不挡派发和记录。
  // llm 不进任何必需 inject，否则缺 llm 时整行装载失败。
  const watcher = new AbortController()
  let subagentsFace: ModelSwitchSubagents | undefined
  const switcher = createModelSwitch({
    runs: childModelRuns,
    records: runtime.records,
    signal: watcher.signal,
    getAgents: () => agentsFace,
    getSubagents: () => subagentsFace,
    getLlm: () => llmFace,
    breakers: modelBreakers,
  })
  const fibers: Array<{ dispose?: () => void | Promise<void> }> = []
  const track = (fiber: unknown): void => {
    if (typeof fiber === 'object' && fiber !== null) fibers.push(fiber as { dispose?: () => void | Promise<void> })
  }
  const warnSwitch = (error: unknown): void => {
    console.warn('[dsh-router] model switch failed:', error instanceof Error ? error.message : String(error))
  }
  const warnQuotaLoad = (error: unknown): void => {
    console.warn('[dsh-router] quota snapshot load failed:', error instanceof Error ? error.message : String(error))
  }

  // 额度快照：装载时立即读一次（fire-and-forget 必须就地兜底）；后台每 5 分钟重读经
  // ctx.effect 挂定时器，卸载随 fiber 清掉。ctx.effect 缺席（如测试壳）就不起定时器，
  // 装载读一次仍成立——两者失败都只告警（用额度自己的前缀，别误归因成模型切换），不挡装载、不挡派发。
  void modelQuotas.refresh().catch(warnQuotaLoad)
  try {
    const effectDisposer = ctx.effect?.(() => startQuotaRefresher(modelQuotas), QUOTA_REFRESH_EFFECT_LABEL)
    if (typeof effectDisposer === 'function') fibers.push({ dispose: effectDisposer as () => void })
  } catch (error) {
    warnQuotaLoad(error)
  }
  // sessionController 与 llm 分开注入（同 workbench 的做法）：两者都就绪各自生效，
  // 互不拖累。sessionController 提供 modelCatalog（派发候选全集），是可选能力。
  // R3（独立评审 d6e7001c）：cb 是 ctx.inject 的简写——cordis 里 inject(deps,cb)=
  // plugin({inject,apply:cb})，cb 作为插件体在 (ctx, config) 下运行（cb 第一个参数就是 ctx，
  // effect/on 已在 ctx 上 mixin）。当 sessionController 变化/消失时该 inject fiber 卸载、
  // 其 effect disposer 逆序执行；重新注入时旧 fiber 卸载、新 fiber 运行。所以在这个 cb 里
  // 注册一个 effect，disposer 在 fiber 卸载时把 scFace 清掉——但**只清当前这次注入的那一份**
  // （身份守卫），避免误清新注入的更新的 sessionController。这样 sessionController 单独卸载
  // 后取用器不再残留旧目录；整 router dispose 仍由外层 disposer 兜底置空。
  track(ctx.inject?.(['sessionController'], (child) => {
    const sc = (child as { sessionController?: SessionControllerFace }).sessionController
    if (sc !== undefined && typeof sc.modelCatalog === 'function') {
      scFace = sc
    }
    // per-inject 清理：fiber 卸载（sessionController 变化/消失）时执行 disposer。
    // 身份守卫确保只清掉本次注入的这份，不误清新注入的更新引用。
    const injected = sc
    const childCtx = child as { effect?: (factory: () => unknown) => (() => void) | undefined }
    childCtx.effect?.(() => () => {
      if (scFace === injected) scFace = undefined
    })
  }))
  track(ctx.inject?.(['llm'], (child) => {
    const llm = (child as { llm?: EntryLlmFace }).llm
    if (llm !== undefined && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
      llmFace = llm
    }
  }))
  // agents 与 subagents 分开注入：cordis 的 inject 只有**全部**依赖就绪时才回调，
  // 把两者绑在一起时，缺 agents 会让 subagents 也永远拿不到——切换链路于是在取面这一步
  // 无声停摆。分开注入后，各自就绪各自生效；两者都拿不到时切换链路自己有限等待并在
  // 超时后写「模型切换受阻」报告（不再静默）。
  track(ctx.inject?.(['agents'], (child) => {
    const agents = (child as { agents?: ModelSwitchAgents }).agents
    const injected = agents
    if (agents !== undefined && typeof agents.get === 'function') {
      agentsFace = agents
      void switcher.onAgentsAvailable().catch(warnSwitch)
    }
    const childCtx = child as { effect?: (factory: () => unknown) => (() => void) | undefined }
    childCtx.effect?.(() => () => {
      if (agentsFace === injected) agentsFace = undefined
    })
  }))
  track(ctx.inject?.(['subagents'], (child) => {
    const subagents = (child as { subagents?: ModelSwitchSubagents }).subagents
    if (subagents !== undefined) {
      subagentsFace = subagents
      void switcher.onAgentsAvailable().catch(warnSwitch)
    }
  }))
  track(ctx.inject?.(['sessionTitle'], (child) => {
    const sessionTitle = (child as { sessionTitle?: SessionTitleFace }).sessionTitle
    const injected = sessionTitle
    if (sessionTitle !== undefined && typeof sessionTitle.rename === 'function') {
      sessionTitleFace = sessionTitle
    }
    const childCtx = child as { effect?: (factory: () => unknown) => (() => void) | undefined }
    childCtx.effect?.(() => () => {
      if (sessionTitleFace === injected) sessionTitleFace = undefined
    })
  }))

  const offs: Array<() => void> = []
  const host = ctx as EntryContext & {
    on?: (name: string, listener: (...args: unknown[]) => void) => unknown
  }
  if (typeof host.on === 'function') {
    const offEvent = host.on('session/event', (session: unknown, event: unknown) => {
      void switcher.onSessionEvent(session, event).catch(warnSwitch)
    })
    const offStatus = host.on('agent/status', (payload: unknown) => {
      // 同一条订阅上顺带记一次「名额活动」：状态变成 running 就说明这个子会话还在动，
      // 看护据此把它的空闲计时清零（避免把正在跑的会话当成闲着的回收掉）。
      const record = payload as { agent?: { id?: string; status?: string } }
      if (record?.agent?.status === 'running' && typeof record.agent.id === 'string') slotKeeper.markActive(record.agent.id)
      // 子会话转 idle = 不再活跃：立刻释放它占的并发名额（含 continue 唤醒非活跃成员的占额）；
      // 子会话消失/空闲超阈值另由 slotKeeper 定时扫描兜底。
      if (record?.agent?.status === 'idle' && typeof record.agent.id === 'string') slotKeeper.forget(record.agent.id)
      void switcher.onAgentStatus(payload).catch(warnSwitch)
    })
    if (typeof offEvent === 'function') offs.push(() => { offEvent() })
    if (typeof offStatus === 'function') offs.push(() => { offStatus() })
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    watcher.abort()
    // 撤销旧服务引用：取用器随即返回 undefined，不再残留旧服务引用。
    scFace = undefined
    llmFace = undefined
    sessionTitleFace = undefined
    agentsFace = undefined
    clearInterval(slotSweepTimer)
    slotKeeper.dispose()
    activeDescendants.clear()
    for (const off of offs) {
      try {
        off()
      } catch (error) {
        warnSwitch(error)
      }
    }
    for (const fiber of fibers) {
      try {
        const result = fiber.dispose?.()
        if (result !== undefined && typeof (result as Promise<void>).then === 'function') {
          void (result as Promise<void>).catch(() => {})
        }
      } catch (error) {
        warnSwitch(error)
      }
    }
    try {
      disposeService()
    } catch (error) {
      warnSwitch(error)
    }
  }
}
