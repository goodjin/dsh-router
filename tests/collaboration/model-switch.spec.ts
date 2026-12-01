/**
 * 子会话候选切换：只在 turn/end 的可切换错误并且 idle 之后 select + 固定继续句。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

import {
  classifyTurnError,
  createModelSwitch,
  type ChildModelRun,
  type ModelSwitchAgent,
  type ModelSwitchController,
  type ModelSwitchLlm,
} from '../../src/collaboration/model-switch.ts'
import { breakerKey, tripBreaker, type BreakerTable } from '../../src/collaboration/circuit-breaker.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import type { RecordStore } from '../../src/collaboration/types.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true })))
})

const ROOT = 'root-switch'
const CHILD = 'child-1'
const PARENT = 'parent-1'

interface Harness {
  records: RecordStore
  runs: Map<string, ChildModelRun>
  breakers: BreakerTable
  switcher: ModelSwitchController
  signal: AbortSignal
  select: ReturnType<typeof vi.fn>
  selectModel: ReturnType<typeof vi.fn>
  sendMessage: ReturnType<typeof vi.fn>
  listModels: ReturnType<typeof vi.fn>
  resolveModelInfo: ReturnType<typeof vi.fn>
  taskId: string
  child: ModelSwitchAgent
  parent: ModelSwitchAgent
  setStatus(status: string): void
  setAgents(agents: { get(id: string): ModelSwitchAgent | undefined } | undefined): void
}

async function harness(options?: {
  sequence?: Array<{ provider: string; model: string }>
  listModels?: ModelSwitchLlm['listModels']
  providers?: Array<{ id: string }>
  agentsMissing?: boolean
  /**
   * 候选支持的推理强度档位（默认全部支持 medium）：返回档位数组；
   * 返回 undefined = 目录读不到（resolveModelInfo 抛错）→ 不传强度。
   */
  efforts?: (provider: string, model: string) => string[] | undefined
  /** 进入切换链路后等 agents 面 / 等空闲的上限（默认 30 秒；测试里调小以覆盖超时）。 */
  waitPolicy?: { timeoutMs?: number; pollMs?: number }
}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'router-model-switch-'))
  roots.push(dir)
  const records = createRecordStore(dir)
  const task = await records.create(ROOT, { kind: 'task', title: '任务', body: '目标', workLabel: '待处理' })
  const sequence = options?.sequence ?? [
    { provider: 'deepseek', model: 'deepseek-chat' },
    { provider: 'openai', model: 'gpt-4.1' },
  ]
  const runs = new Map<string, ChildModelRun>()
  const select = vi.fn(async () => undefined)
  const selectModel = vi.fn()
  const sendMessage = vi.fn(async () => 'msg-1')
  const listModels = vi.fn(options?.listModels ?? (async () => [{ id: 'other' }]))
  const child: ModelSwitchAgent & { selectModel: typeof selectModel } = {
    id: CHILD,
    status: 'idle',
    model: { select },
    selectModel,
  }
  const parent: ModelSwitchAgent = { id: PARENT, status: 'idle' }
  let agents: { get(id: string): ModelSwitchAgent | undefined } | undefined = options?.agentsMissing
    ? undefined
    : { get: (id) => (id === CHILD ? child : id === PARENT ? parent : undefined) }
  const controller = new AbortController()
  const efforts = options?.efforts ?? ((): string[] => ['medium'])
  const resolveModelInfo = vi.fn(async (provider: string, model: string) => {
    const ids = efforts(provider, model)
    if (ids === undefined) throw new Error('catalog down')
    return {
      provider,
      id: model,
      name: model,
      reasoning: { efforts: ids.map((id) => ({ id, name: id })) },
    }
  })
  const llm: ModelSwitchLlm = {
    listProviders: async () => options?.providers ?? [{ id: 'deepseek' }, { id: 'openai' }],
    listModels,
    resolveModelInfo,
  }
  const breakers: BreakerTable = new Map()
  const switcher = createModelSwitch({
    runs,
    records,
    activeTasks: { refresh: async () => undefined },
    signal: controller.signal,
    getAgents: () => agents,
    getSubagents: () => ({ sendMessage }),
    getLlm: () => llm,
    breakers,
    waitPolicy: options?.waitPolicy,
  })
  runs.set(CHILD, {
    sequence,
    index: 0,
    phase: 'armed',
    rootSessionId: ROOT,
    taskId: task.record.taskId,
    roleName: '执行者',
    parentSessionId: PARENT,
    failures: [],
  })
  return {
    records,
    runs,
    breakers,
    switcher,
    signal: controller.signal,
    select,
    selectModel,
    sendMessage,
    listModels,
    resolveModelInfo,
    taskId: task.record.taskId,
    child,
    parent,
    setStatus(status: string) { child.status = status },
    setAgents(next) { agents = next },
  }
}

/**
 * 真实形状的 session/event 载荷：{ type, seq, time, data }——轮次号与结束原因都在 data 里
 * （官方契约 SessionEvent = {type, seq, time, data: SessionEventMap[K]}）。
 * 夹具必须照真实形状写：扁平夹具会把「读错层」的实现也测成绿的。
 */
function sessionEvent(type: string, turn: number, data: Record<string, unknown>): unknown {
  return { type, seq: turn, time: 1_700_000_000_000 + turn, data }
}

function errorEvent(code: string, turn = 1, extra?: { status?: number; message?: string; providerRetryAfterMs?: number; retryAfterMs?: number; retryAfter?: number }): unknown {
  return sessionEvent('turn/end', turn, {
    turn,
    reason: {
      kind: 'error',
      error: {
        code,
        message: extra?.message ?? `${code} 失败`,
        status: extra?.status,
        providerRetryAfterMs: extra?.providerRetryAfterMs,
        retryAfterMs: extra?.retryAfterMs,
        retryAfter: extra?.retryAfter,
      },
    },
  })
}

