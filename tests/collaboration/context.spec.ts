/**
 * 轻量协作上下文构建 buildCollaborationContext 测试（计划 Task 2A，Layer 2）。
 *
 * brief 断言：纯函数确定性 / 报告当前 sessionId（非推断 root）/ 协作目录 /
 * 父级须显式提供 rootSessionId（缺则提示向上级询问）/ 工具名齐全 /
 * 不同子会话 sessionId 不会改写（臆造）已传入的 task root / 无旧扫描 /
 * 无 DB/文件系统/宿主/时间戳/动态账本/推断归属访问。
 */

import { describe, expect, it, vi } from 'vitest'

import { buildCollaborationContext } from '../../src/collaboration/context.ts'
import { apply as contextApply, Config as contextConfig } from '../../src/context.ts'
import { createCollaborationRuntime } from '../../src/collaboration/runtime.ts'

const TOOL_NAMES = [
  'router_dispatch',
  'router_record_create',
  'router_record_read',
  'router_record_list',
  'router_record_update',
  'router_role_list',
  'router_role_read',
  'router_role_save',
  'router_open_session',
  'router_compact',
]

describe('buildCollaborationContext — pure deterministic text', () => {
  it('returns a string for the same args deterministically', () => {
    const a = buildCollaborationContext({ sessionId: 'sid-1', dataDir: '/data/plugin' })
    const b = buildCollaborationContext({ sessionId: 'sid-1', dataDir: '/data/plugin' })
    expect(typeof a).toBe('string')
    expect(a).toBe(b)
  })

  it('reports the current sessionId (not an inferred root)', () => {
    const out = buildCollaborationContext({ sessionId: 'sid-current', dataDir: '/data/plugin' })
    expect(out).toContain('sid-current')
  })

  it('reports the collaboration directory under dataDir (joined once)', () => {
    const out = buildCollaborationContext({ sessionId: 'sid', dataDir: '/data/plugin' })
    expect(out).toContain('/data/plugin/collaboration')
  })

  it('lists all collaboration tool names (incl. router_open_session 与 router_compact)', () => {
    const out = buildCollaborationContext({ sessionId: 'sid', dataDir: '/data/plugin' })
    for (const name of TOOL_NAMES) expect(out).toContain(name)
  })

  it('states rootSessionId must be supplied by the parent; asks parent when missing', () => {
    const out = buildCollaborationContext({ sessionId: 'sid', dataDir: '/data/plugin' })
    expect(out).toContain('rootSessionId')
    expect(out).toMatch(/上级/)
  })

  it('a child sessionId does not get rewritten into a fabricated root', () => {
    const child = buildCollaborationContext({ sessionId: 'child-sess-1', dataDir: '/data/plugin' })
    // current session reported faithfully
    expect(child).toContain('child-sess-1')
    // still asks parent for root; does NOT claim child-sess-1 IS the root
    expect(child).toMatch(/上级/)
    // must not bind the current session as the root
    expect(child).not.toMatch(/rootSessionId[^\n]*child-sess-1/)
  })

  it('different sessionId changes only the reported session, both still defer root to parent', () => {
    const a = buildCollaborationContext({ sessionId: 'child-A', dataDir: '/data/plugin' })
    const b = buildCollaborationContext({ sessionId: 'child-B', dataDir: '/data/plugin' })
    expect(a).not.toBe(b)
    expect(a).toContain('child-A')
    expect(b).toContain('child-B')
    // neither fabricates a root; both defer to parent
    expect(a).toMatch(/上级/)
    expect(b).toMatch(/上级/)
  })

  it('child（sessionKind=child）不渲染活跃任务段与角色清单段（连标题/提示行/空段都不要）', () => {
    const out = buildCollaborationContext({
      sessionId: 'child-sess', dataDir: '/data/plugin',
      sessionKind: 'child',
      roles: [
        { name: '执行者', description: '按分工完成改动并自检。' },
        { name: '测试工程师', description: '' },
      ],
      tasks: [
        { taskId: 't-1', title: '改造登录', body: '目标：改造登录', workLabel: '进行中', sessions: [{ sessionId: 'c-1', label: '执行者' }] },
      ],
    })
    // 两节整段都不出现（含标题与提示行）
    expect(out).not.toContain('## 活跃任务')
    expect(out).not.toContain('活跃任务视图加载中')
    expect(out).not.toContain('当前没有活跃任务')
    expect(out).not.toContain('改造登录')
    expect(out).not.toContain('角色模板（专业类型）')
    expect(out).not.toContain('执行者：按分工完成改动并自检。')
    // 注意：router_role_list 是工具名，在「可用的协作工具」段里，子会话仍能看到
    // 这里只检查角色清单段（## 角色模板（专业类型）那节）不出现
    expect(out).not.toMatch(/角色模板（专业类型）[\s\S]*最新清单与详情/)
  })

  it('root 仍渲染活跃任务段与角色清单段', () => {
    const out = buildCollaborationContext({
      sessionId: 'root-sess', dataDir: '/data/plugin',
      sessionKind: 'root',
      roles: [{ name: '执行者', description: '按分工完成改动并自检。' }],
      tasks: [{ taskId: 't-1', title: '改造登录', body: '目标：改造登录', workLabel: '进行中', sessions: [] }],
    })
    expect(out).toContain('## 活跃任务')
    expect(out).toContain('改造登录')
    expect(out).toContain('角色模板（专业类型）')
    expect(out).toContain('执行者：按分工完成改动并自检。')
  })

  it('unknown 仍渲染活跃任务段与角色清单段（保持现状，不被误当作 child）', () => {
    const out = buildCollaborationContext({
      sessionId: 'sid', dataDir: '/data/plugin',
      sessionKind: 'unknown',
      roles: [{ name: '执行者', description: '按分工完成改动并自检。' }],
      tasks: [{ taskId: 't-1', title: '改造登录', body: '目标：改造登录', workLabel: '进行中', sessions: [] }],
    })
    expect(out).toContain('## 活跃任务')
    expect(out).toContain('改造登录')
    expect(out).toContain('角色模板（专业类型）')
    expect(out).toContain('执行者：按分工完成改动并自检。')
  })

  it('rejects invalid input (missing/non-string sessionId or dataDir)', () => {
    expect(() => buildCollaborationContext({ sessionId: '', dataDir: '/data' })).toThrow()
    expect(() => buildCollaborationContext({ sessionId: 'sid', dataDir: '' })).toThrow()
    // @ts-expect-error invalid shape on purpose
    expect(() => buildCollaborationContext({ sessionId: 42, dataDir: '/data' })).toThrow()
  })
})

