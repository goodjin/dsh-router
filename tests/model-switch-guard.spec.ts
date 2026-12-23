/**
 * 模型切换护栏行为契约（2026-12-23 收编时的接线看守）。
 *
 * 实现正文在 `@goodjin2/dsh-superpowers/model-switch-guard`（构建期内联，运行时零依赖），
 * superpowers 仓自身没有测试——本文件补上最小行为契约，防止内联/构建改坏降级语义：
 * 只接 `MODEL_SWITCH_COMPACTION_FAILED`、未中止；降级 = 告警 + 会话内可见通知 +
 * 按目标模型继续切换（provider/model/reasoningEffort 以新选择为准，其余控制项
 * 从上一个请求头带过来）。其余错误原样上抛，不吞。
 */

import { describe, expect, it } from 'vitest'

import { MODEL_SWITCH_COMPACTION_FAILED } from '@goodjin2/dsh-superpowers/model-switch-guard'
import { apply, inject, name } from '../src/model-switch-guard.ts'

/* ────────────────────────── 假宿主面 ────────────────────────── */

type Listener = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

/** 记录 ctx.on 注册的监听与选项，别的不做。 */
function fakeCtx() {
  let listener: Listener | undefined
  let options: Record<string, unknown> | undefined
  const ctx = {
    on: (event: string, l: Listener, o?: Record<string, unknown>) => {
      if (event !== 'agent/request') return
      listener = l
      options = o
    },
    logger: { warn: () => {} },
  }
  return { ctx, get listener(): Listener | undefined { return listener }, get options(): Record<string, unknown> | undefined { return options } }
}

/** 造 agent 面：模型目录选中目标模型；上一请求头留着旧路由与无关控制项。 */
function fakeAgent(appended: unknown[]) {
  return {
    model: { current: () => ({ provider: 'p-new', model: 'm-new' }) },
    session: {
      requestHeader: () => ({ config: { maxTokens: 99, provider: 'p-old', model: 'm-old', reasoningEffort: 'high' } }),
      append: (event: string, data: unknown) => { appended.push([event, data]) },
    },
  }
}

function switchError(): Error {
  const error = new Error('compaction failed: quota exhausted')
  ;(error as Error & { code?: string }).code = MODEL_SWITCH_COMPACTION_FAILED
  return error
}

/* ────────────────────────── 契约 ────────────────────────── */

describe('model-switch-guard 行契约', () => {
  it('行面：name 是字符串、inject 等压缩服务（必须住在压缩组内）', () => {
    expect(typeof name).toBe('string')
    expect(name.length).toBeGreaterThan(0)
    expect(inject).toEqual(['compaction'])
  })

  it('apply 注册 agent/request 前置监听（prepend 保证排在压缩钩子外侧）', () => {
    const fake = fakeCtx()
    apply(fake.ctx)
    expect(fake.listener).toBeDefined()
    expect(fake.options?.prepend).toBe(true)
  })

  it('切换时压缩失败：降级放行——返回目标模型配置，provider/model 不从旧头带，无关控制项保留，并留会话内通知', async () => {
    const fake = fakeCtx()
    apply(fake.ctx)
    const appended: unknown[] = []
    const payload = { agent: fakeAgent(appended) }
    const result = await fake.listener!(payload, async () => { throw switchError() })
    expect(result).toEqual({ maxTokens: 99, provider: 'p-new', model: 'm-new' })
    expect(appended).toHaveLength(1)
    const [event, data] = appended[0]! as [string, { source?: { kind?: string } }]
    expect(event).toBe('user/message')
    expect(data.source?.kind).toBe('model-selection')
  })

  it('其余错误原样上抛（非切换失败不吞）', async () => {
    const fake = fakeCtx()
    apply(fake.ctx)
    const appended: unknown[] = []
    const payload = { agent: fakeAgent(appended) }
    const boom = new Error('unrelated')
    await expect(fake.listener!(payload, async () => { throw boom })).rejects.toBe(boom)
    expect(appended).toHaveLength(0)
  })

  it('已中止的请求不降级（signal.aborted 直接上抛）', async () => {
    const fake = fakeCtx()
    apply(fake.ctx)
    const appended: unknown[] = []
    const payload = { agent: fakeAgent(appended), signal: { aborted: true } }
    await expect(fake.listener!(payload, async () => { throw switchError() })).rejects.toThrow()
    expect(appended).toHaveLength(0)
  })
})
