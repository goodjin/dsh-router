/**
 * 宿主入口接线测试（计划 Task 2B，Layer 3）。
 *
 * brief 命名断言：
 *  - ten_tool_registration：tools 行经 inject ['tools','routerCollaboration','subagents'] 注册恰好十条
 *    Layer2 工具定义，无 role 配置/角色闸，disposal 干净。
 *  - context_actual_session：context 行经官方 systemPrompt.context 注册，text 回调从当前
 *    Agent 公共上下文（assembly.agent.id）取实际会话 ID；缺失宿主服务时诊断不臆造。
 *  - clean_dispose：entry/tools/context apply 均返回注销器，调用即清理。
 *  - 宿主根服务行：裸包名、提供 routerCollaboration、不再 require 旧宿主服务、不注册旧路由。
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, describe, expect, it, vi } from 'vitest'

import { apply as entryApply, name as entryName, inject as entryInject, QUOTA_REFRESH_EFFECT_LABEL } from '../../src/entry.ts'
import { apply as toolsApply, name as toolsName, inject as toolsInject, Config as toolsConfig } from '../../src/tools.ts'
import { apply as contextApply, name as contextName, inject as contextInject, Config as contextConfig } from '../../src/context.ts'
import { COLLABORATION_TOOL_NAMES } from '../../src/collaboration/tools.ts'
import { PRESET_ROLE_TEMPLATES } from '../../src/collaboration/preset-roles.ts'
import { createCollaborationRuntime } from '../../src/collaboration/runtime.ts'
import { unavailableRulesText } from '../../src/collaboration/context.ts'
import type { ToolDefinition } from '../../src/collaboration/tools.ts'

/** 记录型假 tools 面：capture register 定义与其注销器。 */
function recordingTools() {
  const registered: ToolDefinition[] = []
  const disposers: Array<() => void> = []
  const tools = {
    register(definition: ToolDefinition): () => void {
      registered.push(definition)
      let disposed = false
      const dispose = () => { disposed = true }
      disposers.push(dispose)
      return dispose
    },
  }
  return { tools, registered, disposers }
}

/** 记录型假 systemPrompt 面：capture section 条目与其注销器。 */
function recordingSystemPrompt() {
  interface CapturedEntry { name: string; order: number; complete?: boolean; interpolate?: boolean; text: (assembly?: unknown) => string }
  const entries: CapturedEntry[] = []
  const disposers: Array<() => void> = []
  const systemPrompt = {
    section(entry: CapturedEntry): () => void {
      entries.push(entry)
      let disposed = false
      const dispose = () => { disposed = true }
      disposers.push(dispose)
      return dispose
    },
  }
  return { systemPrompt, entries, disposers }
}

