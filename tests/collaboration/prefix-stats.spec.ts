/**
 * 前缀一致性与缓存统计测试（方案 B 第二块）。
 *
 * 覆盖：稳定字节序与公共前缀、两次相同请求比值 1、只在尾部追加消息前缀覆盖、
 * 系统提示词变化归类 rules/safety、工具表变化 tools、time-context、compaction、unknown、
 * usage 累计（inputTokens 不再减 cacheRead）、compaction 发起/成功/失败/not smaller、
 * 自交接 <50% 拒绝、工具表只测一次、不落正文/工具 schema 原文、辅助 purpose 调用忽略。
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import {
  buildRequestBytes,
  CHANGE_POINTS,
  commonPrefixBytes,
  createPrefixStatsService,
  stableStringify,
} from '../../src/collaboration/prefix-stats.ts'
import { buildCompactTool } from '../../src/collaboration/compact.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import type { SessionFace } from '../../src/collaboration/compact.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

const sys = (text: string) => ({ role: 'system', content: [{ type: 'text', text }] })
const user = (text: string, source?: unknown) => ({ role: 'user', content: [{ type: 'text', text }], ...(source === undefined ? {} : { source }) })
const assistant = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] })
const TOOLS = [
  { name: 'router_record_list', description: 'list', parameters: { type: 'object', properties: { rootSessionId: { type: 'string' } } } },
  { name: 'router_dispatch', description: 'dispatch', parameters: { type: 'object', properties: {} } },
]

describe('稳定序列化与公共前缀', () => {
  it('stableStringify：对象键排序、数组保序、undefined 省略', () => {
    expect(stableStringify({ b: 1, a: 2 })).toBe(stableStringify({ a: 2, b: 1 }))
    expect(stableStringify([1, 2])).toBe('[1,2]')
    expect(stableStringify({ a: 1, b: undefined })).toBe('{"a":1}')
  })

  it('buildRequestBytes：工具在前、消息在后；追加消息时旧字节是新字节的精确前缀', () => {
    const a = buildRequestBytes({ messages: [sys('S'), user('u1')], tools: TOOLS })
    const b = buildRequestBytes({ messages: [sys('S'), user('u1'), assistant('a1')], tools: TOOLS })
    expect(commonPrefixBytes(a.bytes, b.bytes)).toBe(a.bytes.length)
    expect(b.bytes.length).toBeGreaterThan(a.bytes.length)
    // 哈希稳定：同一内容不同对象键顺序 → 同字节
    const c = buildRequestBytes({ messages: [sys('S'), user('u1')], tools: TOOLS })
    expect(c.bytes.equals(a.bytes)).toBe(true)
  })
})

describe('observeRequest — 前缀一致率与变化点', () => {
  it('第一次没有比值；两次相同请求比值 1；只在尾部追加消息也比值 1（tail）', () => {
    const service = createPrefixStatsService()
    service.observeRequest({ sessionId: 's1', messages: [sys('S'), user('u1')], tools: TOOLS })
    let snap = service.snapshot('s1')
    expect(snap.requests).toBe(1)
    expect(snap.prefix.compared).toBe(0)
    expect(snap.prefix.stablePrefixRatio).toBeNull()

    service.observeRequest({ sessionId: 's1', messages: [sys('S'), user('u1')], tools: TOOLS })
    snap = service.snapshot('s1')
    expect(snap.prefix.compared).toBe(1)
    expect(snap.prefix.exact).toBe(1)
    expect(snap.prefix.stablePrefixRatio).toBe(1)
    expect(snap.prefix.last).toBe(1)
    expect(snap.changes.tail).toBe(0) // 完全相同请求不算变化点

    service.observeRequest({ sessionId: 's1', messages: [sys('S'), user('u1'), assistant('a1')], tools: TOOLS })
    snap = service.snapshot('s1')
    expect(snap.prefix.compared).toBe(2)
    expect(snap.prefix.exact).toBe(2)
    expect(snap.changes.tail).toBe(1)
    expect(snap.prefix.normal.compared).toBe(2)
    expect(snap.prefix.normal.exact).toBe(2)
  })

  it('GenerateOptions.system 槽纳入请求字节哈希：只差 system 槽时 ratio < 1，不误报 1', () => {
    const service = createPrefixStatsService()
    service.observeRequest({ sessionId: 's1', messages: [user('u1')], tools: TOOLS, system: 'SYSTEM A' })
    service.observeRequest({ sessionId: 's1', messages: [user('u1')], tools: TOOLS, system: 'SYSTEM B' })
    const snap = service.snapshot('s1')
    expect(snap.prefix.compared).toBe(1)
    expect(snap.prefix.last).toBeLessThan(1)
    expect(snap.prefix.exact).toBe(0)
    expect(snap.changes.rules).toBe(1)
    // 之后只追加尾部消息（system 槽不变）仍恢复 ratio 1
    service.observeRequest({ sessionId: 's1', messages: [user('u1'), assistant('a1')], tools: TOOLS, system: 'SYSTEM B' })
    expect(service.snapshot('s1').prefix.last).toBe(1)
  })

  it('系统提示词变化：noteChange(rules/safety) 归类到对应变化点，且不计入正常一致率', () => {
    const service = createPrefixStatsService()
    service.observeRequest({ sessionId: 's1', messages: [sys('S1'), user('u1')], tools: TOOLS })
    service.noteChange('s1', 'rules')
    service.observeRequest({ sessionId: 's1', messages: [sys('S2'), user('u1')], tools: TOOLS })
    let snap = service.snapshot('s1')
    expect(snap.prefix.compared).toBe(1)
    expect(snap.prefix.exact).toBe(0)
    expect(snap.prefix.stablePrefixRatio).toBe(0)
    expect(snap.prefix.last).toBeLessThan(1)
    expect(snap.changes.rules).toBe(1)
    expect(snap.prefix.normal.compared).toBe(0) // rules 排除在正常之外

    service.noteChange('s1', 'safety')
    service.observeRequest({ sessionId: 's1', messages: [sys('S3'), user('u1')], tools: TOOLS })
    snap = service.snapshot('s1')
    expect(snap.changes.safety).toBe(1)
    expect(snap.prefix.normal.compared).toBe(0)
    expect(snap.prefix.compared).toBe(2)

    // 正常尾部追加恢复一致率 1
    service.observeRequest({ sessionId: 's1', messages: [sys('S3'), user('u1'), assistant('a1')], tools: TOOLS })
    snap = service.snapshot('s1')
    expect(snap.changes.tail).toBe(1)
    expect(snap.prefix.normal.compared).toBe(1)
    expect(snap.prefix.normal.exact).toBe(1)
    expect(snap.prefix.normal.stablePrefixRatio).toBe(1)
  })

  it('工具表变化 → tools；无 pending 的中间改写 → unknown；time-context 追加 → time-context', () => {
    const service = createPrefixStatsService()
    service.observeRequest({ sessionId: 's1', messages: [sys('S'), user('u1')], tools: TOOLS })
    // 工具表变化
    service.observeRequest({ sessionId: 's1', messages: [sys('S'), user('u1')], tools: [...TOOLS, { name: 'router_compact', description: 'c', parameters: {} }] })
    expect(service.snapshot('s1').changes.tools).toBe(1)
    // 回到原工具表，改写中间消息（无 compaction / pending）→ unknown
    service.observeRequest({ sessionId: 's1', messages: [sys('S'), user('u1'), assistant('a1')], tools: TOOLS })
    service.observeRequest({ sessionId: 's1', messages: [sys('S'), user('CHANGED'), assistant('a1')], tools: TOOLS })
    expect(service.snapshot('s1').changes.unknown).toBe(1)
    // time-context 追加（ratio 1）：真实 llm/stream 的 user 消息没有 source 字段，按文本特征识别
    service.observeRequest({ sessionId: 's1', messages: [sys('S'), user('CHANGED'), assistant('a1'), user('Time sampled while preparing turn 2, step 1: 2026-12-22T21:02:56+08:00[Asia/Shanghai]\nElapsed since the preceding step context: unavailable.')], tools: TOOLS })
    expect(service.snapshot('s1').changes['time-context']).toBe(1)
  })

  it('compaction：start 后下一次历史改写归到 compaction；end 记成功/失败/not smaller', () => {
    const service = createPrefixStatsService()
    const session = { id: 's1' }
    service.observeRequest({ sessionId: 's1', messages: [sys('S'), user('u1'), assistant('a1')], tools: TOOLS })
    service.observeSessionEvent(session, { type: 'compaction/start', data: { compactionId: 'c1', turn: null } })
    service.observeRequest({ sessionId: 's1', messages: [sys('S'), user('摘要')], tools: TOOLS })
    let snap = service.snapshot('s1')
    expect(snap.compaction.started).toBe(1)
    expect(snap.changes.compaction).toBe(1)
    expect(snap.prefix.normal.compared).toBe(0)
    service.observeSessionEvent(session, { type: 'compaction/end', data: { compactionId: 'c1', turn: null } })
    expect(service.snapshot('s1').compaction.succeeded).toBe(1)

    service.observeSessionEvent(session, { type: 'compaction/start', data: { compactionId: 'c2', turn: null } })
    service.observeSessionEvent(session, { type: 'compaction/end', data: { compactionId: 'c2', turn: null, error: 'summary is not smaller than the shadowed content (10 >= 10)' } })
    service.observeSessionEvent(session, { type: 'compaction/start', data: { compactionId: 'c3', turn: null } })
    service.observeSessionEvent(session, { type: 'compaction/end', data: { compactionId: 'c3', turn: null, error: 'network reset' } })
    snap = service.snapshot('s1')
    expect(snap.compaction).toMatchObject({ started: 3, succeeded: 1, failed: 2, notSmaller: 1 })
    expect(snap.compaction.failureRate).toBeCloseTo(2 / 3, 5)

    service.noteSelfHandoffRejected('s1')
    snap = service.snapshot('s1')
    expect(snap.compaction.selfHandoffRejected).toBe(1)
    expect(snap.compaction.failed).toBe(2) // 自交接拒绝不算失败
  })

  it('compaction 失败率只算宿主摘要器：router_compact 登记的 self id 单独计数，不算宿主失败', () => {
    const service = createPrefixStatsService()
    const session = { id: 's1' }
    service.noteSelfCompactionId('s1', 'self-1')
    service.observeSessionEvent(session, { type: 'compaction/start', data: { compactionId: 'self-1', turn: 1 } })
    service.observeSessionEvent(session, { type: 'compaction/end', data: { compactionId: 'self-1', turn: 1 } })
    service.noteSelfCompactionId('s1', 'self-2')
    service.observeSessionEvent(session, { type: 'compaction/start', data: { compactionId: 'self-2', turn: 2 } })
    service.observeSessionEvent(session, { type: 'compaction/end', data: { compactionId: 'self-2', turn: 2, error: '交接落地失败' } })
    // 宿主摘要器：1 次成功 + 1 次失败
    service.observeSessionEvent(session, { type: 'compaction/start', data: { compactionId: 'host-1', turn: 3 } })
    service.observeSessionEvent(session, { type: 'compaction/end', data: { compactionId: 'host-1', turn: 3 } })
    service.observeSessionEvent(session, { type: 'compaction/start', data: { compactionId: 'host-2', turn: 4 } })
    service.observeSessionEvent(session, { type: 'compaction/end', data: { compactionId: 'host-2', turn: 4, error: 'summary is not smaller than the shadowed content' } })
    const snap = service.snapshot('s1')
    expect(snap.compaction).toMatchObject({
      started: 2,
      succeeded: 1,
      failed: 1,
      notSmaller: 1,
      failureRate: 0.5,
      selfHandoffRejected: 0,
      self: { started: 2, succeeded: 1, failed: 1, notSmaller: 0, rejectedBelowThreshold: 0 },
    })
    service.noteSelfHandoffRejected('s1')
    expect(service.snapshot('s1').compaction).toMatchObject({
      failed: 1,
      selfHandoffRejected: 1,
      self: { rejectedBelowThreshold: 1 },
    })
  })

  it('usage：只记助手消息 usage 的三个字段，inputTokens 不再减 cacheRead；无 usage 不记样本', () => {
    const service = createPrefixStatsService()
    const session = { id: 's1' }
    service.observeSessionEvent(session, { type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 50 } } })
    service.observeSessionEvent(session, { type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 5 } } })
    service.observeSessionEvent(session, { type: 'assistant/message', data: {} }) // 没有 usage
    service.observeSessionEvent(session, { type: 'user/message', data: { usage: { inputTokens: 999 } } })
    const snap = service.snapshot('s1')
    expect(snap.usage).toEqual({
      inputTokens: 110,
      cacheReadTokens: 900,
      cacheWriteTokens: 50,
      totalTokens: 1060,
      samples: 2,
    })
  })

  it('工具表每个会话只在第一次见到 tools 时测量（字节 + sha256），不写 schema 原文', () => {
    const service = createPrefixStatsService()
    service.observeRequest({ sessionId: 's1', messages: [sys('S')], tools: TOOLS })
    const first = service.snapshot('s1').tools!
    expect(first.bytes).toBeGreaterThan(0)
    expect(first.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(first).not.toHaveProperty('estimatedTokens')
    // 第二次工具表变了：measure 字段不变（每个会话只记一次），但变化点归 tools
    service.observeRequest({ sessionId: 's1', messages: [sys('S')], tools: [{ name: 'only_one', description: 'x', parameters: {} }] })
    const snap = service.snapshot('s1')
    expect(snap.tools).toEqual(first)
    expect(snap.changes.tools).toBe(1)
    // 不同会话各自测量一次
    service.observeRequest({ sessionId: 's2', messages: [sys('S')], tools: [{ name: 'only_one', description: 'x', parameters: {} }] })
    expect(service.snapshot('s2').tools?.sha256).not.toBe(first.sha256)
  })

  it('辅助 purpose 请求与非法 sessionId 被忽略；未知会话返回全零快照', () => {
    const service = createPrefixStatsService()
    service.observeRequest({ sessionId: 's1', purpose: 'compaction', messages: [sys('summary')], tools: [] })
    service.observeRequest({ sessionId: 'a/b', messages: [sys('S')], tools: [] })
    service.observeRequest({ messages: [sys('S')], tools: [] })
    expect(service.snapshot('s1').requests).toBe(0)
    expect(service.snapshot('unknown')).toMatchObject({
      requests: 0,
      usage: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, samples: 0 },
      tools: null,
      lastChange: null,
    })
    expect(Object.keys(service.snapshot('s1').changes).sort()).toEqual([...CHANGE_POINTS].sort())
  })

  it('jsonl 只追加小对象，不含消息正文 / 工具 schema 原文 / 工具参数', async () => {
    const dir = await tempDir('router-prefix-stats-')
    const service = createPrefixStatsService({ dataDir: dir, now: () => 1234567890 })
    const secret = 'SECRET_MESSAGE_BODY_DO_NOT_PERSIST'
    const secretTool = 'SECRET_TOOL_SCHEMA_TEXT'
    service.observeRequest({
      sessionId: 's1',
      messages: [sys('S'), user(secret)],
      tools: [{ name: 't', description: secretTool, parameters: { secret: secretTool } }],
    })
    service.observeRequest({ sessionId: 's1', messages: [sys('S'), user(secret), assistant('ok')], tools: [{ name: 't', description: secretTool, parameters: { secret: secretTool } }] })
    service.observeSessionEvent({ id: 's1' }, { type: 'assistant/message', data: { usage: { inputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3 } } })
    service.observeSessionEvent({ id: 's1' }, { type: 'compaction/start', data: {} })
    service.observeSessionEvent({ id: 's1' }, { type: 'compaction/end', data: { error: 'summary is not smaller than the shadowed content' } })
    service.noteSelfHandoffRejected('s1')

    const { createHash } = await import('node:crypto')
    const file = join(dir, 'collaboration', 'prefix-stats', `${createHash('sha256').update('s1').digest('hex')}.jsonl`)
    const text = await readFile(file, 'utf8')
    expect(text).not.toContain(secret)
    expect(text).not.toContain(secretTool)
    const lines = text.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(lines.length).toBeGreaterThanOrEqual(6)
    for (const line of lines) {
      expect(typeof line.t).toBe('number')
      expect(typeof line.kind).toBe('string')
      expect(Object.keys(line).length).toBeLessThanOrEqual(7)
    }
    expect(lines.some((line) => line.kind === 'tools')).toBe(true)
    expect(lines.some((line) => line.kind === 'usage' && line.inputTokens === 1)).toBe(true)
    expect(lines.some((line) => line.kind === 'compaction' && line.notSmaller === true)).toBe(true)
    expect(lines.some((line) => line.kind === 'self-handoff-rejected')).toBe(true)
    // 只追加不改旧行：再观察一次请求，旧行仍在
    const before = text.split('\n')
    service.observeRequest({ sessionId: 's1', messages: [sys('S'), user(secret), assistant('ok'), user('next')], tools: [{ name: 't', description: secretTool, parameters: { secret: secretTool } }] })
    const after = (await readFile(file, 'utf8')).split('\n')
    expect(after.slice(0, before.length - 1)).toEqual(before.slice(0, before.length - 1))
  })

  it('自交接因 <50% 被拒回调：compact 工具带上会话 ID 调 noteSelfHandoffRejected', async () => {
    const dir = await tempDir('router-prefix-compact-')
    const records = createRecordStore(dir)
    await records.create('root-1', { kind: 'task', title: 'T', body: 'b' })
    const service = createPrefixStatsService()
    const tool = buildCompactTool({
      records,
      uuid: () => 'u',
      balancedBefore: () => true,
      onBelowThresholdRejected: (sessionId) => service.noteSelfHandoffRejected(sessionId),
    })
    const events = [
      { seq: 1, type: 'system/message', data: {} },
      { seq: 2, type: 'turn/start', data: {} },
      { seq: 3, type: 'user/message', data: { content: [{ type: 'text', text: 'm' }], source: { kind: 'user' } } },
      { seq: 4, type: 'assistant/message', data: { content: [{ type: 'text', text: 'a' }] } },
      { seq: 5, type: 'turn/end', data: {} },
      { seq: 6, type: 'turn/start', data: {} },
      { seq: 7, type: 'user/message', data: { content: [{ type: 'text', text: 'now' }], source: { kind: 'user' } } },
      { seq: 8, type: 'tool/call', data: {} },
    ]
    const appended: unknown[] = []
    const session: SessionFace = {
      id: 's-compact',
      events,
      surface: { nodes: [1, 3, 4, 7] },
      append(type, data, opts) { appended.push({ type, data, opts }); return { seq: events.length + appended.length } },
    }
    const result = await tool.execute({ rootSessionId: 'root-1' }, { agent: { session } }) as { compacted: boolean }
    expect(result.compacted).toBe(false)
    expect(appended).toHaveLength(0)
    expect(service.snapshot('s-compact').compaction.selfHandoffRejected).toBe(1)
    expect(service.snapshot('s-compact').compaction.failed).toBe(0)
  })
})
