/**
 * 自交接工具 router_compact 测试（方案 B 第一块：compactionId 兼容 / 50% 门槛 / 新交接单模板）。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

import {
  buildCompactTool,
  estimateCjk4,
  findCompactRange,
  openTurnOf,
  renderTaskListCheckpoint,
  SUMMARY_CLOSE_TAG,
  SUMMARY_OPEN_TAG,
  type SessionEventLike,
  type SessionFace,
} from '../../src/collaboration/compact.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction/checkpoint'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

const SURFACE_TYPES = new Set(['system/message', 'user/message', 'assistant/message', 'tool/call', 'tool/result'])
const BIG = '长内容'.repeat(2000)

function makeSession(layout: Array<{ type: string; checkpoint?: boolean; text?: string }>): SessionFace & { appended: Array<{ type: string; data: unknown; opts: unknown }> } {
  let nextTurn = 0
  let openTurn: number | null = null
  const events: SessionEventLike[] = layout.map((item, index) => {
    let data: unknown
    if (item.type === 'turn/start') {
      nextTurn += 1
      openTurn = nextTurn
      data = { turn: openTurn }
    } else if (item.type === 'turn/end') {
      data = { turn: openTurn ?? nextTurn }
      openTurn = null
    } else if (item.type === 'user/message' && item.checkpoint === true) {
      data = { content: [{ type: 'text', text: item.text ?? 'cp' }], source: { kind: 'compact-checkpoint', compactionId: 'c' } }
    } else if (item.type === 'user/message') {
      data = { content: [{ type: 'text', text: item.text ?? 'm' }], source: { kind: 'user' } }
    } else if (item.text !== undefined) {
      data = { content: [{ type: 'text', text: item.text }] }
    } else {
      data = {}
    }
    return { seq: index + 1, type: item.type, data }
  })
  const nodes = events.filter((e) => SURFACE_TYPES.has(e.type)).map((e) => e.seq)
  const appended: Array<{ type: string; data: unknown; opts: unknown }> = []
  let nextSeq = events.length + 1
  return {
    events,
    surface: { nodes },
    appended,
    append(type, data, opts) {
      appended.push({ type, data, opts })
      return { seq: nextSeq++ }
    },
  }
}

const EXEC = (session: unknown) => ({ agent: { session } })
const alwaysBalanced = () => true

describe('range_full_handoff — 全量交接范围', () => {
  it('空 surface → null', () => {
    expect(findCompactRange(makeSession([]), alwaysBalanced)).toBeNull()
  })

  it('只有当前这一轮 → null', () => {
    const s = makeSession([{ type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' }, { type: 'assistant/message' }])
    expect(findCompactRange(s, alwaysBalanced)).toBeNull()
  })

  it('没有旧交接单：保留 head system/message 与原始任务消息；当前轮不动', () => {
    const s = makeSession([
      { type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' }, { type: 'assistant/message' },
      { type: 'tool/call' }, { type: 'tool/result' }, { type: 'turn/end' }, { type: 'turn/start' },
      { type: 'user/message' }, { type: 'tool/call' },
    ])
    const range = findCompactRange(s, alwaysBalanced)!
    expect(range).toEqual({ startSeq: 4, endSeq: 6, shadowedSeqs: [4, 5, 6], sinceCheckpointSeq: null })
  })

  it('有旧交接单：旧交接单与之前对话一并被取代', () => {
    const s = makeSession([
      { type: 'system/message' }, { type: 'user/message' }, { type: 'assistant/message' }, { type: 'turn/end' },
      { type: 'user/message', checkpoint: true }, { type: 'turn/start' }, { type: 'user/message' },
      { type: 'assistant/message' }, { type: 'turn/end' }, { type: 'turn/start' }, { type: 'user/message' },
    ])
    const range = findCompactRange(s, alwaysBalanced)!
    expect(range.startSeq).toBe(3)
    expect(range.endSeq).toBe(8)
    expect(range.shadowedSeqs).toEqual([3, 5, 7, 8])
    expect(range.sinceCheckpointSeq).toBe(5)
  })

  it('刚交接完、范围里只有旧交接单 → null', () => {
    const s = makeSession([
      { type: 'system/message' }, { type: 'user/message' }, { type: 'user/message', checkpoint: true },
      { type: 'turn/start' }, { type: 'user/message' },
    ])
    expect(findCompactRange(s, alwaysBalanced)).toBeNull()
  })

  it('终点按配对回退；回退到起点之前 → null；没有 turn/start → null', () => {
    const s = makeSession([
      { type: 'user/message' }, { type: 'assistant/message' }, { type: 'tool/call' }, { type: 'tool/result' },
      { type: 'assistant/message' }, { type: 'turn/start' }, { type: 'user/message' },
    ])
    const range = findCompactRange(s, (_session, seq) => seq !== 7)!
    expect(range.startSeq).toBe(2)
    expect(range.endSeq).toBe(4)
    expect(range.shadowedSeqs).toEqual([2, 3, 4])
    expect(findCompactRange(s, () => false)).toBeNull()
    expect(findCompactRange(makeSession([{ type: 'user/message' }, { type: 'assistant/message' }]), alwaysBalanced)).toBeNull()
  })
})

describe('render_handoff — 交接单正文（设计 §6 口径，不复制任务正文）', () => {
  const base = (over: Partial<Parameters<typeof renderTaskListCheckpoint>[0]['tasks'][number]> = {}) => ({
    taskId: 't1', title: '改造登录', workLabel: '进行中', createdAt: 2,
    sessions: [{ label: '执行者', sessionId: 'c-1' }], latestReportTitle: '阶段报告', ...over,
  })

  it('外层标签、统一取代说明、任务行（状态/标题/taskId/子会话/最近报告）、notes、rootSessionId', () => {
    const text = renderTaskListCheckpoint({
      tasks: [base()],
      notes: ['用户改主意：不做手机端', '  ', '决策：先做只读版本'],
      rootSessionId: 'root-1',
    })
    expect(text.startsWith(SUMMARY_OPEN_TAG)).toBe(true)
    expect(text.endsWith(SUMMARY_CLOSE_TAG)).toBe(true)
    expect(text).toContain('# 交接单')
    expect(text).toContain('这是前一段对话的交接单，取代了之前全部对话（含更早的交接单）')
    expect(text).toContain('## 任务（共 1 条）')
    expect(text).toContain('- [进行中] 改造登录（taskId：t1；子会话：执行者=c-1；最近报告：阶段报告）')
    expect(text).not.toContain('—— 目标') // 不复制任务正文
    expect(text.split('\n').filter((line) => line.includes('taskId：t1')).length).toBe(1) // 每个任务一行
    expect(text).toContain('## 关键结论 / 已确认的决定 / 未决问题')
    expect(text).toContain('- 用户改主意：不做手机端')
    expect(text).toContain('- 决策：先做只读版本')
    expect(text).not.toContain('-   ')
    expect(text).toContain('## 必要引用')
    expect(text).toContain('- rootSessionId：root-1')
    expect(text).toContain('## 下一步')
    expect(text).not.toContain('取代了上一份检查点')
  })

  it('没有 notes → 省略该节；空任务库有占位；确定性', () => {
    const text = renderTaskListCheckpoint({ tasks: [base()], notes: [] })
    expect(text).not.toContain('## 关键结论')
    expect(renderTaskListCheckpoint({ tasks: [], notes: [] })).toContain('（没有任务记录）')
    expect(text).toBe(renderTaskListCheckpoint({ tasks: [base()], notes: [] }))
  })

  it('根任务按创建序；子任务缩进挂在父任务下', () => {
    const text = renderTaskListCheckpoint({
      tasks: [
        base({ taskId: 'b', title: 'B', createdAt: 20, sessions: [], latestReportTitle: undefined }),
        base({ taskId: 'a', title: 'A', createdAt: 10, sessions: [] }),
        base({ taskId: 'a1', title: 'A1', parentTaskId: 'a', createdAt: 15, sessions: [], latestReportTitle: undefined }),
        base({ taskId: 'a1x', title: 'A1X', parentTaskId: 'a1', createdAt: 16, sessions: [], latestReportTitle: undefined }),
      ],
      notes: [],
    })
    const lines = text.split('\n')
    const a = lines.findIndex((l) => l.startsWith('- [') && /（taskId：a[；）]/.test(l))
    const b = lines.findIndex((l) => l.startsWith('- [') && /（taskId：b[；）]/.test(l))
    const a1 = lines.findIndex((l) => l.startsWith('  - [') && /（taskId：a1[；）]/.test(l))
    const a1x = lines.findIndex((l) => l.startsWith('    - [') && /（taskId：a1x[；）]/.test(l))
    expect(a).toBeGreaterThan(-1)
    expect(b).toBeGreaterThan(a)
    expect(a1).toBeGreaterThan(a)
    expect(a1).toBeLessThan(b)
    expect(a1x).toBeGreaterThan(a1)
  })

  it('brief：原始目标 / 后续仍然有效的要求；缺的分点省略，全缺整节省略', () => {
    const text = renderTaskListCheckpoint({
      tasks: [base()],
      notes: [],
      brief: {
        originalRequirement: '用户要把登录改成手机号登录',
        motivation: '老密码登录投诉太多',
        process: '先聊了两轮，定了只做手机号',
        spec: 'REQ-123：手机号登录，验收见 Q&A',
      },
    })
    expect(text).toContain('## 原始目标')
    expect(text).toContain('用户要把登录改成手机号登录')
    expect(text).toContain('- 为什么要做：老密码登录投诉太多')
    expect(text).toContain('- 形成过程：先聊了两轮，定了只做手机号')
    expect(text).toContain('## 后续仍然有效的要求')
    expect(text).toContain('REQ-123：手机号登录，验收见 Q&A')
    expect(text.indexOf('## 原始目标')).toBeLessThan(text.indexOf('## 任务（'))
    expect(text.indexOf('## 后续仍然有效的要求')).toBeLessThan(text.indexOf('## 任务（'))

    const partial = renderTaskListCheckpoint({ tasks: [base()], notes: [], brief: { spec: '只要这个' } })
    expect(partial).not.toContain('## 原始目标')
    expect(partial).toContain('## 后续仍然有效的要求')
    const none = renderTaskListCheckpoint({ tasks: [base()], notes: [] })
    expect(none).not.toContain('## 原始目标')
    expect(none).not.toContain('## 后续仍然有效的要求')
  })
})

describe('estimateCjk4 — 汉字 1、其余 4 字 1', () => {
  it('中英文混排与不足 4 个字符进 1', () => {
    expect(estimateCjk4('中文')).toBe(2)
    expect(estimateCjk4('abcd')).toBe(1)
    expect(estimateCjk4('abcde')).toBe(2)
    expect(estimateCjk4('中abc')).toBe(2) // 1 + ceil(3/4)=1
    expect(estimateCjk4('')).toBe(0)
  })
})

describe('tool_lands_handoff — compactionId / 50% 门槛 / 模板', () => {
  async function makeDeps() {
    const dir = await mkdtemp(join(tmpdir(), 'router-compact-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    const main = await records.create('root-1', { kind: 'task', title: '主任务', body: '目标：做完', workLabel: '进行中' })
    await records.create('root-1', { kind: 'task', parentRecordId: main.record.taskId, title: '子任务', body: '目标：一部分' })
    await records.create('root-1', { kind: 'assignment', taskId: main.record.taskId, title: 'a', body: '', sessions: [{ label: '执行者', sessionId: 'c-1' }] })
    await records.create('root-1', { kind: 'report', taskId: main.record.taskId, title: '早期报告', body: '' })
    await new Promise((r) => setTimeout(r, 2))
    await records.create('root-1', { kind: 'report', taskId: main.record.taskId, title: '最近报告', body: '' })
    return { records }
  }

  it('success：start/end 带同一 compactionId；不写 compaction/summary；交接单不复制任务正文；带 estimate', async () => {
    const { records } = await makeDeps()
    const s = makeSession([
      { type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' },
      { type: 'assistant/message', text: BIG }, { type: 'turn/end' },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'assistant/message' }, { type: 'turn/end' },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'tool/call' },
    ])
    const uuid = vi.fn(() => '11111111-1111-4111-8111-111111111111')
    const tool = buildCompactTool({ records, uuid, balancedBefore: alwaysBalanced })
    const result = (await tool.execute({ rootSessionId: 'root-1', notes: ['决策：先只读'] }, EXEC(s))) as Record<string, unknown>
    expect(uuid).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      compacted: true,
      shadowedCount: 3,
      taskCount: 2,
      checkpointSeq: expect.any(Number),
      estimate: 'cjk-4',
    })
    expect(result).not.toHaveProperty('checkpoint')
    expect(result).not.toHaveProperty('compactionId')
    expect(result).not.toHaveProperty('startSeq')
    expect(result).not.toHaveProperty('endSeq')
    expect(s.appended.map((a) => a.type)).toEqual(['compaction/start', 'user/message', 'compaction/end'])
    expect(s.appended.some((a) => a.type === 'compaction/summary')).toBe(false)
    // 0.3 事件体必带同一个 compactionId
    expect(s.appended[0]!.data).toEqual({ turn: 3, compactionId: '11111111-1111-4111-8111-111111111111' })
    expect(s.appended[2]!.data).toEqual({ turn: 3, compactionId: '11111111-1111-4111-8111-111111111111' })
    expect(s.appended[0]!.opts).toEqual({ surfaceOp: 'append' })
    expect(s.appended[1]!.opts).toEqual({ surfaceOp: { op: 'replace', startSeq: 4, endSeq: 8 }, sourceEventSeqs: [4, 7, 8] })
    const data = s.appended[1]!.data as { content: Array<{ text: string }>; source: unknown }
    expect(isCompactCheckpointSource(data.source as Parameters<typeof isCompactCheckpointSource>[0])).toBe(true)
    const text = data.content[0]!.text
    expect(text).toContain('# 交接单')
    expect(text).toContain('## 任务（共 2 条）')
    expect(text).toContain('- [进行中] 主任务（taskId：')
    expect(text).toContain('  - [未标注] 子任务（taskId：')
    expect(text).toMatch(/- \[进行中\] 主任务（taskId：[^；]+；子会话：执行者=c-1；最近报告：最近报告）/)
    expect(text.split('\n').filter((line) => line.includes('主任务')).length).toBe(1)
    expect(text).not.toContain('早期报告')
    expect(text).not.toContain('目标：做完') // 不复制任务正文
    expect(text).not.toContain('目标：一部分')
    expect(text).toContain('- 决策：先只读')
    expect(text).toContain('- rootSessionId：root-1')
    // render 只给简短结果
    const rendered = tool.output.render({} as never, result) as Array<{ text: string }>
    expect(rendered[0]!.text).toContain('已交接 3 个节点、任务 2 条')
    expect(rendered[0]!.text).toContain('cjk-4')
    expect(rendered[0]!.text).not.toContain('# 交接单')
  })

  it('brief 随交接单落地：原始目标与后续仍然有效的要求，缺的分点省略', async () => {
    const { records } = await makeDeps()
    const s = makeSession([
      { type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' },
      { type: 'assistant/message', text: BIG }, { type: 'turn/end' },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'tool/call' },
    ])
    const tool = buildCompactTool({ records, uuid: () => 'u', balancedBefore: alwaysBalanced })
    await tool.execute({
      rootSessionId: 'root-1',
      brief: { originalRequirement: '原始需求一句话', spec: '规范化说明一句话' },
    }, EXEC(s))
    const text = ((s.appended[1]!.data as { content: Array<{ text: string }> }).content[0]!.text)
    expect(text).toContain('## 原始目标')
    expect(text).toContain('原始需求一句话')
    expect(text).toContain('## 后续仍然有效的要求')
    expect(text).toContain('规范化说明一句话')
    expect(text).not.toContain('为什么要做')
    expect(text).not.toContain('形成过程')
  })

  it('50% 门槛：缩减不足 50% → compacted:false，不写任何事件/surface；标明算法', async () => {
    const { records } = await makeDeps()
    // 只有很小的已闭合内容，交接单比它长 → 缩减比例 < 0.5。
    const s = makeSession([
      { type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' },
      { type: 'assistant/message' }, { type: 'turn/end' },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'tool/call' },
    ])
    const tool = buildCompactTool({ records, uuid: () => 'u', balancedBefore: alwaysBalanced })
    const result = (await tool.execute({ rootSessionId: 'root-1' }, EXEC(s))) as Record<string, unknown>
    expect(result.compacted).toBe(false)
    expect(String(result.reason)).toContain('50%')
    expect(String(result.reason)).toContain('cjk-4')
    expect(result.estimate).toBe('cjk-4')
    expect(typeof result.estimatedReduction).toBe('number')
    expect(result.estimatedReduction as number).toBeLessThan(0.5)
    expect(s.appended).toHaveLength(0) // 不调用 session.append
  })

  it('优先用 tokenMeter 估算（estimate: meter）', async () => {
    const { records } = await makeDeps()
    const s = makeSession([
      { type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' },
      { type: 'assistant/message', text: 'OLD_MARKER' }, { type: 'turn/end' },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'tool/call' },
    ])
    const estimateMessage = vi.fn((message: unknown) => {
      const text = String((message as { content: Array<{ text: string }> }).content[0]?.text ?? '')
      return text.includes('OLD_MARKER') ? 1000 : 100
    })
    const tool = buildCompactTool({ records, uuid: () => 'u', balancedBefore: alwaysBalanced, tokenMeter: { estimateMessage } })
    const result = (await tool.execute({ rootSessionId: 'root-1' }, EXEC(s))) as Record<string, unknown>
    expect(result.compacted).toBe(true)
    expect(result.estimate).toBe('meter')
    expect(result).not.toHaveProperty('checkpoint')
    expect(estimateMessage).toHaveBeenCalledTimes(3) // 探针 1 次 + 被遮段/交接单各 1 次
  })

  it('反复交接：旧交接单连同它之前的对话一并被取代，sinceCheckpointSeq 带回旧交接单 seq', async () => {
    const { records } = await makeDeps()
    const s = makeSession([
      { type: 'user/message' }, { type: 'assistant/message', text: BIG }, { type: 'user/message', checkpoint: true },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'assistant/message' }, { type: 'turn/end' },
      { type: 'turn/start' }, { type: 'user/message' },
    ])
    const tool = buildCompactTool({ records, uuid: () => 'u', balancedBefore: alwaysBalanced })
    const result = (await tool.execute({ rootSessionId: 'root-1' }, EXEC(s))) as Record<string, unknown>
    expect(result).toMatchObject({ compacted: true, shadowedCount: 4 })
    expect(s.appended[1]!.opts).toEqual({ surfaceOp: { op: 'replace', startSeq: 2, endSeq: 6 }, sourceEventSeqs: [2, 3, 5, 6] })
  })

  it('openTurnOf：取最后一个未配对 turn/start 的 turn 号；全闭合 / 无 turn → null', () => {
    expect(openTurnOf(makeSession([{ type: 'turn/start' }, { type: 'user/message' }]))).toBe(1)
    expect(openTurnOf(makeSession([{ type: 'turn/start' }, { type: 'user/message' }, { type: 'turn/end' }]))).toBeNull()
    expect(openTurnOf(makeSession([{ type: 'turn/start' }, { type: 'turn/end' }, { type: 'turn/start' }, { type: 'user/message' }]))).toBe(2)
    expect(openTurnOf(makeSession([{ type: 'user/message' }]))).toBeNull()
  })

  it('无 open turn 时 compaction/start 与 end 写 turn:null', async () => {
    const { records } = await makeDeps()
    const s = makeSession([
      { type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' },
      { type: 'assistant/message', text: BIG }, { type: 'turn/end' },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'turn/end' },
      { type: 'user/message' }, { type: 'assistant/message' },
    ])
    const tool = buildCompactTool({ records, uuid: () => 'u', balancedBefore: alwaysBalanced })
    const result = (await tool.execute({ rootSessionId: 'root-1' }, EXEC(s))) as Record<string, unknown>
    expect(result.compacted).toBe(true)
    expect(s.appended[0]!.data).toMatchObject({ turn: null, compactionId: 'u' })
    expect(s.appended[2]!.data).toMatchObject({ turn: null, compactionId: 'u' })
  })

  it('50% 门槛（真实中文样本）：明显变短才通过；只差一点拒绝；被遮段按渲染文本估，不把事件元数据算进分母', async () => {
    const { records } = await makeDeps()
    const tasks = await records.list('root-1', { kind: 'task' })
    const lines = tasks.map((task) => ({
      taskId: task.taskId,
      title: task.title,
      workLabel: task.workLabel ?? '未标注',
      parentTaskId: task.parentRecordId,
      createdAt: task.createdAt,
      sessions: task.title === '主任务' ? [{ label: '执行者', sessionId: 'c-1' }] : [],
      latestReportTitle: task.title === '主任务' ? '最近报告' : undefined,
    }))
    const handoff = renderTaskListCheckpoint({ tasks: lines, notes: [], rootSessionId: 'root-1' })
    const after = estimateCjk4(handoff)

    // 明显变短：被遮段是交接单的 3 倍以上 → 缩减 > 50%，通过。
    const long = makeSession([
      { type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' },
      { type: 'assistant/message', text: '这是较早的对话内容，'.repeat(Math.ceil((after * 3) / 10)) }, { type: 'turn/end' },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'tool/call' },
    ])
    const okTool = buildCompactTool({ records, uuid: () => 'u', balancedBefore: alwaysBalanced })
    const ok = (await okTool.execute({ rootSessionId: 'root-1' }, EXEC(long))) as Record<string, unknown>
    expect(ok).toMatchObject({ compacted: true, estimate: 'cjk-4' })

    // 只差一点：被遮段只比交接单长约 20% → 缩减约 17% < 50%，拒绝且不写任何事件。
    const near = makeSession([
      { type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' },
      { type: 'assistant/message', text: '字'.repeat(Math.ceil(after * 1.2)) }, { type: 'turn/end' },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'tool/call' },
    ])
    const nearTool = buildCompactTool({ records, uuid: () => 'u', balancedBefore: alwaysBalanced })
    const rejected = (await nearTool.execute({ rootSessionId: 'root-1' }, EXEC(near))) as Record<string, unknown>
    expect(rejected.compacted).toBe(false)
    expect(rejected.estimatedReduction as number).toBeLessThan(0.5)
    expect(near.appended).toHaveLength(0)

    // 分母按 deriveEventMessage 的渲染文本估：事件 data 里塞进巨量元数据也不该把分母撑大。
    const withDerived = makeSession([
      { type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' },
      { type: 'assistant/message', text: '短' }, { type: 'turn/end' },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'tool/call' },
    ])
    ;(withDerived as unknown as { deriveEventMessage: (event: SessionEventLike) => unknown }).deriveEventMessage = (event) => {
      if (event.type === 'assistant/message') return { content: [{ type: 'text', text: '短' }] }
      return event.data
    }
    // 给被遮的 assistant 事件塞入巨大事件元数据（旧 JSON 估算会算进去，渲染文本估算不算）。
    const ev = withDerived.events.find((item) => item.type === 'assistant/message')!
    ;(ev.data as Record<string, unknown>).stream = [{ delta: '元'.repeat(5000) }]
    const derivedTool = buildCompactTool({ records, uuid: () => 'u', balancedBefore: alwaysBalanced })
    const derived = (await derivedTool.execute({ rootSessionId: 'root-1' }, EXEC(withDerived))) as Record<string, unknown>
    expect(derived.compacted).toBe(false)
  })

  it('自交接登记 compactionId 回调（在 append start 之前）', async () => {
    const { records } = await makeDeps()
    const s = makeSession([
      { type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' },
      { type: 'assistant/message', text: BIG }, { type: 'turn/end' },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'tool/call' },
    ])
    const calls: Array<{ sessionId: string | undefined; id: string; appended: number }> = []
    const tool = buildCompactTool({
      records,
      uuid: () => 'u-self',
      balancedBefore: alwaysBalanced,
      onSelfCompaction: (sessionId, id) => { calls.push({ sessionId, id, appended: s.appended.length }) },
    })
    await tool.execute({ rootSessionId: 'root-1' }, EXEC(s))
    expect(calls).toEqual([{ sessionId: undefined, id: 'u-self', appended: 0 }])
  })

  it('参数校验：坏参数 → INVALID_INPUT，不写事件', async () => {
    const { records } = await makeDeps()
    const tool = buildCompactTool({ records, uuid: () => 'u', balancedBefore: alwaysBalanced })
    const s = makeSession([{ type: 'user/message' }, { type: 'turn/start' }, { type: 'user/message' }])
    await expect(tool.execute({ notes: [] }, EXEC(s))).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(tool.execute({ rootSessionId: 'r', notes: 'x' }, EXEC(s))).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(tool.execute({ rootSessionId: 'r', notes: [1] }, EXEC(s))).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(tool.execute({ rootSessionId: 'r', brief: 'x' }, EXEC(s))).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(tool.execute({ rootSessionId: 'r', brief: { spec: 1 } }, EXEC(s))).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(tool.execute({ rootSessionId: 'r' }, { agent: {} })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(s.appended).toHaveLength(0)
  })
})

describe('tool_noop_and_failures', () => {
  async function makeFailDeps() {
    const dir = await mkdtemp(join(tmpdir(), 'router-compact-fail-'))
    roots.push(dir)
    const records = createRecordStore(dir)
    await records.create('root-1', { kind: 'task', title: 'T', body: 'b' })
    return { records }
  }

  it('第一轮 / 刚交接完只有旧交接单 → compacted:false，不写事件', async () => {
    const { records } = await makeFailDeps()
    const tool = buildCompactTool({ records, uuid: () => 'u', balancedBefore: alwaysBalanced })
    const first = makeSession([{ type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' }, { type: 'tool/call' }])
    const r1 = (await tool.execute({ rootSessionId: 'root-1' }, EXEC(first))) as { compacted: boolean; reason: string }
    expect(r1.compacted).toBe(false)
    expect(r1.reason).toMatch(/没有可压的新内容/)
    expect(first.appended).toHaveLength(0)

    const onlyCp = makeSession([
      { type: 'system/message' }, { type: 'user/message' }, { type: 'user/message', checkpoint: true },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'tool/call' },
    ])
    const r2 = (await tool.execute({ rootSessionId: 'root-1' }, EXEC(onlyCp))) as { compacted: boolean }
    expect(r2.compacted).toBe(false)
    expect(onlyCp.appended).toHaveLength(0)
  })

  it('交接单追加失败 → 写带同一 compactionId 的 compaction/end(error)，抛 IO_ERROR', async () => {
    const { records } = await makeFailDeps()
    const tool = buildCompactTool({ records, uuid: () => 'u', balancedBefore: alwaysBalanced })
    const s = makeSession([
      { type: 'system/message' }, { type: 'turn/start' }, { type: 'user/message' },
      { type: 'assistant/message', text: BIG }, { type: 'turn/end' },
      { type: 'turn/start' }, { type: 'user/message' }, { type: 'tool/call' },
    ])
    const origAppend = s.append.bind(s)
    let count = 0
    s.append = ((type: string, data: unknown, opts: unknown) => {
      count += 1
      if (type === 'user/message') throw new Error('surface changed')
      return origAppend(type, data, opts as Parameters<typeof origAppend>[2])
    }) as typeof s.append
    await expect(tool.execute({ rootSessionId: 'root-1' }, EXEC(s))).rejects.toMatchObject({ code: 'IO_ERROR' })
    expect(s.appended.map((a) => a.type)).toEqual(['compaction/start', 'compaction/end'])
    expect(s.appended[0]!.data).toMatchObject({ turn: 2, compactionId: 'u' })
    expect(s.appended[1]!.data).toMatchObject({ turn: 2, compactionId: 'u', error: 'surface changed' })
    expect(count).toBe(3)
  })
})