describe('ten_tool_registration — tools row registers exactly the ten Layer2 tools', () => {
  it('name/inject/Config shapes; no role config', () => {
    expect(toolsName).toBe('router-tools')
    expect([...toolsInject]).toEqual(['tools', 'routerCollaboration', 'subagents'])
    expect(typeof toolsConfig).toBe('function')
    expect(() => toolsConfig({})).not.toThrow()
    expect(toolsConfig({})).toMatchObject({ maxDepth: 3, maxActiveDescendants: 10 })
    expect(toolsConfig({ maxDepth: 0, maxActiveDescendants: 1 })).toMatchObject({ maxDepth: 0, maxActiveDescendants: 1 })
    expect(() => toolsConfig({ maxDepth: -1 })).toThrow()
    expect(() => toolsConfig({ maxActiveDescendants: 0 })).toThrow()
  })

  it('registers exactly ten tools in fixed order via routerCollaboration stores', () => {
    const runtime = createCollaborationRuntime({ dataDir: '/tmp/router-tools-test' })
    const { tools, registered } = recordingTools()
    const dispose = toolsApply({ tools, routerCollaboration: runtime })
    expect(registered.map((r) => r.name)).toEqual([...COLLABORATION_TOOL_NAMES])
    expect(registered).toHaveLength(10)
    expect(typeof dispose).toBe('function')
  })

  it('dataDir 缺失：宿主日志告警一次（进程内只出一次）；配置正常时不告警', () => {
    const runtime = createCollaborationRuntime({ dataDir: '/tmp/router-tools-test' })
    const withoutDataDir = { ...runtime, dataDir: undefined } as unknown as typeof runtime
    const { tools } = recordingTools()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      toolsApply({ tools, routerCollaboration: withoutDataDir })
      toolsApply({ tools, routerCollaboration: withoutDataDir })
      expect(warn.mock.calls.filter(([message]) => String(message).includes('dataDir'))).toHaveLength(1)
      warn.mockClear()
      toolsApply({ tools, routerCollaboration: runtime })
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('clean disposal: disposer is a function; calling it does not throw', () => {
    const runtime = createCollaborationRuntime({ dataDir: '/tmp/router-tools-test' })
    const { tools } = recordingTools()
    const dispose = toolsApply({ tools, routerCollaboration: runtime })
    expect(typeof dispose).toBe('function')
    expect(() => dispose()).not.toThrow()
  })
})

describe('context_actual_session — context row reads the real current Agent session id', () => {
  it('name/inject/Config shapes; inject systemPrompt + routerCollaboration', () => {
    expect(contextName).toBe('router-context')
    expect([...contextInject]).toEqual(['systemPrompt', 'routerCollaboration'])
    expect(typeof contextConfig).toBe('function')
    expect(() => contextConfig({})).not.toThrow()
  })

  it('注册唯一 complete 段 router-rules，text 用 assembly.agent.id 取该会话固定规则文本', () => {
    const { systemPrompt, entries } = recordingSystemPrompt()
    const face = {
      dataDir: '/tmp/router-context-test',
      sessionRules: { textFor: (id: string) => `协作记录目录：/tmp/router-context-test/collaboration\n当前会话 ID：${id}` },
    }
    const dispose = contextApply({ systemPrompt, routerCollaboration: face as never }, {})
    expect(entries).toHaveLength(1)
    const entry = entries[0]!
    expect(entry).toMatchObject({ name: 'router-rules', complete: true, interpolate: false })
    const text = entry.text({ agent: { id: 'session-real-123' } })
    expect(text).toContain('session-real-123')
    expect(text).toContain('collaboration')
    expect(typeof dispose).toBe('function')
  })

  it('missing agent returns the fixed unavailable constant, not a fabricated session', () => {
    const { systemPrompt, entries } = recordingSystemPrompt()
    const face = { dataDir: '/tmp/router-context-test', sessionRules: { textFor: () => 'SHOULD_NOT_BE_USED' } }
    contextApply({ systemPrompt, routerCollaboration: face as never }, {})
    const entry = entries[0]!
    const text = entry.text({})
    expect(text).not.toContain('SHOULD_NOT_BE_USED')
    expect(text).toContain('规则快照不可用')
    expect(text).not.toMatch(/当前会话 ID：session-/)
  })
})

describe('host root service — bare package name, provides routerCollaboration, no old wiring', () => {
  it('name is the bare package name; inject is empty (root provides, does not require old hosts)', () => {
    expect(entryName).toBe('@goodjin2/dsh-router')
    expect([...entryInject]).toEqual([])
  })

  it('apply provides routerCollaboration with records/roles/dataDir and returns a disposer', () => {
    const provided: Array<[string, unknown]> = []
    const effects: string[] = []
    const ctx = {
      provide(name: string, value: unknown) { provided.push([name, value]); return () => {} },
      effect(factory: () => unknown, label?: string) { effects.push(label ?? ''); return () => {} },
    }
    const dispose = entryApply(ctx, { dataDir: '/tmp/router-entry-test' })
    const providedNames = provided.map(([n]) => n)
    expect(providedNames).toContain('routerCollaboration')
    const face = provided.find(([n]) => n === 'routerCollaboration')![1] as {
      records: { create: unknown }; roles: { save: unknown }; dataDir: string; modelQuotas: { refresh: unknown }
    }
    expect(face.dataDir).toBe('/tmp/router-entry-test')
    expect(typeof face.records.create).toBe('function')
    expect(typeof face.roles.save).toBe('function')
    expect(typeof face.modelQuotas.refresh).toBe('function')
    expect(typeof dispose).toBe('function')
    // 唯一的业务 effect：额度快照定时刷新（quota.ts 的 5 分钟保温）。
    // 旧业务 effect 依旧不注册（无 scheduler/adjudicator/adoption/旧快照补刷）。
    expect(effects).toEqual([QUOTA_REFRESH_EFFECT_LABEL])
  })

  it('apply with no config resolves default dataDir under DSH_HOME/router', () => {
    const prev = process.env.DSH_HOME
    process.env.DSH_HOME = '/tmp/dsh-home-entry'
    try {
      const provided: Array<[string, unknown]> = []
      const ctx = { provide(name: string, value: unknown) { provided.push([name, value]); return () => {} }, effect: () => () => {} }
      entryApply(ctx, undefined)
      const face = provided.find(([n]) => n === 'routerCollaboration')![1] as { dataDir: string }
      expect(face.dataDir).toBe('/tmp/dsh-home-entry/router')
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prev
    }
  })
})

/** 后台种入是 fire-and-forget：轮询到角色数达标（上限 1.5s），避免整套跑时的定时抖动。 */
async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 1500): Promise<void> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await predicate()) return
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
  throw new Error('waitUntil: 超时未满足')
}

