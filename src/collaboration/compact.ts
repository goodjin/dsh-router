/**
 * 自交接工具 router_compact（模型主动调；2026-12-17 起从「增量压缩」改为「自交接（自己交给自己）」）。
 *
 * 硬要求决定了不能走宿主自带的摘要器：
 * 1. **同一会话内把整段历史（含之前所有交接单、已闭合回合）一次性替换成一份「交接单」**（全量交接，
 *    可反复调用）。宿主 compactNow 是累积摘要、摘要器指令写死八段英文结构没有注入口，做不出这个。
 * 2. **用任务列表的形式表示**。
 *
 * 自交接的意义：上下文过长时不必开新会话交接（新根会话发不了消息给旧子会话），交接后**同一会话继续**
 * ——会话 ID / rootSessionId / 子会话树 / 工作记录都不变，不需要重新组队。
 *
 * 三步，全部走公开 API：
 * - 选范围（findCompactRange）：全量交接——起点 = head 的 system/message（保留）与「第一个非系统
 *   消息节点」（原始任务消息，保留）之后；旧交接单一并进范围、被新交接单取代（第一个非系统节点本身
 *   就是旧交接单时没有可保留的消息，一并进范围）。终点 = 当前回合（最后一个 turn/start）之前的最后
 *   一个 surface 节点——**当前轮（含本工具调用）一个字不动**；终点再按工具调用/结果配对回退
 *   （toolPairingBalancedBefore），不切开任何一对。
 * - 生成交接单（renderTaskListCheckpoint）：**任务列表**直接从工作记录生成（任务 + 状态 +
 *   子会话 + 最近报告，子任务挂父任务下）+ 模型 notes 附的关键决策/未决事项，确定性、
 *   不花一次模型调用。外面套 `<compacted-summary>`：宿主摘要器之后若因压力再压，会按它的规则
 *   把它当 PRIOR checkpoint 合并，而不是当普通内容重述。
 * - 落地（land）：按宿主压缩事务的协议写三条事件——`compaction/start`（turn = 当前 open turn 号；无 open turn 才写 null）
 *   → 一条带 `surfaceOp: {op:'replace', startSeq, endSeq}` 与 `sourceEventSeqs`（全部被遮蔽节点）
 *   的 user/message（source 用 `compactCheckpointSource(compactionId)`，UI/日志据此认成检查点）
 *   → `compaction/end`。中途失败也写 end(error)，不留悬空锁。
 *
 * 失败口径：没有可压的新内容（第一轮 / 刚交接完且范围里只有旧交接单——别原样自我替换）→
 * `{compacted:false, reason}`，不是错误；范围/配对/追加失败 → 包成 IO_ERROR 上抛，锁已闭合。
 */

import { randomUUID } from 'node:crypto'

