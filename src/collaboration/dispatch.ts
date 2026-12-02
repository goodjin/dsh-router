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
                description: '因不在宿主模型目录里被跳过的候选（不作为起点、不进回退链）',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: { provider: { type: 'string' }, model: { type: 'string' } },
                  required: ['provider', 'model'],
                },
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
      // 目录过滤：宿主模型目录里已经不存在的候选跳过（不作为起点，也不进回退链）；
      // 目录读不到（llm 缺席/抛错）则判不了、按原候选照常派。详见 filterByCatalog。
      // 熔断 → 目录，两级都是「剔掉不合适的候选」，口径一致、互不重复。
      const catalogView = await filterByCatalog(breakerView.sequence, deps.catalogLlm?.(), signal)
      // 全部候选都被判 missing（目录里已不存在）→ **拒绝派发**：一个候选都不剩，没法建子会话。
      // 这是「用户明确不要用这些模型」，性质不同于熔断（熔断全中仍是优化、照常派，见 filterTripped 的
      // allTripped 口径）。拒绝必须落在**建任务之前**，才不留孤儿任务；不创建子会话、不落任何记录。
      // 判不了的候选（unreadable）不会被 filterByCatalog 计入 skipped，所以这里不会被它们误触发。
      if (catalogView.allMissing) {
        const listed = catalogView.skipped.map((row) => `${row.provider}/${row.model}`).join('、')
        throw new CollaborationError(
          'INVALID_INPUT',
          `派发已拒绝：角色 ${role.name} 的候选模型全部不在宿主模型目录里（${listed}），已无法创建子会话。` +
            `请在角色设置里删掉这些候选，或换一个仍在目录里的模型后重试。`,
        )
      }
      const sequence = catalogView.sequence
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
      // 目录过滤情况随返回值带出去：跳过了哪些「不在目录里」的候选、是不是全部都不在目录里
      // （全部不在目录里也照常派，别让人以为没派）。没剔任何候选时不出现。
      const catalogInfo = catalogView.skipped.length === 0 ? {} : {
        catalog: {
          skipped: catalogView.skipped.map((row) => ({ provider: row.provider, model: row.model })),
          note: `跳过了 ${catalogView.skipped.length} 个不在模型目录里的候选`,
        },
      }
      // 登记分工记录；失败不丢 childId（返回 recordError，让模型补记）。
      try {
        const saved = await deps.records.create(rootSessionId, {
          kind: 'assignment',
          taskId,
          title: `${role.name}：${task.slice(0, 40)}`,
          body: instruction,
          workLabel: '待处理',
          sessions: [{ sessionId: childId, label: role.name }],
        })
        await afterWrite()
        return { childId, taskId, createdTask, record: { taskId: saved.record.taskId, recordId: saved.record.id, path: saved.path }, ...sentModel, ...breakerInfo, ...catalogInfo }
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

/** 目录过滤的结果：本次实际用的序列 + 因「不在目录里」被跳过的候选 + 是否一个候选都不剩。 */
interface CatalogFilter {
  sequence: RoleModelCandidate[]
  skipped: RoleModelCandidate[]
  /** 全部候选都被判为 missing（一个都不剩）。此时 sequence 仍原样返回（不为空），由调用方据此拒绝派发。 */
  allMissing: boolean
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
  if (sequence.length === 0) return { sequence: [], skipped: [], allMissing: false }
  // catalog 缺席（宿主没注入）→ 判不了 → 整条保留，不查目录。
  if (catalog === undefined || typeof catalog.listProviders !== 'function' || typeof catalog.listModels !== 'function') {
    return { sequence: [...sequence], skipped: [], allMissing: false }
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
  const skipped: RoleModelCandidate[] = []
  for (const candidate of sequence) {
    if (signal.aborted) return { sequence: kept.length > 0 ? kept : [...sequence], skipped, allMissing: kept.length === 0 }
    // 判定走唯一口径（judgeListed）：missing 剔除；present / unreadable 保留。
    const verdict = judgeListed(providers, await ensureModels(candidate.provider), candidate.provider, candidate.model)
    if (verdict === 'missing') skipped.push({ provider: candidate.provider, model: candidate.model })
    else kept.push(candidate)
  }
  // 全部候选被跳过 = 一个都不剩 = allMissing。skipped 覆盖全体候选（含判不了不会被跳）。
  const allMissing = kept.length === 0 && skipped.length === sequence.length
  if (skipped.length === 0) return { sequence: [...sequence], skipped, allMissing: false }
  if (kept.length === 0) return { sequence: [...sequence], skipped, allMissing }
  return { sequence: kept, skipped, allMissing: false }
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