const seededRoots: string[] = []
afterAll(async () => {
  await Promise.all(seededRoots.map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('entry 预置角色种入（seedPresetRoles 接线）', () => {
  it('apply 后台种入全部预置角色（v3 共 15 个，主管已退役）到 dataDir；重复 apply 不增不改', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-entry-seed-'))
    seededRoots.push(dir)
    const makeCtx = () => {
      const provided: Array<[string, unknown]> = []
      return {
        ctx: {
          provide(name: string, value: unknown) { provided.push([name, value]); return () => {} },
          effect: () => () => {},
        },
        face: () => provided.find(([n]) => n === 'routerCollaboration')![1] as {
          roles: { list(): Promise<Array<{ name: string }>> }
        },
      }
    }
    const expected = PRESET_ROLE_TEMPLATES.map((r) => r.name).sort()
    const first = makeCtx()
    entryApply(first.ctx, { dataDir: dir })
    await waitUntil(async () => (await first.face().roles.list()).length >= PRESET_ROLE_TEMPLATES.length)
    const names = (await first.face().roles.list()).map((r) => r.name)
    expect(names).toEqual(expected)
    const second = makeCtx()
    entryApply(second.ctx, { dataDir: dir })
    await new Promise((resolve) => { setTimeout(resolve, 50) })
    const again = (await second.face().roles.list()).map((r) => r.name)
    expect(again).toEqual(expected)
  })
})

describe('entry 启动就绪门槛（B-1 / D3）', () => {
  it('启动初始化未完成时不冻结空角色目录/默认手册；就绪后懒生成完整目录与盘上手册', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-entry-ready-'))
    seededRoots.push(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    await writeFile(join(dir, 'collaboration', 'prompts', 'router.md'), '## Router 手册\n用户改过的手册 CUSTOM_HANDBOOK', 'utf8')
    const provided: Array<[string, unknown]> = []
    const ctx = {
      provide(name: string, value: unknown) { provided.push([name, value]); return () => {} },
      effect: () => () => {},
    }
    entryApply(ctx, { dataDir: dir })
    const face = provided.find(([n]) => n === 'routerCollaboration')![1] as {
      sessionRules: { textFor(id: string): string; flush(): Promise<void> }
    }
    const sha = createHash('sha256').update('root-ready').digest('hex')
    const rulesFile = join(dir, 'collaboration', 'sessions', `${sha}.rules.json`)
    // 紧接 apply 的同步一拍：启动链（角色迁移/种入、手册种入/替换/读盘）尚未完成 → 固定常量、不落盘。
    expect(face.sessionRules.textFor('root-ready')).toBe(unavailableRulesText(dir))
    expect(() => { readFileSync(rulesFile) }).toThrow()
    // 等启动链完成：下一次组装生成完整快照（含种子角色 + 盘上用户手册），且落盘。
    await waitUntil(async () => {
      const text = face.sessionRules.textFor('root-ready')
      return text.includes('router_role_list') && text.includes('CUSTOM_HANDBOOK')
    }, 3000)
    await face.sessionRules.flush()
    const parsed = JSON.parse(await readFile(rulesFile, 'utf8')) as { text: string }
    expect(parsed.text).toContain('router_role_list')
    expect(parsed.text).toContain('CUSTOM_HANDBOOK')
    expect(parsed.text).not.toContain('- 执行者：')
  })
})

describe('routerCollaboration 重挂', () => {
  function rootHost() {
    const registry = new Map<string, {
      childModelRuns: Map<string, { index: number }>
      roles: { list(): Promise<Array<{ name: string }>> }
    }>()
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const subscribed: string[] = []
    const ctx = {
      provide(): () => void {
        throw new Error('应发布到 root')
      },
      root: {
        provide(name: string, value: unknown): () => void {
          if (registry.has(name)) throw new Error(`service "${name}" has been registered at <root>`)
          registry.set(name, value as {
            childModelRuns: Map<string, { index: number }>
            roles: { list(): Promise<Array<{ name: string }>> }
          })
          return () => { registry.delete(name) }
        },
      },
      on(name: string, listener: (...args: unknown[]) => void): () => void {
        subscribed.push(name)
        const set = listeners.get(name) ?? new Set<(...args: unknown[]) => void>()
        listeners.set(name, set)
        set.add(listener)
        return () => { set.delete(listener) }
      },
      inject(): { dispose(): void } {
        return { dispose() {} }
      },
    }
    return { ctx, registry, listeners, subscribed }
  }

  it('调用注销函数后第二次 apply 不抛，且根上的 face 是新的', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-remount-'))
    seededRoots.push(dir)
    const host = rootHost()
    const firstDispose = entryApply(host.ctx as never, { dataDir: dir })
    const first = host.registry.get('routerCollaboration')
    expect(first).toBeTruthy()
    first!.childModelRuns.set('child-old', { index: 0 })
    expect(host.subscribed).toEqual(['session/event', 'agent/status'])
    expect(host.subscribed).not.toContain('agent/request-error')
    firstDispose()
    firstDispose()
    expect(host.registry.has('routerCollaboration')).toBe(false)
    expect(host.listeners.get('session/event')?.size ?? 0).toBe(0)
    const secondDispose = entryApply(host.ctx as never, { dataDir: dir })
    const second = host.registry.get('routerCollaboration')
    expect(second).toBeTruthy()
    expect(second).not.toBe(first)
    expect(second!.childModelRuns.has('child-old')).toBe(false)
    // entryApply 后台种入角色；等它完成再让 afterAll 删临时目录，避免清理与写文件竞态。
    await waitUntil(async () => (await second!.roles.list()).length >= PRESET_ROLE_TEMPLATES.length)
    const event = {
      type: 'turn/end',
      turn: 1,
      reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '限流' } },
    }
    for (const listener of host.listeners.get('session/event') ?? []) listener({ id: 'child-old' }, event)
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(second!.childModelRuns.has('child-old')).toBe(false)
    expect(first!.childModelRuns.get('child-old')?.index).toBe(0)
    secondDispose()
  })

  it('entry：根服务暴露 activeDescendants；agent/status idle → slotKeeper.forget 释放该子会话占的并发名额', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-idle-release-'))
    seededRoots.push(dir)
    const host = rootHost()
    const dispose = entryApply(host.ctx as never, { dataDir: dir })
    const face = host.registry.get('routerCollaboration') as unknown as {
      roles: { list(): Promise<Array<{ name: string }>> }
      activeDescendants: {
        activeOf(root: string): number
        isActive(root: string, childId: string): boolean
        acquire(root: string, limits: { configured: number }, childId?: string): { release(): void }
      }
      slotKeeper: {
        track(slot: { childId: string; provider: string; model: string; release(): void }): void
      }
    }
    expect(face.activeDescendants).toBeTruthy()
    const slot = face.activeDescendants.acquire('root-1', { configured: 10 }, 'child-idle-1')
    face.slotKeeper.track({ childId: 'child-idle-1', provider: 'continue', model: 'continue', release: () => slot.release() })
    expect(face.activeDescendants.activeOf('root-1')).toBe(1)
    expect(face.activeDescendants.isActive('root-1', 'child-idle-1')).toBe(true)
    // 模拟宿主派发的 agent/status 事件：子会话转 idle → slotKeeper.forget 调用 release，名额释放。
    for (const listener of host.listeners.get('agent/status') ?? []) listener({ agent: { id: 'child-idle-1', status: 'idle' } })
    expect(face.activeDescendants.activeOf('root-1')).toBe(0)
    expect(face.activeDescendants.isActive('root-1', 'child-idle-1')).toBe(false)
    await waitUntil(async () => (await face.roles.list()).length >= PRESET_ROLE_TEMPLATES.length)
    dispose()
  })

  it('不调用注销函数就第二次 apply 必须抛服务已在 root 注册', () => {
    const host = rootHost()
    entryApply(host.ctx as never, { dataDir: '/tmp/router-remount-dup' })
    expect(() => entryApply(host.ctx as never, { dataDir: '/tmp/router-remount-dup' })).toThrow(
      'service "routerCollaboration" has been registered at <root>',
    )
  })
})