import { CompactionId, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { compactCheckpointSource, isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction/checkpoint'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

import { CollaborationError, type RecordStore } from './types.ts'
import type { ToolDefinition } from './tools.ts'

/** 检查点正文外层标签（与宿主摘要器识别 PRIOR checkpoint 的标签一致）。 */
export const SUMMARY_OPEN_TAG = '<compacted-summary>'
export const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/** 会话的最小只读面 + 追加面（宿主 Session 的子集；测试用同形状的假对象）。 */
export interface SessionEventLike {
  seq: number
  type: string
  data?: unknown
}

export interface SurfaceOpReplace {
  op: 'replace'
  startSeq: number
  endSeq: number
}

export interface SessionFace {
  /** 会话 ID（真实宿主 Session 有；测试假对象可省）。 */
  id?: string
  events: ReadonlyArray<SessionEventLike>
  surface: { nodes: ReadonlyArray<number> }
  /** 宿主 Session.deriveEventMessage：把一条事件投影成模型可见消息（被遮段估算用；测试假对象可省）。 */
  deriveEventMessage?(event: SessionEventLike): unknown
  append(
    type: string,
    data: unknown,
    opts: { surfaceOp: SurfaceOpReplace | 'append'; sourceEventSeqs?: number[] },
  ): { seq: number }
}

/** 配对检查（宿主导出 toolPairingBalancedBefore；作为依赖注入，测试不碰宿主内部）。 */
export type PairingCheck = (session: SessionFace, seq: number) => boolean

/** 本次要压的范围（全量交接：旧交接单一并被取代）。 */
export interface CompactRange {
  /** 被遮蔽的第一个 surface 节点。 */
  startSeq: number
  /** 被遮蔽的最后一个 surface 节点。 */
  endSeq: number
  /** 被遮蔽的全部 surface 节点，按 surface 顺序（= sourceEventSeqs）。 */
  shadowedSeqs: number[]
  /** 被取代范围里最近一份旧交接单的 seq；null = 范围里没有旧交接单（本会话第一次交接）。 */
  sinceCheckpointSeq: number | null
}

function eventAt(session: SessionFace, seq: number): SessionEventLike | undefined {
  // events 按 seq 单调递增；用二分找，避免大会话线性扫。
  const events = session.events
  let lo = 0
  let hi = events.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const ev = events[mid]!
    if (ev.seq === seq) return ev
    if (ev.seq < seq) lo = mid + 1
    else hi = mid - 1
  }
  return undefined
}

/** 当前 open turn：最后一个尚未被 turn/end 配对的 turn/start 的 turn 号；没有则 null。 */
export function openTurnOf(session: Pick<SessionFace, 'events'>): number | null {
  let open: number | null = null
  for (const event of session.events) {
    const data = typeof event.data === 'object' && event.data !== null
      ? event.data as { turn?: unknown }
      : undefined
    if (event.type === 'turn/start' && typeof data?.turn === 'number') {
      open = data.turn
    } else if (event.type === 'turn/end' && typeof data?.turn === 'number' && data.turn === open) {
      open = null
    }
  }
  return open
}

function contentText(message: unknown): string {
  if (typeof message === 'string') return message
  if (typeof message !== 'object' || message === null) return ''
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const b = block as Record<string, unknown>
    if (typeof b.text === 'string') {
      parts.push(b.text)
    } else if (b.type === 'tool-call') {
      parts.push(`${String(b.name ?? '')}\n${String(b.arguments ?? '')}`)
    } else if (b.type === 'tool-addition' || b.type === 'tool-removal') {
      parts.push(String(b.toolName ?? ''))
    } else if (b.type === 'image') {
      parts.push('[image]')
    } else if (b.type === 'file') {
      parts.push('[file]')
    }
  }
  return parts.join('\n')
}

/**
 * 被遮 surface 节点的模型可见文本（估算分母，与交接单同一口径）：
 * 优先用宿主 `session.deriveEventMessage(event)` 的投影消息内容块文本；测试假对象或旧对象
 * 没有该方法时退回事件 data 里的 message / data 自身（同样是消息形状，不把事件 JSON 元数据算进去）。
 */
function renderedShadowedText(session: SessionFace, seqs: readonly number[]): string {
  const parts: string[] = []
  for (const seq of seqs) {
    const event = eventAt(session, seq)
    if (event === undefined) continue
    let message: unknown
    if (typeof session.deriveEventMessage === 'function') {
      try {
        message = session.deriveEventMessage(event)
      } catch {
        message = undefined
      }
    }
    if (message === undefined || message === null) {
      const data = event.data
      if (typeof data === 'object' && data !== null && 'message' in data) {
        message = (data as { message?: unknown }).message
      } else {
        message = data
      }
    }
    const text = contentText(message)
    if (text !== '') parts.push(text)
  }
  return parts.join('\n')
}

function isCheckpointEvent(event: SessionEventLike | undefined): boolean {
  if (event === undefined || event.type !== 'user/message') return false
  const data = event.data
  if (typeof data !== 'object' || data === null) return false
  return isCompactCheckpointSource((data as { source?: unknown }).source as Parameters<typeof isCompactCheckpointSource>[0])
}

function isSystemMessageEvent(event: SessionEventLike | undefined): boolean {
  return event !== undefined && event.type === 'system/message'
}

/**
 * 选范围：全量交接——第一个非系统消息节点（原始任务消息，保留）之后 → 当前回合开始之前，
 * 只含已闭合回合；旧交接单一并进范围被取代。终点按配对回退。没有可压的新内容返回 null
 * （第一轮 / 范围里只有旧交接单，别原样自我替换）。
 */