describe('Config order registration — context row order is honored, not forced to 100', () => {
  /** 记录型假宿主面：capture 注册进 systemPrompt.context 的条目与其 order。 */
  function recordingHost() {
    interface CapturedEntry { name: string; order: number; text: (assembly?: unknown) => string }
    const entries: CapturedEntry[] = []
    const systemPrompt = {
      context(entry: CapturedEntry): () => void {
        entries.push(entry)
        return () => {}
      },
    }
    const routerCollaboration = createCollaborationRuntime({ dataDir: '/tmp/router-context-order-test' })
    return { systemPrompt, routerCollaboration, entries }
  }

  it('Config({order:17}) registers the context entry with order 17, not the default 100', () => {
    const { systemPrompt, routerCollaboration, entries } = recordingHost()
    const parsedConfig = contextConfig({ order: 17 })
    contextApply({ systemPrompt, routerCollaboration }, parsedConfig)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.order).toBe(17)
  })

  it('Config({}) falls back to the documented default order 100', () => {
    const { systemPrompt, routerCollaboration, entries } = recordingHost()
    contextApply({ systemPrompt, routerCollaboration }, contextConfig({}))
    expect(entries).toHaveLength(1)
    expect(entries[0]!.order).toBe(100)
  })
})

describe('buildCollaborationContext — 角色清单注入', () => {
  it('提供角色：渲染名称与职责说明，并给出用法与工具指引', () => {
    const out = buildCollaborationContext({
      sessionId: 'sid', dataDir: '/data/plugin',
      roles: [
        { name: '主管', description: '拆解任务并派发汇总' },
        { name: '执行者', description: '' },
      ],
    })
    expect(out).toContain('主管')
    expect(out).toContain('拆解任务并派发汇总')
    expect(out).toContain('执行者')
    expect(out).toContain('router_role_list')
    expect(out).toContain('系统提示词')
  })

  it('空角色库：显示暂无并指引用户/模型新建', () => {
    const out = buildCollaborationContext({ sessionId: 'sid', dataDir: '/data/plugin', roles: [] })
    expect(out).toContain('暂无角色模板')
    expect(out).toContain('router_role_save')
  })

  it('多行职责只注入首行摘要，正文不进清单（v2 两层结构）', () => {
    const out = buildCollaborationContext({
      sessionId: 'sid', dataDir: '/data/plugin',
      roles: [
        { name: '测试工程师', description: '一句话摘要，测试用。\n\n## 详细职责\n这一段正文不应进入上下文清单。' },
      ],
    })
    expect(out).toContain('测试工程师：一句话摘要，测试用。')
    expect(out).not.toContain('详细职责')
    expect(out).not.toContain('不应进入上下文清单')
  })

  it('首行为空行/空白的职责取第一个非空行做摘要', () => {
    const out = buildCollaborationContext({
      sessionId: 'sid', dataDir: '/data/plugin',
      roles: [{ name: '调研员', description: '\n  \n摘要行在前导空白之后。\n正文第二段。' }],
    })
    expect(out).toContain('调研员：摘要行在前导空白之后。')
    expect(out).not.toContain('正文第二段')
  })

  it('未提供（undefined，尚未加载）：显示暂不可用并指向查询工具', () => {
    const out = buildCollaborationContext({ sessionId: 'sid', dataDir: '/data/plugin' })
    expect(out).toContain('暂不可用')
    expect(out).toContain('router_role_list')
  })
})