// 根作用域解析跨 cordis 版本（4.1 普通属性 root / 4.2 全局符号 Symbol.for('cordis.root')）。
// 关键背景：插件自带 cordis 是 4.0.x（无静态 Context.root），宿主可能是 4.2——
// 取根不能依赖插件可见的 Context 静态属性，只能按 ctx 自身的形状取。
describe('根作用域解析：跨 cordis 4.1/4.2 的 ctx 形状', () => {
  /** 记录型根宿主：root.provide 记录发布，fiber.provide 调用即报错（误发到 fiber 应暴露）。 */
  function recordingRoot() {
    const rootProvided: Array<[string, unknown]> = []
    const fiberProvided: Array<[string, unknown]> = []
    const root = {
      provide(name: string, value: unknown) { rootProvided.push([name, value]); return () => {} },
    }
    const ctx = {
      provide(name: string, value: unknown) { fiberProvided.push([name, value]); return () => {} },
      root,
    }
    return { ctx, root, rootProvided, fiberProvided }
  }

  it('cordis 4.2 形状：根挂在全局符号 Symbol.for("cordis.root")，无普通 root 属性', () => {
    const host = recordingRoot()
    const sym = Symbol.for('cordis.root')
    // 4.2 的 ctx 代理：读未声明属性抛 cannot get property "root" without inject
    const ctx42 = new Proxy({}, {
      get(target, prop) {
        if (prop === sym) return host.root
        if (prop === 'provide') return host.ctx.provide
        if (prop === 'effect') return () => () => {}
        if (prop === 'root') throw new Error('cannot get property "root" without inject')
        return undefined
      },
    }) as never
    entryApply(ctx42, { dataDir: '/tmp/router-root-v42' })
    expect(host.rootProvided.map(([n]) => n)).toContain('routerCollaboration')
    expect(host.fiberProvided).toEqual([])
  })

  it('cordis 4.1 形状：普通 ctx.root 属性（0.2.2 宿主走这条，行为与原来一致）', () => {
    const host = recordingRoot()
    const ctx41 = { ...host.ctx, effect: () => () => {} } as never
    entryApply(ctx41, { dataDir: '/tmp/router-root-v41' })
    expect(host.rootProvided.map(([n]) => n)).toContain('routerCollaboration')
    expect(host.fiberProvided).toEqual([])
  })

  it('无符号、读 root 抛错时回落 ctx.provide 自身（不炸、照常发布）', () => {
    const provided: Array<[string, unknown]> = []
    const ctx = {
      provide(name: string, value: unknown) { provided.push([name, value]); return () => {} },
      effect: () => () => {},
      // 模拟 4.2 代理：读 root 直接抛错（无普通属性、无全局符号）
      get root() { throw new Error('cannot get property "root" without inject') },
    }
    expect(() => entryApply(ctx as never, { dataDir: '/tmp/router-root-fallback' })).not.toThrow()
    expect(provided.map(([n]) => n)).toContain('routerCollaboration')
  })

  it('全局符号优先于普通 root 属性（4.2 宿主上两者指向不同对象时以符号为准）', () => {
    const provided: Array<[string, unknown]> = []
    const symbolRoot = { provide(name: string, value: unknown) { provided.push([name, value]); return () => {} } }
    const propRoot = { provide: () => { throw new Error('不应发布到普通 root 属性对象') } }
    const sym = Symbol.for('cordis.root')
    const ctx = {
      provide: () => { throw new Error('不应发布到 fiber') },
      root: propRoot,
      effect: () => () => {},
      [sym]: symbolRoot,
    }
    entryApply(ctx as never, { dataDir: '/tmp/router-root-priority' })
    expect(provided.map(([n]) => n)).toContain('routerCollaboration')
  })
})