export function findCompactRange(session: SessionFace, balancedBefore: PairingCheck): CompactRange | null {
  const nodes = session.surface.nodes
  if (nodes.length === 0) return null

  // 起点：跳过 head 的 system/message（保留）；第一个非系统消息节点是「原始任务消息」，也保留——
  // 范围从它之后开始，旧交接单（检查点）因此一并落在范围里被取代。它本身若是旧交接单
  // （旧版增量压缩留下的、前面已无原始消息），没有可保留的消息，一并进范围。
  let startIndex = 0
  while (startIndex < nodes.length && isSystemMessageEvent(eventAt(session, nodes[startIndex]!))) startIndex += 1
  if (startIndex >= nodes.length) return null
  if (!isCheckpointEvent(eventAt(session, nodes[startIndex]!))) startIndex += 1
  if (startIndex >= nodes.length) return null

  // 终点：当前回合（最后一个 turn/start）之前的最后一个 surface 节点。
  let currentTurnStart = -1
  for (const event of session.events) {
    if (event.type === 'turn/start' && event.seq > currentTurnStart) currentTurnStart = event.seq
  }
  if (currentTurnStart < 0) return null
  let endIndex = -1
  for (let index = nodes.length - 1; index >= startIndex; index--) {
    if (nodes[index]! < currentTurnStart) {
      endIndex = index
      break
    }
  }
  if (endIndex < startIndex) return null

  // 配对回退：第一个被保留的节点（终点后一个）必须「之前配对平衡」；否则终点往前挪。
  while (endIndex >= startIndex) {
    const next = nodes[endIndex + 1]
    if (next === undefined || balancedBefore(session, next)) break
    endIndex -= 1
  }
  if (endIndex < startIndex) return null

  // 「别原样自我替换」：范围里只有旧交接单、没有新内容 → 没有可压的内容。
  const shadowedSeqs = nodes.slice(startIndex, endIndex + 1)
  let sinceCheckpointSeq: number | null = null
  let hasNewContent = false
  for (const seq of shadowedSeqs) {
    if (isCheckpointEvent(eventAt(session, seq))) sinceCheckpointSeq = seq
    else hasNewContent = true
  }
  if (!hasNewContent) return null

  return {
    startSeq: nodes[startIndex]!,
    endSeq: nodes[endIndex]!,
    shadowedSeqs,
    sinceCheckpointSeq,
  }
}

/** 任务列表里的一行（从记录拼出）。 */
export interface TaskLineInput {
  taskId: string
  title: string
  workLabel: string
  parentTaskId?: string | undefined
  createdAt: number
  sessions: ReadonlyArray<{ label: string; sessionId: string }>
  latestReportTitle?: string | undefined
}

/** 需求背景四点说明（可选；能写就写，不掌握可留空/不写，不强求四点全有）。 */
export interface HandoffBrief {
  /** 用户的原始需求是什么。 */
  originalRequirement?: string
  /** 有没有说过为什么要做这个任务。 */
  motivation?: string
  /** 中间经过了什么样的大致过程，形成了这个任务。 */
  process?: string
  /** 这个任务的规范化说明是什么。 */
  spec?: string
}

/** brief 四点对应的小节标题（设计 §6 口径：原始目标 / 后续仍然有效的要求；缺的分点省略）。 */
const BRIEF_ORIGINAL_HEADING = '## 原始目标'
const BRIEF_REQUIREMENTS_HEADING = '## 后续仍然有效的要求'

/**
 * 渲染 brief：originalRequirement + motivation/process 进「原始目标」，spec 进
 * 「后续仍然有效的要求」。没提供的分点直接省略，整段没东西就整节省略。
 */
function renderBriefSections(brief: HandoffBrief | undefined): string[] {
  const lines: string[] = []
  const original = typeof brief?.originalRequirement === 'string' ? brief.originalRequirement.trim() : ''
  const motivation = typeof brief?.motivation === 'string' ? brief.motivation.trim() : ''
  const process = typeof brief?.process === 'string' ? brief.process.trim() : ''
  if (original !== '' || motivation !== '' || process !== '') {
    lines.push(BRIEF_ORIGINAL_HEADING)
    if (original !== '') lines.push(original)
    if (motivation !== '') lines.push(`- 为什么要做：${motivation}`)
    if (process !== '') lines.push(`- 形成过程：${process}`)
    lines.push('')
  }
  const spec = typeof brief?.spec === 'string' ? brief.spec.trim() : ''
  if (spec !== '') {
    lines.push(BRIEF_REQUIREMENTS_HEADING, spec, '')
  }
  return lines
}