describe('context row apply — 角色清单缓存与后台刷新', () => {
  interface CapturedEntry { name: string; order: number; text(assembly?: unknown): string }

  function registerRow(face: { dataDir: string; roles: { list(): Promise<Array<{ name: string; description: string }>> }; activeTasks?: { get(rootSessionId: string): unknown; refresh(rootSessionId: string): Promise<unknown> } }, config?: Record<string, unknown>): { entry: CapturedEntry; dispose: () => void } {
    let captured: CapturedEntry | undefined
    const dispose = contextApply(
      { systemPrompt: { context: (e: CapturedEntry) => { captured = e } }, routerCollaboration: face as never },
      { order: 100, ...config } as never,
    )
    return { get entry() { return captured! }, dispose }
  }

  async function flush(): Promise<void> {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }

  it('初始未加载显示暂不可用；后台加载完成后 text() 带上角色清单', async () => {
    let current = [{ name: '主管', description: '拆解' }]
    const row = registerRow({ dataDir: '/tmp/roles-row', roles: { list: async () => current } }, { rolesTtlMs: 0 })
    // 初始：后台加载已 kicked，但本轮 text() 仍用未加载缓存。
    expect(row.entry.text({ agent: { id: 'sid' } })).toContain('暂不可用')
    await flush()
    expect(row.entry.text({ agent: { id: 'sid' } })).toContain('主管')
    // TTL=0：每次 text() 都 kick 后台刷新。注意在途刷新会吸收旧数据并刷新时间戳——
    // 先让上一轮在途完成，再改数据、再触发新刷新（与生产 30s 窗口的自愈语义一致）。
    current = [{ name: '评审员', description: '把关' }]
    await flush()
    expect(row.entry.text({ agent: { id: 'sid' } })).toContain('主管') // 新刷新在途，本轮仍渲染旧缓存
    await flush()
    expect(row.entry.text({ agent: { id: 'sid' } })).toContain('评审员')
    row.dispose()
  })

  it('roles.list 抛错：text() 降级不抛，显示暂不可用', async () => {
    const row = registerRow({ dataDir: '/tmp/roles-row', roles: { list: async () => { throw new Error('boom') } } }, { rolesTtlMs: 0 })
    await flush()
    expect(() => row.entry.text({ agent: { id: 'sid' } })).not.toThrow()
    expect(row.entry.text({ agent: { id: 'sid' } })).toContain('暂不可用')
    row.dispose()
  })
})

