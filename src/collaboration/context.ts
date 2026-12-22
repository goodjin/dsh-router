/**
 * 轻量协作上下文构建 buildCollaborationContext（计划 Task 2A，Layer 2）。
 *
 * 纯函数：只依据 {sessionId, dataDir} 产出一段面向模型的文本，无任何 DB/文件系统/宿主
 * 访问，不含时间戳、动态账本或推断归属。dataDir 是插件数据根，按正常路径拼接一次
 * collaboration 子目录（仅 node:path，宿主侧）。报告的是当前会话 sessionId（不是推断的
 * root）；根会话信息按会话种类渲染：child 且拿到 rootSessionId 就注入真值（不再要子会话
 * 向上级问）；root 注入「rootSessionId = 本会话 ID」；取不到时宁缺勿错，保留「向上级
 * 询问」的纪律与一句轻提示。当前会话 ID 永不会被改写成（臆造的）root。
 *
 * 段落顺序按「共享在前、个体在后」排：协作目录 / 工具清单在同一任务树的各个会话里
 * 逐字节相同（放在前面就是所有成员共享的那段前缀）；活跃任务与角色清单只给 root
 * （子会话不渲染这两节，见 buildCollaborationContext）；按会话/角色不同的内容（当前
 * 会话 ID、根会话信息、你的角色与职责 / Router 手册）放在后面，不提前打断前缀。
 */

import { join } from 'node:path'

import { CollaborationError } from './types.ts'
import { COLLABORATION_TOOL_NAMES } from './tools.ts'
import type { ActiveTaskView } from './active-tasks.ts'
import type { RoleDuty, SessionKind } from './role-duty.ts'

/** 协作目录名（与 RecordStore/RoleStore 的命名空间一致；只拼一次）。 */
const COLLABORATION_DIR = 'collaboration'

export interface CollaborationContextInput {
  /** 当前会话 ID（原样报告，不当作 root 推断）。 */
  sessionId: string
  /** 插件数据根，内部拼一次 collaboration 子目录。 */
  dataDir: string
  /**
   * 角色模板清单（注入给模型挑选）：undefined = 尚未加载（提示用工具自查）；
   * 空数组 = 库里没有角色（指引新建）。纯函数不取数，由调用方喂入。
   */
  roles?: ReadonlyArray<{ name: string; description: string }>
  /**
   * 当前会话的活跃任务视图（完整描述 + 子会话）：undefined = 尚未加载（渲染「加载中」）；
   * 空数组 = 没有活跃任务。纯函数不取数，由调用方喂入（见 active-tasks.ts）。
   */
  tasks?: readonly ActiveTaskView[]
  /**
   * 当前会话的角色职责（角色名 + 职责正文）：undefined = 这不是被派发的子会话，或职责
   * 还没解析出来（宁缺勿错，不渲染职责段）。纯函数不取数，由调用方喂入（见 role-duty.ts）。
   */
  duty?: RoleDuty
  /**
   * Router 手册文本（来自固定名文件 collaboration/prompts/router.md；渲染期读失败时
   * 由调用方给内置默认）。**只在会话种类是 'root' 时注入**。纯函数不取数，由调用方
   * 喂入（见 router-prompt.ts）。
   */
  routerPrompt?: string
  /** Router 手册文件路径（注入时告知用户这个文件可改；纯展示）。 */
  routerPromptPath?: string
  /**
   * 会话种类（判据＝盘上的会话绑定文件，见 role-duty.ts）：
   * 'root' ＝确认不是被派发子会话（根会话 / Router 会话）；
   * 'child' ＝被派发的子会话（手册一个字不进）；
   * 'unknown' ＝还没查到（宁缺勿错，两段都不渲染）。
   * **不要用「职责缓存有没有命中」当判据**——缓存未命中既可能是根会话，也可能是
   * 子会话的缓存过期；用错判据会把根会话专属内容注进子会话。
   */
  sessionKind?: SessionKind
  /**
   * 当前会话的根会话 ID（子会话来自盘上绑定文件，见 role-duty.ts 的 rootSessionId()；
   * 根会话没有绑定文件 → undefined）。只有 sessionKind === 'child' 且有值时注入根会话行；
   * 'root' 由种类自己说明「rootSessionId = 本会话 ID」；取不到时宁缺勿错（不臆造根）。
   */
  rootSessionId?: string
}

