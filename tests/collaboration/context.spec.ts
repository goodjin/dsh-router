/**
 * 协作规则快照正文与 systemPrompt section 装配测试（方案 B 第一块）。
 *
 * - 删除活跃任务注入：正文里不再有「活跃任务」段。
 * - 根会话快照：中性身份、协作目录/文件是事实源、十条工具与记录种类、当前会话 ID、
 *   rootSessionId = 本会话 ID、Router 手册全文、角色目录（名称+职责首行）、工具用法与规则更新。
 * - 子会话快照：同一身份、协作目录与工具名、本会话/根/父会话、角色名与职责全文、子会话工作协议；
 *   不含手册、角色目录、任务总览。
 * - context 行注册唯一一条 complete:true 的 router-rules section（不再注册 context）；
 *   缺 agent.id 或快照服务缺席时返回固定常量；不再每步读手册/角色/任务/绑定。
 */

import { describe, expect, it, vi } from 'vitest'

import {
  buildCollaborationContext,
  RULES_TOOL_USAGE_HEADING,
  UNAVAILABLE_RULES_NOTE,
  unavailableRulesText,
} from '../../src/collaboration/context.ts'
import { personaPrompt } from '../../src/collaboration/prompt.ts'
import { apply as contextApply, Config as contextConfig } from '../../src/context.ts'

const TOOL_NAMES = [
  'router_dispatch', 'router_record_create', 'router_record_read', 'router_record_list',
  'router_record_update', 'router_role_list', 'router_role_read', 'router_role_save',
  'router_open_session', 'router_compact',
]