/**
 * 渲染交接单正文。确定性纯函数：相同记录 → 逐字相同。
 * 任务每个一行（状态、标题、taskId、子会话、最近报告），**不复制任务正文**。
 * notes 进「关键结论 / 已确认的决定 / 未决问题」，空则省略该节。
 */
export function renderTaskListCheckpoint(input: {
  tasks: ReadonlyArray<TaskLineInput>
  notes: ReadonlyArray<string>
  brief?: HandoffBrief | undefined
  rootSessionId?: string | undefined
}): string {
  const tasks = [...input.tasks].sort((left, right) => left.createdAt - right.createdAt)
  const byParent = new Map<string | undefined, TaskLineInput[]>()
  for (const task of tasks) {
    const key = task.parentTaskId
    const list = byParent.get(key) ?? []
    list.push(task)
    byParent.set(key, list)
  }
  const roots = byParent.get(undefined) ?? []
  const renderTask = (task: TaskLineInput, depth: number): string[] => {
    const indent = '  '.repeat(depth)
    // 每个任务一行（状态 / 标题 / taskId / 子会话 / 最近报告），不复制任务正文。
    const parts = [`taskId：${task.taskId}`]
    if (task.sessions.length > 0) parts.push(`子会话：${task.sessions.map((s) => `${s.label}=${s.sessionId}`).join('、')}`)
    if (task.latestReportTitle !== undefined && task.latestReportTitle !== '') parts.push(`最近报告：${task.latestReportTitle}`)
    const lines = [`${indent}- [${task.workLabel}] ${task.title}（${parts.join('；')}）`]
    for (const child of byParent.get(task.taskId) ?? []) lines.push(...renderTask(child, depth + 1))
    return lines
  }
  const taskLines = roots.flatMap((task) => renderTask(task, 0))
  const notes = input.notes.map((note) => note.trim()).filter((note) => note !== '')
  const lines: string[] = [
    SUMMARY_OPEN_TAG,
    '# 交接单',
    '这是前一段对话的交接单，取代了之前全部对话（含更早的交接单）。',
    '把它当作已确立的背景，不要复述、不要确认；直接从后面的消息继续。',
    '',
    ...renderBriefSections(input.brief),
    `## 任务（共 ${String(tasks.length)} 条）`,
    ...(taskLines.length === 0 ? ['（没有任务记录）'] : taskLines),
    '',
  ]
  if (notes.length > 0) {
    lines.push('## 关键结论 / 已确认的决定 / 未决问题', ...notes.map((note) => `- ${note}`), '')
  }
  if (typeof input.rootSessionId === 'string' && input.rootSessionId !== '') {
    lines.push('## 必要引用', `- rootSessionId：${input.rootSessionId}`, '')
  }
  lines.push(
    '## 下一步',
    '- 查记录用 router_record_list / router_record_read（工作记录不自动注入上下文）。',
    '- 追加需求：router_record_list(taskId, kind=assignment) 查子会话 → router_dispatch(mode=continue, expectedChildId=…)。',
    '- 同一会话继续：会话 ID、rootSessionId、子会话树、工作记录都没变，不需要重新组队；要完整记录正文用 router_record_read。',
    SUMMARY_CLOSE_TAG,
  )
  return lines.join('\n')
}

/* ───────────────────────── 缩减估算（50% 门槛） ───────────────────────── */

/** 估算算法标识：meter = 宿主 tokenMeter.estimateMessage；cjk-4 = 汉字 1、其余 4 字 1。 */
export type CompactEstimateKind = 'meter' | 'cjk-4'

function isCjkIdeograph(codePoint: number): boolean {
  return (codePoint >= 0x3400 && codePoint <= 0x4dbf)
    || (codePoint >= 0x4e00 && codePoint <= 0x9fff)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0x20000 && codePoint <= 0x2ebef)
    || (codePoint >= 0x30000 && codePoint <= 0x323af)
}

