/**
 * 工具行在真实 @deepseek-ai/cordis 上的装配测试（机会式注入，2026-12-21）。
 *
 * 用真 Context + 真 ctx.provide / ctx.inject（不用替身 ctx），工具行按它自己声明的 inject 经
 * ctx.inject([...toolsInject], child => toolsApply(child)) 挂载——跑在带 inject 门控的子上下文里
 * （直接读未声明的服务会抛 cannot get property without inject，整行装载失败），验证：
 *  - (a) 三个机会式服务（userQuestions / sessionController / workspaceRegistry）都没提供时，
 *    工具行照常装载、十条工具全部注册；调用 router_open_session 报 NO_QUESTIONS，不弹窗不建会话。
 *  - (b) 三个服务晚提供后，工具取到 live 引用，走完弹窗 → 建会话 → 改名 → 投消息。
 *  - (c) 撤销提供方（ctx.provide 返回的 disposer）后引用被置空：调用回到明确错误码。
 *  - (d) 卸载工具行 fiber（apply 返回的清理函数交给 cordis 生命周期）→ 十个工具注销、注入 fiber
 *    随之卸载；之后再提供/撤销服务不再回调，工具仍报 NO_QUESTIONS。
 */

import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

import { apply as toolsApply, inject as toolsInject } from '../../src/tools.ts'
import { COLLABORATION_TOOL_NAMES, type ToolDefinition } from '../../src/collaboration/tools.ts'
import { apply as entryApply } from '../../src/entry.ts'

const ARGS = { title: '新任务', utterance: '帮我看看另一个项目', reason: '与当前任务无关' }
const EXEC = { agent: { id: 'root-1', session: { header: { cwd: '/repo' } } } }

function recordingTools() {
  const registered: ToolDefinition[] = []
  return {
    registered,
    register(definition: ToolDefinition): () => void {
      registered.push(definition)
      return () => {
        const index = registered.indexOf(definition)
        if (index >= 0) registered.splice(index, 1)
      }
    },
  }
}

/** 宿主同形的三个服务（只给工具用到的方法；prompt 第二参 signal 必填、进去先 throwIfAborted）。 */
function hostServices() {
  const ask = vi.fn(async (request: { questions: Array<{ id: string; options: Array<{ label: string }> }> }) => {
    const question = request.questions[0]!
    return { answers: [{ id: question.id, selected: [question.options[0]!.label] }] }
  })
  const create = vi.fn(async (request: { agentPreset?: string; workspaceId?: string; cwd?: string }) => {
    void request
    return { sessionId: 's-new' }
  })
  const rename = vi.fn(async (request: { sessionId: string; title: string }) => ({ title: request.title, seq: 1 }))
  const prompt = vi.fn(async (_request: unknown, signal: AbortSignal) => {
    signal.throwIfAborted()
    return { accepted: true as const }
  })
  const list = vi.fn(() => [{ id: 'w1', sessionIds: ['root-1'], path: '/repo' }])
  return {
    ask,
    create,
    rename,
    prompt,
    list,
    userQuestions: { ask },
    sessionController: { create, rename, prompt },
    workspaceRegistry: { list },
  }
}

/** 等 fire-and-forget 的注入/effect fiber 落定（与 workbench 真实挂载用例同款 flush）。 */
async function flush(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, 10) })
}

