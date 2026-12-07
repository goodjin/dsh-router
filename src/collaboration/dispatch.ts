/**
 * 派发工具 router_dispatch（两级模型，2026-11-24 起：Router 主会话直接担任主管）。
 *
 * 模型传：角色名、任务内容、派发方式（spawn 轻装新建 / continue 向既有子会话追加）、
 * 归属任务（可选）。职责注入由代码完成——读角色 md，把**职责注入子会话的系统提示词**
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
 * 模型选取：角色 md 候选围栏里的候选先去重（先出现者保留），再按随机起点旋转成轮转顺序；
 * 子会话初始模型 = 旋转后的第一项，失败回退沿这条序列往后走，到头即回到开头。
 * 随机源可注入（deps.random，缺席用 Math.random），只为让测试能钉死起点。
 * 推理强度：**候选支持才传**（CHILD_REASONING_EFFORT = 'medium'，用户口径）——先问宿主模型目录
 * 这一档这个模型认不认：认就传 medium，不认（查不到支持证据）就**不出现 reasoningEffort 键**，
 * 按该模型/通道自己的默认走。没配候选时不出现 agentOptions，也不单独补强度。
 */

import { CollaborationError, type RecordStore, type RoleModelCandidate, type RoleStore } from './types.ts'
import type { ToolDefinition } from './tools.ts'
import type { ChildModelRun } from './model-switch.ts'
import { childReasoningEffortOption, type ChildReasoningEffort, type ModelCatalogLookup } from './reasoning-effort.ts'
import { judgeListed, providerListed, type ModelListedLlm } from './model-catalog.ts'
import { DEGRADE_POOL, roleTier } from './model-tiers.ts'
import type { QuotaService } from './quota.ts'
import { resolveDispatchSequence } from './role-models.ts'
import { isTripped, type BreakerTable } from './circuit-breaker.ts'

/** 宿主 subagents 服务的最小面（真实服务由 dsh-subagent 提供，base 全局挂载）。 */
export interface SubagentsFace {
  sendMessage?(sender: unknown, targetId: string, content: Array<{type: 'text'; text: string}>, options: {signal: AbortSignal}): Promise<string>
  startActivation(request: {
    provider: string
    label?: string
    request: {
      prompt: Array<{ type: 'text'; text: string }>
      parent: unknown
      maxDepth?: number
      agentOptions?: { provider: string; model: string; reasoningEffort?: ChildReasoningEffort }
    }
    signal?: unknown
    delivery: 'parent'
  }): Promise<{ childId: string }>
}

/** 派发工具依赖：记录/角色存储 + 子代理服务（缺席时工具明确报错）。 */
export interface DispatchDeps {
  records: RecordStore
  roles: RoleStore
  subagents?: SubagentsFace
  /** 写记录成功后的回调（刷新活跃任务视图缓存）；缺席时不调。失败只告警，不影响派发结果。 */
  afterWrite?: (rootSessionId: string) => Promise<void>
  /** 本次 apply 的子会话候选游标。缺席时仍按序列传 agentOptions，只是不登记切换。 */
  childModelRuns?: Map<string, ChildModelRun>
  /** 角色职责服务：预热子会话的职责缓存 + 落盘会话绑定（缺席则不做，系统提示词不注入职责段）。 */
  roleDuties?: RoleDutyBinder
  /**
   * 候选模型的随机源：决定这次派发从候选序列的哪一项起步（缺席用 Math.random）。
   * 注入是为了让测试能钉死起点，不是为了让模型选择变成可配置项。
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
   * 宿主模型目录的清单查询面（可选，与 llm 同为 EntryLlmFace）：派发时把「目录里已经不存在」
   * 的候选剔掉（不作为起点、不进回退链）。缺席（宿主没注入）/ 目录读不到 → 判不了 → 照常派，
   * 不误剔候选。判定只有一份：走 model-catalog.ts 的 judgeListed（modelListed 取完数据也走它），
   * 本侧只做取数与缓存，不另写判定逻辑。
   */
  catalogLlm?: () => ModelListedLlm | undefined
  /**
   * 额度快照服务（可选，根服务共享单实例）：派发时把「额度不足」的候选剔掉（不作为起点、
   * 不进回退链）。缺席 → 不做额度过滤（行为与没有本功能时完全一致）。判定只有一份：
   * 走 quota.ts 的 judgeQuota；读不到额度（无快照/过期/state 非 ok）一律 unknown → 照常参与，
   * 不误杀。额度过滤**不写熔断**、熔断也**不影响**额度判定——三本账互相独立。
   */
  modelQuotas?: QuotaService
}

