/**
 * 协作规则快照正文构建 buildCollaborationContext（方案 B，2026-12-22 起）。
 *
 * 纯函数：只依据入参产出面向模型的文本，无任何 DB/文件系统/宿主访问，不含时间戳、
 * 动态任务状态或推断归属。根会话与子会话各一份固定正文，写入会话级规则快照
 * （session-rules.ts）后，系统提示词里只返回快照文本（+ 已采纳的安全收紧文本）。
 *
 * 方案 B 的核心变化：
 * - **不再注入活跃任务**（删除原 renderTasks 与 tasks 入参）；工作记录只由工具按需查询。
 * - 根会话快照包含：中性身份、协作目录与「文件是唯一事实源」、十条工具与记录种类、
 *   当前会话 ID 与「rootSessionId = 本会话 ID」、Router 手册全文、角色目录（名称 + 职责首行）
 *   与工具用法（记录按需查、规则固定、刷新走工作台）。
 * - 子会话快照包含：同一句中性身份、协作目录与工具名、本会话 ID / 根会话 ID / 父会话 ID、
 *   角色名与职责全文、子会话工作协议（taskId、报告链、不要猜根会话）。
 * - 不含手册、角色目录、任务总览。
 */

import { join } from 'node:path'

import { personaPrompt } from './prompt.ts'
import { CollaborationError } from './types.ts'
import { COLLABORATION_TOOL_NAMES } from './tools.ts'
import type { RoleDuty, SessionKind } from './role-duty.ts'

/** 协作目录名（与 RecordStore/RoleStore 的命名空间一致；只拼一次）。 */
const COLLABORATION_DIR = 'collaboration'

/** 规则快照不可用时的固定句（缺 agent.id、快照损坏且无内存、懒生成失败都用它）。 */
export const UNAVAILABLE_RULES_NOTE = '规则快照不可用，用工具查记录。'

/** 根会话快照里的工具用法与规则更新说明（纯静态，逐字稳定）。 */
export const RULES_TOOL_USAGE_HEADING = '## 工具用法与规则更新'
export const RULES_TOOL_USAGE_LINES = [
  '- 工作记录（task / assignment / report / summary）不自动注入上下文；查记录用 router_record_list / router_record_read，派发用 router_dispatch，交接用 router_compact（阶段结束、进入新阶段或上下文明显变长时再调）。',
  '- 规则（Router 手册、角色目录、角色职责）在本会话创建时固定进系统提示词；改规则只影响之后新开的会话。要让本会话生效，请人在工作台刷新该会话的规则（POST /router/collaboration/session-rules/refresh）。',
].join('\n')

export interface CollaborationContextInput {
  /** 当前会话 ID（原样报告，不当作 root 推断）。 */
  sessionId: string
  /** 插件数据根，内部拼一次 collaboration 子目录。 */
  dataDir: string
  /**
   * 角色模板清单（根会话懒生成时来自同步角色目录缓存；undefined = 未提供/尚未加载）。
   * 只用于根会话快照。
   */
  roles?: ReadonlyArray<{ name: string; description: string }>
  /** 角色目录读取失败（懒生成时目录读失败）：写固定句「角色目录读取失败，用 router_role_list 查询」。 */
  roleCatalogFailed?: boolean
  /**
   * 当前会话的角色职责（角色名 + 职责正文）：子会话快照渲染它；根会话不渲染。
   * 纯函数不取数，由调用方喂入（见 role-duty.ts）。
   */
  duty?: RoleDuty
  /** Router 手册文本（根会话快照渲染；**只在会话种类是 'root' 时注入**）。 */
  routerPrompt?: string
  /** Router 手册文件路径（注入时告知用户这个文件可改；纯展示）。 */
  routerPromptPath?: string
  /**
   * 会话种类：'root' 根会话；'child' 被派发的子会话；'unknown' 还没查到（宁缺勿错）。
   */
  sessionKind?: SessionKind
  /** 当前会话的根会话 ID（子会话来自绑定文件；根会话没有绑定文件 → undefined）。 */
  rootSessionId?: string
  /** 父会话 ID（派发子会话时已知才写；只用于子会话快照）。 */
  parentSessionId?: string
  /** 子会话归属的任务 ID（派发时写入；只用于子会话快照的工作协议）。 */
  taskId?: string
}

/** 非空字符串校验（坏入参直接拒绝，不产出误导文本）。 */
function requireNonEmptyString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CollaborationError('INVALID_INPUT', `${what} 必须是非空字符串`)
  }
  return value
}

/** 规则快照不可用时的固定常量文本（协作目录 + 固定句）。 */
export function unavailableRulesText(dataDir: string): string {
  const dir = typeof dataDir === 'string' && dataDir !== '' ? join(dataDir, COLLABORATION_DIR) : 'collaboration'
  return [
    '协作记录目录：' + dir,
    '所有工作记录与角色模板都存在该目录下的 JSON 文件里，文件是唯一事实源。',
    UNAVAILABLE_RULES_NOTE,
  ].join('\n')
}

