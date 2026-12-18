/**
 * 派发工具 router_dispatch（两级模型，2026-11-24 起：Router 主会话直接担任主管）。
 *
 * 模型传：角色名、任务内容、派发方式（spawn 轻装新建 / continue 向既有子会话追加）、
 * 归属任务（可选）。子会话的背景由任务说明、交接单与工作记录传递（子会话自己读记录），
 * 不靠继承 Router 的对话历史；派发时另有一段**共享任务背景**放在初始指令最前面——取自任务树
 * 顶层任务的标题与完整说明，同一任务树的成员逐字节一致（见 resolveTaskBackground）。
 *
 * fork 接力（spawn 的可选来源 fromChildId）：给了 fromChildId 就经宿主 fork 提供方、以该
 * 来源子会话为 parent 新建——新会话继承来源会话已完成的对话轮次（宿主 manager.startLocal
 * 按 provider.inheritsParentContext 取 parent.session.seq 作为 forkAsOf 播种）。来源必须
 * **仍在运行（resident）**：宿主在子会话空闲落地时立刻 dispose 并移出 resident，已结束的
 * 子会话既不在 ctx.agents 也不在 resident，rootOf/startActivation 都不接受它当 parent（没有
 * 不带消息冷恢复的公共入口），所以已结束的来源一律清晰拒绝、退回普通 spawn。fork 子会话的
 * parent 是来源 worker 而不是 Router，故 delivery 用 'caller'（不让完成通知吵醒来源 worker，
 * 结果照旧按既有报告链由 worker 用 send_message + 报告记录报给 Router）；maxDepth 提到 3
 * 以容纳「worker → fork 子会话 → 再 fork」的链。来源须在本根会话的任务树里有分工登记。
 * 职责注入由代码完成——读角色 md，把**职责注入子会话的系统提示词**
 * （上下文行按会话贡献，见 role-duty.ts；初始指令里不再带角色名与职责正文）、经宿主
 * subagents 服务创建子会话（完成通知 delivery:'parent' 由服务包办）、再自动登记一条分工
 * 记录（关联 childId 会话、待处理标签）。模型跳不过去：不调本工具就没有子会话，职责与
 * 根会话的注入是机制保证，不依赖模型自觉。
 *
 * 每次派发都能新建任务并把子会话关联到任务（用户诉求 ①）：
 * - 给了 taskId → 在该任务下派发（一个任务可以挂多个子会话）；
 * - 省略 taskId → 自动新建一条任务（taskTitle 必填；parentTaskId 可选，通常是主任务，
 *   新任务作为它的子任务），子会话随分工记录挂到新任务下。
 * 这样追加/修改需求时，router_record_list(taskId, kind=assignment) 就能查到该发给哪些子会话；
 * continue 模式直接按 expectedChildId 找到它归属的任务投递，并把追加要求拼进该任务描述，
 * 让任务描述始终是「现在要做什么」的权威来源（用户诉求 ③ 的落点之一）。
 *
 * 失败口径：角色不存在/参数坏 → 拒绝且不创建；创建失败 → 错误上抛、不落记录；
 * 创建成功但登记失败 → 返回 childId + recordError（子会话已存在，不能丢编号）。
 *
 * 模型选取（2026-12-08 起按能力级别）：候选全集 = 宿主可路由目录 ∩ 显式标签 ∪ 预填
 * （级别由 model-levels.ts 管，角色围栏不再参与派发）；先剔不可路由（归因见 filterByCatalog）→
 * 熔断过滤（filterTripped）→ 额度过滤（filterByQuota）→ 对幸存候选**均匀洗牌**
 * （shuffleCandidates，Fisher–Yates）；洗牌后的顺序就是回退链顺序、派发时定死，存进
 * childModelRuns。级别退让链 [L, 中]：请求级别没有可路由候选（或全被额度跳过）就退到「中」；
 * 两级都没有可路由候选才拒绝（建任务之前，不留孤儿任务）。读不到目录（sessionController
 * 缺席/抛错/形状不对/超时）也拒绝——没有目录就没有可路由集合，不盲派。
 * 随机源可注入（deps.random，缺席用 Math.random），只为让测试能钉死排列。
 * 推理强度：按换过去那个候选自己声明的中间档取（见 reasoning-effort.ts
 * pickMidReasoningEffort）——目录读不到就不出现 reasoningEffort 键，按模型/通道默认走；
 * 没候选时不出现 agentOptions。
 */

import { CollaborationError, type RecordStore, type RoleStore, type WorkRecord } from './types.ts'
import type { RoleModelCandidate } from './role-models.ts'
import type { ToolDefinition } from './tools.ts'
import type { ChildIdReserver } from './child-id.ts'
import type { ChildModelRun } from './model-switch.ts'
import { childReasoningEffortOption, type ChildReasoningEffort, type ModelCatalogFace, type ModelCatalogLookup } from './reasoning-effort.ts'
import {
  judgeRoutable,
  parseModelCatalog,
  type ModelCatalogReaderFace,
  type ModelCatalogRead,
  type ModelListedLlm,
} from './model-catalog.ts'
import { effectiveLevelOf, explicitLevelFor, MODEL_WIDE_PROVIDER, modelKey, presetPairs, type ModelLevel, type ModelLevelsRead } from './model-levels.ts'
import type { QuotaService } from './quota.ts'
import type { ProviderConcurrencyGate } from './provider-concurrency.ts'
import { shuffleCandidates, weightedOrder } from './role-models.ts'
import { isTripped, type BreakerTable } from './circuit-breaker.ts'

/** 宿主 subagents 服务的最小面（真实服务由 dsh-subagent 提供，base 全局挂载）。 */
export interface SubagentsFace {
  sendMessage?(sender: unknown, targetId: string, content: Array<{type: 'text'; text: string}>, options: {signal: AbortSignal}): Promise<string>
  /**
   * 宿主的 startActivation 接受两种形状：
   * - rc.5 起是**扁平**的（parent/prompt/signal/maxDepth/agentOptions 都在顶层）；
   * - rc.4 及更早把它们包在 `request` 里。
   * 这里两种字段都填，旧宿主读 request、新宿主读顶层，互不干扰（多出来的键宿主不校验）。
   */
  startActivation(spec: {
    provider: string
    label?: string
    parent?: unknown
    prompt?: Array<{ type: 'text'; text: string }>
    maxDepth?: number
    agentOptions?: { provider: string; model: string; reasoningEffort?: ChildReasoningEffort }
    signal?: unknown
    delivery: 'parent' | 'caller'
    /**
     * 预分配的子会话 ID（0.2.2-rc.1 起采纳为子会话 ID；与已有会话冲突时抛 DUPLICATE_CHILD）。
     * 更早的宿主忽略这个键、按自己的方式生成 ID——派发侧据返回值判断并补做绑定。
     */
    childId?: string
    /** 旧宿主（rc.4 及更早）读这个嵌套对象。 */
    request?: {
      prompt: Array<{ type: 'text'; text: string }>
      parent: unknown
      maxDepth?: number
      agentOptions?: { provider: string; model: string; reasoningEffort?: ChildReasoningEffort }
    }
  }): Promise<{ childId: string; result?: Promise<unknown> }>
}

/** 派发工具依赖：记录/角色存储 + 子代理服务（缺席时工具明确报错）。 */
export interface DispatchDeps {
  records: RecordStore
  roles: RoleStore
  subagents?: SubagentsFace
  /**
   * 取某个子会话当前 live（resident）的 agent（fork 接力用；可选）。
   * 缺席或取不到（子会话已结束被宿主 dispose / 不在注册表）→ 来源不可用，拒绝 fork。
   * 宿主默认装配走 ctx.get('agents').get(childId)；测试里注入假对象即可。
   */
  liveAgent?: (childId: string) => unknown
  /** 写记录成功后的回调（刷新活跃任务视图缓存）；缺席时不调。失败只告警，不影响派发结果。 */
  afterWrite?: (rootSessionId: string) => Promise<void>
  /** 本次 apply 的子会话候选游标。缺席时仍按序列传 agentOptions，只是不登记切换。 */
  childModelRuns?: Map<string, ChildModelRun>
  /** 角色职责服务：预热子会话的职责缓存 + 落盘会话绑定（缺席则不做，系统提示词不注入职责段）。 */
  roleDuties?: RoleDutyBinder
  /**
   * 子会话 ID 发号器（可选）：给了就在启动前预分配 ID，把「职责预热 + 会话绑定」写在启动
   * 之前——子会话第一轮组装系统提示词时绑定与职责都必须已经在。发号失败不拦派发：退回
   * 「启动后再绑定」的旧时序并告警。缺席时同样走旧时序。
   */
  childIds?: ChildIdReserver
  /**
   * 洗牌随机源：均匀洗牌用的随机流（缺席用 Math.random）。注入是为了让测试能钉死
   * 排列，不是为了让模型选择变成可配置项。
   */
  random?: () => number
  /**
   * 模型熔断表（共享单实例，宿主进程内存）：仍在熔断期的候选在派发时跳过。
   * 全都在熔断期时不过滤（熔断只是优化，不能堵死任务），照常按轮转派出并注明。
   */
  breakers?: BreakerTable
  /**
   * 宿主模型目录的取用器（可选）：判定候选是否支持中等推理强度。
   * 缺席/读不到 → 不传 reasoningEffort（按模型/通道默认），绝不硬传一档它不认的强度。
   */
  llm?: ModelCatalogLookup
  /**
   * 宿主模型目录（可选）：派发按级别选模型的**候选全集**——sessionController.modelCatalog()
   * 的可路由分组 + failures。读不到（缺席/抛错/形状不对/超时）→ 拒绝派发并写明原因，
   * 不盲派（设计 §4.2 装载约束：没有 sessionController 的宿主里 router_dispatch 被拒并说明）。
   */
  modelCatalog?: () => ModelCatalogReaderFace | undefined
  /**
   * 模型能力级别标签存储（可选；与 modelCatalog 同为派发选级别的输入）：显式标签 + 预填。
   * 缺席时按「无显式标签、无预填」处理（全部回默认 medium），派发仍按目录里能路由的中档走。
   */
  modelLevels?: { read(): Promise<ModelLevelsRead> }
  /** 模型权重（可选）：同等可用的候选里按权重抽起点；缺席一律按默认 5（等同均匀随机）。 */
  modelWeights?: { read(): Promise<{ entries: ReadonlyArray<{ provider: string; model: string; weight: number }> }> }
  /** 每家 provider 的并发门（可选）：某家跑满就跳过它换别家；缺席不做并发限制。 */
  concurrency?: ProviderConcurrencyGate
  /** 名额看护（可选）：登记名额并在子会话消失/长时间空闲时回收（每 30 分钟扫一次、闲 5 分钟即回收）。 */
  slotKeeper?: { track(slot: { childId: string; provider: string; model: string; release(): void }): void; markActive(childId: string): void; forget(childId: string): void }
  /**
   * 额度快照服务（可选，根服务共享单实例）：派发时把「额度不足」的候选剔掉（不作为起点、
   * 不进回退链）。缺席 → 不做额度过滤（行为与没有本功能时完全一致）。判定只有一份：
   * 走 quota.ts 的 judgeQuota；读不到额度（无快照/过期/state 非 ok）一律 unknown → 照常参与，
   * 不误杀。额度过滤**不写熔断**、熔断也**不影响**额度判定——三本账互相独立。
   */
  modelQuotas?: QuotaService
}

/** 派发侧用到的职责服务面（窄接口：预热 + 绑定 + 撤销）。 */
export interface RoleDutyBinder {
  prime(sessionId: string, duty: { roleName: string; description: string }): void
  bind(input: { sessionId: string; rootSessionId: string; taskId: string }): Promise<void>
  /** 撤销本进程为该会话写下的绑定与预热（预分配 ID 启动失败时用）；没实现就只告警。 */
  unbind?(sessionId: string): Promise<void>
}

/** 工具执行上下文的最小面（宿主 execute(args, exec) 的 exec）。 */
interface DispatchExec {
  agent?: unknown
  signal?: AbortSignal
}

/** 派发方式：spawn 轻装自足新建 / continue 向既有子会话追加。
 *  子会话的背景由任务说明、交接单与工作记录传递（子会话自己读记录），不靠继承对话历史。 */
const DISPATCH_MODES = ['spawn', 'continue'] as const