/** 派发侧用到的职责服务面（窄接口：预热 + 绑定）。 */
export interface RoleDutyBinder {
  prime(sessionId: string, duty: { roleName: string; description: string }): void
  bind(input: { sessionId: string; rootSessionId: string; taskId: string }): Promise<void>
}

/** 工具执行上下文的最小面（宿主 execute(args, exec) 的 exec）。 */
interface DispatchExec {
  agent?: unknown
  signal?: AbortSignal
}

/** 派发方式：spawn 轻装自足新建 / continue 向既有子会话追加（fork 已删除：2026-11-30）。 */
const DISPATCH_MODES = ['spawn', 'continue'] as const

/** 宿主 dsh-subagent.startActivation 内部第一行就 spec.signal.throwIfAborted()（非可选，
 *  0.2.1 与 0.2.2 皆然），缺 signal 直接 TypeError。优先用调用方 turn 的 exec.signal；
 *  缺席时兜底插件级 controller（同 agent-kernel D2），保证任何宿主下都传真实 AbortSignal。 */
const dispatchLifetime = new AbortController()

/** continue 追加要求时拼进任务描述的分隔标记（便于人读、也便于测试断言）。 */
export const APPEND_MARKER = '[追加要求]'

/** 降级派发写进分工记录正文的首行说明（记录是用户真正读的地方，不能只靠返回值转述）。 */
export const DEGRADED_DISPATCH_MARKER = '【降级派发】重模型全部不可用，本次降级（轻模型）派发。'

/** 拼装给子会话的初始指令：任务 + 任务/根会话 + 报告链要点（纯函数）。
 *
 *  职责与角色名**不在这里**：职责由上下文行按会话注入子会话的系统提示词（见 role-duty.ts），
 *  初始指令只说「去系统提示词里看自己的角色与职责」，不带角色名与职责正文。
 */
export function composeDispatchInstruction(input: {
  task: string
  taskId: string
  rootSessionId: string
}): string {
  return [
    '本次任务：',
    input.task,
    '',
    `本任务 taskId：${input.taskId}——你的分工记录与工作报告都挂在这个任务下。`,
    `根会话（rootSessionId）：${input.rootSessionId}——之后每次保存工作记录都必须显式带上它，不要用你自己的会话 ID 充当。`,
    '你的角色与职责在系统提示词的「你的角色与职责」段里，按它行事。',
    '工作资料用记录工具保存（task/assignment/report/summary）；进度、问题与结果按报告链报给上级（worker→Router→用户）。',
    '完成后保存报告记录（标注工作标签），并把结果与产物位置写清楚；不要等待额外系统确认。',
  ].join('\n')
}