describe('buildCollaborationContext — 活跃任务注入（完整描述 + 子会话）', () => {
  it('undefined（尚未加载）：显示加载中并指向 router_record_list', () => {
    const text = buildCollaborationContext({ sessionId: 'sid', dataDir: '/tmp/x', tasks: undefined })
    expect(text).toContain('## 活跃任务')
    expect(text).toContain('加载中')
    expect(text).toContain('router_record_list')
  })

  it('空数组：明确说没有活跃任务', () => {
    const text = buildCollaborationContext({ sessionId: 'sid', dataDir: '/tmp/x', tasks: [] })
    expect(text).toContain('当前没有活跃任务')
  })

  it('有任务：标题 + 标签 + taskId + 完整描述正文（不是摘要）+ 子会话清单与 continue 指引', () => {
    const body = '目标：改造登录\n约束：不改动注册流程\n验收：三条用例全过\n（很长也很完整）'
    const text = buildCollaborationContext({
      sessionId: 'sid', dataDir: '/tmp/x',
      tasks: [
        { taskId: 't-1', title: '改造登录', body, workLabel: '进行中', sessions: [{ sessionId: 'c-1', label: '执行者' }, { sessionId: 'c-2', label: '测试工程师' }] },
        { taskId: 't-2', title: '尚无分工', body: '', workLabel: '待处理', sessions: [] },
      ],
    })
    expect(text).toContain('### [进行中] 改造登录（taskId：t-1）')
    expect(text).toContain(body) // 完整描述逐字注入
    expect(text).toContain('- 执行者：c-1')
    expect(text).toContain('- 测试工程师：c-2')
    expect(text).toContain('mode=continue, expectedChildId=')
    expect(text).toContain('### [待处理] 尚无分工（taskId：t-2）')
    expect(text).toContain('（无描述）')
    expect(text).toContain('尚未派发')
    // 任务段出现在角色段之前（先知道在做什么，再挑角色）
    expect(text.indexOf('## 活跃任务')).toBeLessThan(text.indexOf('角色模板（专业类型）'))
  })

  it('确定性：相同入参逐字相同', () => {
    const tasks = [{ taskId: 't-1', title: 'A', body: 'b', workLabel: '待处理' as const, sessions: [] }]
    const a = buildCollaborationContext({ sessionId: 'sid', dataDir: '/tmp/x', tasks })
    const b = buildCollaborationContext({ sessionId: 'sid', dataDir: '/tmp/x', tasks })
    expect(a).toBe(b)
  })
})

describe('context row apply — 整段关闭宿主变量插值（防 {{…}} 穿透炸整轮）', () => {
  interface CapturedEntry { name: string; order: number; text(assembly?: unknown): string; interpolate?: boolean }

  it('注册的上下文段带 interpolate: false（宿主当字面文本、不解析 {{…}}）', () => {
    let captured: CapturedEntry | undefined
    const dispose = contextApply(
      { systemPrompt: { context: (e: CapturedEntry) => { captured = e } }, routerCollaboration: { dataDir: '/tmp/x', roles: { list: async () => [] } } as never },
      { order: 100 } as never,
    )
    expect(captured!.interpolate).toBe(false)
    dispose()
  })

  it('任务描述里混入 {{…}} 也不抛：buildCollaborationContext 把花括号原样输出（交由宿主关插值兜底）', () => {
    const hostile = '接口配置 {{InterfaceName: tun0 LinkAddresses: [10.250.0.2/32] DnsAddresses: [223.5.5.5] MTU:1500}}'
    let text = ''
    expect(() => {
      text = buildCollaborationContext({
        sessionId: 'sid', dataDir: '/tmp/x',
        tasks: [{ taskId: 't-1', title: '配网', body: hostile, workLabel: '进行中', sessions: [] }],
      })
    }).not.toThrow()
    // 任务描述逐字保留（不被改写），且整段含那对花括号——正是宿主会去解析的串。
    expect(text).toContain(hostile)
  })
})

