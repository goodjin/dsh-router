/**
 * 插件家启用同步适配器单测（第二轮）：统一「主动勾选才可用」语义下的各家载荷形状。
 * 全部走注入的 fetchImpl，不碰网络。
 */
import { describe, expect, it } from 'vitest'

import { PLUGIN_ENABLE_ROUTES, pluginEnableAdapter } from '../../src/client/provider-enable-sync.ts'

type RecordedCall = { readonly path: string; readonly method?: string; readonly body?: string }

/** 假 fetch：按 path 前缀应答，记录全部调用。 */
function makeFetch(routes: Readonly<Record<string, unknown | ((init: { method?: string; body?: string }) => unknown)>>): {
  fetch: Parameters<typeof pluginEnableAdapter>[0]
  calls: RecordedCall[]
} {
  const calls: RecordedCall[] = []
  const fetchImpl = (async (input: string, init?: { method?: string; body?: string }) => {
    const path = String(input)
    calls.push({ path, method: init?.method, body: init?.body })
    const route = routes[path]
    if (route === undefined) return { ok: false, status: 404, json: async () => ({ ok: false, error: 'nope' }) }
    const value = typeof route === 'function' ? (route as (init: { method?: string; body?: string }) => unknown)(init ?? {}) : route
    return { ok: true, status: 200, json: async () => value }
  }) as Parameters<typeof pluginEnableAdapter>[0]
  return { fetch: fetchImpl, calls }
}