/** 构造 router_dispatch 工具定义。 */
export function buildDispatchTool(deps: DispatchDeps): ToolDefinition {
  return {
    name: 'router_dispatch',
    description:
      '按角色派发子会话（职责由代码注入子会话的系统提示词，不在初始指令里）。传入角色名（须已存在于角色库）、任务内容与派发方式；' +
      '创建成功自动登记一条分工记录（关联子会话、待处理标签）。' +
      '归属任务两种给法：给 taskId → 在该任务下派发；省略 taskId → 自动新建一条任务（taskTitle 必填；' +
      'parentTaskId 可选，新任务作为它的子任务，通常传主任务）。' +
      'spawn=轻装新建（默认，材料自足，子会话不继承你的对话历史）；' +
      'continue=向既有子会话追加要求（expectedChildId 必填，从该任务的分工记录取；追加要求会自动拼进它归属的任务描述）。' +
      '子会话用哪个模型由角色自己决定：取该角色模板的候选模型（角色 md 候选围栏），随机挑一个起点排成轮转顺序' +
      '（从这一位开始逐个试，到头回到开头，第一个真正跑通的就是它），没配候选则按宿主默认；' +
      '熔断中的模型会被跳过（按提供方+模型逐个记，出错后一段时间内不参与轮转与回退）；' +
      '全部候选都在熔断中时仍按轮转派出，不堵死任务；' +
      '派发时把不在模型目录里、以及额度不足的候选自动跳过（都不作为起点、不进回退链）；' +
      '读不到额度的候选照常参与，不误杀；额度不足的候选不进本次序列，quota.skipped 写明跳过了谁、为什么；' +
      '轻档角色候选全部没额度时回退为不过滤、照常派（quota.allSkipped 注明）；' +
      '重模型全部不可用时自动降级到内置轻模型池，并在 quota.degraded 与分工记录正文首行注明；' +
      '提供方当前无可用模型（可能已被隐藏）的候选按 provider-empty 归因：角色模板里照写不动，' +
      '本次派发序列中跳过，隐藏取消后自动恢复可用；' +
      '派发时不能指定模型（本工具不接受 provider/model）；推理强度按候选能力给：候选支持中等强度（medium）时才带 reasoningEffort，' +
      '不支持或查不到就不带这一项（按该模型/通道自己的默认），避免子会话第一轮就被强度拒绝。' +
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
          description: 'spawn 新建子会话；continue 向 expectedChildId 指定的既有子会话追加要求，失败不换模式',
        },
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
            description: '实际传给子会话的第一个候选（本次随机起点轮转后的第一项）；没配候选时不出现',
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
            },
            required: ['provider', 'model'],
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
              allSkipped: { type: 'boolean', description: '轻档角色候选全部额度不足：已回退为不过滤、照常按轮转派' },
              degraded: {
                type: 'object',
                additionalProperties: false,
                description: '重档角色的重模型全部不可用，已降级到内置轻模型池（分工记录正文首行有同样说明）',
                properties: {
                  reason: { type: 'string', description: 'all-heavy-unavailable' },
                  from: { type: 'string', description: 'heavy' },
                },
                required: ['reason', 'from'],
              },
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
      // 派发不能指定模型：子会话用什么模型由角色自己的候选决定。参数里出现 provider/model 一律拒绝
      // （在读角色、建任务、投递之前拒绝，什么都不留下）。
      rejectDispatchModelOverride(a)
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
        const text = [
          '同一任务追加要求（已同步进该任务描述），优先续用你已有的上下文；需要补人由 Router 决定。',
          `任务 taskId：${taskId}`,
          task,
        ].join('\n\n')
        try {
          if (!deps.subagents.sendMessage) throw new Error('宿主缺少向子会话投递的能力')
          const messageId = await deps.subagents.sendMessage(parent, childId, [{ type: 'text', text }], { signal })
          if (typeof messageId !== 'string' || !messageId.trim()) throw new Error('宿主未返回消息编号')
          return { childId, taskId, messageId }
        } catch (error) {
          throw new CollaborationError('IO_ERROR', `向子会话 ${childId} 投递未获回执：${String(error)}。核对状态，确实无法继续时请用户确认交接。`)
        }
      }

      // ── spawn：新建子会话 ───────────────────────────────────────────────────
      // 先读角色（无副作用）：角色不存在就什么都不写，不会留下自动建的孤儿任务。
      const role = await deps.roles.read(roleName)
      // 候选序列：去重（先出现者保留）后按随机起点旋转。起点随机，往后走自然形成环绕。
      const rotated = resolveDispatchSequence(role.models, deps.random)
      // 熔断：仍在熔断期的候选跳过（不作为本次起点，也不进本次回退链）；
      // 全都在熔断期则不过滤——熔断只是优化，不能把任务堵死。
      const breakerView = filterTripped(rotated, deps.breakers)
      // 目录过滤 → 额度过滤：两级都是「剔掉不合适的候选」，口径一致、互不重复。
      // 目录读不到（llm 缺席/抛错）判不了 → 照常派；额度读不到（无快照/过期/state 非 ok）
      // 判不了 → 照常参与，不误杀。详见 filterByCatalog / filterByQuota。
      const catalogLlm = deps.catalogLlm?.()
      const catalogView = await filterByCatalog(breakerView.sequence, catalogLlm, signal)
      // 角色档位从候选推导（model-tiers.ts，不维护角色名表；提供方是否隐藏不参与判定）。
      const tier = roleTier(role.models, role.name)
      // 三道过滤后的四种情形：
      // ① 有候选剩 → 正常派；
      // ② 目录全灭 + 轻档 → **拒绝派发**（确定性事实：派了也选不到模型；文案区分
      //    「全被隐藏」与「模型不存在」）。拒绝落在**建任务之前**，才不留孤儿任务。
      // ③ 目录全灭 + 重档 → 走降级池（池同样过三道过滤；池目录也全灭才拒绝）。
      // ④ 目录有剩但全被额度过滤 → 重档降级、轻档**回退为不过滤照常派**：额度是临时
      //    判断（快照可能过期/误判，会随刷新回升），「不堵死任务」优先——这与目录全灭
      //    的拒绝口径是有意的不同，理由写在 filterByQuota 注释里。
      if (catalogView.allMissing && tier === 'light') {
        const listed = catalogView.skipped.map((row) => `${row.provider}/${row.model}`).join('、')
        throw new CollaborationError(
          'INVALID_INPUT',
          `派发已拒绝：角色 ${role.name} 的候选${catalogView.allHidden ? '所属提供方当前均无可用模型（可能已被隐藏）' : '模型全部不在宿主模型目录里'}（${listed}），已无法创建子会话。` +
            `请在角色设置里删掉这些候选，或换一个仍在目录里的模型后重试。`,
        )
      }
      let sequence: RoleModelCandidate[]
      let quotaSkipped: QuotaSkip[] = []
      let quotaAllSkipped = false
      let degraded = false
      if (catalogView.allMissing) {
        // 目录全灭 + 重档：额度没得判，主候选全灭在目录这一关，直接走降级池。
        sequence = (await dispatchViaDegradePool(deps, catalogLlm, signal)).sequence
        degraded = true
      } else {
        const quotaView = await filterByQuota(catalogView.sequence, deps.modelQuotas, signal)
        quotaSkipped = quotaView.skipped
        if (quotaView.allSkipped && tier === 'heavy') {
          // 重档且重候选全灭（额度）→ 降级池。
          sequence = (await dispatchViaDegradePool(deps, catalogLlm, signal)).sequence
          degraded = true
        } else {
          // 正常：有候选剩；或轻档全被额度过滤 → 回退为不过滤（catalogView.sequence 即过滤前序列）。
          sequence = quotaView.allSkipped ? [...catalogView.sequence] : [...quotaView.sequence]
          quotaAllSkipped = quotaView.allSkipped
        }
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
      const instruction = composeDispatchInstruction({ task, taskId, rootSessionId })
      // 创建子会话；失败原样上抛（不落记录，也不替剩下的候选再循环创建）。
      // signal 必传：宿主 startActivation 会 spec.signal.throwIfAborted()，缺席即 TypeError。
      // 序列为空时 request 不出现 agentOptions 键（D6，保持今天的调用形状）。
      const request: {
        prompt: Array<{ type: 'text'; text: string }>
        parent: unknown
        maxDepth: number
        agentOptions?: { provider: string; model: string; reasoningEffort?: ChildReasoningEffort }
      } = { prompt: [{ type: 'text', text: instruction }], parent, maxDepth: 2 }
      const first = sequence[0]
      // 推理强度：候选支持 medium 才传；不支持（或目录读不到，判不了）就不出现该键——
      // 硬传一档模型不认的强度会让子会话第一轮就死（UNSUPPORTED_REASONING_EFFORT）。
      // 没配候选时不补强度（不出现 agentOptions，按宿主默认）。
      if (first !== undefined) {
        const effort = await childReasoningEffortOption(deps.llm?.(), first, signal)
        request.agentOptions = {
          provider: first.provider,
          model: first.model,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
        }
      }
      const { childId } = await deps.subagents.startActivation({
        // 只有 spawn 一种新建方式（fork 已删除）：provider 固定传 spawn。
        provider: 'spawn',
        label: `${role.name}·${taskId}`,
        request,
        signal,
        delivery: 'parent',
      })
      if (first !== undefined && deps.childModelRuns !== undefined) {
        const parentSessionId = agentId(parent)
        deps.childModelRuns.set(childId, {
          sequence,
          index: 0,
          phase: 'armed',
          rootSessionId,
          taskId,
          roleName: role.name,
          parentSessionId,
          failures: [],
        })
      }
      // 职责进系统提示词：先同步预热共享缓存（子会话首轮组装系统提示词时就能命中），
      // 再在分工记录登记成功后落盘「子会话 → 根会话/任务」映射（跨重启仍能反查角色）。
      deps.roleDuties?.prime(childId, { roleName: role.name, description: role.description.trim() })
      // 绑定（会话 → 根会话/任务）**尽早落盘**：它同时是「这个会话是子会话」的判据
      // （见 role-duty.ts 的 kind()）。写晚了，子会话在绑定落盘前会被当成根会话。
      await bindRoleDuty(deps, childId, rootSessionId, taskId)
      const sentModel = first === undefined ? {} : { model: { provider: first.provider, model: first.model } }
      // 熔断情况随返回值带出去：跳过了哪些、是不是全部熔断（全部熔断也照常派，别让人以为没派）。
      const breakerInfo = breakerView.skipped.length === 0 ? {} : {
        breaker: {
          skipped: breakerView.skipped.map((row) => ({ provider: row.provider, model: row.model })),
          allTripped: breakerView.allTripped,
          note: breakerView.allTripped
            ? '全部候选处于熔断中，仍按轮转派出'
            : `跳过了 ${breakerView.skipped.length} 个熔断中的候选`,
        },
      }
      // 目录过滤情况随返回值带出去：跳过了哪些、归因（provider-empty = 该提供方当前无可用
      // 模型，可能已被隐藏）、是否全部因提供方无模型。没剔任何候选时不出现。
      const catalogInfo = catalogView.skipped.length === 0 ? {} : {
        catalog: {
          skipped: catalogView.skipped,
          ...(catalogView.allHidden ? { allHidden: true } : {}),
          note: catalogFilterNote(catalogView),
        },
      }
      // 额度预判情况随返回值带出去：额度不足被跳过（带是哪一项不够、观测值）/ 轻档全跳过
      // 回退 / 重档降级。三项都没有时不出现（行为与没有额度预判时完全一致）。
      const quotaInfo = quotaSkipped.length === 0 && !quotaAllSkipped && !degraded ? {} : {
        quota: {
          ...(quotaSkipped.length > 0 ? { skipped: quotaSkipped } : {}),
          ...(quotaAllSkipped ? { allSkipped: true } : {}),
          ...(degraded ? { degraded: { reason: 'all-heavy-unavailable', from: 'heavy' } } : {}),
          note: degraded
            ? `重模型全部不可用，本次降级（轻模型）派发${quotaSkipped.length > 0 ? `；额度预判跳过了 ${quotaSkipped.length} 个候选` : ''}`
            : quotaAllSkipped
              ? '全部候选额度不足，已回退为不过滤、照常按轮转派'
              : `额度预判跳过了 ${quotaSkipped.length} 个额度不足的候选`,
        },
      }
      // 登记分工记录；失败不丢 childId（返回 recordError，让模型补记）。
      // 降级派发时正文首行写明（记录是用户真正读的地方，不能只靠返回值转述）。
      try {
        const saved = await deps.records.create(rootSessionId, {
          kind: 'assignment',
          taskId,
          title: `${role.name}：${task.slice(0, 40)}`,
          body: degraded ? `${DEGRADED_DISPATCH_MARKER}\n\n${instruction}` : instruction,
          workLabel: '待处理',
          sessions: [{ sessionId: childId, label: role.name }],
        })
        await afterWrite()
        return { childId, taskId, createdTask, record: { taskId: saved.record.taskId, recordId: saved.record.id, path: saved.path }, ...sentModel, ...breakerInfo, ...catalogInfo, ...quotaInfo }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          childId,
          taskId,
          createdTask,
          recordError: `子会话已创建（${childId}），但分工记录登记失败：${message}——请用 router_record_create 补记并关联该子会话`,
          ...sentModel,
          ...breakerInfo,
          ...catalogInfo,
          ...quotaInfo,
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
  /** 全部候选都被判为 missing（一个都不剩）。此时 sequence 仍原样返回（不为空），由调用方据此拒绝派发或降级。 */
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

/**
 * 目录过滤：把宿主模型目录里**已经不存在**的候选剔掉（不作为起点、不进回退链）。
 *
 * 判定只有一份：逐候选走 model-catalog.ts 的 judgeListed（modelListed 取完数据也走它）——
 * `missing`（provider 在名单、model 不在）才算「不在目录里」被剔除；`present` 保留；
 * `unreadable`（llm 缺席 / listProviders 抛错或非数组 / provider 不在名单 / listModels 抛错
 * 或非数组 / 查询挂起超时）→ **判不了 → 保留**，绝不因目录查询失败把候选剔光。
 *
 * 全部候选都 `missing` 时：这是「用户明确不要用这些模型」（目录里已不存在），不是熔断那种
 * 临时冷却（熔断全中仍照常派，见 filterTripped）。一个候选都不剩就没法派发，**拒绝派发**、逼
 * 使用者去改角色配置（删掉这些候选或换一个还在目录里的模型）。这里只如实标记 allMissing；
 * 真正的拒绝（抛 CollaborationError、不建子会话、不落记录）由 execute 在**建任务之前**做，
 * 免得留下孤儿任务。
 *
 * 性能：listProviders 一次派发只查一次；各 provider 的 listModels 也只查一次（按 provider 缓存；
 * provider 不在名单则不再查清单，与 modelListed 的取数短路同一判定 providerListed）。
 * 每次目录查询带 CATALOG_TIMEOUT_MS 超时（见 withTimeout），挂起按「没取到」处理；循环里每候选
 * 先看 signal.aborted，取消即停（已判完的保留，剩余原样保留）。
 */
async function filterByCatalog(
  sequence: readonly RoleModelCandidate[],
  catalog: ModelListedLlm | undefined,
  signal: AbortSignal,
): Promise<CatalogFilter> {
  if (sequence.length === 0) return { sequence: [], skipped: [], allMissing: false, allHidden: false }
  // catalog 缺席（宿主没注入）→ 判不了 → 整条保留，不查目录。
  if (catalog === undefined || typeof catalog.listProviders !== 'function' || typeof catalog.listModels !== 'function') {
    return { sequence: [...sequence], skipped: [], allMissing: false, allHidden: false }
  }
  // listProviders 只查一次：拿一次 provider 名单，后续按 provider 复用。
  const providers = await withTimeout(Promise.resolve(catalog.listProviders()))
    .then((listed) => (Array.isArray(listed) ? listed : undefined))
  // 按 provider 缓存 listModels 结果：同 provider 的多个候选只查一次清单。
  // provider 不在名单 → 不必发查询（providerListed 与 judgeListed 的第一步是同一判定）；
  // 是否 missing 仍由 judgeListed 归类，这里只决定要不要发查询。
  const modelCache = new Map<string, Promise<ReadonlyArray<{ id?: string }> | undefined>>()
  const ensureModels = (provider: string): Promise<ReadonlyArray<{ id?: string }> | undefined> => {
    const cached = modelCache.get(provider)
    if (cached !== undefined) return cached
    const pending = providerListed(providers, provider)
      ? withTimeout(Promise.resolve(catalog.listModels(provider))).then((listed) => (Array.isArray(listed) ? listed : undefined))
      : Promise.resolve(undefined)
    modelCache.set(provider, pending)
    return pending
  }
  const kept: RoleModelCandidate[] = []
  const skipped: Array<{ provider: string; model: string; reason: CatalogSkipReason }> = []
  // allHidden 与 allMissing 同一口径（中止路径与正常收尾共用）：只有「全部候选都被跳过
  // 且跳过原因全是提供方无可用模型」才为真；kept 还有候选时一律 false。
  const allMissingOf = (): boolean => kept.length === 0 && skipped.length === sequence.length
  const allHiddenOf = (): boolean => allMissingOf() && skipped.every((row) => row.reason === 'provider-empty')
  for (const candidate of sequence) {
    if (signal.aborted) {
      return { sequence: kept.length > 0 ? kept : [...sequence], skipped, allMissing: allMissingOf(), allHidden: allHiddenOf() }
    }
    // 判定走唯一口径（judgeListed）：missing 剔除；present / unreadable 保留。
    const models = await ensureModels(candidate.provider)
    const verdict = judgeListed(providers, models, candidate.provider, candidate.model)
    if (verdict === 'missing') {
      // 归因只用「清单是否成功取到且为空」这一个事实，judgeListed 口径不动：
      // 空清单 = 该提供方当前无可用模型（可能被隐藏/未登录/未勾选）；非空不含 id = 模型确实不在。
      // 每个被跳过的候选写一行稳定字段日志，与熔断日志同风格，便于桌面排障。
      const reason: CatalogSkipReason = models !== undefined && models.length === 0 ? 'provider-empty' : 'missing'
      skipped.push({ provider: candidate.provider, model: candidate.model, reason })
      console.log(`[dsh-router] 派发跳过：provider=${candidate.provider} model=${candidate.model} reason=${reason}`)
    } else {
      kept.push(candidate)
    }
  }
  // 全部候选被跳过 = 一个都不剩 = allMissing。skipped 覆盖全体候选（含判不了不会被跳）。
  const allMissing = allMissingOf()
  if (skipped.length === 0) return { sequence: [...sequence], skipped, allMissing: false, allHidden: false }
  if (kept.length === 0) return { sequence: [...sequence], skipped, allMissing, allHidden: allHiddenOf() }
  return { sequence: kept, skipped, allMissing: false, allHidden: false }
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

/**
 * 重档角色降级池：候选全灭（熔断→目录→额度三道过滤后一个不剩，含目录全 missing）时，
 * 用内置轻模型池兜底。池里每一项同样过三道过滤，顺序与主链一致；池的目录也全灭才拒绝
 * 派发，池全被额度过滤则回退为不过滤照常派（降级池本身是轻模型，与轻档全灭同一口径：
 * 不堵死任务）。模板里的角色候选永远优先，降级池只在全灭时启用。
 */
async function dispatchViaDegradePool(
  deps: DispatchDeps,
  catalogLlm: ModelListedLlm | undefined,
  signal: AbortSignal,
): Promise<{ sequence: RoleModelCandidate[] }> {
  const poolBreaker = filterTripped(DEGRADE_POOL, deps.breakers)
  const poolCatalog = await filterByCatalog(poolBreaker.sequence, catalogLlm, signal)
  if (poolCatalog.allMissing) {
    const listed = poolCatalog.skipped.map((row) => `${row.provider}/${row.model}`).join('、')
    throw new CollaborationError(
      'INVALID_INPUT',
      `派发已拒绝：重模型候选全部不可用，内置降级池也全部不在宿主模型目录里（${listed}），已无法创建子会话。` +
        `请检查模型启用设置或恢复被隐藏的提供方后重试。`,
    )
  }
  const poolQuota = await filterByQuota(poolCatalog.sequence, deps.modelQuotas, signal)
  return { sequence: poolQuota.sequence.length > 0 ? [...poolQuota.sequence] : [...poolCatalog.sequence] }
}

function agentId(agent: unknown): string {
  if (typeof agent === 'object' && agent !== null && typeof (agent as { id?: unknown }).id === 'string') {
    return (agent as { id: string }).id
  }
  return ''
}

/** 落盘会话绑定（跨重启仍能反查角色，也是「是不是子会话」的判据）。失败只告警：派发已经成功，不能因绑定失败翻脸。 */
async function bindRoleDuty(deps: DispatchDeps, childId: string, rootSessionId: string, taskId: string): Promise<void> {
  if (deps.roleDuties === undefined) return
  try {
    await deps.roleDuties.bind({ sessionId: childId, rootSessionId, taskId })
  } catch (error) {
    console.warn('[dsh-router] role duty binding failed:', error instanceof Error ? error.message : String(error))
  }
}

/** 派发不能指定模型：出现 provider/model 一律拒绝（模型由角色自己的候选决定）。 */
function rejectDispatchModelOverride(args: Record<string, unknown>): void {
  if (args.provider !== undefined || args.model !== undefined) {
    throw new CollaborationError('INVALID_INPUT', '派发不能指定模型：子会话模型由角色自己的候选模型决定（工具不接受 provider/model）')
  }
}