/**
 * 构建协作规则快照正文。纯函数：相同入参恒等输出。
 *
 * 根会话与子会话的正文不同（由 sessionKind 决定）；不再渲染活跃任务段。
 */
export function buildCollaborationContext(input: CollaborationContextInput): string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new CollaborationError('INVALID_INPUT', 'input 必须是对象')
  }
  const sessionId = requireNonEmptyString(input.sessionId, 'sessionId')
  const dataDir = requireNonEmptyString(input.dataDir, 'dataDir')
  const collaborationDir = join(dataDir, COLLABORATION_DIR)
  const toolList = COLLABORATION_TOOL_NAMES.join(', ')
  const isChild = input.sessionKind === 'child'

  const lines: string[] = [
    personaPrompt,
    '',
    '协作记录目录：' + collaborationDir,
    '所有工作记录与角色模板都存在该目录下的 JSON 文件里，文件是唯一事实源。',
    '',
    '可用的协作工具（共 ' + String(COLLABORATION_TOOL_NAMES.length) + ' 个）：' + toolList,
    '记录种类：task（任务说明）、assignment（分工记录）、report（工作报告）、summary（汇总报告）。',
    '',
    '当前会话 ID：' + sessionId,
    ...renderRootSessionInfo(input),
  ]

  if (isChild) {
    lines.push('', ...renderRoleSection(input), ...renderChildProtocol(input))
  } else {
    lines.push('', ...renderRoleSection(input), ...renderRoles(input.roles, input.roleCatalogFailed), '', RULES_TOOL_USAGE_HEADING, RULES_TOOL_USAGE_LINES)
  }
  // 去掉末尾多余空行，保证正文稳定以非空行结尾。
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.join('\n')
}

/**
 * 根会话信息段（按会话种类，宁缺勿错，绝不臆造根）：
 * - 'child' 且拿到 rootSessionId → 注入真值；
 * - 'root' → 注入「rootSessionId = 本会话 ID」；
 * - 'unknown' / child 但 root 取不到 → 保留「向上级询问」的纪律。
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
 * - 'child' → 职责已解析就注入「你的角色与职责」；没解析 → 不渲染（宁缺勿错）。
 * - 'root' → 注入 Router 手册（手册缺席时不渲染空段）。
 * - 'unknown' → 两段都不渲染。
 */
function renderRoleSection(input: CollaborationContextInput): string[] {
  if (input.sessionKind === 'child') {
    return input.duty === undefined ? [] : renderDuty(input.duty)
  }
  if (input.duty !== undefined) return renderDuty(input.duty)
  if (input.sessionKind !== 'root') return []
  const manual = input.routerPrompt
  if (manual === undefined || manual.trim() === '') return []
  const lines = [
    '## Router 手册',
    '你是 Router 主会话——没有派发角色职责的会话按 Router 工作。下面是 Router 手册（你的行事规则）：',
  ]
  if (typeof input.routerPromptPath === 'string' && input.routerPromptPath !== '') {
    lines.push(`（手册来自文件：${input.routerPromptPath}——改这个文件即可改 Router 规则；已有会话要生效请在工作台刷新该会话。）`)
  }
  lines.push(manual.trim())
  lines.push('')
  return lines
}

/** 角色职责段：被派发的子会话才有的「你的角色与职责」。 */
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

/** 子会话工作协议：任务 id、报告链、不要猜根会话。 */
function renderChildProtocol(input: CollaborationContextInput): string[] {
  const lines = ['## 子会话工作协议']
  if (typeof input.taskId === 'string' && input.taskId !== '') {
    lines.push(`- 本任务 taskId：${input.taskId}——你的分工记录与工作报告都挂在这个任务下。`)
  }
  lines.push('- 报告链：进度、问题与结果报给上级 Router；完成后用 router_record_create 保存工作报告（report，标注工作标签），并把结果与产物位置写清楚。')
  lines.push('- rootSessionId 必须由上级显式传入；拿不到就问上级，不要自行推断或猜测。')
  return lines
}

/** 角色清单段：注入名称与首行摘要（v2 两层结构）+ 用法指引；缺失/失败/为空各自如实说明并指向工具。 */
function renderRoles(roles: ReadonlyArray<{ name: string; description: string }> | undefined, failed?: boolean): string[] {
  const header = '角色模板（专业类型）：派子会话时只写任务要求；选中角色的职责说明由代码注入子会话的系统提示词。'
  if (failed === true) {
    return [header, '角色目录读取失败，用 router_role_list 查询。']
  }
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

/** 职责摘要：取第一个非空行（v2 两层结构的首行）。 */
function dutySummary(description: string): string {
  for (const line of description.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}