describe('tools 行真实 cordis 装配 — router_open_session 的机会式注入', () => {
  const roots: string[] = []

  afterAll(async () => {
    // 入口行种角色是后台异步链（entry.ts 里不 await）：清理时可能还在写文件，rm 撞上 ENOTEMPTY
    // 就按内置重试等它写完（同 host-entry.spec.ts 的清理写法）。
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })))
  })

  /**
   * 真 Context 上先挂根服务行 entry（真实提供 routerCollaboration，含 roleDuties.kind），再提供
   * tools/subagents，然后按工具行自己声明的 inject 经 ctx.inject 挂载（apply / inject 都取自
   * src/tools.ts 的真实导出）。工具行因此跑在带 inject 门控的子上下文里：若有人把机会式服务改回
   * 「直接读 ctx.userQuestions」，这里会抛 cannot get property without inject、整行装载失败、
   * 十个工具一个都注册不上——本文件三条用例都会变红。
   *
   * apply 外面包一层箭头函数：cordis 4.0.5 对「函数声明」形式的 apply 用 new 调用，只认实例上的
   * init 钩子（lib/index.js 的 isConstructor 分支），直接传 toolsApply 时它返回的清理函数不会
   * 被收进 fiber，用例 ③ 的「卸载后十个工具注销」就测不到；箭头函数没有 prototype，走普通调用。
   */
  async function mount() {
    const ctx = new Context()
    const tools = recordingTools()
    // 每次挂载各自的数据目录：共用一个目录时第二次起会出「角色名称已存在」的报错噪音。
    const dataDir = await mkdtemp(join(tmpdir(), 'router-tools-cordis-'))
    roots.push(dataDir)
    entryApply(ctx as never, { dataDir })
    ctx.provide('tools', tools)
    ctx.provide('subagents', {})
    await flush()
    const fiber = await ctx.inject([...toolsInject], (child) => toolsApply(child as never))
    await flush()
    const open = tools.registered.find((tool) => tool.name === 'router_open_session')
    expect(open).toBeDefined()
    return { ctx, tools, fiber, open: open! }
  }

  it('三个机会式服务都没提供 → 工具行照常装载、十条工具全注册，调用 router_open_session 报 NO_QUESTIONS', async () => {
    const { tools, open } = await mount()
    expect(tools.registered.map((tool) => tool.name)).toEqual([...COLLABORATION_TOOL_NAMES])
    expect(tools.registered).toHaveLength(10)
    await expect(open.execute(ARGS, EXEC)).rejects.toMatchObject({ code: 'NO_QUESTIONS' })
  })

  it('服务晚提供 → 取到 live 引用并走完弹窗/建会话/改名/投消息；撤销提供方后引用置空', async () => {
    const { ctx, open } = await mount()
    const services = hostServices()
    await expect(open.execute(ARGS, EXEC)).rejects.toMatchObject({ code: 'NO_QUESTIONS' })

    const offQuestions = ctx.provide('userQuestions', services.userQuestions)
    const offController = ctx.provide('sessionController', services.sessionController)
    const offRegistry = ctx.provide('workspaceRegistry', services.workspaceRegistry)
    await flush()

    const result = await open.execute(ARGS, EXEC)
    expect(result).toMatchObject({ opened: true, sessionId: 's-new', promptAccepted: true, jumped: false })
    expect(services.ask).toHaveBeenCalledTimes(1)
    // 当前会话是工作区 w1 的成员 → 只传 workspaceId（同位置），不传 cwd。
    expect(services.list).toHaveBeenCalled()
    expect(services.create).toHaveBeenCalledTimes(1)
    expect(services.create.mock.calls[0]![0]).toMatchObject({ agentPreset: 'dsh-router', workspaceId: 'w1' })
    expect(services.create.mock.calls[0]![0]).not.toHaveProperty('cwd')
    expect(services.rename).toHaveBeenCalledWith({ sessionId: 's-new', title: '新任务' })
    expect(services.prompt).toHaveBeenCalledTimes(1)
    expect(services.prompt.mock.calls[0]![1]).toBeInstanceOf(AbortSignal)

    // 撤销：引用被置空，调用回到明确错误码（不崩、不用旧引用）。
    offController()
    await flush()
    await expect(open.execute(ARGS, EXEC)).rejects.toMatchObject({ code: 'NO_CONTROLLER' })
    offQuestions()
    offRegistry()
    await flush()
    await expect(open.execute(ARGS, EXEC)).rejects.toMatchObject({ code: 'NO_QUESTIONS' })
    expect(services.ask).toHaveBeenCalledTimes(1)
    expect(services.create).toHaveBeenCalledTimes(1)
  })

  it('工具行清理 → 十个工具注销；卸载之后再提供/撤销服务不报错、不重新注册，残留工具对象调用不弹窗不建会话', async () => {
    const { ctx, tools, fiber, open } = await mount()
    expect(tools.registered).toHaveLength(10)
    await fiber.dispose()
    await flush()
    expect(tools.registered).toHaveLength(0)

    // 工具行已卸载（注入 fiber 随之卸载）：之后再提供 / 撤销三个机会式服务都不报错、不会重新注册任何工具。
    const services = hostServices()
    const offQuestions = ctx.provide('userQuestions', services.userQuestions)
    const offController = ctx.provide('sessionController', services.sessionController)
    const offRegistry = ctx.provide('workspaceRegistry', services.workspaceRegistry)
    await flush()
    offQuestions()
    offController()
    offRegistry()
    await flush()
    expect(tools.registered).toHaveLength(0)

    // 残留的工具对象落在已卸载的上下文里：cordis 直接拒绝（inactive context），不会弹窗、不会建会话。
    // 宿主里这十件工具随工具行卸载一并注销，模型拿不到这种残留对象；这里只确认它不会误弹窗。
    await expect(open.execute(ARGS, EXEC)).rejects.toThrow(/inactive context/)
    expect(services.ask).not.toHaveBeenCalled()
    expect(services.create).not.toHaveBeenCalled()
  })
})