/** 非空字符串校验（坏入参直接拒绝，不产出误导文本）。 */
function requireNonEmptyString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CollaborationError('INVALID_INPUT', `${what} 必须是非空字符串`)
  }
  return value
}

/**
 * 构建协作上下文文本。纯函数：相同入参恒等输出，可安全在渲染期重复调用。
 *
 * **段落顺序按「共享在前、个体在后」排**（2026-12-17 起）：协作目录 / 工具清单在同一任务树的
 * 各个会话里逐字节相同（放在前面就是所有成员共享的那段前缀）；活跃任务与角色清单只给 root
 * （子会话不渲染这两节，见下）；按会话/角色不同的内容（当前会话 ID、根会话信息、你的角色与职责
 * / Router 手册）放在后面，不提前打断前缀。
 *
 * **子会话（sessionKind === 'child'）不渲染「活跃任务」与「角色模板（专业类型）」两节**：
 * 这两节是 Router 挑人、对账用的总览，子会话的活由派发时的任务说明与初始指令承载，不需要
 * 再注入这两节占上下文。root 与 unknown 保持原样（unknown 还没查到种类，宁可都渲染也不漏）。
 */
export function buildCollaborationContext(input: CollaborationContextInput): string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new CollaborationError('INVALID_INPUT', 'input 必须是对象')
  }
  const sessionId = requireNonEmptyString(input.sessionId, 'sessionId')
  const dataDir = requireNonEmptyString(input.dataDir, 'dataDir')
  // 正常路径拼接一次协作子目录；node:path 仅做路径计算，不触碰文件系统。
  const collaborationDir = join(dataDir, COLLABORATION_DIR)
  const toolList = COLLABORATION_TOOL_NAMES.join(', ')
  // 子会话不渲染活跃任务与角色清单两节；root / unknown 照常渲染。
  const isChild = input.sessionKind === 'child'

  return [
    '协作记录目录：' + collaborationDir,
    '所有工作记录与角色模板都存在该目录下的 JSON 文件里，文件是唯一事实源。',
    '',
    '可用的协作工具（共 ' + String(COLLABORATION_TOOL_NAMES.length) + ' 个）：' + toolList,
    '记录种类：task（任务说明）、assignment（分工记录）、report（工作报告）、summary（汇总报告）。',
    ...(isChild ? [] : ['', ...renderTasks(input.tasks), ...renderRoles(input.roles)]),
    '',
    '当前会话 ID：' + sessionId,
    ...renderRootSessionInfo(input),
    '',
    ...renderRoleSection(input),
  ].join('\n')
}

/**
 * 根会话信息段（按会话种类，宁缺勿错，绝不臆造根）：
 *
 * - 'child' 且拿到 rootSessionId → 注入真值（子会话明确自己的根，不用再向上级问）；
 * - 'root' → 注入「你就是本任务树的根会话：rootSessionId = 本会话 ID」与用法
 *   （根会话没有上级，不再出现「向上级询问」的误导）；
 * - 'unknown' / 'child' 但 root 取不到 / 种类缺失 → 不注入根会话行；保留「必须由父级
 *   显式传入、拿不到就向上级询问」的纪律与一句轻提示「解析中，暂不可用」。
 */
function renderRootSessionInfo(input: CollaborationContextInput): string[] {
  if (input.sessionKind === 'root') {
    return [
      `你是本任务树的根会话：rootSessionId = 本会话 ID（${input.sessionId}）。保存工作记录时用它做 rootSessionId。`,
    ]
  }
  if (input.sessionKind === 'child' && typeof input.rootSessionId === 'string' && input.rootSessionId !== '') {
    return [`根会话（rootSessionId）：${input.rootSessionId}（你的根；本会话 ID：${input.sessionId}）`]
  }
  return [
    '根会话（rootSessionId）必须由父级会话随每次操作显式传入；',
    '如果你拿不到 rootSessionId，请向上级会话询问，不要自行推断或猜测。',
    '根会话身份解析中，暂不可用。',
  ]
}