// d92c3002 P1-1：真实入口目录接线——face 必须按**调用时**取 modelCatalog，不能把 apply 当刻
// 的（通常 undefined）目录冻进闭包。覆盖三种现场：①注入时已就绪；②晚到（重启后模型行逐个注册）；
// ③卸载后不残留旧引用（取用器返回 undefined）。这条测试在旧 toModelCatalogFace(undefined) 实现上会失败。
describe('P1-1 modelCatalog 取用器按调用时取值', () => {
  interface Catalog { groups: unknown[]; routableProviders: string[]; failures: unknown[] }
  function catalogFace(catalog: Catalog) {
    return { modelCatalog: () => Promise.resolve(catalog) }
  }

  it('apply 后先取是 undefined；sessionController 晚注入后取用器读到当前目录', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-catalog-late-'))
    seededRoots.push(dir)
    const provided: Array<[string, unknown]> = []
    const injected: Array<{ sessionController?: unknown }> = []
    // 捕获 entry 注册的 sessionController inject 回调，便于「晚到」时手动再触发一次。
    let scInjectCb: ((child: unknown) => unknown) | undefined
    const ctx = {
      provide(name: string, value: unknown) { provided.push([name, value]); return () => {} },
      effect: () => () => {},
      inject(names: string[], cb: (child: unknown) => unknown) {
        if (names.includes('sessionController')) scInjectCb = cb
        // apply 时先给一个不含 sessionController 的 child。
        cb(injected[injected.length - 1] ?? {})
        return { dispose() {} }
      },
    }
    const dispose = entryApply(ctx as never, { dataDir: dir })
    const face = provided.find(([n]) => n === 'routerCollaboration')![1] as {
      modelCatalog?: () => Promise<unknown> | undefined
    }
    // 注入前：取用器存在但读不到目录（sessionController 缺席）。
    expect(typeof face.modelCatalog).toBe('function')
    expect(await face.modelCatalog!()).toBeUndefined()
    // 晚到：模型行逐个注册 → 宿主再次注入带 sessionController 的 child（触发 inject 回调）。
    const catalog: Catalog = { groups: [{ id: 'g1', models: [{ id: 'm1' }] }], routableProviders: ['g1'], failures: [] }
    injected.push({ sessionController: catalogFace(catalog) })
    scInjectCb!(injected[injected.length - 1]) // 用最新 child 触发一次回调（晚到现场）
    // 取用器按调用时读 live scFace → 读到当前目录（经 face 包装取到内层 modelCatalog 结果）。
    const wrapped = await face.modelCatalog!() as { modelCatalog: () => Promise<Catalog> } | undefined
    expect(wrapped).toBeDefined()
    expect(await wrapped!.modelCatalog()).toEqual(catalog)
    dispose()
    // 卸载后：scFace 置空 → 取用器返回 undefined，不残留旧引用。
    expect(await face.modelCatalog!()).toBeUndefined()
  })

  it('注入时已就绪：apply 后即可读到目录', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-catalog-ready-'))
    seededRoots.push(dir)
    const provided: Array<[string, unknown]> = []
    const catalog: Catalog = { groups: [], routableProviders: [], failures: [] }
    const ctx = {
      provide(name: string, value: unknown) { provided.push([name, value]); return () => {} },
      effect: () => () => {},
      inject(_names: string[], cb: (child: unknown) => unknown) {
        cb({ sessionController: catalogFace(catalog) }) // 注入时已就绪
        return { dispose() {} }
      },
    }
    const dispose = entryApply(ctx as never, { dataDir: dir })
    // entryApply 后台种入角色；等它落盘再让 afterAll 删临时目录，避免清理与写文件竞态。
    const face0 = provided.find(([n]) => n === 'routerCollaboration')![1] as { roles: { list(): Promise<unknown[]> } }
    await waitUntil(async () => (await face0.roles.list()).length >= PRESET_ROLE_TEMPLATES.length)
    const face = provided.find(([n]) => n === 'routerCollaboration')![1] as {
      modelCatalog?: () => Promise<unknown> | undefined
    }
    const wrapped = await face.modelCatalog!() as { modelCatalog: () => Promise<Catalog> } | undefined
    expect(wrapped).toBeDefined()
    expect(await wrapped!.modelCatalog()).toEqual(catalog)
    dispose()
    expect(await face.modelCatalog!()).toBeUndefined()
  })
})