/** 普通 spawn 的递归深度上限（与历史口径一致：Root→worker 一层）。 */
const SPAWN_MAX_DEPTH = 2
/** fork 接力的递归深度上限：容纳「worker（深度 1）→ fork 子会话（2）→ 再 fork（3）」的链。 */
export const FORK_RELAY_MAX_DEPTH = 3
/** fork 接力使用的宿主 provider 名（dsh-base 注册的 subagent-fork-in-process）。 */
export const FORK_PROVIDER = 'fork'

/** 能力级别（英文 id；界面显示高/中/低）。medium 是缺省与退让终点。 */
export const DISPATCH_LEVELS = ['high', 'medium', 'low'] as const
export type DispatchLevel = (typeof DISPATCH_LEVELS)[number]

/** 宿主 dsh-subagent.startActivation 内部第一行就 spec.signal.throwIfAborted()（非可选，
 *  0.2.1 与 0.2.2 皆然），缺 signal 直接 TypeError。优先用调用方 turn 的 exec.signal；
 *  缺席时兜底插件级 controller（同 agent-kernel D2），保证任何宿主下都传真实 AbortSignal。 */
const dispatchLifetime = new AbortController()

/** continue 追加要求时拼进任务描述的分隔标记（便于人读、也便于测试断言）。 */
export const APPEND_MARKER = '[追加要求]'

/** 级别退让写进分工记录正文的首行说明（记录是用户真正读的地方，不能只靠返回值转述）。 */
export const LEVEL_FALLBACK_MARKER = '【级别退让】'

/** 共享任务背景块的标题（所有团队成员共享的那一段）。 */
export const TASK_BACKGROUND_HEADING = '## 任务背景（所有团队成员共享）'

/**
 * 拼装共享任务背景块（纯函数）：任务树顶层任务的标题 + 完整说明。
 *
 * 同一任务树的成员拿到的是同一段文字（逐字一致）——它放在初始指令最前面，就是所有成员
 * 共享的那块前缀。背景来自顶层任务记录（见 resolveTaskBackground），不是调用方临场拼的。
 */
export function formatTaskBackground(input: { taskId: string; title: string; body: string }): string {
  const body = input.body.trim()
  return [
    TASK_BACKGROUND_HEADING,
    '这是本任务树共享的任务背景：同一任务树的成员拿到的是同一段文字（逐字一致）。先看它，再看你要做的这一件。',
    `顶层任务：${input.title}（taskId：${input.taskId}）`,
    '顶层任务说明（完整）：',
    body === '' ? '（无描述）' : body,
  ].join('\n')
}

/**
 * 沿 parentRecordId 上溯到任务树的顶层任务（parentRecordId 为空的那条），读它的标题与完整说明。
 *
 * 读不到（记录缺失、坏盘、层级成环）→ 返回 undefined（省略该块，不阻断派发）。
 * 任务的父只能是另一个任务（records.ts 的 create 校验），所以上溯路径上的每一跳都是任务记录。
 */
export async function resolveTaskBackground(
  records: Pick<RecordStore, 'read'>,
  rootSessionId: string,
  taskId: string,
): Promise<string | undefined> {
  const seen = new Set<string>()
  let current = taskId
  for (;;) {
    if (seen.has(current)) return undefined // 层级成环：宁缺勿错，不臆造背景
    seen.add(current)
    let record: WorkRecord
    try {
      record = (await records.read(rootSessionId, current, current)).record
    } catch {
      return undefined // 读不到就不给背景，绝不阻断派发
    }
    if (record.kind !== 'task') return undefined
    const parent = record.parentRecordId
    if (parent === undefined) {
      return formatTaskBackground({ taskId: current, title: record.title, body: record.body })
    }
    current = parent
  }
}

/** 拼装给子会话的初始指令：共享任务背景（可选，最前）+ 公共段 + 个体段（纯函数）。
 *
 *  三段式（B1 双轨装配 + 共享背景，缓存友好）：
 *  - 共享任务背景（可选）：任务树顶层任务的标题与完整说明——**同一任务树的成员逐字节一致**，
 *    放在**最前面**（先知道整件事在做什么，再看自己这摊）；读不到任务记录时整段省略，不阻断派发；
 *  - 公共段：任务 + 任务/根会话 + 报告链要点——结构与顺序不变，同一任务派出的子会话逐字节一致；
 *  - 个体段：角色名 + 职责正文，放在**末尾**——每个角色不同，放末尾才不会打断前缀共享。
 *
 *  职责正文与系统层的「你的角色与职责」同源（role-duty 的 duty.description）；双轨期系统层
 *  照旧渲染（有意冗余，安全迁移）。不给 duty 时输出就是公共段本身（分工记录正文用它，
 *  内容与 B1 之前逐字节一致）。
 */
export function composeDispatchInstruction(input: {
  task: string
  taskId: string
  rootSessionId: string
  duty?: { roleName: string; description: string }
  /**
   * 共享任务背景块（任务树顶层任务的标题 + 完整说明）。给了就放在最前面；不给就没有这一段。
   * 纯函数：这段文本由调用方从工作记录读好后传入（读记录不在这里做）。
   */
  sharedBackground?: string
  /**
   * fork 接力来源（可选）：给了就在共享背景之后、公共段之前插入一段过渡说明——
   * 「这段上下文来自 <来源角色> 的会话；现在你是 <角色>」。不给就没有这一段（普通 spawn 逐字节不变）。
   */
  forkFrom?: { childId: string; sourceRole?: string; targetRole: string }
}): string {
  const lines = [
    '本次任务：',
    input.task,
    '',
    `本任务 taskId：${input.taskId}——你的分工记录与工作报告都挂在这个任务下。`,
    `根会话（rootSessionId）：${input.rootSessionId}——之后每次保存工作记录都必须显式带上它，不要用你自己的会话 ID 充当。`,
    '你的角色与职责在系统提示词的「你的角色与职责」段里，按它行事。',
    '工作资料用记录工具保存（task/assignment/report/summary）；进度、问题与结果按报告链报给上级（worker→Router→用户）。',
    '完成后保存报告记录（标注工作标签），并把结果与产物位置写清楚；不要等待额外系统确认。',
  ]
  const head: string[] = []
  const background = input.sharedBackground?.trim() ?? ''
  if (background !== '') head.push(background, '')
  if (input.forkFrom !== undefined) head.push(formatForkRelayNote(input.forkFrom), '')
  const tail: string[] = []
  if (input.duty !== undefined) {
    // 个体段与系统层同一段式（见 collaboration/context.ts 的 renderDuty）：两轨措辞一致，模型读作同一件事。
    const description = input.duty.description.trim()
    tail.push(
      '',
      '## 你的角色与职责',
      `你的角色：${input.duty.roleName}。`,
      '下面是你的职责说明（你的角色设定，按它行事）：',
      description === '' ? '（该角色模板未写职责说明）' : description,
    )
  }
  return [...head, ...lines, ...tail].join('\n')
}

/**
 * fork 接力过渡说明（纯函数）：新会话继承的是来源会话已完成的轮次，必须一句话点明
 * 「这段上下文来自谁、你现在是谁」，并说明完成通知不经来源会话（直接上级是 Router）。
 */
export function formatForkRelayNote(input: { childId: string; sourceRole?: string; targetRole: string }): string {
  const source = input.sourceRole?.trim() === undefined || input.sourceRole.trim() === ''
    ? `上游子会话（${input.childId}）`
    : `${input.sourceRole.trim()}（${input.childId}）`
  return [
    '## fork 接力（从上游子会话继承上下文）',
    `这段上下文来自 ${source}的会话；现在你是 ${input.targetRole}。上面是上游会话已完成的对话轮次，接着做你这一棒。`,
    '你的直接上级是 Router（根会话）：进度与结果照旧用 send_message 报给 Router、并写工作报告记录；来源会话不会收到你的完成通知。',
  ].join('\n')
}

/** 职责要点：职责正文第一段压成一行，超长截断（Agent Society roleDutySummary 同款口径）。 */
export function roleDutyGist(description: string, max = 160): string {
  const first = description
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .find((paragraph) => paragraph !== '')
  if (first === undefined) return ''
  const flat = first.replace(/\s+/g, ' ').trim()
  const points = Array.from(flat)
  return points.length <= max ? flat : `${points.slice(0, max).join('')}…`
}

/** continue 追加消息：原文之后附一行「任务 + 职责要点」（单行；Agent Society composeFollowUp 同款）。
 *
 *  子会话被压缩后可能忘了自己负什么责，职责要点行随每条追加消息重附。任务标题与角色名也压成
 *  单行，保证这一行只有一行。不给 duty（反查不到角色）时输出与 B1 之前逐字节相同。
 */
export function composeContinueMessage(input: {
  task: string
  taskId: string
  taskTitle: string
  duty?: { roleName: string; description: string }
}): string {
  const lines = [
    '同一任务追加要求（已同步进该任务描述），优先续用你已有的上下文；需要补人由 Router 决定。',
    `任务 taskId：${input.taskId}`,
    input.task,
  ]
  if (input.duty !== undefined) {
    const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
    const gist = roleDutyGist(input.duty.description)
    lines.push(
      `[上下文] 任务：${oneLine(input.taskTitle)}（${input.taskId}）；你的职责：${oneLine(input.duty.roleName)}${gist === '' ? '' : `——${gist}`}`,
    )
  }
  return lines.join('\n\n')
}