/**
 * 角色段：按**会话种类**分三种情况。
 *
 * - 'child'（被派发的子会话）→ 职责已解析就注入「你的角色与职责」；没解析（缓存过期、
 *   角色模板缺失、解析失败）→ **两段都不渲染**（宁缺勿错，与引入手册之前一致）。
 *   手册一个字都不进子会话。
 * - 'root'（确认不是子会话：根会话 / Router 会话）→ 注入 **Router 手册**（内容来自固定名
 *   文件 collaboration/prompts/router.md，用户可改）。手册缺席时宁缺勿错，不渲染空段。
 * - 'unknown'（还没查到）→ 两段都不渲染，后台继续查。
 */
function renderRoleSection(input: CollaborationContextInput): string[] {
  if (input.duty !== undefined) return renderDuty(input.duty)
  if (input.sessionKind !== 'root') return []
  const manual = input.routerPrompt
  if (manual === undefined || manual.trim() === '') return []
  const lines = [
    '## Router 手册',
    '你是 Router 主会话——没有派发角色职责的会话按 Router 工作。下面是 Router 手册（你的行事规则）：',
  ]
  if (typeof input.routerPromptPath === 'string' && input.routerPromptPath !== '') {
    lines.push(`（手册来自文件：${input.routerPromptPath}——改这个文件即可改 Router 规则，无需重建插件。）`)
  }
  lines.push(manual.trim())
  lines.push('')
  return lines
}

/**
 * 角色职责段：被派发的子会话才有的「你的角色与职责」。职责由角色模板设定，在系统提示词
 * 里注入——初始指令里不再重复角色名与职责正文。非派发会话（根会话等）没有这一段。
 */
function renderDuty(duty: RoleDuty): string[] {
  const lines = [
    '## 你的角色与职责',
    '你的角色：' + duty.roleName + '。',
    '下面是你的职责说明（你的角色设定，按它行事）：',
  ]
  if (duty.description.trim() === '') {
    lines.push('（该角色模板未写职责说明）')
  } else {
    lines.push(duty.description.trim())
  }
  lines.push('')
  return lines
}

/**
 * 活跃任务段：每步重渲染、原地替换、不进历史。注入**完整描述**（用户选择）与子会话，
 * 让「现在要做什么」「追加需求该发给谁」始终在眼前；写清任务描述就是给未来的自己留状态。
 */
function renderTasks(tasks: readonly ActiveTaskView[] | undefined): string[] {
  const header = '## 活跃任务（每步重渲染，不占历史；任务描述是「现在要做什么」的权威来源，写清楚它）'
  if (tasks === undefined) {
    return [header, '活跃任务视图加载中；需要立刻核对用 router_record_list(kind=task)。', '']
  }
  if (tasks.length === 0) {
    return [header, '当前没有活跃任务。', '']
  }
  const lines: string[] = [header]
  for (const task of tasks) {
    lines.push(`### [${task.workLabel}] ${task.title}（taskId：${task.taskId}）`)
    lines.push(task.body.trim() === '' ? '（无描述）' : task.body)
    if (task.sessions.length === 0) {
      lines.push('子会话：尚未派发（用 router_dispatch 派发；省略 taskId 会新建任务，给 taskId 就挂在本任务下）。')
    } else {
      lines.push('子会话（追加/修改需求用 router_dispatch(mode=continue, expectedChildId=…)）：')
      for (const link of task.sessions) lines.push(`- ${link.label}：${link.sessionId}`)
    }
    lines.push('')
  }
  return lines
}

/** 角色清单段：注入名称与首行摘要（v2 两层结构）+ 用法指引；缺失/为空各自如实说明并指向工具。 */
function renderRoles(roles: ReadonlyArray<{ name: string; description: string }> | undefined): string[] {
  const header = '角色模板（专业类型）：派子会话时只写任务要求；选中角色的职责说明由代码注入子会话的系统提示词。'
  if (roles === undefined) {
    return [header, '角色清单暂不可用（尚未加载完成）：用 router_role_list 查询最新。']
  }
  if (roles.length === 0) {
    return [header, '暂无角色模板：用 router_role_save 新建，或在协作页角色区创建。']
  }
  return [
    header,
    ...roles.map((role) => `- ${role.name}：${dutySummary(role.description) === '' ? '（无职责说明）' : dutySummary(role.description)}`),
    '最新清单与详情用 router_role_list / router_role_read 查询；router_role_save 可新增或修改。',
  ]
}

/** 职责摘要：取第一个非空行（v2 两层结构的首行；清单只注入摘要，控制上下文体积，全文派发时才用）。 */
function dutySummary(description: string): string {
  for (const line of description.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}