describe('context row apply — 活跃任务视图缓存接线', () => {
  interface CapturedEntry { name: string; order: number; text(assembly?: unknown): string }

  it('缓存有值时 text() 同步带上任务；缓存没有时后台 refresh 一次并渲染加载中；refresh 抛错不穿透', async () => {
    let cached: unknown = undefined
    const refresh = vi.fn(async (root: string) => { cached = [{ taskId: root, title: 'A', body: 'b', workLabel: '待处理', sessions: [] }]; return cached })
    let captured: CapturedEntry | undefined
    const dispose = contextApply(
      {
        systemPrompt: { context: (e: CapturedEntry) => { captured = e } },
        routerCollaboration: { dataDir: '/tmp/x', roles: { list: async () => [] }, activeTasks: { get: () => cached, refresh } } as never,
      },
      { order: 100 } as never,
    )
    const entry = captured!
    expect(entry.text({ agent: { id: 'sid' } })).toContain('加载中')
    expect(refresh).toHaveBeenCalledWith('sid')
    await Promise.resolve(); await Promise.resolve()
    expect(entry.text({ agent: { id: 'sid' } })).toContain('### [待处理] A（taskId：sid）')
    expect(entry.text({ agent: { id: 'sid' } })).toContain('b')
    dispose()
    // refresh 抛错：吞掉，不穿透
    let captured2: CapturedEntry | undefined
    const dispose2 = contextApply(
      {
        systemPrompt: { context: (e: CapturedEntry) => { captured2 = e } },
        routerCollaboration: { dataDir: '/tmp/x', roles: { list: async () => [] }, activeTasks: { get: () => undefined, refresh: async () => { throw new Error('io') } } } as never,
      },
      { order: 100 } as never,
    )
    expect(() => captured2!.text({ agent: { id: 'sid' } })).not.toThrow()
    expect(captured2!.text({ agent: { id: 'sid' } })).toContain('加载中')
    dispose2()
  })

  it('activeTasks 面缺席：任务段按加载中渲染，不抛', () => {
    let captured: CapturedEntry | undefined
    const dispose = contextApply(
      { systemPrompt: { context: (e: CapturedEntry) => { captured = e } }, routerCollaboration: { dataDir: '/tmp/x', roles: { list: async () => [] } } as never },
      { order: 100 } as never,
    )
    expect(() => captured!.text({ agent: { id: 'sid' } })).not.toThrow()
    expect(captured!.text({ agent: { id: 'sid' } })).toContain('加载中')
    dispose()
  })

  it('根会话（kind=root）：activeTasks.get 被调用、任务段正常渲染', async () => {
    const get = vi.fn(() => [{ taskId: 't-1', title: '改造登录', body: '目标', workLabel: '进行中' as const, sessions: [] }])
    const refresh = vi.fn(async () => [])
    let captured: CapturedEntry | undefined
    const dispose = contextApply(
      {
        systemPrompt: { context: (e: CapturedEntry) => { captured = e } },
        routerCollaboration: {
          dataDir: '/tmp/x',
          roles: { list: async () => [] },
          activeTasks: { get, refresh },
        } as never,
      },
      { order: 100 } as never,
    )
    const text = captured!.text({ agent: { id: 'root-session' } })
    // 根会话：查缓存、渲染任务段
    expect(get).toHaveBeenCalledWith('root-session')
    expect(text).toContain('## 活跃任务')
    expect(text).toContain('改造登录')
    dispose()
  })

  it('子会话（kind=child）：不为 child 调 activeTasks.get / 触发 refresh', async () => {
    const get = vi.fn(() => undefined)
    const refresh = vi.fn(async () => [])
    let captured: CapturedEntry | undefined
    const dispose = contextApply(
      {
        systemPrompt: { context: (e: CapturedEntry) => { captured = e } },
        routerCollaboration: {
          dataDir: '/tmp/x',
          roles: { list: async () => [] },
          activeTasks: { get, refresh },
          roleDuties: {
            get: () => undefined,
            refresh: async () => undefined,
            kind: () => 'child' as const,
          },
        } as never,
      },
      { order: 100 } as never,
    )
    const text = captured!.text({ agent: { id: 'child-session' } })
    // 子会话不渲染任务段：不查缓存、不触发 refresh
    expect(get).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(text).not.toContain('## 活跃任务')
    expect(text).not.toContain('加载中')
    dispose()
  })
})