/** 本地估算：CJK 统一表意字符按 1 token，其余字符每 4 个计 1（不足 4 进 1）。 */
export function estimateCjk4(text: string): number {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0)!
    if (isCjkIdeograph(cp)) cjk += 1
    else other += 1
  }
  return cjk + Math.ceil(other / 4)
}

interface Estimator {
  kind: CompactEstimateKind
  estimate(text: string): number
}

/** 优先用宿主 tokenMeter；拿不到或调用失败退回 cjk-4（两种算法不混用）。 */
function pickEstimator(tokenMeter: { estimateMessage?: (message: unknown) => number } | undefined): Estimator {
  if (typeof tokenMeter?.estimateMessage === 'function') {
    try {
      const fn = (text: string): number => Number(tokenMeter.estimateMessage!({ role: 'user', content: [{ type: 'text', text }] }))
      const probe = fn('a')
      if (Number.isFinite(probe) && probe > 0) return { kind: 'meter', estimate: fn }
    } catch {
      // 宿主 meter 调用失败：退回本地估算（同一次调用只用一种算法）。
    }
  }
  return { kind: 'cjk-4', estimate: estimateCjk4 }
}

/** 被遮蔽节点的渲染文本（deriveEventMessage 投影后的模型可见文本；只用于估算，不写进上下文）。 */
function shadowedText(session: SessionFace, seqs: readonly number[]): string {
  return renderedShadowedText(session, seqs)
}

/** 工具执行上下文的最小面（宿主 execute(args, exec) 的 exec）。 */
interface CompactExec {
  agent?: unknown
  signal?: AbortSignal
}

function sessionOf(exec: unknown): SessionFace {
  const agent = (exec as CompactExec | undefined)?.agent
  const session = typeof agent === 'object' && agent !== null ? (agent as { session?: unknown }).session : undefined
  if (typeof session !== 'object' || session === null) {
    throw new CollaborationError('INVALID_INPUT', 'router_compact 需要调用方会话（exec.agent.session 缺失）')
  }
  const face = session as SessionFace
  if (!Array.isArray(face.events) || !face.surface || !Array.isArray(face.surface.nodes) || typeof face.append !== 'function') {
    throw new CollaborationError('INVALID_INPUT', 'router_compact 需要的会话面不完整（events / surface.nodes / append）')
  }
  return face
}