function turnStartEvent(turn: number): unknown {
  return sessionEvent('turn/start', turn, { turn })
}

async function endTurn(h: Harness, code: string, turn = 1, extra?: { status?: number; message?: string; providerRetryAfterMs?: number; retryAfterMs?: number; retryAfter?: number }): Promise<void> {
  await h.switcher.onSessionEvent({ id: CHILD }, errorEvent(code, turn, extra))
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 轮询等待某个条件成立（等待链路的断言不能靠固定 sleep 猜时序）。 */
async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时')
    await delay(5)
  }
}

async function taskLabel(h: Harness): Promise<string | undefined> {
  const saved = await h.records.read(ROOT, h.taskId, h.taskId)
  return saved.record.workLabel
}

async function reports(h: Harness) {
  return h.records.list(ROOT, { taskId: h.taskId, kind: 'report' })
}

describe('classifyTurnError', () => {
  it('模型用不了就换：除 INVALID_REQUEST 外任何轮次错误都切换', () => {
    for (const code of ['NO_ADAPTER', 'QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'TIMEOUT', 'TRANSPORT', 'SERVER']) {
      expect(classifyTurnError({ code })).toBe('switch')
    }
    expect(classifyTurnError({ code: 'WEIRD', status: 429 })).toBe('switch')
    expect(classifyTurnError({ code: 'WEIRD', status: 503 })).toBe('switch')
    expect(classifyTurnError({ code: 'WEIRD', status: 400 })).toBe('switch')
    expect(classifyTurnError({ code: 'CONTENT_REJECTED' })).toBe('switch')
    expect(classifyTurnError({})).toBe('switch')
    // 鉴权失败也算模型用不了：换下一个，不让任务停住。
    for (const code of ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL']) {
      expect(classifyTurnError({ code, status: 401 })).toBe('switch')
      expect(classifyTurnError({ code, status: 403 })).toBe('switch')
    }
    // 任务级错误同样进入换候选的链路。
    for (const code of ['CONTEXT_WINDOW_EXCEEDED', 'EMPTY_RESPONSE', 'UNKNOWN', 'PI_AI_ERROR', 'STREAM_CLOSED', 'MALFORMED_RESPONSE', 'IMAGE_OFFLOAD_REQUIRED']) {
      expect(classifyTurnError({ code })).toBe('switch')
    }
    // HTTP_* 任意状态都换。
    for (const code of ['HTTP_400', 'HTTP_404', 'HTTP_429', 'HTTP_500', 'HTTP_503']) {
      expect(classifyTurnError({ code, status: 500 })).toBe('switch')
      expect(classifyTurnError({ code, status: 429 })).toBe('switch')
    }
    // 唯一不直接切换的是 INVALID_REQUEST：按目录判断（模型还在目录里就留在原模型）。
    expect(classifyTurnError({ code: 'INVALID_REQUEST' })).toBe('invalid-request')
    expect(classifyTurnError({ code: 'INVALID_REQUEST', status: 500 })).toBe('invalid-request')
    expect(classifyTurnError({ code: 'INVALID_REQUEST', status: 400 })).toBe('invalid-request')
  })
})

describe('model switch state machine', () => {
  it('agent/request-error 与 llm/retry 不切换', async () => {
    const h = await harness()
    await h.switcher.onSessionEvent({ id: CHILD }, { type: 'agent/request-error', code: 'RATE_LIMIT' })
    await h.switcher.onSessionEvent({ id: CHILD }, { type: 'llm/retry', code: 'RATE_LIMIT' })
    expect(h.select).not.toHaveBeenCalled()
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.runs.get(CHILD)?.index).toBe(0)
    expect(h.runs.get(CHILD)?.phase).toBe('armed')
  })

  it('turn/end RATE_LIMIT 在 idle 之后 select 下一个并送出固定中文句', async () => {
    const h = await harness()
    h.setStatus('running')
    await endTurn(h, 'RATE_LIMIT', 3, { status: 429, message: '限流' })
    expect(h.select).not.toHaveBeenCalled()
    expect(h.runs.get(CHILD)?.phase).toBe('switching')
    h.setStatus('idle')
    await h.switcher.onAgentStatus({ agent: { id: CHILD }, status: 'running' })
    expect(h.select).not.toHaveBeenCalled()
    await h.switcher.onAgentStatus({ agent: { id: CHILD }, status: 'idle' })
    expect(h.select).toHaveBeenCalledTimes(1)
    expect(h.select).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'medium' })
    expect(h.sendMessage).toHaveBeenCalledWith(
      h.parent,
      CHILD,
      [{ type: 'text', text: '已从 deepseek/deepseek-chat 换到 openai/gpt-4.1，继续原任务。' }],
      { signal: h.signal },
    )
    expect(h.runs.get(CHILD)?.index).toBe(1)
    expect(h.runs.get(CHILD)?.phase).toBe('armed')
    expect(await taskLabel(h)).toBe('待处理')
    const written = await reports(h)
    expect(written).toHaveLength(1)
    expect(written[0]!.workLabel).toBe('已报告')
    expect(written[0]!.body).toContain('已从 deepseek/deepseek-chat 换到 openai/gpt-4.1')
    expect(written[0]!.body).toContain('错误码：RATE_LIMIT')
    expect(written[0]!.body).toContain('状态：429')
    expect(written[0]!.body).toContain('限流')
    expect(written[0]!.body).toContain('本次序列')
    expect(written[0]!.body).toContain('已经放弃的前缀')
    expect(written[0]!.body).toContain('未退回主会话模型')
    expect(written[0]!.sessions).toEqual([{ sessionId: CHILD, label: '执行者' }])
  })

  it('候选支持 medium 时回退显式带 medium（不让宿主按新模型重置成适配器默认）', async () => {
    const h = await harness({
      sequence: [
        { provider: 'p', model: 'm1' },
        { provider: 'p', model: 'm2' },
        { provider: 'p', model: 'm3' },
      ],
    })
    await endTurn(h, 'RATE_LIMIT', 1, { status: 429, message: '限流' })
    expect(h.select).toHaveBeenLastCalledWith({ provider: 'p', model: 'm2', reasoningEffort: 'medium' })
    await endTurn(h, 'SERVER', 2, { status: 502, message: '第二次' })
    expect(h.select).toHaveBeenLastCalledWith({ provider: 'p', model: 'm3', reasoningEffort: 'medium' })
    // 连续回退每次都带强度：强度不随换模型丢失。
    for (const call of h.select.mock.calls) {
      expect((call[0] as { reasoningEffort?: string }).reasoningEffort).toBe('medium')
    }
    expect(h.runs.get(CHILD)?.index).toBe(2)
    expect(h.runs.get(CHILD)?.phase).toBe('armed')
  })

  it('回归：真实形状事件（{type, seq, time, data}）驱动完整换链——换模型 + 投递 + 写报告', async () => {
    // 这条用例在「读扁平载荷（record.turn / record.reason）」的实现上应当红：
    // 真实事件里轮次号与原因都在 data 层，扁平读法拿不到 → 不换模型、不投递、不写报告。
    const h = await harness()
    await endTurn(h, 'RATE_LIMIT', 3, { status: 429, message: '限流' })
    expect(h.select).toHaveBeenCalledTimes(1)
    expect(h.select).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'medium' })
    expect(h.sendMessage).toHaveBeenCalledWith(
      h.parent,
      CHILD,
      [{ type: 'text', text: '已从 deepseek/deepseek-chat 换到 openai/gpt-4.1，继续原任务。' }],
      { signal: h.signal },
    )
    expect(h.runs.get(CHILD)?.index).toBe(1)
    expect(h.runs.get(CHILD)?.phase).toBe('armed')
    const written = await reports(h)
    expect(written).toHaveLength(1)
    expect(written[0]!.body).toContain('已从 deepseek/deepseek-chat 换到 openai/gpt-4.1')
    expect(written[0]!.body).toContain('错误码：RATE_LIMIT')
    // 熔断也记上了（真实事件不再被静默丢弃）。
    expect(h.breakers.get(breakerKey('deepseek', 'deepseek-chat'))?.durationMs).toBe(5 * 60 * 60_000)
  })

  it('候选不支持 medium 时回退不带 reasoningEffort（不硬传一档它不认的强度）', async () => {
    const h = await harness({
      sequence: [
        { provider: 'p', model: 'm1' },
        { provider: 'p', model: 'm2' },
      ],
      // m1 支持 medium，m2 只有 low/high（不认 medium）。
      efforts: (_provider, model) => (model === 'm1' ? ['medium'] : ['low', 'high']),
    })
    await endTurn(h, 'RATE_LIMIT', 1, { status: 429, message: '限流' })
    expect(h.select).toHaveBeenCalledTimes(1)
    expect(h.select).toHaveBeenCalledWith({ provider: 'p', model: 'm2' })
    expect(Object.keys(h.select.mock.calls[0]![0] as object)).not.toContain('reasoningEffort')
  })

  it('目录读不到（模型元数据查不出）时回退不带 reasoningEffort', async () => {
    const h = await harness({
      sequence: [
        { provider: 'p', model: 'm1' },
        { provider: 'p', model: 'm2' },
      ],
      efforts: () => undefined,
    })
    await endTurn(h, 'RATE_LIMIT', 1, { status: 429, message: '限流' })
    expect(h.select).toHaveBeenCalledTimes(1)
    expect(h.select).toHaveBeenCalledWith({ provider: 'p', model: 'm2' })
  })

  it('llm 服务缺席时回退不带 reasoningEffort（判不了就不传）', async () => {
    const h = await harness({
      sequence: [
        { provider: 'p', model: 'm1' },
        { provider: 'p', model: 'm2' },
      ],
    })
    const bare = createModelSwitch({
      runs: h.runs,
      records: h.records,
      signal: h.signal,
      getAgents: () => ({ get: (id) => (id === CHILD ? h.child : id === PARENT ? h.parent : undefined) }),
      getSubagents: () => ({ sendMessage: h.sendMessage }),
      getLlm: () => undefined,
    })
    await bare.onSessionEvent({ id: CHILD }, errorEvent('RATE_LIMIT', 1, { status: 429 }))
    expect(h.select).toHaveBeenCalledTimes(1)
    expect(h.select).toHaveBeenCalledWith({ provider: 'p', model: 'm2' })
  })

  it('更新的 turn/start 放弃这次切换，下标不动', async () => {
    const h = await harness()
    h.setStatus('running')
    await endTurn(h, 'TIMEOUT', 1)
    await h.switcher.onSessionEvent({ id: CHILD }, turnStartEvent(2))
    h.setStatus('idle')
    await h.switcher.onAgentStatus({ agent: { id: CHILD }, status: 'idle' })
    expect(h.select).not.toHaveBeenCalled()
    expect(h.runs.get(CHILD)?.phase).toBe('armed')
    expect(h.runs.get(CHILD)?.index).toBe(0)
    expect(await taskLabel(h)).toBe('待处理')
  })

  it('aborted 与 completed 不 select、不改标签', async () => {
    const h = await harness()
    await h.switcher.onSessionEvent({ id: CHILD }, sessionEvent('turn/end', 1, { turn: 1, reason: { kind: 'aborted' } }))
    await h.switcher.onSessionEvent({ id: CHILD }, sessionEvent('turn/end', 2, { turn: 2, reason: { kind: 'completed' } }))
    expect(h.select).not.toHaveBeenCalled()
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(await taskLabel(h)).toBe('待处理')
    expect(await reports(h)).toEqual([])
  })

  it('鉴权失败（三个码）换下一个候选，不让任务停住', async () => {
    for (const code of ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL']) {
      const h = await harness()
      await endTurn(h, code, 1, { status: 401, message: '凭证无效' })
      expect(h.select).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'medium' })
      expect(h.sendMessage).toHaveBeenCalled()
      expect(await taskLabel(h)).toBe('待处理')
      const written = await reports(h)
      expect(written).toHaveLength(1)
      expect(written[0]!.body).toContain(`错误码：${code}`)
    }
  })

  it('HTTP_*、上下文超限、空回复、未知码都换下一个候选', async () => {
    for (const code of ['HTTP_404', 'HTTP_500', 'CONTEXT_WINDOW_EXCEEDED', 'EMPTY_RESPONSE', 'UNKNOWN']) {
      const h = await harness()
      await endTurn(h, code, 1, { message: '这一轮用不了这个模型' })
      expect(h.select).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'medium' })
      expect(h.sendMessage).toHaveBeenCalled()
      const written = await reports(h)
      expect(written).toHaveLength(1)
      expect(written[0]!.body).toContain(`错误码：${code}`)
    }
  })

  it('INVALID_REQUEST 且清单成功不含该 id（含空列表）才前进', async () => {
    const missing = await harness({ listModels: async () => [{ id: 'other-model' }] })
    await endTurn(missing, 'INVALID_REQUEST', 1, { status: 400, message: 'no such model' })
    expect(missing.listModels).toHaveBeenCalledWith('deepseek')
    expect(missing.select).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'medium' })

    const empty = await harness({ listModels: async () => [] })
    await endTurn(empty, 'INVALID_REQUEST')
    expect(empty.select).toHaveBeenCalledTimes(1)

    const present = await harness({ listModels: async () => [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] })
    await endTurn(present, 'INVALID_REQUEST', 1, { status: 500, message: 'bad params' })
    expect(present.select).not.toHaveBeenCalled()
    expect(present.sendMessage).not.toHaveBeenCalled()
    expect(present.runs.get(CHILD)?.phase).toBe('armed')
    expect(await taskLabel(present)).toBe('待处理')
    expect(await reports(present)).toEqual([])
  })

  it('INVALID_REQUEST 清单读不到时不 select、不标受阻、不写报告', async () => {
    const thrown = await harness({ listModels: async () => { throw new Error('catalog down') } })
    await endTurn(thrown, 'INVALID_REQUEST')
    expect(thrown.select).not.toHaveBeenCalled()
    expect(await taskLabel(thrown)).toBe('待处理')
    expect(await reports(thrown)).toEqual([])

    const unknownProvider = await harness({ providers: [{ id: 'openai' }] })
    await endTurn(unknownProvider, 'INVALID_REQUEST')
    expect(unknownProvider.listModels).not.toHaveBeenCalled()
    expect(unknownProvider.select).not.toHaveBeenCalled()
    expect(await taskLabel(unknownProvider)).toBe('待处理')

    const noLlm = await harness()
    const bare = createModelSwitch({
      runs: noLlm.runs,
      records: noLlm.records,
      signal: noLlm.signal,
      getAgents: () => ({ get: (id) => (id === CHILD ? noLlm.child : id === PARENT ? noLlm.parent : undefined) }),
      getSubagents: () => ({ sendMessage: noLlm.sendMessage }),
      getLlm: () => undefined,
    })
    await bare.onSessionEvent({ id: CHILD }, errorEvent('INVALID_REQUEST'))
    expect(noLlm.select).not.toHaveBeenCalled()
    expect(await taskLabel(noLlm)).toBe('待处理')
    expect(await reports(noLlm)).toEqual([])
  })

  it('清单读取期间到达的 idle 不提前切换；读完确认不在清单里才前进', async () => {
    let release: (rows: Array<{ id: string }>) => void = () => {}
    const h = await harness({
      listModels: () => new Promise((resolve) => { release = resolve }),
    })
    h.setStatus('running')
    const pending = h.switcher.onSessionEvent({ id: CHILD }, errorEvent('INVALID_REQUEST', 4))
    await Promise.resolve()
    expect(h.runs.get(CHILD)?.phase).toBe('checking')
    h.setStatus('idle')
    await h.switcher.onAgentStatus({ agent: { id: CHILD }, status: 'idle' })
    expect(h.select).not.toHaveBeenCalled()
    release([])
    await pending
    expect(h.select).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'medium' })
  })

  it('清单读取期间到达的 idle 在 id 仍在清单里时不切换', async () => {
    let release: (rows: Array<{ id: string }>) => void = () => {}
    const h = await harness({
      listModels: () => new Promise((resolve) => { release = resolve }),
    })
    const pending = h.switcher.onSessionEvent({ id: CHILD }, errorEvent('INVALID_REQUEST', 4))
    await Promise.resolve()
    await h.switcher.onAgentStatus({ agent: { id: CHILD }, status: 'idle' })
    release([{ id: 'deepseek-chat' }])
    await pending
    expect(h.select).not.toHaveBeenCalled()
    expect(h.runs.get(CHILD)?.phase).toBe('armed')
    expect(await taskLabel(h)).toBe('待处理')
  })

  it('清单读取期间更新的 turn/start 不再前进', async () => {
    let release: (rows: Array<{ id: string }>) => void = () => {}
    const h = await harness({
      listModels: () => new Promise((resolve) => { release = resolve }),
    })
    const pending = h.switcher.onSessionEvent({ id: CHILD }, errorEvent('INVALID_REQUEST', 4))
    await Promise.resolve()
    await h.switcher.onSessionEvent({ id: CHILD }, turnStartEvent(5))
    release([])
    await pending
    expect(h.select).not.toHaveBeenCalled()
    expect(h.runs.get(CHILD)?.phase).toBe('armed')
    expect(h.runs.get(CHILD)?.index).toBe(0)
  })

  it('NO_ADAPTER 不看清单也会前进', async () => {
    const h = await harness()
    await endTurn(h, 'NO_ADAPTER', 1, { message: '未注册' })
    expect(h.listModels).not.toHaveBeenCalled()
    expect(h.select).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'medium' })
    expect(h.sendMessage).toHaveBeenCalled()
  })

  it('下标只前进；最后一个也失败时任务受阻且不再投递', async () => {
    const h = await harness({
      sequence: [
        { provider: 'p', model: 'm1' },
        { provider: 'p', model: 'm2' },
        { provider: 'p', model: 'm3' },
      ],
    })
    await endTurn(h, 'QUOTA', 1, { message: '第一次' })
    expect(h.select).toHaveBeenCalledTimes(1)
    expect(h.select).toHaveBeenLastCalledWith({ provider: 'p', model: 'm2', reasoningEffort: 'medium' })
    await endTurn(h, 'SERVER', 2, { status: 502, message: '第二次' })
    expect(h.select).toHaveBeenCalledTimes(2)
    expect(h.select.mock.calls.map((call) => call[0])).toEqual([
      { provider: 'p', model: 'm2', reasoningEffort: 'medium' },
      { provider: 'p', model: 'm3', reasoningEffort: 'medium' },
    ])
    expect(h.runs.get(CHILD)?.index).toBe(2)
    await endTurn(h, 'TRANSPORT', 3, { message: '最后一次断了' })
    expect(h.select).toHaveBeenCalledTimes(2)
    expect(h.sendMessage).toHaveBeenCalledTimes(2)
    expect(h.runs.get(CHILD)?.index).toBe(2)
    expect(h.runs.get(CHILD)?.phase).toBe('stopped')
    expect(await taskLabel(h)).toBe('受阻')
    const written = await reports(h)
    const blocked = written.find((report) => report.body.includes('候选已用完'))
    expect(blocked).toBeTruthy()
    expect(blocked!.body).toContain('p/m1')
    expect(blocked!.body).toContain('p/m2')
    expect(blocked!.body).toContain('p/m3')
    // 逐候选的错误码与信息都留着：诊断不丢。
    expect(blocked!.body).toContain('p/m1：code=QUOTA message=第一次')
    expect(blocked!.body).toContain('p/m2：code=SERVER status=502 message=第二次')
    expect(blocked!.body).toContain('p/m3：code=TRANSPORT message=最后一次断了')
    expect(blocked!.body).toContain('最后一次断了')
    expect(blocked!.body).toContain('未退回主会话模型')
    expect(blocked!.body).toContain('未再投递继续')
    expect(blocked!.body).toContain('任务已标为受阻')
    await endTurn(h, 'RATE_LIMIT', 4)
    expect(h.select).toHaveBeenCalledTimes(2)
    expect(h.sendMessage).toHaveBeenCalledTimes(2)
  })

  it('只有一个候选时第一次可切换失败立即受阻，不等 idle', async () => {
    const h = await harness({ sequence: [{ provider: 'p', model: 'only' }] })
    h.setStatus('running')
    await endTurn(h, 'RATE_LIMIT', 1, { message: '仅有的候选失败' })
    expect(h.select).not.toHaveBeenCalled()
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(await taskLabel(h)).toBe('受阻')
    expect((await reports(h))[0]!.body).toContain('p/only')
  })

  it('select 全部抛错则受阻且不投递；成功但 sendMessage 失败不再试下一个', async () => {
    const exhausted = await harness({
      sequence: [
        { provider: 'p', model: 'm1' },
        { provider: 'p', model: 'm2' },
        { provider: 'p', model: 'm3' },
      ],
    })
    exhausted.select.mockRejectedValue(new Error('select 拒绝'))
    await endTurn(exhausted, 'RATE_LIMIT')
    expect(exhausted.select).toHaveBeenCalledTimes(2)
    expect(exhausted.sendMessage).not.toHaveBeenCalled()
    expect(exhausted.runs.get(CHILD)?.index).toBe(0)
    expect(await taskLabel(exhausted)).toBe('受阻')
    expect((await reports(exhausted)).some((report) => report.body.includes('select 已改模型：否'))).toBe(true)

    const delivery = await harness({
      sequence: [
        { provider: 'p', model: 'm1' },
        { provider: 'p', model: 'm2' },
        { provider: 'p', model: 'm3' },
      ],
    })
    delivery.sendMessage.mockRejectedValue(new Error('投递失败'))
    await endTurn(delivery, 'RATE_LIMIT', 1, { message: '通道失败' })
    expect(delivery.select).toHaveBeenCalledTimes(1)
    expect(delivery.select).toHaveBeenCalledWith({ provider: 'p', model: 'm2', reasoningEffort: 'medium' })
    expect(delivery.runs.get(CHILD)?.index).toBe(1)
    expect(delivery.runs.get(CHILD)?.phase).toBe('stopped')
    expect(await taskLabel(delivery)).toBe('受阻')
    const body = (await reports(delivery))[0]!.body
    expect(body).toContain('select 已改模型：是')
    expect(body).toContain('投递是否发生：否')
    expect(body).toContain('投递失败')
    expect(body).toContain('未退回主会话模型')
    await endTurn(delivery, 'SERVER', 2)
    expect(delivery.select).toHaveBeenCalledTimes(1)
  })

  it('没有 agent.model.select 时不调用 selectModel', async () => {
    const h = await harness()
    h.child.model = {}
    await endTurn(h, 'QUOTA')
    expect(h.selectModel).not.toHaveBeenCalled()
    expect(h.select).not.toHaveBeenCalled()
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(await taskLabel(h)).toBe('受阻')
    expect((await reports(h))[0]!.body).toContain('宿主没有 agent.model.select')
  })

  it('没有在线子会话或父会话时不投递；父会话缺失时下标停在已选候选', async () => {
    const missingChild = await harness()
    missingChild.setAgents({ get: () => undefined })
    await endTurn(missingChild, 'SERVER')
    expect(missingChild.sendMessage).not.toHaveBeenCalled()
    expect(await taskLabel(missingChild)).toBe('受阻')
    expect((await reports(missingChild))[0]!.body).toContain('没有在线子会话')

    const missingParent = await harness()
    missingParent.setAgents({
      get: (id) => (id === CHILD ? missingParent.child : undefined),
    })
    await endTurn(missingParent, 'SERVER')
    expect(missingParent.select).toHaveBeenCalledTimes(1)
    expect(missingParent.sendMessage).not.toHaveBeenCalled()
    expect(missingParent.runs.get(CHILD)?.index).toBe(1)
    expect(await taskLabel(missingParent)).toBe('受阻')
    expect((await reports(missingParent))[0]!.body).toContain('已改模型，未能取得在线父会话，未投递')
  })

  it('agents 服务还没到时不标受阻；服务出现后继续', async () => {
    const h = await harness({ agentsMissing: true })
    await endTurn(h, 'RATE_LIMIT')
    expect(await taskLabel(h)).toBe('待处理')
    expect(h.runs.get(CHILD)?.phase).toBe('switching')
    h.setAgents({ get: (id) => (id === CHILD ? h.child : id === PARENT ? h.parent : undefined) })
    await h.switcher.onAgentsAvailable()
    expect(h.select).toHaveBeenCalledTimes(1)
    expect(h.sendMessage).toHaveBeenCalled()
    expect(h.runs.get(CHILD)?.phase).toBe('armed')
  })

  it('取不到 agents 服务面时不再静默：有限等待超时后写「模型切换受阻」并标任务受阻', async () => {
    // 缺陷回归：以前 agents 面为 undefined 就静默 return——不换模型、不写报告、不标受阻，
    // 任务表面停在「进行中」，实际已经放弃切换。
    const h = await harness({ agentsMissing: true, waitPolicy: { timeoutMs: 20, pollMs: 5 } })
    await endTurn(h, 'RATE_LIMIT', 1, { status: 429, message: '限流' })
    await waitUntil(async () => (await reports(h)).length === 1)
    expect(h.select).not.toHaveBeenCalled()
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(await taskLabel(h)).toBe('受阻')
    const blocked = await reports(h)
    expect(blocked).toHaveLength(1)
    expect(blocked[0]!.title).toBe('模型切换受阻')
    expect(blocked[0]!.body).toContain('取不到宿主 agents 服务面')
    expect(blocked[0]!.body).toContain('未换模型、未投递继续')
    expect(blocked[0]!.body).toContain('select 已改模型：否')
    expect(blocked[0]!.body).toContain('任务已标为受阻')
    expect(blocked[0]!.sessions).toEqual([{ sessionId: CHILD, label: '执行者' }])
  })

  it('子会话始终不空闲时不静默：超时后写受阻报告，原因写明等待空闲超时', async () => {
    const h = await harness({ waitPolicy: { timeoutMs: 20, pollMs: 5 } })
    h.setStatus('running')
    await endTurn(h, 'SERVER', 1, { status: 502, message: '网关错误' })
    await waitUntil(async () => (await reports(h)).length === 1)
    expect(h.select).not.toHaveBeenCalled()
    expect(await taskLabel(h)).toBe('受阻')
    const blocked = await reports(h)
    expect(blocked).toHaveLength(1)
    expect(blocked[0]!.body).toContain('子会话还没进入空闲状态')
    expect(blocked[0]!.body).toContain('running')
    // 上一轮的错误也要写进报告，别只剩「等超时」这一条线索。
    expect(blocked[0]!.body).toContain('上一轮失败：SERVER 网关错误')
  })

  it('等待后恢复空闲：轮询自己就能完成切换（不依赖 agent/status 事件）', async () => {
    const h = await harness({ waitPolicy: { timeoutMs: 2_000, pollMs: 5 } })
    h.setStatus('running')
    await endTurn(h, 'RATE_LIMIT', 1, { status: 429, message: '限流' })
    expect(h.select).not.toHaveBeenCalled()
    // 只把状态改回 idle，不发任何事件：靠等待轮询推进。
    h.setStatus('idle')
    await waitUntil(async () => (await reports(h)).length === 1)
    expect(h.select).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'medium' })
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
    expect(h.runs.get(CHILD)?.phase).toBe('armed')
    expect(h.runs.get(CHILD)?.index).toBe(1)
    expect(await taskLabel(h)).toBe('待处理')
    const written = await reports(h)
    expect(written).toHaveLength(1)
    expect(written[0]!.title).toBe('模型切换')
    expect(written[0]!.body).toContain('已从 deepseek/deepseek-chat 换到 openai/gpt-4.1')
  })

  it('等待后 agents 服务面出现：轮询自己就能完成切换', async () => {
    const h = await harness({ agentsMissing: true, waitPolicy: { timeoutMs: 2_000, pollMs: 5 } })
    await endTurn(h, 'RATE_LIMIT', 1, { status: 429, message: '限流' })
    expect(h.select).not.toHaveBeenCalled()
    h.setAgents({ get: (id) => (id === CHILD ? h.child : id === PARENT ? h.parent : undefined) })
    await waitUntil(async () => (await reports(h)).length === 1)
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
    expect(h.runs.get(CHILD)?.phase).toBe('armed')
    expect((await reports(h))[0]!.title).toBe('模型切换')
  })

  it('等待期间的 idle 事件不会排出第二条切换（同一轮只切一次）', async () => {
    const h = await harness({ waitPolicy: { timeoutMs: 2_000, pollMs: 5 } })
    h.setStatus('running')
    await endTurn(h, 'RATE_LIMIT', 1, { status: 429, message: '限流' })
    h.setStatus('idle')
    await h.switcher.onAgentStatus({ agent: { id: CHILD }, status: 'idle' })
    await waitUntil(() => h.runs.get(CHILD)?.phase === 'armed')
    await delay(30)
    expect(h.select).toHaveBeenCalledTimes(1)
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('写报告或改标签失败只记 warn，不向调用方抛', async () => {
    const h = await harness({ sequence: [{ provider: 'p', model: 'only' }] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.records.update = async () => { throw new Error('disk') }
    h.records.create = async () => { throw new Error('disk') }
    await expect(endTurn(h, 'RATE_LIMIT')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('回退沿旋转后的序列走（随机起点已在派发时排好）', () => {
  it('序列是 [m3, m1, m2]：失败后依次换到 m1、m2，绕回起点之前的那几项', async () => {
    const h = await harness({
      sequence: [
        { provider: 'p', model: 'm3' },
        { provider: 'p', model: 'm1' },
        { provider: 'p', model: 'm2' },
      ],
    })
    await endTurn(h, 'QUOTA', 1, { message: '第一次' })
    expect(h.select).toHaveBeenLastCalledWith({ provider: 'p', model: 'm1', reasoningEffort: 'medium' })
    await endTurn(h, 'SERVER', 2, { status: 502, message: '第二次' })
    expect(h.select).toHaveBeenLastCalledWith({ provider: 'p', model: 'm2', reasoningEffort: 'medium' })
    expect(h.select.mock.calls.map((call) => call[0])).toEqual([
      { provider: 'p', model: 'm1', reasoningEffort: 'medium' },
      { provider: 'p', model: 'm2', reasoningEffort: 'medium' },
    ])
    // 走完整条序列（含绕回的两项）后停：每个候选只试一次。
    await endTurn(h, 'TRANSPORT', 3, { message: '最后一次断了' })
    expect(h.select).toHaveBeenCalledTimes(2)
    expect(h.runs.get(CHILD)?.phase).toBe('stopped')
    expect(await taskLabel(h)).toBe('受阻')
    const written = await reports(h)
    const blocked = written.find((report) => report.body.includes('候选已用完'))
    expect(blocked).toBeTruthy()
    expect(blocked!.body).toContain('p/m3')
    expect(blocked!.body).toContain('p/m1')
    expect(blocked!.body).toContain('p/m2')
  })

  it('切换报告里打印的是本次实际的序列顺序（人看得懂实际会用什么）', async () => {
    const h = await harness({
      sequence: [
        { provider: 'p', model: 'm3' },
        { provider: 'p', model: 'm1' },
        { provider: 'p', model: 'm2' },
      ],
    })
    await endTurn(h, 'QUOTA', 1, { message: '第一次' })
    const written = await reports(h)
    const switched = written.find((report) => report.body.includes('已从 p/m3 换到 p/m1'))
    expect(switched).toBeTruthy()
    expect(switched!.body).toContain('本次序列')
    expect(switched!.body).toContain('p/m3、p/m1、p/m2')
  })
})

describe('模型熔断：出错记熔断，回退链跳过熔断中的候选', () => {
  it('鉴权类出错 → 30 分钟熔断', async () => {
    for (const code of ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL']) {
      const h = await harness()
      await endTurn(h, code, 1, { status: 401, message: '凭证无效' })
      const state = h.breakers.get(breakerKey('deepseek', 'deepseek-chat'))
      expect(state?.category).toBe('auth')
      expect(state?.durationMs).toBe(30 * 60_000)
      expect(state?.code).toBe(code)
    }
  })

  it('配额 / 限流 → 默认 5 小时；带明确 Retry-After 时以它为准', async () => {
    const h = await harness()
    await endTurn(h, 'RATE_LIMIT', 1, { status: 429 })
    const state = h.breakers.get(breakerKey('deepseek', 'deepseek-chat'))
    expect(state?.durationMs).toBe(5 * 60 * 60_000)
    expect(state?.durationSource).toBe('default')

    const withRetry = await harness()
    await endTurn(withRetry, 'RATE_LIMIT', 1, { status: 429, providerRetryAfterMs: 5 * 60 * 60_000 })
    const retryState = withRetry.breakers.get(breakerKey('deepseek', 'deepseek-chat'))
    expect(retryState?.durationMs).toBe(5 * 60 * 60_000)
    expect(retryState?.durationSource).toBe('provider')
  })

  it('消息里的真实重置窗口进入熔断状态与切换报告', async () => {
    const h = await harness()
    await endTurn(h, 'RATE_LIMIT', 1, { status: 429, message: 'Quota resets in 5h12m' })
    const state = h.breakers.get(breakerKey('deepseek', 'deepseek-chat'))
    expect(state?.durationMs).toBe(5 * 60 * 60_000 + 12 * 60_000)
    expect(state?.durationSource).toBe('message')
    const written = await reports(h)
    expect(written).toHaveLength(1)
    expect(written[0]!.body).toContain('来源=消息解析')
    expect(written[0]!.body).toContain('5 小时 12 分钟')
  })

  it('传输 / 超时 / 5xx → 60 秒', async () => {
    for (const code of ['TRANSPORT', 'TIMEOUT', 'SERVER']) {
      const h = await harness()
      await endTurn(h, code, 1, { status: 503 })
      expect(h.breakers.get(breakerKey('deepseek', 'deepseek-chat'))?.durationMs).toBe(60_000)
    }
  })

  it('其余错误 → 2 分钟', async () => {
    for (const code of ['UNKNOWN', 'EMPTY_RESPONSE', 'CONTEXT_WINDOW_EXCEEDED', 'HTTP_404']) {
      const h = await harness()
      await endTurn(h, code, 1)
      expect(h.breakers.get(breakerKey('deepseek', 'deepseek-chat'))?.durationMs).toBe(2 * 60_000)
    }
  })

  it('INVALID_REQUEST 且模型仍在目录里 → 不熔断（模型是好的）', async () => {
    const h = await harness({ listModels: async () => [{ id: 'deepseek-chat' }] })
    await endTurn(h, 'INVALID_REQUEST', 1, { status: 400, message: '参数错' })
    expect(h.breakers.size).toBe(0)
    expect(h.select).not.toHaveBeenCalled()
  })

  it('INVALID_REQUEST 且模型不在目录里 → 熔断（2 分钟）并换下一个', async () => {
    const h = await harness({ listModels: async () => [{ id: 'other-model' }] })
    await endTurn(h, 'INVALID_REQUEST', 1, { status: 400 })
    expect(h.breakers.get(breakerKey('deepseek', 'deepseek-chat'))?.durationMs).toBe(2 * 60_000)
    expect(h.select).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'medium' })
  })

  it('INVALID_REQUEST 且目录读不到 → 不切换，但记一次短熔断（2 分钟）', async () => {
    const h = await harness({ listModels: async () => { throw new Error('catalog down') } })
    await endTurn(h, 'INVALID_REQUEST', 1, { status: 400 })
    expect(h.select).not.toHaveBeenCalled()
    expect(h.breakers.get(breakerKey('deepseek', 'deepseek-chat'))?.durationMs).toBe(2 * 60_000)
    expect(await taskLabel(h)).toBe('待处理')
  })

  it('切换报告写明熔断：哪个模型、哪类错、熔断到什么时候', async () => {
    const h = await harness()
    await endTurn(h, 'AUTH', 1, { status: 401, message: '凭证无效' })
    const written = await reports(h)
    expect(written).toHaveLength(1)
    expect(written[0]!.body).toContain('熔断：deepseek/deepseek-chat')
    expect(written[0]!.body).toContain('code=AUTH')
    expect(written[0]!.body).toContain('类别=auth')
    expect(written[0]!.body).toContain('来源=类别默认')
    expect(written[0]!.body).toContain('30 分钟')
  })

  it('回退链跳过熔断中的候选，被跳过的候选写进报告', async () => {
    const h = await harness({
      sequence: [
        { provider: 'p', model: 'm1' },
        { provider: 'p', model: 'm2' },
        { provider: 'p', model: 'm3' },
      ],
    })
    // m2 正在熔断：回退时直接跳过它。
    tripBreaker(h.breakers, 'p', 'm2', { code: 'AUTH' })
    await endTurn(h, 'QUOTA', 1, { message: '第一次' })
    expect(h.select).toHaveBeenCalledTimes(1)
    expect(h.select).toHaveBeenLastCalledWith({ provider: 'p', model: 'm3', reasoningEffort: 'medium' })
    const written = await reports(h)
    const switched = written.find((report) => report.body.includes('已从 p/m1 换到 p/m3'))
    expect(switched).toBeTruthy()
    // 被熔断跳过的候选要写进报告，别让人以为没试过。
    expect(switched!.body).toContain('被熔断跳过的候选')
    expect(switched!.body).toContain('p/m2：熔断中已跳过')
    expect(switched!.body).toContain('来源=类别默认')
  })

  it('剩下的候选都在熔断中 → 受阻并写明跳过了谁', async () => {
    const h = await harness({
      sequence: [
        { provider: 'p', model: 'm1' },
        { provider: 'p', model: 'm2' },
      ],
    })
    tripBreaker(h.breakers, 'p', 'm2', { code: 'AUTH' })
    await endTurn(h, 'QUOTA', 1, { message: '第一次' })
    expect(h.select).not.toHaveBeenCalled()
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(await taskLabel(h)).toBe('受阻')
    const written = await reports(h)
    const blocked = written.find((report) => report.body.includes('熔断'))
    expect(blocked).toBeTruthy()
    expect(blocked!.body).toContain('p/m2')
    expect(blocked!.body).toContain('熔断中已跳过')
  })
})