describe('buildCollaborationContext — 按会话种类注入角色段（判据＝绑定，不是职责缓存）', () => {
  const MANUAL = '手册正文：你是 Router 主会话。'

  it('root（确认不是子会话）：注入 Router 手册与文件路径', () => {
    const out = buildCollaborationContext({
      sessionId: 'sid', dataDir: '/data/plugin',
      sessionKind: 'root',
      routerPrompt: MANUAL,
      routerPromptPath: '/data/plugin/collaboration/prompts/router.md',
    })
    expect(out).toContain('## Router 手册')
    expect(out).toContain('Router 主会话')
    expect(out).toContain(MANUAL)
    expect(out).toContain('/data/plugin/collaboration/prompts/router.md')
  })

  it('child + 职责已解析：只注入职责段，手册一个字不进', () => {
    const out = buildCollaborationContext({
      sessionId: 'child', dataDir: '/data/plugin',
      sessionKind: 'child',
      duty: { roleName: '执行者', description: '按分工完成改动并自检。' },
      routerPrompt: MANUAL,
      routerPromptPath: '/data/plugin/collaboration/prompts/router.md',
    })
    expect(out).toContain('## 你的角色与职责')
    expect(out).toContain('你的角色：执行者。')
    expect(out).toContain('按分工完成改动并自检。')
    expect(out).not.toContain(MANUAL)
    expect(out).not.toContain('你是 Router 主会话')
    expect(out).not.toContain('router.md')
  })

  it('child + 有 tasks/roles 入参：也不渲染两节（连标题/提示行/空段都不要）', () => {
    const out = buildCollaborationContext({
      sessionId: 'child', dataDir: '/data/plugin',
      sessionKind: 'child',
      duty: { roleName: '执行者', description: '按分工完成改动并自检。' },
      roles: [{ name: '主管', description: '拆解任务并派发汇总' }],
      tasks: [{ taskId: 't-1', title: '改造登录', body: '目标：改造登录', workLabel: '进行中', sessions: [] }],
      routerPrompt: MANUAL,
    })
    // 任务段与角色清单段整段都不出现（含标题与提示行）
    expect(out).not.toContain('## 活跃任务')
    expect(out).not.toContain('改造登录')
    expect(out).not.toContain('角色模板（专业类型）')
    expect(out).not.toContain('主管')
    // 目录/工具/会话号/职责段仍在
    expect(out).toContain('协作记录目录')
    expect(out).toContain('router_dispatch')
    expect(out).toContain('当前会话 ID：child')
    expect(out).toContain('## 你的角色与职责')
    // 不用空段占位
    expect(out).not.toMatch(/\n\n\n/)
  })

  it('child + 职责未解析（缓存过期/角色缺失）：两段都不渲染，不漏手册', () => {
    const out = buildCollaborationContext({
      sessionId: 'child', dataDir: '/data/plugin',
      sessionKind: 'child',
      routerPrompt: MANUAL,
      routerPromptPath: '/data/plugin/collaboration/prompts/router.md',
    })
    expect(out).not.toContain('## 你的角色与职责')
    expect(out).not.toContain('## Router 手册')
    expect(out).not.toContain(MANUAL)
  })

  it('unknown（还没查到）：两段都不渲染，后台继续查', () => {
    const out = buildCollaborationContext({
      sessionId: 'sid', dataDir: '/data/plugin',
      sessionKind: 'unknown',
      routerPrompt: MANUAL,
    })
    expect(out).not.toContain('## 你的角色与职责')
    expect(out).not.toContain('## Router 手册')
    expect(out).toContain('当前会话 ID：sid')
  })

  it('判据缺失（没给 sessionKind）：宁缺勿错，不注入手册', () => {
    const out = buildCollaborationContext({
      sessionId: 'sid', dataDir: '/data/plugin',
      routerPrompt: MANUAL,
    })
    expect(out).not.toContain('## Router 手册')
    expect(out).not.toContain(MANUAL)
  })

  it('手册文本为空：视同没有手册，不渲染空段', () => {
    const out = buildCollaborationContext({
      sessionId: 'sid', dataDir: '/data/plugin', sessionKind: 'root', routerPrompt: '   ',
    })
    expect(out).not.toContain('## Router 手册')
  })
})