describe('provider-enable-sync — 插件家适配器', () => {
  it('路由表覆盖 12 家插件 provider', () => {
    expect(Object.keys(PLUGIN_ENABLE_ROUTES)).toHaveLength(12)
  })

  it('ids 派（trae-cn）：load 三态；勾上 POST 显式全量、取消 POST 空名单', async () => {
    let selected: string[] = ['a']
    const { fetch, calls } = makeFetch({
      '/trae-cn/selection': (init: { method?: string; body?: string }) => {
        if (init.method === 'POST') {
          selected = (JSON.parse(init.body ?? '{}') as { ids: string[] }).ids
          return { ok: true, scope: 'acp-trae-cn', selected }
        }
        return { ok: true, models: [{ id: 'a' }, { id: 'b' }], selected }
      },
    })
    const adapter = pluginEnableAdapter(fetch, PLUGIN_ENABLE_ROUTES['acp:acp-trae-cn']!)
    expect(await adapter.load()).toBe('partial')
    await adapter.save(true)
    await adapter.save(false)
    const posts = calls.filter((call) => call.method === 'POST')
    expect(JSON.parse(posts[0]!.body!)).toEqual({ ids: ['a', 'b'] })
    expect(JSON.parse(posts[1]!.body!)).toEqual({ ids: [] })
  })

  it('visible 派（codex）：关 = POST {visible:false}；开 = 先 {visible:true} 再显式全量 ids', async () => {
    let hidden = false
    let selected: string[] = ['a']
    const { fetch, calls } = makeFetch({
      '/acp-codex/models': (init: { method?: string; body?: string }) => {
        if (init.method === 'POST') {
          const body = JSON.parse(init.body ?? '{}') as { visible?: boolean; ids?: string[] }
          if (typeof body.visible === 'boolean') hidden = !body.visible
          if (Array.isArray(body.ids)) selected = body.ids
          return { ok: true }
        }
        return { ok: true, models: [{ id: 'a' }, { id: 'b' }], selected, hidden, default: ['a', 'b'] }
      },
    })
    const adapter = pluginEnableAdapter(fetch, PLUGIN_ENABLE_ROUTES['acp:acp-codex-global']!)
    expect(await adapter.load()).toBe('partial')
    await adapter.save(false)
    await adapter.save(true)
    const bodies = calls.filter((call) => call.method === 'POST').map((call) => JSON.parse(call.body!) as Record<string, unknown>)
    expect(bodies[0]).toEqual({ visible: false })
    expect(bodies[1]).toEqual({ visible: true })
    expect(bodies[2]).toEqual({ ids: ['a', 'b'] })
  })

  it('hidden 派（qoder 系）：一条 POST 同时给死 {ids, hidden}', async () => {
    const { fetch, calls } = makeFetch({
      '/acp-agent/qoder-global/models': { ok: true, models: [{ id: 'a' }, { id: 'b' }], selected: ['a'], hidden: false },
    })
    const adapter = pluginEnableAdapter(fetch, PLUGIN_ENABLE_ROUTES['acp:acp-qoder-global']!)
    expect(await adapter.load()).toBe('partial')
    await adapter.save(true)
    const posts = calls.filter((call) => call.method === 'POST')
    expect(JSON.parse(posts[0]!.body!)).toEqual({ ids: ['a', 'b'], hidden: false })
  })

  it('opencode 黑名单派：groupOff = 全不选；取消 = POST {ids:[]}（groupOff 全隐藏）', async () => {
    let groupOff = false
    const { fetch, calls } = makeFetch({
      '/dsh-opencode/models': (init: { method?: string; body?: string }) => {
        if (init.method === 'POST') {
          const ids = (JSON.parse(init.body ?? '{}') as { ids: string[] }).ids
          groupOff = ids.length === 0
          return { ok: true }
        }
        return { ok: true, models: [{ id: 'a' }, { id: 'b' }], selected: groupOff ? [] : ['a', 'b'], groupOff, stale: false, fetchedAt: 1 }
      },
    })
    const adapter = pluginEnableAdapter(fetch, PLUGIN_ENABLE_ROUTES['acp:opencode-global']!)
    expect(await adapter.load()).toBe(true)
    await adapter.save(false)
    expect(await adapter.load()).toBe(false)
    const post = calls.find((call) => call.method === 'POST')!
    expect(JSON.parse(post.body!)).toEqual({ ids: [] })
  })

  it('openrouter：全量 = declared 并上 models（GET 的 models 只是增选）', async () => {
    const { fetch, calls } = makeFetch({
      '/openrouter/selection': (init: { method?: string; body?: string }) => {
        if (init.method === 'POST') return { ok: true, scope: 'acp-openrouter', selected: (JSON.parse(init.body ?? '{}') as { ids: string[] }).ids }
        return { ok: true, declared: [{ id: 'd1' }], models: [{ id: 'm1' }], selected: ['d1'] }
      },
    })
    const adapter = pluginEnableAdapter(fetch, PLUGIN_ENABLE_ROUTES['acp:acp-openrouter']!)
    expect(await adapter.load()).toBe('partial')
    await adapter.save(true)
    const bodies = calls.filter((call) => call.method === 'POST').map((call) => JSON.parse(call.body!) as Record<string, unknown>)
    expect(bodies[0]).toEqual({ visible: true })
    expect(bodies[1]).toEqual({ ids: ['d1', 'm1'] })
  })

  it('antigravity：POST 传 GET 给的折叠行 id（路由侧自己展开成 wire id）', async () => {
    const { fetch, calls } = makeFetch({
      '/acp-antigravity/models': { ok: true, models: [{ id: 'gemini-4-neon' }], selected: [], default: ['gemini-4-neon'] },
    })
    const adapter = pluginEnableAdapter(fetch, PLUGIN_ENABLE_ROUTES['acp:acp-antigravity']!)
    expect(await adapter.load()).toBe(false)
    await adapter.save(true)
    const post = calls.find((call) => call.method === 'POST')!
    expect(JSON.parse(post.body!)).toEqual({ ids: ['gemini-4-neon'] })
  })

  it('404 / ok:false → load 抛错（面板据此按家禁用）', async () => {
    const { fetch } = makeFetch({})
    const adapter = pluginEnableAdapter(fetch, PLUGIN_ENABLE_ROUTES['acp:acp-minimax']!)
    await expect(adapter.load()).rejects.toThrow('not-installed')
  })

  it('minimax/zcode 的迁移 notice 字段不影响取实际状态', async () => {
    const { fetch } = makeFetch({
      '/minimax/selection': { ok: true, notice: 'blocked-merged', models: [{ id: 'a' }, { id: 'b' }], selected: ['a', 'b'] },
    })
    const adapter = pluginEnableAdapter(fetch, PLUGIN_ENABLE_ROUTES['acp:acp-minimax']!)
    expect(await adapter.load()).toBe(true)
  })
})