// R3（独立评审 d6e7001c）：sessionController 单独卸载/切换后，modelCatalog 取用器不得残留旧引用。
// cordis 语义：ctx.inject(['sessionController'], cb) 是 ctx.plugin({inject, apply: cb}) 的简写，
// cb 作为插件体在 (ctx, config) 下运行——cb 收到的第一个参数就是 ctx（effect/on 等已在 ctx 上 mixin）。
// 当 sessionController 变化/消失时，该 inject fiber 卸载、其 effect disposer 逆序执行；重新注入时
// 旧 fiber 卸载、新 fiber 运行。旧实现只在 cb 里给 scFace 赋值、不注册任何 per-inject 清理，只有整
// 个 router dispose 才把 scFace 置空——所以 sessionController 单独卸载后取用器仍返回旧目录。
// 本测试在旧实现（无 per-inject 清理）上会失败：卸载后取用器仍返回旧 catalog，而非 undefined。
describe('R3 sessionController 卸载后 modelCatalog 取用器不残留旧引用', () => {
  interface Catalog { groups: unknown[]; routableProviders: string[]; failures: unknown[] }
  function catalogFace(catalog: Catalog) {
    return { modelCatalog: () => Promise.resolve(catalog) }
  }

  /** 每个 inject fiber 内 ctx.effect 注册的 disposer 收集于此，模拟 cordis 在 fiber 卸载时逆序执行。 */
  function makeCtx() {
    const provided: Array<[string, unknown]> = []
    const injected: Array<Record<string, unknown>> = []
    const effectDisposers: Array<() => void> = []
    let scInjectCb: ((child: unknown) => unknown) | undefined
    const ctx = {
      provide(name: string, value: unknown) { provided.push([name, value]); return () => {} },
      // 捕获注入回调内注册的 effect disposer，便于测试手动触发「fiber 卸载」。
      effect(factory: () => unknown) {
        const disposer = factory()
        if (typeof disposer === 'function') effectDisposers.push(disposer as () => void)
        return () => {}
      },
      inject(names: string[], cb: (child: unknown) => unknown) {
        if (names.includes('sessionController')) {
          // 包装：cordis 的 inject cb 第一个参数是 ctx（effect 已 mixin），
          // 测试手动再触发时也要把当前 child 与 effect 合成 ctx 形状。
          scInjectCb = (child: unknown) => cb({ ...(child as Record<string, unknown>), effect: ctx.effect })
        }
        cb({ ...injected[injected.length - 1], effect: ctx.effect })
        return { dispose() {} }
      },
    }
    return { ctx, provided, injected, effectDisposers, getScInjectCb: () => scInjectCb }
  }

  it('注入 A → 取用器读到 A；A 的 inject fiber 卸载 → 取用器返回 undefined（不残留 A）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-r3-unload-'))
    seededRoots.push(dir)
    const h = makeCtx()
    const dispose = entryApply(h.ctx as never, { dataDir: dir })
    await waitUntil(async () => (await (h.provided.find(([n]) => n === "routerCollaboration")![1] as { roles: { list(): Promise<unknown[]> } }).roles.list()).length >= PRESET_ROLE_TEMPLATES.length)
    const face = h.provided.find(([n]) => n === 'routerCollaboration')![1] as {
      modelCatalog?: () => Promise<unknown> | undefined
    }
    const catalogA: Catalog = { groups: [{ id: 'gA', models: [{ id: 'mA' }] }], routableProviders: ['gA'], failures: [] }
    h.injected.push({ sessionController: catalogFace(catalogA) })
    h.getScInjectCb()!(h.injected[h.injected.length - 1])
    // 注入 A 后取用器读到 A。
    let wrapped = await face.modelCatalog!() as { modelCatalog: () => Promise<Catalog> } | undefined
    expect(wrapped).toBeDefined()
    expect(await wrapped!.modelCatalog()).toEqual(catalogA)
    // 模拟 A 的 inject fiber 卸载：cordis 会执行该 fiber 内 effect 注册的 disposer。
    const disposersBefore = h.effectDisposers.length
    expect(disposersBefore).toBeGreaterThan(0)
    for (let i = disposersBefore - 1; i >= 0; i--) h.effectDisposers[i]!()
    // 卸载后：scFace 应被身份守卫清掉 → 取用器返回 undefined，不残留 A。
    expect(await face.modelCatalog!()).toBeUndefined()
    dispose()
  })

  it('注入 A → A 卸载 → 再注入 B → 取用器读到 B（不是 A）；B 卸载 → undefined', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-r3-reinject-'))
    seededRoots.push(dir)
    const h = makeCtx()
    const dispose = entryApply(h.ctx as never, { dataDir: dir })
    await waitUntil(async () => (await (h.provided.find(([n]) => n === "routerCollaboration")![1] as { roles: { list(): Promise<unknown[]> } }).roles.list()).length >= PRESET_ROLE_TEMPLATES.length)
    const face = h.provided.find(([n]) => n === 'routerCollaboration')![1] as {
      modelCatalog?: () => Promise<unknown> | undefined
    }
    const catalogA: Catalog = { groups: [{ id: 'gA', models: [{ id: 'mA' }] }], routableProviders: ['gA'], failures: [] }
    const catalogB: Catalog = { groups: [{ id: 'gB', models: [{ id: 'mB' }] }], routableProviders: ['gB'], failures: [] }
    // 注入 A。
    h.injected.push({ sessionController: catalogFace(catalogA) })
    h.getScInjectCb()!(h.injected[h.injected.length - 1])
    let wrapped = await face.modelCatalog!() as { modelCatalog: () => Promise<Catalog> } | undefined
    expect(await wrapped!.modelCatalog()).toEqual(catalogA)
    // A 的 fiber 卸载。
    const beforeA = h.effectDisposers.length
    for (let i = beforeA - 1; i >= 0; i--) h.effectDisposers[i]!()
    expect(await face.modelCatalog!()).toBeUndefined()
    // 再注入 B（新 fiber，新的 effect disposer）。
    h.injected.push({ sessionController: catalogFace(catalogB) })
    h.getScInjectCb()!(h.injected[h.injected.length - 1])
    wrapped = await face.modelCatalog!() as { modelCatalog: () => Promise<Catalog> } | undefined
    expect(wrapped).toBeDefined()
    // 必须读到 B，不是残留的 A。
    expect(await wrapped!.modelCatalog()).toEqual(catalogB)
    // B 的 fiber 卸载。
    const beforeB = h.effectDisposers.length
    for (let i = beforeB - 1; i >= beforeA; i--) h.effectDisposers[i]!()
    expect(await face.modelCatalog!()).toBeUndefined()
    dispose()
  })

  it('整 router dispose 后取用器返回 undefined', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'router-r3-dispose-'))
    seededRoots.push(dir)
    const h = makeCtx()
    const dispose = entryApply(h.ctx as never, { dataDir: dir })
    await waitUntil(async () => (await (h.provided.find(([n]) => n === "routerCollaboration")![1] as { roles: { list(): Promise<unknown[]> } }).roles.list()).length >= PRESET_ROLE_TEMPLATES.length)
    const face = h.provided.find(([n]) => n === 'routerCollaboration')![1] as {
      modelCatalog?: () => Promise<unknown> | undefined
    }
    const catalog: Catalog = { groups: [], routableProviders: [], failures: [] }
    h.injected.push({ sessionController: catalogFace(catalog) })
    h.getScInjectCb()!(h.injected[h.injected.length - 1])
    expect(await face.modelCatalog!()).toBeDefined()
    dispose()
    expect(await face.modelCatalog!()).toBeUndefined()
  })
})