/** 构造 router_compact 工具定义。 */
export function buildCompactTool(deps: {
  records: Pick<RecordStore, 'list'>
  uuid?: () => string
  balancedBefore?: PairingCheck
  /** 宿主 tokenMeter（可选）：缩减估算优先用它；拿不到用 cjk-4。 */
  tokenMeter?: { estimateMessage?: (message: unknown) => number }
  /** 因缩减 <50% 被拒（前缀统计用；不算失败）。 */
  onBelowThresholdRejected?: (sessionId: string | undefined) => void
  /** 自交接 compactionId 登记（前缀统计据此把自交接与宿主摘要器分开计数；必须在 append start 前调用）。 */
  onSelfCompaction?: (sessionId: string | undefined, compactionId: string) => void
}): ToolDefinition {
  const uuid = deps.uuid ?? randomUUID
  const balancedBefore = deps.balancedBefore ?? ((session, seq) => toolPairingBalancedBefore(session as never, seq as never))
  return {
    name: 'router_compact',
    description:
      '自交接（自己交给自己）：把本会话此前的全部工作对话（含更早的交接单）一次性替换成一份**交接单**（主会话用；由你决定何时调）。' +
      '范围：旧交接单一并被取代，当前这轮（含本次调用）一个字不动；工具调用/结果不会被切开。' +
      '内容：从工作记录生成的任务列表（每条任务的状态、一句目标、子会话、最近报告；子任务挂在父任务下）+ 需求背景四点（brief：用户的原始需求 / 为什么要做 / 任务形成过程 / 任务的规范化说明——能写就写、不掌握可留空，不强求四点全有）+ 你用 notes 附上的关键决策 / 未决事项。' +
      '它不花一次模型调用、不调宿主摘要器；被换掉的对话被这份交接单原位取代，之后每步都能看到。' +
      '调完同一会话继续：会话 ID、rootSessionId、子会话树、工作记录都不变，不需要重新组队。' +
      '什么时候调：阶段结束、进入新阶段、或上下文明显变长时；连续几轮拷问/讨论尘埃落定之后也可以——可反复调，每次都是把此前全部历史加旧交接单换成新的一份。缩减比例不足 50%（估算）时返回 compacted:false，不写 surface。' +
      '调之前先把关键决策写进任务描述（router_record_update）——记录是交接单的来源，对话里没进记录的东西只有 notes 能带走。' +
      '返回 compacted:false 表示没有可压的新内容（刚交接完且没有新内容 / 当前是第一轮），不是错误。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        rootSessionId: { type: 'string', description: '根会话 ID（显式传入；任务列表从这里的工作记录生成）' },
        notes: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：关键决策 / 发现 / 用户纠正 / 未决事项，每条一句。记录里没有的对话结论靠它带走。',
        },
        brief: {
          type: 'object',
          additionalProperties: false,
          description:
            '可选：需求背景四点说明，写进交接单「需求背景 / 形成过程」一节。' +
            '能写就写、不掌握可留空（不写），不强求四点全有；哪点留空哪点就不出现，整份不传则整节省略。',
          properties: {
            originalRequirement: { type: 'string', description: '用户的原始需求是什么（可留空）' },
            motivation: { type: 'string', description: '有没有说过为什么要做这个任务（可留空）' },
            process: { type: 'string', description: '中间经过了什么样的大致过程，形成了这个任务（可留空）' },
            spec: { type: 'string', description: '这个任务的规范化说明是什么（可留空）' },
          },
        },
      },
      required: ['rootSessionId'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          compacted: { type: 'boolean' },
          reason: { type: 'string', description: 'compacted=false 时：为什么没有可压的新内容' },
          checkpointSeq: { type: 'number', description: '落地的那条交接单消息的 seq' },
          shadowedCount: { type: 'number', description: '被遮蔽的 surface 节点数' },
          estimatedReduction: { type: 'number', description: '估算缩减比例（1 - 交接单估算 / 被遮段估算；不足 0.5 不落地）' },
          estimate: { type: 'string', enum: ['meter', 'cjk-4'], description: '缩减估算算法' },
          taskCount: { type: 'number' },
        },
        required: ['compacted'],
      },
      render: (_args, value) => {
        const v = value as { compacted: boolean; reason?: string; shadowedCount?: number; taskCount?: number }
        if (v.compacted !== true) return [{ type: 'text', text: `未交接：${v.reason ?? '没有可压的新内容'}` }]
        return [
          {
            type: 'text',
            text: `已交接 ${String(v.shadowedCount)} 个节点、任务 ${String(v.taskCount)} 条（交接单已原位取代此前对话；估算算法 ${String((value as { estimate?: string }).estimate ?? 'unknown')}）。`,
          },
        ]
      },
    },
    async execute(args: unknown, exec: unknown): Promise<unknown> {
      if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        throw new CollaborationError('INVALID_INPUT', '参数必须是对象')
      }
      const a = args as Record<string, unknown>
      const rootSessionId = a.rootSessionId
      if (typeof rootSessionId !== 'string' || rootSessionId.trim() === '') {
        throw new CollaborationError('INVALID_INPUT', 'rootSessionId 必须是非空字符串')
      }
      const notes = a.notes === undefined ? [] : a.notes
      if (!Array.isArray(notes) || notes.some((note) => typeof note !== 'string')) {
        throw new CollaborationError('INVALID_INPUT', 'notes 必须是字符串数组')
      }
      let brief: HandoffBrief | undefined
      if (a.brief !== undefined) {
        const raw = a.brief
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          throw new CollaborationError('INVALID_INPUT', 'brief 必须是对象（四个可选字符串字段）')
        }
        const source = raw as Record<string, unknown>
        const parsed: HandoffBrief = {}
        for (const key of ['originalRequirement', 'motivation', 'process', 'spec'] as const) {
          const value = source[key]
          if (value !== undefined && typeof value !== 'string') {
            throw new CollaborationError('INVALID_INPUT', `brief.${key} 必须是字符串（不掌握就留空或不写）`)
          }
          if (typeof value === 'string') parsed[key] = value
        }
        brief = parsed
      }
      const session = sessionOf(exec)
      const range = findCompactRange(session, balancedBefore)
      if (range === null) {
        return {
          compacted: false,
          reason: '没有可压的新内容：范围里只有旧交接单（刚交接完、没有新增已闭合内容），或当前是第一轮',
        }
      }

      // 任务列表：全部任务（含已报告——交接单要承载状态，不只是活跃的）+ 子会话 + 最近报告。
      const tasks = await deps.records.list(rootSessionId, { kind: 'task' })
      const lines: TaskLineInput[] = []
      for (const task of tasks) {
        const [assignments, reports] = await Promise.all([
          deps.records.list(rootSessionId, { taskId: task.taskId, kind: 'assignment' }),
          deps.records.list(rootSessionId, { taskId: task.taskId, kind: 'report' }),
        ])
        const sessions: Array<{ label: string; sessionId: string }> = []
        for (const row of assignments) for (const link of row.sessions ?? []) sessions.push({ label: link.label, sessionId: link.sessionId })
        const latest = reports.sort((left, right) => right.createdAt - left.createdAt)[0]
        lines.push({
          taskId: task.taskId,
          title: task.title,
          workLabel: task.workLabel ?? '未标注',
          parentTaskId: task.parentRecordId,
          createdAt: task.createdAt,
          sessions,
          latestReportTitle: latest?.title,
        })
      }
      const text = renderTaskListCheckpoint({ tasks: lines, notes: notes as string[], brief, rootSessionId })

      // 缩减估算：交接单估算 / 被遮段估算；不足 50% 不落地（不写任何事件/surface）。
      const estimator = pickEstimator(deps.tokenMeter)
      const beforeTokens = estimator.estimate(shadowedText(session, range.shadowedSeqs))
      const afterTokens = estimator.estimate(text)
      const reduction = beforeTokens > 0 ? 1 - afterTokens / beforeTokens : 0
      if (reduction < 0.5) {
        const percent = Math.round(reduction * 10000) / 100
        try { deps.onBelowThresholdRejected?.(session.id) } catch { /* 统计回调失败不影响返回 */ }
        return {
          compacted: false,
          reason: `缩减比例不足 50%（估算 ${String(percent)}%，算法 ${estimator.kind}）：不落地交接单`,
          estimatedReduction: Math.round(reduction * 10000) / 10000,
          estimate: estimator.kind,
        }
      }

      // 按宿主压缩事务协议落地：start/end 事件都带同一个 compactionId（0.3 事件校验必带）；
      // 不写 compaction/summary（避免把系统段投影标成 needsRebuild）。
      const compactionId = CompactionId(uuid())
      // 宿主格式校验：compaction/start 的 owner 必须等于当前 open turn（owner=null 需 openTurn=null）；
      // 工具调用发生在 open turn 内，因此取当前未闭合的 turn 号，start/end 写同一个值。
      const openTurn = openTurnOf(session)
      try { deps.onSelfCompaction?.(session.id, String(compactionId)) } catch { /* 统计回调失败不影响落地 */ }
      session.append('compaction/start', { turn: openTurn, compactionId }, { surfaceOp: 'append' })
      try {
        const message = createUserMessage({ content: [{ type: 'text', text }], source: compactCheckpointSource(compactionId) })
        const landed = session.append('user/message', message, {
          surfaceOp: { op: 'replace', startSeq: range.startSeq, endSeq: range.endSeq },
          sourceEventSeqs: range.shadowedSeqs,
        })
        session.append('compaction/end', { turn: openTurn, compactionId }, { surfaceOp: 'append' })
        return {
          compacted: true,
          shadowedCount: range.shadowedSeqs.length,
          taskCount: lines.length,
          checkpointSeq: landed.seq,
          estimate: estimator.kind,
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        try {
          session.append('compaction/end', { turn: openTurn, compactionId, error: detail }, { surfaceOp: 'append' })
        } catch {
          // 释放锁失败也不覆盖原始错误。
        }
        throw new CollaborationError('IO_ERROR', `交接落地失败（锁已闭合）：${detail}`, { cause: error })
      }
    },
  }
}