describe('buildCollaborationContext — 会话级固定规则正文', () => {
  it('确定性 + 中性身份 + 协作目录（只拼一次）+ 全部协作工具名', () => {
    const a = buildCollaborationContext({ sessionId: 'sid-1', dataDir: '/data/plugin' })
    const b = buildCollaborationContext({ sessionId: 'sid-1', dataDir: '/data/plugin' })
    expect(a).toBe(b)
    expect(a).toContain(personaPrompt)
    expect(a).toContain('/data/plugin/collaboration')
    expect(a).toContain('文件是唯一事实源')
    for (const name of TOOL_NAMES) expect(a).toContain(name)
    expect(a).toContain('记录种类：task（任务说明）、assignment（分工记录）、report（工作报告）、summary（汇总报告）')
  })

  it('活跃任务段已彻底删除（任何会话种类都不渲染）', () => {
    for (const sessionKind of ['root', 'child', 'unknown'] as const) {
      const out = buildCollaborationContext({
        sessionId: 'sid', dataDir: '/data/plugin', sessionKind,
        roles: [{ name: '执行者', description: '按分工完成改动并自检。' }],
        duty: sessionKind === 'child' ? { roleName: '执行者', description: '按分工完成改动并自检。' } : undefined,
      })
      expect(out).not.toContain('## 活跃任务')
      expect(out).not.toContain('每步重渲染')
      expect(out).not.toContain('活跃任务视图')
    }
  })

  it('根会话快照：rootSessionId = 本会话 ID + Router 手册全文 + 角色目录 + 工具用法', () => {
    const out = buildCollaborationContext({
      sessionId: 'root-1', dataDir: '/data/plugin', sessionKind: 'root',
      routerPrompt: '手册正文：拷问式对齐。',
      routerPromptPath: '/data/plugin/collaboration/prompts/router.md',
      roles: [
        { name: '执行者', description: '按分工完成改动并自检。\n\n详细职责不进目录。' },
        { name: '测试工程师', description: '写用例并跑回归。' },
      ],
    })
    expect(out).toContain('rootSessionId = 本会话 ID（root-1）')
    expect(out).toContain('## Router 手册')
    expect(out).toContain('手册正文：拷问式对齐。')
    expect(out).toContain('/data/plugin/collaboration/prompts/router.md')
    expect(out).toContain('角色模板（专业类型）')
    expect(out).toContain('- 执行者：按分工完成改动并自检。')
    expect(out).toContain('- 测试工程师：写用例并跑回归。')
    expect(out).not.toContain('详细职责不进目录。')
    expect(out).toContain(RULES_TOOL_USAGE_HEADING)
    expect(out).toContain('router_record_list')
    expect(out).toContain('工作台刷新')
    expect(out).not.toContain('## 你的角色与职责')
  })

  it('根会话角色目录三种状态：空目录写「暂无角色模板」；目录失败写固定句；未提供写暂不可用', () => {
    const empty = buildCollaborationContext({ sessionId: 'root', dataDir: '/d', sessionKind: 'root', routerPrompt: 'H', roles: [] })
    expect(empty).toContain('暂无角色模板')
    const failed = buildCollaborationContext({ sessionId: 'root', dataDir: '/d', sessionKind: 'root', routerPrompt: 'H', roleCatalogFailed: true })
    expect(failed).toContain('角色目录读取失败，用 router_role_list 查询')
    const unknown = buildCollaborationContext({ sessionId: 'root', dataDir: '/d', sessionKind: 'root', routerPrompt: 'H' })
    expect(unknown).toContain('暂不可用')
  })

  it('子会话快照：身份/目录/工具 + 本会话/根/父会话 + 职责全文 + 工作协议；不含手册与角色目录', () => {
    const out = buildCollaborationContext({
      sessionId: 'child-1', dataDir: '/data/plugin', sessionKind: 'child',
      rootSessionId: 'root-1', parentSessionId: 'parent-1', taskId: 'task-9',
      duty: { roleName: '执行者', description: '接受任务后独立完成。\n\n## 职责\n- 自检。' },
      routerPrompt: '手册不该出现在子会话',
      routerPromptPath: '/data/plugin/collaboration/prompts/router.md',
      roles: [{ name: '测试工程师', description: '写用例并跑回归。' }],
    })
    expect(out).toContain(personaPrompt)
    expect(out).toContain('协作记录目录：/data/plugin/collaboration')
    expect(out).toContain('## 你的角色与职责')
    expect(out).toContain('你的角色：执行者。')
    expect(out).toContain('接受任务后独立完成。\n\n## 职责\n- 自检。')
    expect(out).toContain('当前会话 ID：child-1')
    expect(out).toContain('根会话（rootSessionId）：root-1（你的根；本会话 ID：child-1）')
    expect(out).toContain('## 子会话工作协议')
    expect(out).toContain('taskId：task-9')
    expect(out).toContain('报告链')
    expect(out).not.toContain('手册不该出现在子会话')
    expect(out).not.toContain('## Router 手册')
    expect(out).not.toContain('角色模板（专业类型）')
    expect(out).not.toContain('测试工程师')
    expect(out).not.toContain(RULES_TOOL_USAGE_HEADING)
  })

  it('子会话职责未解析：不渲染职责段，也不漏手册', () => {
    const out = buildCollaborationContext({
      sessionId: 'child-2', dataDir: '/data/plugin', sessionKind: 'child',
      routerPrompt: '手册不该出现在子会话',
    })
    expect(out).not.toContain('## 你的角色与职责')
    expect(out).not.toContain('手册不该出现在子会话')
  })

  it('child 没拿到 rootSessionId：宁缺勿错，不臆造根（保留向上级询问纪律）', () => {
    const out = buildCollaborationContext({ sessionId: 'child-3', dataDir: '/data/plugin', sessionKind: 'child' })
    expect(out).not.toContain('你是本任务树的根会话')
    expect(out).toContain('向上级会话询问')
  })

  it('unknown / 缺种类：不注入手册，保留向上级询问纪律', () => {
    for (const sessionKind of ['unknown', undefined] as const) {
      const out = buildCollaborationContext({ sessionId: 'sid', dataDir: '/data/plugin', sessionKind, routerPrompt: 'MANUAL' })
      expect(out).not.toContain('## Router 手册')
      expect(out).not.toContain('MANUAL')
      expect(out).toContain('向上级会话询问')
    }
  })

  it('拒绝坏入参（空/非字符串 sessionId 或 dataDir）', () => {
    expect(() => buildCollaborationContext({ sessionId: '', dataDir: '/data' })).toThrow()
    expect(() => buildCollaborationContext({ sessionId: 'sid', dataDir: '' })).toThrow()
    // @ts-expect-error invalid shape on purpose
    expect(() => buildCollaborationContext({ sessionId: 42, dataDir: '/data' })).toThrow()
  })

  it('unavailableRulesText 是固定常量（协作目录 + 固定句）', () => {
    const text = unavailableRulesText('/data/plugin')
    expect(text).toContain('/data/plugin/collaboration')
    expect(text).toContain(UNAVAILABLE_RULES_NOTE)
  })
})