describe('entry：modelLevels 落在唯一事实源 $DSH_HOME/model-levels/levels.json，旧 router 文件被迁移', () => {
  const homeRoots: string[] = []
  afterAll(async () => {
    // entry 的 roles/prompt seed 是 fire-and-forget：删 home 时可能仍在写 collaboration/ 子目录，
    // ENOTEMPTY 是并发而非真残留。给 rm 重试窗口让后台 settle 后再删。
    await Promise.all(homeRoots.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })))
  })

  it('face.modelLevels.path 落在 $DSH_HOME/model-levels/levels.json；旧 router 文件被迁移到唯一事实源', async () => {
    const home = await mkdtemp(join(tmpdir(), 'router-ml-entry-home-'))
    homeRoots.push(home)
    const fsp = await import('node:fs/promises')
    // 旧 router 落点 <dataDir>/collaboration/model-levels.json（dataDir = $DSH_HOME/router）。
    const dataDir = join(home, 'router')
    const legacy = join(dataDir, 'collaboration', 'model-levels.json')
    await fsp.mkdir(join(dataDir, 'collaboration'), { recursive: true })
    const OLD = JSON.stringify({ version: 1, levels: { 'acp:acp-zcode': { 'GLM-5.3': 'low' } } })
    await fsp.writeFile(legacy, OLD)

    const prev = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const provided: Array<[string, unknown]> = []
      const ctx = { provide(name: string, value: unknown) { provided.push([name, value]); return () => {} }, effect: () => () => {} }
      entryApply(ctx, undefined)
      const face = provided.find(([n]) => n === 'routerCollaboration')![1] as {
        modelLevels: { path: string; migrate(): Promise<void>; read(): Promise<{ entries: Array<{ provider: string; model: string; level: string }> }> }
      }
      // 路径断言：落在唯一事实源 $DSH_HOME/model-levels/levels.json。
      expect(face.modelLevels.path).toBe(join(home, 'model-levels', 'levels.json'))
      // 迁移是 fire-and-forget：await 一次（幂等）确保 entry 触发的迁移已落盘，再断言文件。
      await face.modelLevels.migrate()
      // 迁移被触发：旧文件搬到新位置，内容逐字一致。
      expect(await fsp.readFile(face.modelLevels.path, 'utf8')).toBe(OLD)
      // 旧文件保留不删。
      expect(await fsp.readFile(legacy, 'utf8')).toBe(OLD)
      // read 现在读到迁移后的条目。
      const result = await face.modelLevels.read()
      expect(result.entries).toEqual([{ provider: 'acp:acp-zcode', model: 'GLM-5.3', level: 'low', source: 'explicit' }])
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prev
    }
  })
})