describe('context row apply — 根会话拿 Router 手册、子会话只拿职责段', () => {
  interface CapturedEntry { name: string; order: number; text(assembly?: unknown): string }

  function registerRow(face: Record<string, unknown>): CapturedEntry {
    let captured: CapturedEntry | undefined
    contextApply(
      { systemPrompt: { context: (e: CapturedEntry) => { captured = e } }, routerCollaboration: face as never },
      { order: 100 } as never,
    )
    return captured!
  }

  it('根会话（kind=root）：上下文段里带 Router 手册', () => {
    const entry = registerRow({
      dataDir: '/tmp/router-manual-root',
      roles: { list: async () => [] },
      roleDuties: {
        get: () => undefined,
        refresh: async () => undefined,
        kind: () => 'root' as const,
      },
    })
    const text = entry.text({ agent: { id: 'root-session' } })
    expect(text).toContain('## Router 手册')
    expect(text).toContain('Router 主会话')
    expect(text).toContain('collaboration/prompts/router.md')
  })

  it('子会话（kind=child 且职责已解析）：只有自己的职责，没有 Router 手册，也没有任务段与角色清单', () => {
    const entry = registerRow({
      dataDir: '/tmp/router-manual-child',
      roles: { list: async () => [{ name: '主管', description: '拆解任务并派发汇总' }] },
      roleDuties: {
        get: () => ({ roleName: '调研员', description: '只读调查并给证据位置。' }),
        refresh: async () => ({ roleName: '调研员', description: '只读调查并给证据位置。' }),
        kind: () => 'child' as const,
      },
    })
    const text = entry.text({ agent: { id: 'child-session' } })
    expect(text).toContain('你的角色：调研员。')
    expect(text).toContain('只读调查并给证据位置。')
    expect(text).not.toContain('你是 Router 主会话')
    // 子会话不渲染任务段与角色清单段（即便 roles 缓存里有值）
    expect(text).not.toContain('## 活跃任务')
    expect(text).not.toContain('角色模板（专业类型）')
    expect(text).not.toContain('主管')
  })

  it('子会话（kind=child 但职责缓存未命中）：两段都不渲染，不漏手册，也没有任务段与角色清单', () => {
    const entry = registerRow({
      dataDir: '/tmp/router-manual-child-cold',
      roles: { list: async () => [{ name: '主管', description: '拆解任务并派发汇总' }] },
      roleDuties: {
        get: () => undefined,
        refresh: async () => undefined,
        kind: () => 'child' as const,
      },
    })
    const text = entry.text({ agent: { id: 'child-session' } })
    expect(text).not.toContain('## 你的角色与职责')
    expect(text).not.toContain('## Router 手册')
    expect(text).not.toContain('## 活跃任务')
    expect(text).not.toContain('角色模板（专业类型）')
  })

  it('会话种类判据缺席（无 roleDuties 面）：两段都不渲染，不漏手册', () => {
    const entry = registerRow({ dataDir: '/tmp/router-manual-noduty', roles: { list: async () => [] } })
    const text = entry.text({ agent: { id: 'root-session' } })
    expect(text).not.toContain('## Router 手册')
  })
})

describe('buildCollaborationContext — 根会话信息按会话种类注入（rootSessionId）', () => {
  const MISLEADING = '不要把它当作 rootSessionId 使用'

  it('误导行已删：child/root/unknown/缺种类都不再出现「不是根会话（root）ID」那句', () => {
    for (const sessionKind of ['child', 'root', 'unknown', undefined] as const) {
      const out = buildCollaborationContext({ sessionId: 'sid', dataDir: '/data/plugin', sessionKind })
      expect(out).not.toContain(MISLEADING)
    }
  })

  it('child + 有 rootSessionId：注入根会话真值（含值本身、「你的根」与本会话 ID）', () => {
    const input = { sessionId: 'child-1', dataDir: '/data/plugin', sessionKind: 'child' as const, rootSessionId: 'root-abc-123' }
    const out = buildCollaborationContext(input)
    expect(out).toContain('根会话（rootSessionId）：root-abc-123（你的根；本会话 ID：child-1）')
    // 纯函数确定性：相同入参恒等输出
    expect(out).toBe(buildCollaborationContext(input))
  })

  it('root：注入「rootSessionId = 本会话 ID」与保存记录指引；不再让根会话「向上级询问」', () => {
    const out = buildCollaborationContext({
      sessionId: 'root-sess-9', dataDir: '/data/plugin',
      sessionKind: 'root',
    })
    expect(out).toContain('rootSessionId = 本会话 ID（root-sess-9）')
    expect(out).toContain('保存工作记录时用它做 rootSessionId')
    expect(out).not.toContain('向上级会话询问')
  })

  it('unknown：不注入根会话行；保留向上级询问的纪律与一句轻提示', () => {
    const out = buildCollaborationContext({
      sessionId: 'sid', dataDir: '/data/plugin',
      sessionKind: 'unknown',
    })
    expect(out).not.toContain('根会话（rootSessionId）：')
    expect(out).not.toContain('你是本任务树的根会话')
    expect(out).toContain('向上级会话询问')
    expect(out).toContain('根会话身份解析中，暂不可用')
  })

  it('child 但 rootSessionId 取不到：宁缺勿错，不注入根会话行，不臆造根', () => {
    const out = buildCollaborationContext({
      sessionId: 'child-2', dataDir: '/data/plugin',
      sessionKind: 'child',
    })
    expect(out).not.toContain('根会话（rootSessionId）：')
    expect(out).not.toContain('你是本任务树的根会话')
    expect(out).toContain('根会话身份解析中，暂不可用')
    expect(out).toContain('向上级会话询问')
    // 不把本会话 ID 冒充成根
    expect(out).not.toContain('child-2（你的根')
  })
})