describe('context row apply — 唯一 complete section router-rules', () => {
  interface CapturedSection {
    name: string
    order: number
    complete?: boolean
    interpolate?: boolean
    text(assembly?: unknown): string
  }

  function recordingHost(sessionRules?: { textFor(sessionId: string): string }) {
    const sections: CapturedSection[] = []
    const contexts: unknown[] = []
    const systemPrompt = {
      section(entry: CapturedSection): () => void {
        sections.push(entry)
        return () => {}
      },
      context(entry: unknown): () => void {
        contexts.push(entry)
        return () => {}
      },
    }
    return { systemPrompt, routerCollaboration: { dataDir: '/tmp/router-rules-test', sessionRules }, sections, contexts }
  }

  it('只注册一条 section：name=router-rules、complete:true、interpolate:false；不注册 context', () => {
    const host = recordingHost()
    contextApply(host as never, contextConfig({ order: 17 }))
    expect(host.sections).toHaveLength(1)
    expect(host.contexts).toHaveLength(0)
    expect(host.sections[0]).toMatchObject({ name: 'router-rules', order: 17, complete: true, interpolate: false })
  })

  it('默认 order=100；text 用 assembly.agent.id 调 sessionRules.textFor，结果逐字返回', () => {
    const textFor = vi.fn((sessionId: string) => `RULES:${sessionId}`)
    const host = recordingHost({ textFor })
    contextApply(host as never, contextConfig({}))
    expect(host.sections[0]!.order).toBe(100)
    expect(host.sections[0]!.text({ agent: { id: 'root-1' } })).toBe('RULES:root-1')
    expect(textFor).toHaveBeenCalledWith('root-1')
    // 连续组装逐字相同（只要快照服务返回同一文本）
    expect(host.sections[0]!.text({ agent: { id: 'root-1' } })).toBe('RULES:root-1')
  })

  it('缺 agent.id / 快照服务缺席 / textFor 抛错 → 固定常量，不抛', () => {
    const host = recordingHost()
    contextApply(host as never, contextConfig({}))
    const entry = host.sections[0]!
    expect(entry.text(undefined)).toBe(unavailableRulesText('/tmp/router-rules-test'))
    expect(entry.text({})).toBe(unavailableRulesText('/tmp/router-rules-test'))
    expect(entry.text({ agent: { id: 'root-1' } })).toBe(unavailableRulesText('/tmp/router-rules-test'))

    const throwing = recordingHost({ textFor: () => { throw new Error('boom') } })
    contextApply(throwing as never, contextConfig({}))
    expect(() => throwing.sections[0]!.text({ agent: { id: 'root-1' } })).not.toThrow()
    expect(throwing.sections[0]!.text({ agent: { id: 'root-1' } })).toBe(unavailableRulesText('/tmp/router-rules-test'))
  })
})

describe('context row apply — 预设作用域前缀统计监听', () => {
  it('注册 llm/stream 与 session/event；llm/stream 观察请求后照常 next；dispose 注销监听', () => {
    const listeners = new Map<string, Array<(...args: any[]) => unknown>>()
    const offs: string[] = []
    const observeRequest = vi.fn()
    const observeSessionEvent = vi.fn()
    const section = vi.fn((_entry: unknown) => () => {})
    const ctx = {
      systemPrompt: { section },
      routerCollaboration: {
        dataDir: '/tmp/router-stats-test',
        prefixStats: { observeRequest, observeSessionEvent },
      },
      on(event: string, listener: (...args: any[]) => unknown) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => { offs.push(event) }
      },
    }
    const dispose = contextApply(ctx as never, contextConfig({}))
    expect([...listeners.keys()].sort()).toEqual(['llm/stream', 'session/event'])
    const next = vi.fn(() => 'STREAM')
    const options = { sessionId: 's1', messages: [], tools: [] }
    expect(listeners.get('llm/stream')![0]!(options, next)).toBe('STREAM')
    expect(next).toHaveBeenCalledTimes(1)
    expect(observeRequest).toHaveBeenCalledWith(options)
    const session = { id: 's1' }
    const event = { type: 'assistant/message', data: {} }
    listeners.get('session/event')![0]!(session, event)
    expect(observeSessionEvent).toHaveBeenCalledWith(session, event)
    // 统计回调抛错不影响模型调用 / 事件分发
    observeRequest.mockImplementationOnce(() => { throw new Error('stats boom') })
    const next2 = vi.fn(() => 'STREAM2')
    expect(listeners.get('llm/stream')![0]!({ sessionId: 's1' }, next2)).toBe('STREAM2')
    expect(next2).toHaveBeenCalledTimes(1)
    dispose()
    expect(offs.sort()).toEqual(['llm/stream', 'session/event'])
  })

  it('没有 prefixStats 或宿主没有 on：不注册监听，规则段照常', () => {
    const section = vi.fn((_entry: unknown) => () => {})
    const dispose = contextApply({ systemPrompt: { section }, routerCollaboration: { dataDir: '/tmp/x' } } as never, contextConfig({}))
    expect(section).toHaveBeenCalledTimes(1)
    expect(() => dispose()).not.toThrow()
  })
})