describe('dispatch title host wiring — sessionTitle 与活 Session', () => {
  async function titleHarness() {
    const dir = await mkdtemp(join(tmpdir(), 'router-title-host-'))
    seededRoots.push(dir)
    const provided: Array<[string, unknown]> = []
    const injects = new Map<string, (child: unknown) => unknown>()
    const effects = new Map<string, Array<() => void>>()
    let child: Record<string, unknown> = {}
    const ctx = {
      provide(name: string, value: unknown) { provided.push([name, value]); return () => {} },
      effect: () => () => {},
      inject(names: string[], cb: (child: unknown) => unknown) {
        const key = names.join(',')
        injects.set(key, cb)
        cb(child)
        return { dispose() {} }
      },
    }
    const dispose = entryApply(ctx as never, { dataDir: dir })
    const face = provided.find(([name]) => name === 'routerCollaboration')![1] as {
      renameChildTitle: (childId: string, title: string) => Promise<{ ok: boolean; title?: string; reason?: string }>
      childTitleOf: (childId: string) => string | undefined
      roles: { list(): Promise<unknown[]> }
    }
    // entryApply 后台种入预置角色；等它落盘，避免 afterAll 清理时与写入竞争。
    await waitUntil(async () => (await face.roles.list()).length >= PRESET_ROLE_TEMPLATES.length)
    return {
      face,
      dispose,
      inject(key: string, value: Record<string, unknown>) {
        const registered: Array<() => void> = []
        child = {
          ...value,
          effect(factory: () => unknown) {
            const dispose = factory()
            if (typeof dispose === 'function') registered.push(dispose as () => void)
            return dispose
          },
        }
        injects.get(key)!(child)
        effects.set(key, registered)
      },
      runEffects(key: string) {
        for (const fn of effects.get(key) ?? []) fn()
      },
    }
  }

  it('通过 agents.get(childId).session 取活 Session，再调用 sessionTitle.rename', async () => {
    const h = await titleHarness()
    const session = { id: 'session-child' }
    const get = vi.fn(() => ({ session }))
    const rename = vi.fn(async () => ({ title: '执行者.#12.修复登录' }))
    h.inject('agents', { agents: { get } })
    h.inject('sessionTitle', { sessionTitle: { rename } })
    await expect(h.face.renameChildTitle('child-12', '执行者.#12.修复登录')).resolves.toEqual({
      ok: true,
      title: '执行者.#12.修复登录',
    })
    expect(get).toHaveBeenCalledWith('child-12')
    expect(rename).toHaveBeenCalledWith(session, '执行者.#12.修复登录')
    h.dispose()
  })

  it('标题服务缺席或活 Session 取不到：返回原因，不抛错', async () => {
    const h = await titleHarness()
    await expect(h.face.renameChildTitle('child-12', '标题')).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('标题服务不可用') })
    h.inject('agents', { agents: { get: () => undefined } })
    const rename = vi.fn()
    h.inject('sessionTitle', { sessionTitle: { rename } })
    await expect(h.face.renameChildTitle('child-12', '标题')).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('活 Session') })
    expect(rename).not.toHaveBeenCalled()
    h.dispose()
  })

  it('rename 抛错：返回原因，不抛错', async () => {
    const h = await titleHarness()
    h.inject('agents', { agents: { get: () => ({ session: { id: 'session-child' } }) } })
    h.inject('sessionTitle', { sessionTitle: { rename: async () => { throw new Error('rename failed') } } })
    await expect(h.face.renameChildTitle('child-12', '标题')).resolves.toEqual({ ok: false, reason: 'rename failed' })
    h.dispose()
  })

  it('childTitleOf：读活 Session 的标题快照（有标题返回标题，没快照返回空串）；探不到就 undefined', async () => {
    const h = await titleHarness()
    // 服务 / agents / get 都缺席 → 探不到。
    expect(h.face.childTitleOf('child-12')).toBeUndefined()
    const session = { id: 'session-child' }
    h.inject('agents', { agents: { get: () => ({ session }) } })
    // 服务在但没有 get（旧宿主）→ 探不到。
    h.inject('sessionTitle', { sessionTitle: { rename: vi.fn() } })
    expect(h.face.childTitleOf('child-12')).toBeUndefined()
    // 有 get：没有快照 = 还没有标题（空串）；有快照 = 标题。
    const get = vi.fn(() => undefined as { title?: unknown } | undefined)
    h.inject('sessionTitle', { sessionTitle: { rename: vi.fn(), get } })
    expect(h.face.childTitleOf('child-12')).toBe('')
    get.mockReturnValue({ title: '执行者：改造登录模块' })
    expect(h.face.childTitleOf('child-12')).toBe('执行者：改造登录模块')
    // 会话不活 → 探不到。
    h.inject('agents', { agents: { get: () => undefined } })
    expect(h.face.childTitleOf('child-12')).toBeUndefined()
    // get 抛错 → 探不到（不抛）。
    h.inject('agents', { agents: { get: () => ({ session }) } })
    h.inject('sessionTitle', { sessionTitle: { rename: vi.fn(), get: () => { throw new Error('boom') } } })
    expect(h.face.childTitleOf('child-12')).toBeUndefined()
    h.dispose()
  })

  it('标题服务晚到可用；服务 effect 释放后不残留旧引用', async () => {
    const h = await titleHarness()
    await expect(h.face.renameChildTitle('child-12', '标题')).resolves.toMatchObject({ ok: false })
    h.inject('agents', { agents: { get: () => ({ session: { id: 'session-child' } }) } })
    h.inject('sessionTitle', { sessionTitle: { rename: async () => ({ title: '标题' }) } })
    await expect(h.face.renameChildTitle('child-12', '标题')).resolves.toEqual({ ok: true, title: '标题' })
    // 单独触发 sessionTitle 注入位置的清理，模拟宿主卸载该服务。
    h.runEffects('sessionTitle')
    await expect(h.face.renameChildTitle('child-12', '标题')).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('标题服务不可用') })
    h.dispose()
  })
})