describe('context row apply — 根会话 ID 接线（roleDuties.rootSessionId）', () => {
  interface CapturedEntry { name: string; order: number; text(assembly?: unknown): string }

  function registerRow(face: Record<string, unknown>): CapturedEntry {
    let captured: CapturedEntry | undefined
    contextApply(
      { systemPrompt: { context: (e: CapturedEntry) => { captured = e } }, routerCollaboration: face as never },
      { order: 100 } as never,
    )
    return captured!
  }

  it('子会话：text() 同步取 roleDuties.rootSessionId 并把值注入上下文', () => {
    const entry = registerRow({
      dataDir: '/tmp/router-rootid-child',
      roles: { list: async () => [] },
      roleDuties: {
        get: () => undefined,
        refresh: async () => undefined,
        kind: () => 'child' as const,
        rootSessionId: (sid: string) => (sid === 'child-1' ? 'root-e2e' : undefined),
      },
    })
    const text = entry.text({ agent: { id: 'child-1' } })
    expect(text).toContain('根会话（rootSessionId）：root-e2e（你的根；本会话 ID：child-1）')
    expect(text).not.toContain('向上级会话询问')
  })

  it('根会话：无绑定文件取不到 rootSessionId，上下文注入「rootSessionId = 本会话 ID」', () => {
    const entry = registerRow({
      dataDir: '/tmp/router-rootid-root',
      roles: { list: async () => [] },
      roleDuties: {
        get: () => undefined,
        refresh: async () => undefined,
        kind: () => 'root' as const,
        rootSessionId: () => undefined,
      },
    })
    const text = entry.text({ agent: { id: 'root-9' } })
    expect(text).toContain('rootSessionId = 本会话 ID（root-9）')
    expect(text).not.toContain('向上级会话询问')
  })

  it('roleDuties 面没有 rootSessionId 方法：不抛，按「取不到」渲染（宁缺勿错）', () => {
    const entry = registerRow({
      dataDir: '/tmp/router-rootid-absent',
      roles: { list: async () => [] },
      roleDuties: {
        get: () => undefined,
        refresh: async () => undefined,
        kind: () => 'unknown' as const,
      },
    })
    expect(() => entry.text({ agent: { id: 'sid' } })).not.toThrow()
    expect(entry.text({ agent: { id: 'sid' } })).toContain('根会话身份解析中，暂不可用')
  })

  it('roleDuties.rootSessionId 抛错：吞掉不穿透组装路径', () => {
    const entry = registerRow({
      dataDir: '/tmp/router-rootid-throw',
      roles: { list: async () => [] },
      roleDuties: {
        get: () => undefined,
        refresh: async () => undefined,
        kind: () => 'child' as const,
        rootSessionId: () => { throw new Error('io') },
      },
    })
    expect(() => entry.text({ agent: { id: 'child-x' } })).not.toThrow()
    expect(entry.text({ agent: { id: 'child-x' } })).toContain('根会话身份解析中，暂不可用')
  })
})