/** 构造 router_dispatch 工具定义。 */
export function buildDispatchTool(deps: DispatchDeps): ToolDefinition {
  return {
    name: 'router_dispatch',
    description:
      '按角色派发子会话（职责由代码注入：系统提示词与初始指令末尾各一份；初始指令最前面还有一段所有成员共享的「任务背景」）。' +
      '传入角色名（须已存在于角色库）、任务内容与派发方式；' +
      '创建成功自动登记一条分工记录（关联子会话、待处理标签）。' +
      '归属任务两种给法：给 taskId → 在该任务下派发；省略 taskId → 自动新建一条任务（taskTitle 必填；' +
      'parentTaskId 可选，新任务作为它的子任务，通常传主任务）。' +
      'spawn=轻装新建（默认，材料自足，子会话不继承你的对话历史；子会话的背景由任务说明、交接单与工作记录传递，子会话自己读记录）；' +
      'continue=向既有子会话追加要求（expectedChildId 必填，从该任务的分工记录取；追加要求会自动拼进它归属的任务描述，消息末尾附一行职责要点）。' +
      'fork 接力（spawn 的可选来源 fromChildId）：spawn 时给 fromChildId（同一任务树分工记录里登记、且仍在运行中的子会话）就从该来源 fork 新建——宿主 fork 提供方以来源会话为 parent，新会话继承来源已完成的对话轮次，初始指令注明上下文来自哪个角色；来源已结束/未登记/不在运行则拒绝并说明（退回普通 spawn）。' +
      '子会话模型可按能力级别自动选（level 参数，高/中/低，不传默认中），或显式指定 provider + model（必须成对提供），或用 models 传入显式模型列表（provider+model 对象数组）；' +
      '自动选：从宿主可路由目录里该级别的模型（显式标签 > 内置预填 > 默认中）均匀随机选一个，排成回退链；熔断中的模型会被跳过（按提供方+模型逐个记，出错后一段时间内不参与回退），' +
      '全部熔断时仍照常派；目录里已不存在的模型与额度不足的模型自动跳过（都不作为起点、不进回退链，目录/额度说明块写明）；' +
      '所选级别没有可路由模型时退到「中」再派（level.fallback 写明原因）；「中」也没有可路由模型时拒绝派发并说明（建任务前拒绝，不留孤儿任务）。' +
      '显式指定：传 provider + model（提供方 id + 模型 id，取值来自宿主模型目录），校验目录可路由后作为派发首项；' +
      '失败后回退链去重续接既有按 level 得到的候选；不传则完全按 level 自动选。' +
      '显式模型列表（models）：provider+model 对象数组，至少 1 项、无上限；与 provider/model 互斥，只在 spawn 生效；' +
      '列表内按配置权重选首项，其余按同一顺序作为回退链；失败只在列表内回退，不从全局按 level 选候选。' +
      '推理强度按换过去那个模型自己的中间档给：目录能查到它声明的档位时取中间一档，查不到就不带这一项（按模型/通道自己的默认）。' +
      'rootSessionId 必须显式传入。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        rootSessionId: { type: 'string', description: '根会话 ID（显式传入，不可推断）' },
        role: { type: 'string', description: '角色名（角色库中的名称，如 执行者/调研员/评审员）' },
        task: { type: 'string', description: '给该角色的任务内容（目标、约束、验收条件、材料位置）' },
        mode: {
          type: 'string',
          enum: [...DISPATCH_MODES],
          description: 'spawn 新建子会话（默认，轻装不继承对话历史，背景靠任务说明、交接单与记录传递）；continue 向 expectedChildId 指定的既有子会话追加要求，失败不换模式',
        },
        fromChildId: {
          type: 'string',
          description: '可选，fork 接力来源：指定来源子会话 childId（须在本任务树分工记录里登记、且仍在运行/未结束）。给定则走 fork 新建——以来源会话为 parent，继承它已完成的对话轮次，初始指令注明「这段上下文来自 <来源角色> 的会话；现在你是 <角色>」；来源已结束（宿主已释放）或未登记会拒绝并说明，退回普通 spawn。只配合 spawn 使用（continue 不接受）；不给则普通 spawn',
        },
        provider: { type: 'string', description: '模型提供方 id（宿主模型目录里的提供方）；与 model 必须成对提供，只在 spawn 生效；与 models 互斥；不传则按 level 自动选' },
        model: { type: 'string', description: '模型 id（该提供方下的模型）；与 provider 必须成对提供，只在 spawn 生效；与 models 互斥；不传则按 level 自动选' },
        models: {
          type: 'array',
          description: '显式模型列表：provider+model 对象数组（至少 1 项，无上限）；与 provider/model 互斥，只在 spawn 生效；列表内按配置权重选首项、其余按同一顺序回退，失败只在列表内回退，不从全局按 level 选候选',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              provider: { type: 'string', description: '模型提供方 id（宿主模型目录里的提供方）' },
              model: { type: 'string', description: '模型 id（该提供方下的模型）' },
            },
            required: ['provider', 'model'],
          },
        },
        level: { type: 'string', enum: [...DISPATCH_LEVELS], description: '能力级别：high/medium/low（界面显示 高/中/低），不传默认 medium；只对 spawn 生效。不传 provider/model 时从该级别的候选里均匀随机选一个并自动排成回退链' },
        taskId: { type: 'string', description: '归属任务的记录 ID（给了就在该任务下派发；省略则自动新建任务）' },
        taskTitle: { type: 'string', description: '省略 taskId 时必填：自动新建的任务标题' },
        parentTaskId: { type: 'string', description: '省略 taskId 时可选：新任务挂在这个父任务下（通常传主任务）' },
        expectedChildId: { type: 'string', description: '仅 continue 必填：从归属任务的分工记录（assignment.sessions）取得的确切子会话 ID' },
      },
      required: ['rootSessionId', 'role', 'task', 'mode'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          childId: { type: 'string' },
          taskId: { type: 'string', description: '本次派发归属（或自动新建）的任务 ID' },
          createdTask: { type: 'boolean', description: '本次是否自动新建了任务' },
          record: {
            type: 'object',
            additionalProperties: false,
            properties: { taskId: { type: 'string' }, recordId: { type: 'string' }, path: { type: 'string' } },
          },
          messageId: { type: 'string', description: 'continue：追加要求已投递到既有子会话的宿主回执' },
          recordError: { type: 'string' },
          model: {
            type: 'object',
            additionalProperties: false,
            description: '实际传给子会话的第一个候选（洗牌后的第一项）；候选为空时不出现',
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
            },
            required: ['provider', 'model'],
          },
          explicitModel: {
            type: 'object',
            additionalProperties: false,
            description: '显式指定的模型（传了 provider + model 或 models 时才出现）：单模型时为首项，回退链去重续接按 level 选出的候选；列表时为列表加权后的实际首项',
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
            },
            required: ['provider', 'model'],
          },
          explicitModels: {
            type: 'array',
            description: '显式模型列表（传了 models 时才出现）：按配置权重排定的完整顺序，首项即本次派出的模型，其余依次为失败回退链（仅限列表内）',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                provider: { type: 'string' },
                model: { type: 'string' },
              },
              required: ['provider', 'model'],
            },
          },
          level: {
            type: 'object',
            additionalProperties: false,
            description: '能力级别结果：请求的级别与实际派出的级别（退让时不同，fallback 写明原因与被放弃级的归因）',
            properties: {
              requested: { type: 'string', enum: [...DISPATCH_LEVELS], description: '请求级别' },
              used: { type: 'string', enum: [...DISPATCH_LEVELS], description: '实际派出的级别' },
              source: { type: 'string', enum: ['explicit', 'preset', 'default'], description: '派出模型生效级别的来源' },
              explicit: {
                type: 'object',
                additionalProperties: false,
                description: '显式指定的模型（传了 provider + model 或 models 时才出现）：标识本次使用了指定模型，列表时为首项',
                properties: {
                  provider: { type: 'string' },
                  model: { type: 'string' },
                },
                required: ['provider', 'model'],
              },
              fallback: {
                type: 'object',
                additionalProperties: false,
                description: '退到「中」时才有：被放弃那一级（请求级）的原因',
                properties: {
                  from: { type: 'string', enum: [...DISPATCH_LEVELS], description: '被放弃的级别' },
                  reason: { type: 'string', enum: ['no-routable', 'no-quota-sufficient'] },
                  skipped: {
                    type: 'array',
                    description: '被放弃级的不可用清单（与顶层 catalog.skipped / quota.skipped 同形状）',
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        provider: { type: 'string' },
                        model: { type: 'string' },
                        cause: { type: 'string', enum: ['quota', 'missing', 'provider-empty'] },
                        reason: { type: 'string' },
                        observed: { type: 'number' },
                      },
                      required: ['provider', 'model', 'cause', 'reason'],
                    },
                  },
                  note: { type: 'string', description: '人可读的一句话说明' },
                },
                required: ['from', 'reason', 'note'],
              },
              note: { type: 'string', description: '人可读的一句话说明（没有退让时只描述实际派出的那一档）' },
            },
            required: ['requested', 'used', 'source'],
          },
          breaker: {
            type: 'object',
            additionalProperties: false,
            description: '本次派发的熔断情况（没有候选被跳过时不出现）：被跳过的候选、是否全部候选都在熔断中',
            properties: {
              skipped: {
                type: 'array',
                description: '因熔断被跳过的候选',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: { provider: { type: 'string' }, model: { type: 'string' } },
                  required: ['provider', 'model'],
                },
              },
              allTripped: { type: 'boolean', description: '全部候选都在熔断中（仍按轮转派出）' },
              note: { type: 'string', description: '人可读的一句话说明' },
            },
          },
          catalog: {
            type: 'object',
            additionalProperties: false,
            description: '本次派发的目录过滤情况（没有候选被跳过时不出现）：被跳过的「不在模型目录里」的候选',
            properties: {
              skipped: {
                type: 'array',
                description: '因不在宿主模型目录里被跳过的候选（不作为起点、不进回退链）；provider-empty=该提供方当前无可用模型（可能已被隐藏），missing=模型不在清单',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    provider: { type: 'string' },
                    model: { type: 'string' },
                    reason: { type: 'string', enum: ['missing', 'provider-empty'] },
                  },
                  required: ['provider', 'model', 'reason'],
                },
              },
              allHidden: { type: 'boolean', description: '全部被跳过的候选都因提供方无可用模型（可能已被隐藏）' },
              note: { type: 'string', description: '人可读的一句话说明' },
            },
          },
          quota: {
            type: 'object',
            additionalProperties: false,
            description: '本次派发的额度预判情况（没有候选被额度跳过、也未降级时不出现）',
            properties: {
              skipped: {
                type: 'array',
                description: '因额度不足被跳过的候选（不作为起点、不进回退链）；reason 是哪一项不够，observed 是读到的观测值',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    provider: { type: 'string' },
                    model: { type: 'string' },
                    reason: { type: 'string', enum: ['ratio', 'balance', 'uses'] },
                    observed: { type: 'number', description: '观测值：ratio=剩余比例 0..1，balance=credit 余额，uses=剩余次数' },
                  },
                  required: ['provider', 'model', 'reason', 'observed'],
                },
              },
              allSkipped: { type: 'boolean', description: '请求级别的全部候选（含退让链上的「中」）额度不足：已忽略额度预判、照常派' },
              note: { type: 'string', description: '人可读的一句话说明' },
            },
          },
        },
        required: ['childId'],
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args: unknown, exec: unknown): Promise<unknown> {
      if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        throw new CollaborationError('INVALID_INPUT', '参数必须是对象')
      }
      const a = args as Record<string, unknown>
      const rootSessionId = nonEmpty(a.rootSessionId, 'rootSessionId')
      const roleName = nonEmpty(a.role, 'role').trim()
      const task = nonEmpty(a.task, 'task')
      const mode = a.mode
      if (mode !== 'spawn' && mode !== 'continue') {
        throw new CollaborationError('INVALID_INPUT', `mode 必须是 ${DISPATCH_MODES.join(' 或 ')}`)
      }
      if (mode !== 'continue' && a.expectedChildId !== undefined) {
        throw new CollaborationError('INVALID_INPUT', 'expectedChildId 只能配合 continue 使用，新建不需要')
      }
      if (mode === 'continue' && a.fromChildId !== undefined) {
        throw new CollaborationError('INVALID_INPUT', 'fromChildId 只配合 spawn（fork 接力）使用；continue 直接向 expectedChildId 指定的子会话追加要求')
      }
      // 显式模型参数（provider/model 与 models 互斥）：形状、互斥与模式校验都在任何副作用之前。
      const selection = validateModelSelection(a, mode)
      const explicitModel = selection.kind === 'single' ? { provider: selection.provider, model: selection.model } : undefined
      const explicitModelList = selection.kind === 'list' ? selection.models : undefined
      if (deps.subagents === undefined) {
        throw new CollaborationError('IO_ERROR', 'subagents 服务不可用：无法创建子会话（检查宿主装载）')
      }
      const parent = (exec as DispatchExec | undefined)?.agent
      if (parent === undefined) {
        throw new CollaborationError('INVALID_INPUT', 'router_dispatch 需要调用方 agent（exec.agent 缺失）')
      }
      const execSignal = (exec as DispatchExec | undefined)?.signal
      const signal = execSignal instanceof AbortSignal ? execSignal : dispatchLifetime.signal
      // 写后刷新活跃任务视图：子会话与任务关联立刻进上下文段。失败只告警。
      const afterWrite = async (): Promise<void> => {
        if (deps.afterWrite === undefined) return
        try {
          await deps.afterWrite(rootSessionId)
        } catch (error) {
          console.warn('[dsh-router] active-task view refresh failed after dispatch:', error instanceof Error ? error.message : String(error))
        }
      }

      // ── continue：向既有子会话追加要求 ───────────────────────────────────────
      if (mode === 'continue') {
        const childId = nonEmpty(a.expectedChildId, 'expectedChildId')
        // 该子会话归属哪个任务：看分工记录里谁的 sessions 含它。必须唯一，否则不投递。
        const assignments = await deps.records.list(rootSessionId, { kind: 'assignment' })
        const owners = assignments.filter((row) => (row.sessions ?? []).some((link) => link.sessionId === childId))
        if (owners.length === 0) {
          throw new CollaborationError('INVALID_INPUT', `没有登记子会话 ${childId} 的分工记录，已停止；用 router_record_list(kind=assignment) 核对 expectedChildId，不得臆造。`)
        }
        if (owners.length > 1) {
          throw new CollaborationError('INVALID_INPUT', `子会话 ${childId} 登记在多个分工下（${owners.map((r) => r.taskId).join('、')}），归属不唯一，已停止；请先核对并消除冲突。`)
        }
        const owner = owners[0]!
        const taskId = owner.taskId
        // 把追加要求拼进归属任务的描述：任务描述始终是「现在要做什么」的权威来源。
        const owned = await deps.records.read(rootSessionId, taskId, taskId)
        const appended = `${owned.record.body}\n\n${APPEND_MARKER}\n${task}`
        await deps.records.update(rootSessionId, taskId, taskId, { body: appended })
        await afterWrite()
        // 职责要点行（B1 双轨装配）：角色名从分工记录反查（不信调用方传的 role），职责正文读
        // 同一份角色模板。读不到角色（已删/改名）照常投递、只告警——追加要求本身不被这一行挡住。
        const roleLabel = (owner.sessions ?? []).find((link) => link.sessionId === childId)?.label
        let duty: { roleName: string; description: string } | undefined
        if (roleLabel !== undefined) {
          try {
            duty = { roleName: roleLabel, description: (await deps.roles.read(roleLabel)).description.trim() }
          } catch (error) {
            console.warn('[dsh-router] continue: role duty lookup failed, message sent without duty gist:', error instanceof Error ? error.message : String(error))
          }
        }
        const text = composeContinueMessage({ task, taskId, taskTitle: owned.record.title, duty })
        try {
          if (!deps.subagents.sendMessage) throw new Error('宿主缺少向子会话投递的能力')
          const messageId = await deps.subagents.sendMessage(parent, childId, [{ type: 'text', text }], { signal })
          // 给它发消息也算一次活动：名额看护据此判断「这个子会话还在动」。
          deps.slotKeeper?.markActive(childId)
          if (typeof messageId !== 'string' || !messageId.trim()) throw new Error('宿主未返回消息编号')
          return { childId, taskId, messageId }
        } catch (error) {
          throw new CollaborationError('IO_ERROR', `向子会话 ${childId} 投递未获回执：${String(error)}。核对状态，确实无法继续时请用户确认交接。`)
        }
      }

      // ── spawn：新建子会话（可带 fromChildId 走 fork 接力） ─────────────────────
      // 新建默认走 spawn：子会话背景靠任务说明、交接单与工作记录传递（子会话自己读记录），
      // 不继承 Router 的对话历史。给了 fromChildId 则走宿主 fork 提供方：以该来源子会话为
      // parent，继承它已完成的轮次。级别参数：只在 spawn 生效（continue 在上面已直接返回），缺省 medium。
      // fork 来源校验（只读、无副作用）：必须在同一根会话的任务树里有分工登记，且仍活着
      // （resident）——宿主在子会话结束时 dispose 并移出 resident，已结束的来源当不了 parent。
      let forkSource: { childId: string; agent: unknown; roleLabel?: string } | undefined
      if (a.fromChildId !== undefined) {
        const fromChildId = nonEmpty(a.fromChildId, 'fromChildId')
        const assignments = await deps.records.list(rootSessionId, { kind: 'assignment' })
        let sourceRole: string | undefined
        let registered = false
        for (const row of assignments) {
          const link = (row.sessions ?? []).find((item) => item.sessionId === fromChildId)
          if (link === undefined) continue
          registered = true
          if (sourceRole === undefined && typeof link.label === 'string' && link.label.trim() !== '') sourceRole = link.label
        }
        if (!registered) {
          throw new CollaborationError(
            'INVALID_INPUT',
            `来源子会话 ${fromChildId} 没有在本根会话（${rootSessionId}）的任务树里登记（查 assignment 记录），已停止；请用 router_record_list(kind=assignment) 核对 fromChildId，不得臆造；不用 fork 就去掉 fromChildId 走普通 spawn。`,
          )
        }
        const sourceAgent = deps.liveAgent?.(fromChildId)
        if (sourceAgent === undefined || sourceAgent === null) {
          throw new CollaborationError(
            'INVALID_INPUT',
            `来源子会话 ${fromChildId} 当前不在运行（已结束或未激活），无法从它 fork——宿主只允许活着的子会话作为 fork 来源，已结束的子会话已被宿主释放。请改用普通 spawn（它的产出靠工作报告记录、交接单与任务描述传递）。`,
          )
        }
        if (sourceAgent === parent) {
          throw new CollaborationError('INVALID_INPUT', `来源子会话 ${fromChildId} 就是调用方自己，不能从自己 fork`)
        }
        forkSource = { childId: fromChildId, agent: sourceAgent, ...(sourceRole === undefined ? {} : { roleLabel: sourceRole }) }
      }
      const level = a.level === undefined ? 'medium' : a.level
      if (level !== 'high' && level !== 'medium' && level !== 'low') {
        throw new CollaborationError('INVALID_INPUT', `level 必须是 ${DISPATCH_LEVELS.join(' / ')}`)
      }
      // 读角色（无副作用）：角色不存在就什么都不写，不会留下自动建的孤儿任务。
      // S5 的顺序要求：**不传模型时先读角色再读目录**（避免角色不存在时先白等目录读取 5s），
      // 但与「显式模型在读角色前校验」冲突——调和点：显式模型先读目录校验（不留副作用），
      // 非显式模型把角色读取放在目录读取之前。二者都不能省目录（候选全集唯一来源）。
      let catalog: Awaited<ReturnType<typeof readDispatchCatalog>>
      let role: Awaited<ReturnType<NonNullable<DispatchDeps['roles']>['read']>>
      let explicitFirst: RoleModelCandidate | undefined
      let explicitListSequence: RoleModelCandidate[] | undefined
      // 权重（可选）：同等可用的候选里按权重抽起点；读失败按空表（默认 5）继续。
      const weightMap = new Map<string, number>()
      let weightMapLoaded = false
      const loadWeights = async (): Promise<void> => {
        if (weightMapLoaded) return
        weightMapLoaded = true
        try {
          const saved = await deps.modelWeights?.read()
          for (const entry of saved?.entries ?? []) weightMap.set(`${entry.provider}\0${entry.model.trim().toLowerCase()}`, entry.weight)
        } catch { /* 权重读失败不影响派发。 */ }
      }
      if (explicitModelList !== undefined) {
        // 显式模型列表：先读目录校验每一项都可路由，再读权重并加权排序；
        // 全部校验都在读角色 / 建任务等副作用之前完成（拒绝时不留任何记录）。
        catalog = await readDispatchCatalog(deps.modelCatalog, signal)
        if (catalog.problem !== undefined) {
          throw new CollaborationError('INVALID_INPUT', `派发已拒绝：读取宿主模型目录失败（${catalog.problem}），无法校验显式模型列表。请稍后重试，或在模型设置里确认模型目录可用。`)
        }
        const providers = catalog.read.routableProviders.map((id) => ({ id }))
        const invalid = explicitModelList.filter((candidate) =>
          judgeRoutable(
            providers,
            catalog.read.groups.find((g) => g.id === candidate.provider)?.models,
            candidate.provider,
            candidate.model,
          ) !== 'present')
        if (invalid.length > 0) {
          const names = invalid.map((candidate) => `${candidate.provider}/${candidate.model}`).join('、')
          throw new CollaborationError('INVALID_INPUT', `派发已拒绝：显式模型列表中的 ${names} 不在宿主可路由目录里（或提供方当前无可用模型）。请核对模型设置或模型目录。`)
        }
        await loadWeights()
        const ordered = weightedOrder(explicitModelList, weightMap, deps.random)
        if (ordered.length === 0) {
          throw new CollaborationError('INVALID_INPUT', '派发已拒绝：显式模型列表内全部模型的权重都不大于 0，没有可派发的候选。')
        }
        explicitListSequence = ordered
        explicitFirst = ordered[0]
        role = await deps.roles.read(roleName)
      } else if (explicitModel !== undefined) {
        // 显式场景：先读目录（候选全集唯一来源），校验模型（在读角色前，不留副作用）。
        catalog = await readDispatchCatalog(deps.modelCatalog, signal)
        const verdict = judgeRoutable(
          catalog.read.routableProviders.map((id) => ({ id })),
          catalog.read.groups.find((g) => g.id === explicitModel.provider)?.models,
          explicitModel.provider,
          explicitModel.model,
        )
        if (verdict !== 'present') {
          const reason = verdict === 'missing' ? '模型不在目录里' : '提供方当前无可用模型（可能已被隐藏）'
          throw new CollaborationError('INVALID_INPUT', `派发已拒绝：显式指定的模型 ${explicitModel.provider}/${explicitModel.model} ${reason}。请核对模型设置或模型目录。`)
        }
        explicitFirst = { provider: explicitModel.provider, model: explicitModel.model }
        role = await deps.roles.read(roleName)
        await loadWeights()
        // 非显式场景：先读角色再读目录（S5：角色不存在时不白等目录读取 5s）。
      } else {
        role = await deps.roles.read(roleName)
        catalog = await readDispatchCatalog(deps.modelCatalog, signal)
        await loadWeights()
      }
      // 级别成员：目录中生效级别为 L 的对 ∪ 显式标签为 L 的对 ∪ 预填为 L 的对（预填对只在 provider
      // 出现在宿主 provider 名单里时才算——没装的提供方不算数）。角色围栏不再参与派发。
      const gate = deps.concurrency
      const explicitLevels = new Map<string, ModelLevel>()
      try {
        const labels = await deps.modelLevels?.read()
        if (!labels?.problem && !labels?.problemIo) {
          // 键里的 model 段小写归一：目录发布上游小写 id，标签可能写成大写，不归一就对不上。
          for (const entry of labels?.entries ?? []) explicitLevels.set(`${entry.provider}\0${modelKey(entry.model)}`, entry.level)
        }
      } catch { /* 标签读失败按空表处理。 */ }
      let views: LevelView[]
      let picked: { view: LevelView; sequence: RoleModelCandidate[] }
      let used: DispatchLevel
      let finalSequence: RoleModelCandidate[]
      let ignoreQuota = false
      if (explicitModelList !== undefined) {
        // 显式模型列表：列表就是全部候选（加权顺序已排定）；不读/不使用 level 候选，
        // 不做目录可路由过滤、熔断、额度、并发过滤，也不做全局 level 候选补充或退让。
        finalSequence = explicitListSequence!
        const listView: LevelView = {
          routable: [],
          quotaSufficient: [],
          catalogView: { sequence: [], skipped: [], allMissing: false, allHidden: false },
          quotaView: { sequence: [], skipped: [], allSkipped: false },
          breakerView: { sequence: [], skipped: [], allTripped: false },
        }
        views = [listView]
        picked = { view: listView, sequence: finalSequence }
        used = level
      } else {
        /** 按权重排序（权重 0 = 永不选）；没有权重表时行为与均匀随机一致。 */
        const order = (models: readonly RoleModelCandidate[]): RoleModelCandidate[] =>
          weightMap.size === 0 ? shuffleCandidates(models, deps.random) : weightedOrder(models, weightMap, deps.random)
        /** 去掉跑满的 provider；全满时返回空并记下满的家。 */
        const withRoom = (models: readonly RoleModelCandidate[]): { usable: RoleModelCandidate[]; full: string[] } => {
          if (gate === undefined) return { usable: [...models], full: [] }
          const usable = models.filter((candidate) => gate.hasRoom(candidate.provider))
          const full = [...new Set(models.filter((candidate) => !gate.hasRoom(candidate.provider)).map((candidate) => candidate.provider))]
          return { usable, full }
        }
        const installed = new Set(catalog.read.routableProviders)
        for (const failure of catalog.read.failures) if (failure.id) installed.add(failure.id)
        try {
          const llm = deps.llm?.() as Partial<ModelListedLlm> | undefined
          if (llm?.listProviders) {
            const providers = await withTimeout(Promise.resolve().then(() => llm.listProviders!()))
            if (Array.isArray(providers)) for (const provider of providers) if (provider.id) installed.add(provider.id)
          }
        } catch { /* 额外名单只为归因，绝不扩大可路由集合。 */ }
        const members = levelMembers(level, catalog, explicitLevels, installed)
        // 级别退让：chain = [L] 或 [L, 中]（L 本身是中时只有一级）。显式指定模型时保留退让逻辑（用于计算回退链）。
        const chain: DispatchLevel[] = level === 'medium' ? ['medium'] : [level, 'medium']
        // 逐级走：目录归因 → 熔断 → 额度；记录每一级的过滤视图，退让时被放弃级的归因进 level.fallback。
        views = []
        const fullProviders: string[] = []
        let chosen: { view: LevelView; sequence: RoleModelCandidate[] } | undefined
        ignoreQuota = false
        for (let i = 0; i < chain.length; i++) {
          const step = chain[i]!
          const candidates = i === 0 ? members : levelMembers(step, catalog, explicitLevels, installed)
          // 显式指定模型时，即使该级无候选也不拒绝，继续计算回退链（可能为空）。
          const view = await filterLevel(candidates, deps, signal, catalog, installed)
          views.push(view)
          // 显式指定模型：跳过空候选的拒绝逻辑，只在有候选时正常处理。
          if (explicitFirst !== undefined && view.routable.length === 0) {
            if (i < chain.length - 1) continue
            // 末级也无候选：显式指定模型的情况下，回退链就是 [显式首项]，chosen 用空视图。
            chosen = { view, sequence: [] }
            break
          }
          if (view.routable.length === 0) {
            // 这一级没有可路由候选：末级 → 拒绝派发（两级都没有可路由模型）；否则退让。
            if (i === chain.length - 1) {
              const original = views[0]!
              if (original.routable.length > 0) {
                ignoreQuota = true
                const relaxedOriginal = withRoom(original.routable)
                if (relaxedOriginal.usable.length === 0) {
                  // 显式指定模型：回退候选全满并发不拒绝（显式首项照常派，回退链可为空，S4）。
                  if (explicitFirst !== undefined) {
                    chosen = { view: original, sequence: [] }
                    break
                  }
                  throw new CollaborationError('INVALID_INPUT',
                    `派发已拒绝：可用的模型所在提供方都已跑满并发上限（${[...new Set(relaxedOriginal.full)].join('、')}）。请等已有子会话结束后重试，或在模型能力级别面板里调高该家的并发数。`)
                }
                chosen = { view: original, sequence: order(relaxedOriginal.usable) }
                break
              }
              throw new CollaborationError('INVALID_INPUT', rejectMessage(level, views, catalog))          }
            continue
          }
          if (view.quotaSufficient.length > 0) {
            const room = withRoom(view.quotaSufficient)
            if (room.usable.length > 0) {
              chosen = { view, sequence: order(room.usable) }
              break
            }
            // 额度够但每家都跑满：链上还有下一级就退让，末级则拒绝并点名满的家。
            if (i < chain.length - 1) { fullProviders.push(...room.full); continue }
            // 显式指定模型：回退候选全满并发不拒绝（显式首项照常派，回退链可为空，S4）。
            if (explicitFirst !== undefined) {
              ignoreQuota = true
              chosen = { view, sequence: [] }
              break
            }
            throw new CollaborationError('INVALID_INPUT',
              `派发已拒绝：可用的模型所在提供方都已跑满并发上限（${[...new Set(room.full)].join('、')}）。请等已有子会话结束后重试，或在模型能力级别面板里调高该家的并发数。`)
          }
          // 这一级可路由候选全被额度跳过：链上还有下一级（「中」）→ 退让（记 fallback 后继续）。
          if (i < chain.length - 1) continue
          // 末级（「中」）也全被额度跳过 → 忽略额度预判、照常派（不堵死任务）。
          ignoreQuota = true
          const relaxed = withRoom(view.routable)
          if (relaxed.usable.length === 0) {
            // 显式指定模型：回退候选全满并发不拒绝（显式首项照常派，回退链可为空，S4）。
            if (explicitFirst !== undefined) {
              chosen = { view, sequence: [] }
              break
            }
            throw new CollaborationError('INVALID_INPUT',
              `派发已拒绝：可用的模型所在提供方都已跑满并发上限（${[...new Set(relaxed.full)].join('、')}）。请等已有子会话结束后重试，或在模型能力级别面板里调高该家的并发数。`)
          }
          chosen = { view, sequence: order(relaxed.usable) }
          break
        }
        picked = chosen!
        // 非显式场景的 used：按退让链实际选中的级别（用于 fallbackView 归因判断）。
        // 显式场景不用它——level.used/source 由 buildLevelInfo 按显式首项实际生效级别计算（R1）。
        used = chain[views.indexOf(picked.view)]!
        // 显式指定模型：首项为指定的模型，回退链为原序列去重（去掉与首项重复的项）。
        finalSequence = picked.sequence
        if (explicitFirst !== undefined) {
          finalSequence = [explicitFirst, ...picked.sequence.filter((c) => !(c.provider === explicitFirst.provider && c.model === explicitFirst.model))]
        }
      }
      // 熔断过滤情况随返回值带出去：跳过了哪些、是不是全部熔断（全部熔断也照常派，别让人以为没派）。
      // 熔断信息来自 filterLevel 内部的 breakerView（在洗牌前、目录过滤后的候选上做的过滤），
      // 不用 picked.sequence 再过滤一次（picked.sequence 已不含熔断候选，会丢失 skipped 信息）。
      // 显式指定模型若与熔断/额度/目录候选重复：它已作为首项照常派出，不能又被列为「跳过」（R2）。
      const isExplicit = (c: { provider: string; model: string }): boolean =>
        explicitFirst !== undefined && c.provider === explicitFirst.provider && c.model === explicitFirst.model
      const rawBreakerView = picked.view.breakerView
      const breakerView = explicitFirst === undefined
        ? rawBreakerView
        : {
            ...rawBreakerView,
            skipped: rawBreakerView.skipped.filter((row) => !isExplicit(row)),
            allTripped: rawBreakerView.allTripped && rawBreakerView.skipped.every(isExplicit) ? false : rawBreakerView.allTripped,
          }
      // 目录过滤视图（用于返回值与归因）：picked.view 里的目录跳过清单。
      const rawCatalogView = picked.view.catalogView
      const catalogView = explicitFirst === undefined
        ? rawCatalogView
        : { ...rawCatalogView, skipped: rawCatalogView.skipped.filter((row) => !isExplicit(row)) }
      // 额度过滤视图：忽略额度预判时也保留被跳过条目的原因与观测值。
      const rawQuotaView = picked.view.quotaView
      const quotaView = explicitFirst === undefined
        ? rawQuotaView
        : {
            ...rawQuotaView,
            skipped: rawQuotaView.skipped.filter((row) => !isExplicit(row)),
            allSkipped: rawQuotaView.allSkipped && rawQuotaView.skipped.every(isExplicit) ? false : rawQuotaView.allSkipped,
          }
      // 解析归属任务：给了 taskId 用它；省略则自动新建（taskTitle 必填，parentTaskId 可选）。
      let taskId: string
      let createdTask = false
      if (a.taskId !== undefined) {
        taskId = nonEmpty(a.taskId, 'taskId')
        await deps.records.read(rootSessionId, taskId, taskId) // 任务必须存在（read 会核身份与种类）
      } else {
        const title = nonEmpty(a.taskTitle, 'taskTitle（省略 taskId 时必填）')
        const parentTaskId = a.parentTaskId === undefined ? undefined : nonEmpty(a.parentTaskId, 'parentTaskId')
        const created = await deps.records.create(rootSessionId, {
          kind: 'task',
          parentRecordId: parentTaskId,
          title,
          body: task,
          workLabel: '待处理',
        })
        taskId = created.record.taskId
        createdTask = true
      }
      // 职责两轨同一源：同一份 duty 既进初始指令末尾的个体段，也进系统层的职责预热。
      const duties = deps.roleDuties
      const duty = { roleName: role.name, description: role.description.trim() }
      // 共享任务背景：从任务树顶层任务读（同树逐字节一致）。读不到就整段省略，不阻断派发。
      const sharedBackground = await resolveTaskBackground(deps.records, rootSessionId, taskId)
      // 分工记录正文 = 公共段（与 B1 之前逐字节一致）；给子会话的初始指令 = 共享背景 + 公共段 + 个体段。
      const briefing = composeDispatchInstruction({ task, taskId, rootSessionId })
      const instruction = composeDispatchInstruction({
        task,
        taskId,
        rootSessionId,
        duty,
        sharedBackground,
        ...(forkSource === undefined
          ? {}
          : { forkFrom: { childId: forkSource.childId, ...(forkSource.roleLabel === undefined ? {} : { sourceRole: forkSource.roleLabel }), targetRole: role.name } }),
      })
      // 创建子会话；失败原样上抛（不落记录，也不替剩下的候选再循环创建）。
      // signal 必传：宿主 startActivation 会 spec.signal.throwIfAborted()，缺席即 TypeError。
      // 序列为空时 request 不出现 agentOptions 键（D6，保持今天的调用形状）。
      // fork 接力：parent 换成来源子会话的 live agent，provider 用 fork，maxDepth 提到 3 容纳链。
      const creatingParent = forkSource === undefined ? parent : forkSource.agent
      const creatingProvider = forkSource === undefined ? 'spawn' : FORK_PROVIDER
      const creatingMaxDepth = forkSource === undefined ? SPAWN_MAX_DEPTH : FORK_RELAY_MAX_DEPTH
      // delivery：普通 spawn 通知 Router（parent = Router）；fork 的 parent 是来源 worker，用
      // 'caller' 免得完成通知去吵醒来源 worker（结果照旧由 worker 用 send_message + 报告记录报 Router）。
      const creatingDelivery: 'parent' | 'caller' = forkSource === undefined ? 'parent' : 'caller'
      const request: {
        prompt: Array<{ type: 'text'; text: string }>
        parent: unknown
        maxDepth: number
        agentOptions?: { provider: string; model: string; reasoningEffort?: ChildReasoningEffort }
      } = { prompt: [{ type: 'text', text: instruction }], parent: creatingParent, maxDepth: creatingMaxDepth }
      const first = finalSequence[0]
      // 推理强度：换过去的候选取它自己声明的中间档；目录读不到就不出现该键——硬传一档
      // 模型不认的强度会让子会话第一轮就死（UNSUPPORTED_REASONING_EFFORT）。没候选时不补强度。
      if (first !== undefined) {
        // resolveModelInfo 与目录同源（同一 modelCatalog face，运行时合并了强度查询）；旧版 llm 服务仍兼容。
        const catalogFace = deps.modelCatalog?.() as (ModelCatalogReaderFace & { resolveModelInfo?: ModelCatalogFace['resolveModelInfo'] }) | undefined
        const llmFace: ModelCatalogFace | undefined = catalogFace?.resolveModelInfo
          ? { resolveModelInfo: catalogFace.resolveModelInfo.bind(catalogFace) }
          : deps.llm?.()
        const effort = await childReasoningEffortOption(llmFace, first, signal)
        request.agentOptions = {
          provider: first.provider,
          model: first.model,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
        }
      }
      // 并发名额：在这家 provider 上占一个；子会话结束（activation.result 落定）即释放。
      // 拿不到 result 的老宿主按「启动即释放」——宁可少限流，也不让名额漏不回来。
      const release = first === undefined ? undefined : gate?.acquire(first.provider)
      // 预分配子会话 ID：职责预热 + 会话绑定写在启动之前（子会话首轮组装系统提示词就要拿到职责段）。
      // 发号失败不拦派发：退回「启动后再绑定」的旧时序——告警 + 返回值说明，两处都要看得见。
      let reservedChildId: string | undefined
      let dutyBindingFallbackReason: string | undefined
      if (deps.childIds !== undefined && duties !== undefined) {
        try {
          reservedChildId = await deps.childIds.reserve({ taskId, roleName: role.name })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          console.warn('[dsh-router] child id reservation failed, binding after start instead:', message)
          dutyBindingFallbackReason = `子会话 ID 预分配失败（${message}）`
        }
      }
      if (reservedChildId !== undefined && duties !== undefined) {
        duties.prime(reservedChildId, duty)
        try {
          await duties.bind({ sessionId: reservedChildId, rootSessionId, taskId })
        } catch (error) {
          // 绑定没落盘就不启动：启动了子会话也认不出自己是子会话（会被当成根会话）。
          // 撤销本次预留后拒绝派发——预分配带来的有意行为变化（未创建子会话、不落记录）。
          // 本次自动新建的任务记录也一并清理：派发被拒绝就什么都不留（不留下没人做的任务）。
          release?.()
          await revokeReservedChild(deps, reservedChildId)
          const cleanup = createdTask ? await discardCreatedTask(deps, rootSessionId, taskId) : ''
          throw new CollaborationError(
            'IO_ERROR',
            `会话绑定写入失败，已拒绝派发（未创建子会话${cleanup}）：${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          )
        }
      }
      let startedActivation: { childId: string; result?: Promise<unknown> }
      try {
        startedActivation = await deps.subagents.startActivation({
        // 普通 spawn 走 spawn 提供方（背景靠任务说明、交接单与工作记录传递，子会话自己读记录）；
        // fork 接力走 fork 提供方（parent = 来源子会话，继承它已完成的轮次）。
        provider: creatingProvider,
        label: `${role.name}·${taskId}`,
        // 扁平字段：宿主 0.2.2-rc.5 起从 spec 顶层读 parent/prompt/maxDepth/agentOptions，
        // 缺 parent 会直接 `spec.parent.id` 抛 TypeError（本轮现场）。
        parent: creatingParent,
        prompt: request.prompt,
        maxDepth: request.maxDepth,
        ...(request.agentOptions === undefined ? {} : { agentOptions: request.agentOptions }),
        signal,
        delivery: creatingDelivery,
        // 预分配的子会话 ID（只在预分配成功时出现）：宿主采纳它，绑定与职责就都赶在启动前落定了。
        ...(reservedChildId === undefined ? {} : { childId: reservedChildId }),
          // 嵌套字段：旧宿主（rc.4 及更早）仍读 request。
          request,
        })
      } catch (error) {
        release?.()
        // 启动失败（含 DUPLICATE_CHILD）：只撤销本次预留的这一个 ID，序号不回退，错误原样上抛。
        if (reservedChildId !== undefined) await revokeReservedChild(deps, reservedChildId)
        if (createdTask) await discardCreatedTask(deps, rootSessionId, taskId)
        if (forkSource !== undefined && error instanceof Error && /no subagent provider registered for "fork"/.test(error.message)) {
          throw new CollaborationError(
            'IO_ERROR',
            `宿主未注册 fork 提供方（${FORK_PROVIDER}），无法从来源子会话 ${forkSource.childId} fork；请改用普通 spawn（检查宿主 subagent-fork-in-process 装载）：${error.message}`,
            { cause: error },
          )
        }
        throw error
      }
      const childId = startedActivation.childId
      if (release !== undefined) {
        const pending = startedActivation.result
        let released = false
        const releaseOnce = (): void => {
          if (released) return
          released = true
          deps.slotKeeper?.forget(childId)
          release()
        }
        if (pending !== undefined && typeof pending.then === 'function') {
          // 正常路径：宿主在子会话落定（空闲 + 已 dispose）时 settle → 立刻释放。
          void pending.then(releaseOnce, releaseOnce)
          // 兜底一：登记给名额看护（每 30 分钟扫一次：子会话不在注册表 / 空闲超 5 分钟 → 释放）。
          deps.slotKeeper?.track({ childId, provider: first!.provider, model: first!.model, release: releaseOnce })
        } else {
          // 拿不到结果承诺（老宿主）：按「启动即释放」——宁可少限流，也不让名额漏不回来。
          releaseOnce()
        }
      }
      if (first !== undefined && deps.childModelRuns !== undefined) {
        const parentSessionId = agentId(parent)
        deps.childModelRuns.set(childId, {
          sequence: finalSequence,
          index: 0,
          phase: 'armed',
          rootSessionId,
          taskId,
          roleName: role.name,
          parentSessionId,
          failures: [],
        })
      }
      // 职责进系统提示词：预分配命中（宿主采纳了预分配 ID）时，职责预热与会话绑定已在启动前
      // 落定，这里什么都不用做。宿主没采纳预分配 ID（旧宿主忽略 childId）或没预分配 → 对实际 ID
      // 补做：先同步预热共享缓存，再落盘「子会话 → 根会话/任务」映射（跨重启仍能反查角色）。
      if (reservedChildId === undefined || childId !== reservedChildId) {
        if (reservedChildId !== undefined) {
          // 宿主没采纳预分配 ID（早于 0.2.2-rc.1 的宿主忽略 childId）：与发号失败同款告警，
          // 免得运维侧只看到「派发成功」却不知道已退回老时序。
          console.warn('[dsh-router] host did not adopt the reserved child id, binding after start instead:', `${reservedChildId} -> ${childId}`)
          dutyBindingFallbackReason = '宿主没有采纳预分配的子会话 ID（宿主早于 0.2.2-rc.1）'
          await revokeReservedChild(deps, reservedChildId)
        }
        duties?.prime(childId, duty)
        // 绑定（会话 → 根会话/任务）同时是「这个会话是子会话」的判据（见 role-duty.ts 的 kind()）。
        await bindRoleDuty(deps, childId, rootSessionId, taskId)
      }
      const sentModel = first === undefined ? {} : { model: { provider: first.provider, model: first.model } }
      const forkInfo = forkSource === undefined
        ? {}
        : { forkFrom: { childId: forkSource.childId, ...(forkSource.roleLabel === undefined ? {} : { role: forkSource.roleLabel }) } }
      // 退回「启动后绑定」时序必须看得见：除了控制台告警，返回值也带说明（模型与界面都看得到），
      // 否则首轮缺职责的回归会沿这条路悄悄回来。预分配命中时不带这个字段。
      const dutyBindingInfo = dutyBindingFallbackReason === undefined ? {} : {
        dutyBinding: {
          timing: 'after-start',
          reason: dutyBindingFallbackReason,
          note: `本次派发退回「启动后绑定」时序（原因：${dutyBindingFallbackReason}）：职责预热与会话绑定在子会话启动之后才写，子会话首轮不保证拿到「你的角色与职责」段。`,
        },
      }
      // 熔断情况随返回值带出去：跳过了哪些、是不是全部熔断（全部熔断也照常派，别让人以为没派）。
      const breakerInfo = breakerView.skipped.length === 0 ? {} : {
        breaker: {
          skipped: breakerView.skipped.map((row) => ({ provider: row.provider, model: row.model })),
          allTripped: breakerView.allTripped,
          note: breakerView.allTripped
            ? '全部候选处于熔断中，仍按回退链派出'
            : `跳过了 ${breakerView.skipped.length} 个熔断中的候选`,
        },
      }
      // 目录过滤情况随返回值带出去：跳过了哪些、归因（provider-empty = 提供方当前无可用
      // 模型，可能已被隐藏 / missing = 模型不在目录里）。没剔任何候选时不出现。
      const catalogInfo = catalogView.skipped.length === 0 ? {} : {
        catalog: {
          skipped: catalogView.skipped,
          ...(catalogView.allHidden ? { allHidden: true } : {}),
          note: catalogFilterNote(catalogView),
        },
      }
      // 额度预判情况随返回值带出去：额度不足被跳过（带是哪一项不够、观测值）/ 全被额度跳过
      // 回退为照常派。三项都没有时不出现（行为与没有额度预判时完全一致）。
      const quotaInfo = quotaView.skipped.length === 0 && !quotaView.allSkipped ? {} : {
        quota: {
          ...(quotaView.skipped.length > 0 ? { skipped: quotaView.skipped } : {}),
          ...(quotaView.allSkipped ? { allSkipped: true } : {}),
          note: quotaView.allSkipped
            ? '全部候选额度不足，已忽略额度预判、照常派'
            : `额度预判跳过了 ${quotaView.skipped.length} 个额度不足的候选`,
        },
      }
      // 级别结果：跨级退让时顶层说明块只描述实际派出那一级；被放弃那一级的原因
      // （含隐藏提供方归因）结构化放进 level.fallback。分工记录正文首行同样写明。
      const fallbackView = explicitFirst === undefined && used !== level ? views[0] : undefined
      const levelInfo = buildLevelInfo(level, picked, views, fallbackView, ignoreQuota, explicitLevels, finalSequence, explicitFirst)
      if (explicitModelList !== undefined && explicitFirst !== undefined) {
        levelInfo.note = `使用显式模型列表派发，首项 ${explicitFirst.provider}/${explicitFirst.model}（失败回退仅限列表内）`
      }
      // 显式指定模型的标识（返回值与分工记录正文）：回退链长度决定文案。
      const explicitModelInfo = explicitFirst !== undefined ? { explicitModel: { provider: explicitFirst.provider, model: explicitFirst.model } } : {}
      const explicitModelsInfo = explicitModelList !== undefined && explicitListSequence !== undefined
        ? { explicitModels: explicitListSequence.map((candidate) => ({ provider: candidate.provider, model: candidate.model })) }
        : {}
      const explicitNote = explicitFirst !== undefined
        ? (explicitModelList !== undefined && explicitListSequence !== undefined
          ? `【显式模型列表】${explicitListSequence.map((candidate) => `${candidate.provider}/${candidate.model}`).join('、')}；本次首项 ${explicitFirst.provider}/${explicitFirst.model}；失败回退仅限列表内（按上述顺序依次切换）。\n\n`
          : (finalSequence.length > 1
            ? `【显式指定模型】派发使用 ${explicitFirst.provider}/${explicitFirst.model}，失败后回退到按级别选出的候选。`
            : `【显式指定模型】派发使用 ${explicitFirst.provider}/${explicitFirst.model}（无其他回退候选）。`))
        : ''
      // 登记分工记录；失败不丢 childId（返回 recordError，让模型补记）。
      // 级别退让时正文首行写明（记录是用户真正读的地方，不能只靠返回值转述）。
      // 降级派发时正文首行写明（记录是用户真正读的地方，不能只靠返回值转述）。
      try {
        const saved = await deps.records.create(rootSessionId, {
          kind: 'assignment',
          taskId,
          title: `${role.name}：${task.slice(0, 40)}`,
          body: explicitNote || levelInfo.fallback === undefined ? `${explicitNote}${explicitNote && levelInfo.fallback !== undefined ? '\n\n' : ''}${levelInfo.fallback === undefined ? briefing : `${levelFallbackLine(levelInfo)}\n\n${briefing}`}` : `${levelFallbackLine(levelInfo)}\n\n${briefing}`,
          workLabel: '待处理',
          sessions: [{ sessionId: childId, label: role.name }],
        })
        await afterWrite()
        return { childId, taskId, createdTask, record: { taskId: saved.record.taskId, recordId: saved.record.id, path: saved.path }, ...sentModel, ...explicitModelInfo, ...explicitModelsInfo, ...forkInfo, level: levelInfo, ...breakerInfo, ...catalogInfo, ...quotaInfo, ...dutyBindingInfo }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          childId,
          taskId,
          createdTask,
          recordError: `子会话已创建（${childId}），但分工记录登记失败：${message}——请用 router_record_create 补记并关联该子会话`,
          ...sentModel,
          ...explicitModelInfo,
          ...explicitModelsInfo,
          ...forkInfo,
          level: levelInfo,
          ...breakerInfo,
          ...catalogInfo,
          ...quotaInfo,
          ...dutyBindingInfo,
        }
      }
    },
  }
}

function nonEmpty(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CollaborationError('INVALID_INPUT', `${what} 必须是非空字符串`)
  }
  return value
}

/** 熔断过滤的结果：本次实际用的序列 + 被跳过的候选 + 是否全部候选都在熔断期。 */
interface BreakerFilter {
  sequence: readonly RoleModelCandidate[]
  skipped: Array<{ provider: string; model: string }>
  allTripped: boolean
}

/**
 * 熔断过滤：仍在熔断期的候选从本次序列里剔掉（不作为起点，也不进本次回退链）。
 *
 * 全部候选都在熔断期时**不过滤**：照常按轮转派出一个，并在返回值里注明
 * 「全部候选处于熔断中，仍按轮转派出」——熔断只是优化，不能把任务堵死。
 */
function filterTripped(
  sequence: readonly RoleModelCandidate[],
  breakers: BreakerTable | undefined,
): BreakerFilter {
  if (breakers === undefined || breakers.size === 0) return { sequence, skipped: [], allTripped: false }
  const kept: RoleModelCandidate[] = []
  const skipped: Array<{ provider: string; model: string }> = []
  for (const candidate of sequence) {
    if (isTripped(breakers, candidate.provider, candidate.model)) {
      skipped.push({ provider: candidate.provider, model: candidate.model })
      continue
    }
    kept.push(candidate)
  }
  if (skipped.length === 0) return { sequence, skipped, allTripped: false }
  if (kept.length === 0) return { sequence, skipped, allTripped: true }
  return { sequence: kept, skipped, allTripped: false }
}

/** 目录过滤的跳过归因：missing=清单非空但不含该 id；provider-empty=清单成功取到但为空（可能被隐藏/未登录/未勾选）。 */
type CatalogSkipReason = 'missing' | 'provider-empty'

/** 目录过滤的结果：本次实际用的序列 + 被跳过的候选（带归因）+ 全灭与「全因提供方无模型」标记。 */
interface CatalogFilter {
  sequence: RoleModelCandidate[]
  skipped: Array<{ provider: string; model: string; reason: CatalogSkipReason }>
  /** 没有可路由候选（sequence 为空），由调用方拒绝派发或退到中档。 */
  allMissing: boolean
  /** 所有被跳过的候选都因 provider-empty（用于「全灭」时的提示口径：可能被隐藏）。 */
  allHidden: boolean
}

/** 目录查询的超时（毫秒）：目录是辅助信息，不值得为它拖住派发。与 reasoning-effort.ts 的 LOOKUP_TIMEOUT_MS 同档。 */
const CATALOG_TIMEOUT_MS = 2000

/**
 * 给一次目录查询包超时：挂起超过 CATALOG_TIMEOUT_MS → 按「没取到」处理（undefined），
 * 判不了 → 候选保留，派发不被拖住。宿主的 listProviders / listModels 不收 AbortSignal
 * （宿主契约 llm-streaming.md），目录查询本身无法原生取消，超时是唯一的「不再等」手段
 * （写法与 reasoning-effort.ts 的 lookupModelInfo 同款：过期 promise 只 resolve 不 reject，
 * 查询 promise 的错误也先被吃掉再判，不留没人接的 rejection；timer 带 unref，结算即清）。
 */
function withTimeout<T>(query: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), CATALOG_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([query.then((value) => value, () => undefined), expired])
    .finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    })
}

/** 只按本次可路由目录快照求交；额外 provider 名单仅用于不可路由归因。 */
function filterByCatalog(
  sequence: readonly RoleModelCandidate[],
  catalog: DispatchCatalog,
  installed: ReadonlySet<string>,
): CatalogFilter {
  const kept: RoleModelCandidate[] = []
  const skipped: CatalogFilter['skipped'] = []
  const providers = catalog.read.routableProviders.map((id) => ({ id }))
  for (const candidate of sequence) {
    const models = catalog.read.groups.find((g) => g.id === candidate.provider)?.models
    const verdict = judgeRoutable(providers, models, candidate.provider, candidate.model)
    if (verdict === 'present') { kept.push(candidate); continue }
    // 未安装提供方不报，但同样绝不派出。
    if (verdict === 'missing' || installed.has(candidate.provider)) {
      const reason = verdict === 'missing' ? 'missing' : 'provider-empty'
      skipped.push({ ...candidate, reason })
      console.log(`[dsh-router] 派发跳过：provider=${candidate.provider} model=${candidate.model} reason=${reason}`)
    }
  }
  return { sequence: kept, skipped, allMissing: kept.length === 0,
    allHidden: kept.length === 0 && skipped.length > 0 && skipped.every((row) => row.reason === 'provider-empty') }
}

/* ------------------------------------------------------------------ */
/* 能力级别选模型（目录读取 / 成员计算 / 过滤 / 退让）                     */
/* ------------------------------------------------------------------ */

/** 目录读取超时（毫秒）：整份目录逐模型 resolveModelInfo 很贵，5 秒上限（D7）。 */
const CATALOG_READ_TIMEOUT_MS = 5000

/** 一次派发读目录的结果（含问题原因，拒绝时写进消息）。 */
interface DispatchCatalog {
  read: ModelCatalogRead
  /** 读目录花掉的毫秒数（日志与超时校准用）。 */
  ms: number
  /** 读目录失败的原因（读不到时才有，拒绝派发用）。 */
  problem?: 'absent' | 'timeout' | 'shape' | 'threw'
}

/**
 * 读一次可路由目录（sessionController.modelCatalog()），带 5 秒超时与耗时日志（稳定字段
 * ms/providers/models）。读不到（缺席/抛错/形状不对/超时）不抛，返回 problem 由调用方拒绝派发。
 */
async function readDispatchCatalog(face: (() => ModelCatalogReaderFace | undefined) | undefined, signal: AbortSignal): Promise<DispatchCatalog> {
  const started = Date.now()
  const fail = (problem: DispatchCatalog['problem']): DispatchCatalog => ({ read: { groups: [], routableProviders: [], failures: [], problem: 'shape' }, ms: Date.now() - started, problem })
  if (face === undefined) return fail('absent')
  let catalogFace: ModelCatalogReaderFace
  try {
    catalogFace = face() as ModelCatalogReaderFace
  } catch {
    return fail('absent')
  }
  if (catalogFace === undefined || typeof catalogFace.modelCatalog !== 'function') return fail('absent')
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('model catalog read timed out')), CATALOG_READ_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()
  })
  try {
    const raw = await Promise.race([Promise.resolve(catalogFace.modelCatalog()), expired])
    const read = parseModelCatalog(raw)
    if (read === undefined || read.problem === 'shape') return fail('shape')
    return { read, ms: Date.now() - started }
  } catch (error) {
    if (signal.aborted) return fail('threw')
    return fail(error instanceof Error && error.message === 'model catalog read timed out' ? 'timeout' : 'threw')
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** 级别成员计算的一级结果（熔断/目录/额度三道过滤视图）。 */
interface LevelView {
  /** 熔断 + 目录过滤后剩下的候选（可路由）。 */
  routable: RoleModelCandidate[]
  /** 额度过滤后剩下的候选（额度充足；空数组 = 全被额度跳过）。 */
  quotaSufficient: RoleModelCandidate[]
  /** 目录过滤视图（不可路由归因）。 */
  catalogView: CatalogFilter
  /** 额度过滤视图（额度不足跳过）。 */
  quotaView: QuotaFilter
  /** 熔断过滤视图（熔断跳过归因）：skipped = 被熔断的候选，allTripped = 全部候选都在熔断期。 */
  breakerView: BreakerFilter
}

/** 不可路由跳过归因（目录过滤结果里的条目；退让时被放弃级的归因）。 */
type CatalogSkipEntry = { provider: string; model: string; reason: 'missing' | 'provider-empty' }

/** 把 CatalogFilter 的 skipped 拍平成可进 level.fallback.skipped 的形状。 */
function flattenCatalogSkipped(view: CatalogFilter): CatalogSkipEntry[] {
  return view.skipped.map((row) => ({ provider: row.provider, model: row.model, reason: row.reason }))
}

/**
 * 计算某级别 L 的成员并走三道过滤（目录 → 熔断 → 额度）。
 * 成员 = 目录中生效级别为 L 的对 ∪ 显式标签为 L 的对 ∪ 预填为 L 的对（预填对只在 provider
 * 出现在宿主名单里时才算）。角色围栏不参与派发。
 */
async function filterLevel(
  candidates: readonly RoleModelCandidate[],
  deps: DispatchDeps,
  signal: AbortSignal,
  catalog: DispatchCatalog,
  installed: ReadonlySet<string>,
): Promise<LevelView> {
  // 目录先求交，再执行熔断（全在熔断期不过滤）。
  const catalogView = filterByCatalog(candidates, catalog, installed)
  const breakerView = filterTripped(catalogView.sequence, deps.breakers)
  // 额度过滤（原样：读不到额度 → 照常参与）。
  const quotaView = await filterByQuota(breakerView.sequence, deps.modelQuotas, signal)
  return {
    routable: [...breakerView.sequence],
    quotaSufficient: quotaView.allSkipped ? [] : quotaView.sequence,
    catalogView,
    quotaView,
    breakerView,
  }
}

/** 全集按二元组去重后统一计算显式 > 预填 > 默认；整条退让链复用一次标签快照。 */
function levelMembers(
  level: DispatchLevel,
  catalog: DispatchCatalog,
  explicitLevels: ReadonlyMap<string, ModelLevel>,
  installed: ReadonlySet<string>,
): RoleModelCandidate[] {
  const pairs = new Map<string, RoleModelCandidate>()
  const add = (provider: string, model: string): void => { pairs.set(`${provider}\0${model}`, { provider, model }) }
  for (const group of catalog.read.groups) {
    for (const model of group.models) if (typeof model.id === 'string') add(group.id, model.id)
  }
  for (const key of explicitLevels.keys()) {
    const [provider, model] = key.split('\0')
    // 模型级记录（provider = `*`）不是候选来源，只作为「这个模型该是哪一档」的依据，
    // 由下面的 effectiveLevelOf 施加到目录里真实存在的模型上。
    if (provider === MODEL_WIDE_PROVIDER) continue
    add(provider!, model!)
  }
  for (const preset of ['high', 'low'] as const) {
    for (const [provider, model] of presetPairs(preset)) if (installed.has(provider)) add(provider, model)
  }
  return [...pairs.values()].filter((pair) =>
    effectiveLevelOf(pair.provider, pair.model, explicitLevelFor(pair.provider, pair.model, explicitLevels)).level === level)
}

/** 退让原因。 */
type FallbackReason = 'no-routable' | 'no-quota-sufficient'

/** 级别退让信息（进返回值 level.fallback）。 */
interface DispatchLevelFallback {
  from: DispatchLevel
  reason: FallbackReason
  skipped: Array<(CatalogSkipEntry & { cause: CatalogSkipReason }) | (QuotaSkip & { cause: 'quota' })>
  note: string
}

/** 级别结果（进返回值 level 块）。 */
interface DispatchLevelResult {
  requested: DispatchLevel
  used: DispatchLevel
  source: 'explicit' | 'preset' | 'default'
  /** 显式指定模型标记（只在传了 provider+model 时出现）。 */
  explicit?: { provider: string; model: string }
  fallback?: DispatchLevelFallback
  note: string
}

/** 构造退让时的 fallback（skipped 合并目录与额度归因）。 */
function buildFallback(
  from: DispatchLevel,
  reason: FallbackReason,
  catalogSkipped: CatalogSkipEntry[],
  quotaSkipped: QuotaSkip[],
): DispatchLevelFallback {
  const parts: string[] = []
  if (catalogSkipped.length > 0) {
    const hidden = catalogSkipped.filter((r) => r.reason === 'provider-empty').map((r) => `${r.provider}/${r.model}`)
    const missing = catalogSkipped.filter((r) => r.reason === 'missing').map((r) => `${r.provider}/${r.model}`)
    if (hidden.length > 0) parts.push(`${hidden.join('、')}（提供方可能已被隐藏）`)
    if (missing.length > 0) parts.push(`${missing.join('、')}（不在模型目录里）`)
  }
  if (quotaSkipped.length > 0) {
    parts.push(`额度不足：${quotaSkipped.map((r) => `${r.provider}/${r.model}`).join('、')}`)
  }
  const note = reason === 'no-routable'
    ? `「${fromLabel(from)}」没有可路由的模型${parts.length > 0 ? `（${parts.join('；')}）` : ''}，已退到「中」派发`
    : `「${fromLabel(from)}」可路由的模型全部额度不足${parts.length > 0 ? `（${parts.join('；')}）` : ''}，已退到「中」派发`
  return { from, reason, skipped: [...catalogSkipped.map((r) => ({ ...r, cause: r.reason })), ...quotaSkipped.map((r) => ({ ...r, cause: 'quota' as const }))], note }
}

function fromLabel(level: DispatchLevel): string {
  return level === 'high' ? '高' : level === 'low' ? '低' : '中'
}

/** 级别退让写进分工记录正文的首行说明。 */
export function levelFallbackLine(info: DispatchLevelResult): string {
  if (info.fallback === undefined) return ''
  return `${LEVEL_FALLBACK_MARKER}${info.fallback.note}。`
}

/** 构造 level 返回值块。 */
function buildLevelInfo(
  requested: DispatchLevel,
  picked: { view: LevelView; sequence: RoleModelCandidate[] },
  views: LevelView[],
  fallbackView: LevelView | undefined,
  ignoreQuota: boolean,
  explicitLevels: ReadonlyMap<string, ModelLevel>,
  finalSequence: readonly RoleModelCandidate[],
  explicitFirst: RoleModelCandidate | undefined,
): DispatchLevelResult {
  // source 与 used 都按实际派出的首项 finalSequence[0] 算（显式指定时即 explicitFirst），
  // 而非请求 level 或 picked.sequence[0]——显式模型的生效级别可能与请求 level 不同（R1）。
  const first = finalSequence[0]
  const effective = first === undefined
    ? undefined
    : effectiveLevelOf(first.provider, first.model, explicitLevelFor(first.provider, first.model, explicitLevels))
  const source = effective === undefined ? 'default' : effective.source
  // used = 实际首项生效级别；无首项时退回请求 level（不派发，仅用于占位）。
  const used: DispatchLevel = effective === undefined ? requested : effective.level
  const info: DispatchLevelResult = {
    requested,
    used,
    source,
    ...(explicitFirst !== undefined ? { explicit: { provider: explicitFirst.provider, model: explicitFirst.model } } : {}),
    note: used === requested ? `按「${fromLabel(used)}」派发` : `已退到「${fromLabel(used)}」派发`,
  }
  // 显式指定模型时，note 说明使用指定模型。
  if (explicitFirst !== undefined) {
    info.note = `使用显式指定的模型 ${explicitFirst.provider}/${explicitFirst.model}`
  }
  if (fallbackView !== undefined) {
    const catalogSkipped = flattenCatalogSkipped(fallbackView.catalogView)
    const quotaSkipped = fallbackView.quotaView.skipped
    const reason: FallbackReason = fallbackView.routable.length === 0 ? 'no-routable' : 'no-quota-sufficient'
    info.fallback = buildFallback(requested, reason, catalogSkipped, quotaSkipped)
    info.note = `本次按「${fromLabel(used)}」派发；${info.fallback.note}`
  } else if (ignoreQuota) {
    info.note = views.length > 1 && used === requested
      ? `「中」没有可路由模型，已忽略额度预判、按请求级别派发`
      : `「${fromLabel(used)}」全部额度不足，已忽略额度预判照常派`
  }
  return info
}

/** 拒绝派发消息（链上两级都没有可路由候选）。 */
function rejectMessage(requested: DispatchLevel, views: LevelView[], catalog: DispatchCatalog): string {
  const lines: string[] = []
  // 目录本身读不到（缺席 / 形状不对 / 抛错 / 超时）→ 是「目录为空」，不是「级别挑错」。
  // 目录能读但里面没有可路由模型 → 才是「全部不可路由」。别让用户以为是级别选错了。
  if (catalog.problem !== undefined) {
    // 把「哪一环断了」写进文案与日志：缺席（服务没注入）/超时/抛错/形状不符用同一句话
    // 报出来，现场只能靠重启试，等于把不确定性转嫁给用户（2026-12-09 现场）。
    const why = catalog.problem === 'absent'
      ? '宿主 sessionController 未注入，router 取不到模型目录服务'
      : catalog.problem === 'timeout'
        ? `读取超时（>${CATALOG_READ_TIMEOUT_MS}ms，已等 ${catalog.ms}ms）`
        : catalog.problem === 'threw'
          ? '读取抛错（宿主 modelCatalog() 拒绝）'
          : '返回形状不符（缺 groups / routableProviders）'
    lines.push(`派发已拒绝：模型目录为空或当前全部不可路由，已无法创建子会话（这通常是宿主模型目录服务未就绪，而非级别选错；原因：${why}，耗时 ${catalog.ms}ms）。`)
    lines.push('请稍后重试，或在模型设置里确认模型行已接入可路由目录后重试。')
    return lines.join(' ')
  }
  lines.push('派发已拒绝：所选级别及其退让链上没有任何可路由的模型，已无法创建子会话。')
  for (const view of views) {
    const skipped = flattenCatalogSkipped(view.catalogView)
    if (skipped.length === 0) continue
    const hidden = skipped.filter((r) => r.reason === 'provider-empty').map((r) => `${r.provider}/${r.model}`)
    const missing = skipped.filter((r) => r.reason === 'missing').map((r) => `${r.provider}/${r.model}`)
    if (hidden.length > 0) lines.push(`提供方当前无可用模型（可能已被隐藏）：${hidden.join('、')}`)
    if (missing.length > 0) lines.push(`模型不在模型目录里：${missing.join('、')}`)
  }
  // 别的级别有可路由模型则提示可显式指定。
  const routableLevels: string[] = []
  const seen = new Set<string>()
  for (const group of catalog.read.groups) {
    for (const model of group.models) {
      if (typeof model.id !== 'string') continue
      const lv = effectiveLevelOf(group.id, model.id, undefined).level
      if (lv !== requested && lv !== 'medium' && !seen.has(lv)) {
        seen.add(lv)
        routableLevels.push(fromLabel(lv))
      }
    }
  }
  if (routableLevels.length > 0) {
    lines.push(`其他级别有可路由模型（${routableLevels.join('、')}），可显式传 level 指定该级别后重试。`)
  }
  lines.push('也可在模型设置里调整能力级别标签，或恢复被隐藏/取消勾选的模型后重试。')
  return lines.join(' ')
}

/** 额度过滤的跳过记录：reason = 哪一项不够（比例/余额/次数），observed = 读到的观测值。 */
interface QuotaSkip {
  provider: string
  model: string
  reason: 'ratio' | 'balance' | 'uses'
  observed: number
}

/** 额度过滤的结果：本次实际用的序列 + 被跳过的候选 + 是否全部候选都被额度过滤掉。 */
interface QuotaFilter {
  sequence: RoleModelCandidate[]
  skipped: QuotaSkip[]
  allSkipped: boolean
}

/**
 * 额度过滤：额度不足的候选从本次序列里剔掉（不作为起点，也不进本次回退链）。
 *
 * 判定只有一份：走 quota.ts 的 judgeQuota（service.judge 先 ensure 再判）。
 * **读不到额度 ≠ 没额度**：无快照 / 快照过期 / state 非 ok / 组不命中 → unknown →
 * 照常参与，不误杀（默认放行是刻意的：额度是事前预判，可能过期或误判，误杀比放行更糟；
 * 删掉 model-quota 目录即整体回滚）。每个被跳过的候选写一行稳定字段日志。
 *
 * 额度过滤**不写熔断**：熔断只由真实调用错误触发（事后事实），额度只是事前预判，
 * 两本账互不影响。全部候选都被额度过滤时 sequence 仍原样返回（allSkipped 标记），
 * 由调用方按角色档位决定降级（重档）或回退为不过滤照常派（轻档）——不在这里堵死任务。
 */
async function filterByQuota(
  sequence: readonly RoleModelCandidate[],
  quotas: QuotaService | undefined,
  signal: AbortSignal,
): Promise<QuotaFilter> {
  if (sequence.length === 0) return { sequence: [], skipped: [], allSkipped: false }
  // 额度服务缺席（根服务没挂 / 宿主没注入）→ 不做额度过滤，行为与没有本功能时完全一致。
  if (quotas === undefined) return { sequence: [...sequence], skipped: [], allSkipped: false }
  const kept: RoleModelCandidate[] = []
  const skipped: QuotaSkip[] = []
  for (const candidate of sequence) {
    if (signal.aborted) {
      return { sequence: kept.length > 0 ? kept : [...sequence], skipped, allSkipped: kept.length === 0 && skipped.length === sequence.length }
    }
    let verdict: 'sufficient' | 'unknown' | { insufficient: 'ratio' | 'balance' | 'uses'; observed: number }
    try {
      verdict = await quotas.judge(candidate.provider, candidate.model)
    } catch {
      verdict = 'unknown'
    }
    if (verdict !== 'sufficient' && verdict !== 'unknown') {
      skipped.push({ provider: candidate.provider, model: candidate.model, reason: verdict.insufficient, observed: verdict.observed })
      console.log(`[dsh-router] 派发跳过：provider=${candidate.provider} model=${candidate.model} reason=quota-${verdict.insufficient} observed=${verdict.observed}`)
      continue
    }
    kept.push(candidate)
  }
  const allSkipped = kept.length === 0 && skipped.length === sequence.length
  if (skipped.length === 0) return { sequence: [...sequence], skipped: [], allSkipped: false }
  if (kept.length === 0) return { sequence: [...sequence], skipped, allSkipped }
  return { sequence: kept, skipped, allSkipped: false }
}

/** 目录过滤的 note：分两段写「提供方无可用模型（可能已被隐藏）」与「模型不在目录」，不混成一句。 */
function catalogFilterNote(view: CatalogFilter): string {
  const hidden = view.skipped.filter((row) => row.reason === 'provider-empty')
  const missingCount = view.skipped.length - hidden.length
  const families = [...new Set(hidden.map((row) => row.provider))].join('、')
  if (hidden.length === 0) return `跳过了 ${view.skipped.length} 个不在模型目录里的候选`
  if (missingCount === 0) {
    return `跳过了 ${view.skipped.length} 个候选：所属提供方当前无可用模型（可能已被隐藏），已自动忽略：${families}`
  }
  return `跳过了 ${view.skipped.length} 个候选：其中 ${hidden.length} 个所属提供方当前无可用模型（可能已被隐藏），已自动忽略：${families}；另有 ${missingCount} 个模型不在目录里`
}

function agentId(agent: unknown): string {
  if (typeof agent === 'object' && agent !== null && typeof (agent as { id?: unknown }).id === 'string') {
    return (agent as { id: string }).id
  }
  return ''
}

/** 落盘会话绑定（跨重启仍能反查角色，也是「是不是子会话」的判据）。失败只告警：子会话已经启动，不能因绑定失败翻脸。 */
async function bindRoleDuty(deps: DispatchDeps, childId: string, rootSessionId: string, taskId: string): Promise<void> {
  if (deps.roleDuties === undefined) return
  try {
    await deps.roleDuties.bind({ sessionId: childId, rootSessionId, taskId })
  } catch (error) {
    console.warn('[dsh-router] role duty binding failed:', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 启动前绑定失败或启动失败时，清理本次自动新建的任务记录（调用方传进来的任务不动）。
 * 清理失败只告警、不掩盖原始错误；返回拼进拒绝原因的短语，让模型知道任务记录留没留。
 */
async function discardCreatedTask(deps: DispatchDeps, rootSessionId: string, taskId: string): Promise<string> {
  const removeTask = deps.records.removeTask
  if (removeTask === undefined) {
    console.warn('[dsh-router] record store cannot discard the task created by a refused dispatch:', taskId)
    return '；本次自动新建的任务记录未清理'
  }
  try {
    await removeTask.call(deps.records, rootSessionId, taskId)
    return '；本次自动新建的任务记录已清理'
  } catch (error) {
    console.warn('[dsh-router] discarding the task created by a refused dispatch failed:', error instanceof Error ? error.message : String(error))
    return '；本次自动新建的任务记录未清理'
  }
}

/**
 * 撤销本次预留的子会话 ID：清掉职责预热与本进程写下的会话绑定，只动这一个 ID；
 * 序号不回退（发号器已落盘）。撤销失败只告警——不掩盖原始错误。
 */
async function revokeReservedChild(deps: DispatchDeps, sessionId: string): Promise<void> {
  const duties = deps.roleDuties
  if (duties === undefined) return
  if (duties.unbind === undefined) {
    console.warn('[dsh-router] role duty service cannot revoke a reserved session:', sessionId)
    return
  }
  try {
    await duties.unbind(sessionId)
  } catch (error) {
    console.warn('[dsh-router] revoking reserved child failed:', error instanceof Error ? error.message : String(error))
  }
}

type ModelSelection =
  | { kind: 'none' }
  | { kind: 'single'; provider: string; model: string }
  | { kind: 'list'; models: RoleModelCandidate[] }

/** 校验 models 数组的一项：只允许 provider/model 两个非空字符串字段。 */
function parseExplicitModelItem(value: unknown, index: number): RoleModelCandidate {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CollaborationError('INVALID_INPUT', `models[${index}] 必须是 {provider, model} 对象`)
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.some((key) => key !== 'provider' && key !== 'model')) {
    throw new CollaborationError('INVALID_INPUT', `models[${index}] 只能包含 provider 与 model 两个字段`)
  }
  const provider = nonEmpty(record.provider, `models[${index}].provider`).trim()
  const model = nonEmpty(record.model, `models[${index}].model`).trim()
  return { provider, model }
}

/**
 * 校验显式模型选择：provider + model 必须成对；models 为非空对象数组、项内字段非空、无重复项；
 * models 与 provider/model 互斥；两者都只在 spawn 生效（continue 携带则拒绝）。
 * 全部校验都在任何副作用之前完成。
 */
function validateModelSelection(args: Record<string, unknown>, mode: string): ModelSelection {
  const hasProvider = args.provider !== undefined
  const hasModel = args.model !== undefined
  const hasModels = args.models !== undefined
  if (hasModels) {
    if (mode === 'continue') {
      throw new CollaborationError('INVALID_INPUT', 'models 只在 spawn 生效，continue 模式不接受（向既有子会话追加要求不能改模型）')
    }
    if (hasProvider || hasModel) {
      throw new CollaborationError('INVALID_INPUT', 'models 与 provider/model 互斥，不能同时提供')
    }
    if (!Array.isArray(args.models)) {
      throw new CollaborationError('INVALID_INPUT', 'models 必须是 {provider, model} 对象数组')
    }
    if (args.models.length === 0) {
      throw new CollaborationError('INVALID_INPUT', 'models 至少需要 1 个模型（空数组不接受）')
    }
    const models: RoleModelCandidate[] = []
    const seen = new Set<string>()
    for (let i = 0; i < args.models.length; i++) {
      const item = parseExplicitModelItem(args.models[i], i)
      const key = `${item.provider}\0${modelKey(item.model)}`
      if (seen.has(key)) {
        throw new CollaborationError('INVALID_INPUT', `models 中存在重复项：${item.provider}/${item.model}`)
      }
      seen.add(key)
      models.push(item)
    }
    return { kind: 'list', models }
  }
  if (!hasProvider && !hasModel) return { kind: 'none' }
  if (mode === 'continue') {
    throw new CollaborationError('INVALID_INPUT', 'provider/model 只在 spawn 生效，continue 模式不接受（向既有子会话追加要求不能改模型）')
  }
  if (!hasProvider || !hasModel) {
    throw new CollaborationError('INVALID_INPUT', 'provider 和 model 必须成对提供（都传或都不传）')
  }
  const provider = nonEmpty(args.provider, 'provider')
  const model = nonEmpty(args.model, 'model')
  return { kind: 'single', provider, model }
}
