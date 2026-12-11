/**
 * 模型能力级别面板（settings.models.footer 插槽，跨 provider 统一配置）组件测试。
 *
 * 口径（2026-12-09 起）：
 *  - 外层按 provider 分组（顺序 = entries 里 providers 出现顺序），标题行带占用/上限与并发输入；
 *  - 组内每个模型一行：模型名/模型 id + **该家**权重输入 + 能力级别下拉；
 *  - 能力级别按模型联动：改一条，所有 provider 分组里同名模型的行一起变；
 *  - 保存请求体：级别 `{ model, level }`、权重 `{ provider, model, weight }`、
 *    并发 `{ provider, limit }` / `{ default }`、启用（dsh-model-enable 的
 *    POST /model-enable/state）`{ action, provider[, model], enabled }`。
 *
 * 用 jsdom + React createRoot/act 渲染真组件（与 view.spec 同款范式，不引测试库）；
 * api 注入假实现。
 */

// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ModelLevelsPanel } from '../../src/client/model-levels-panel.tsx'
import type { CollaborationApi, CollaborationModelLevelsSnapshot, ModelEnableState } from '../../src/client/collaboration-api.ts'
import { EMPTY_CATALOG_REASON, PLUGIN_ENABLE_ROUTES, providerEnableAdapters, resetPluginEnableAdapters } from '../../src/client/provider-enable-sync.ts'

const COLLAPSED_STORAGE_KEY = 'router:model-levels:collapsed'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  // 面板测试不打真路由：12 家适配器重种成 404，缺席目录时仍画横条、勾选框禁用。
  providerEnableAdapters.clear()
  resetPluginEnableAdapters(async () => ({ ok: false, status: 404, json: async () => ({ ok: false }) }))
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  localStorage.clear()
  // 注册表是模块级共享状态：面板的 key 型种入会跨测试残留，这里清掉保持用例独立。
  providerEnableAdapters.clear()
  vi.restoreAllMocks()
})

/** 等微任务落定（让 useEffect 里的异步 reload 完成并 flush 渲染）。 */
async function flush(): Promise<void> {
  // 12 家插件适配器按顺序读状态，每家至少两跳；把微任务排空再断言。
  for (let i = 0; i < 40; i += 1) {
    await act(async () => { await Promise.resolve() })
  }
}

/** 挂载面板并等首次快照到位。 */
async function mount(api: CollaborationApi): Promise<void> {
  await act(async () => { root.render(createElement(ModelLevelsPanel, { api })) })
  await flush()
}

type FetchImpl = (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

/** 假 fetch：记录 PUT 调用，GET 按注入快照 / 状态应答。 */
function makeFetch(opts: {
  snapshot?: CollaborationModelLevelsSnapshot
  concurrency?: { path: string; default: number; limits: Record<string, number>; active: Record<string, number> }
  modelEnable?: ModelEnableState
  modelEnableStatus?: number
  modelEnablePutStatus?: number
  getStatus?: number
  putStatus?: number
}): {
  fetch: FetchImpl
  puts: Array<{ url: string; body: string }>
  gets: string[]
} {
  const puts: Array<{ url: string; body: string }> = []
  const gets: string[] = []
  let enableState: ModelEnableState = opts.modelEnable ?? {
    providers: [],
    disabled: { providers: [], models: [] },
    status: 'ok',
  }
  const fetchImpl = (async (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => {
    const url = String(input)
    if (url.endsWith('/model-enable/state')) {
      if (init?.body !== undefined) {
        puts.push({ url, body: init.body })
        const status = opts.modelEnablePutStatus ?? 200
        if (status < 200 || status >= 300) {
          return { ok: false, status, json: async () => ({ ok: false, code: 'IO_ERROR', error: 'enable boom' }) }
        }
        const action = JSON.parse(init.body) as { action: string; provider: string; model?: string; enabled: boolean }
        const view: ModelEnableState = {
          providers: enableState.providers,
          status: 'ok',
          disabled: {
            providers: action.action === 'set-provider'
              ? (action.enabled ? enableState.disabled.providers.filter((id) => id !== action.provider) : [...new Set([...enableState.disabled.providers, action.provider])])
              : enableState.disabled.providers,
            models: action.action === 'set-model' && action.model !== undefined
              ? (action.enabled ? enableState.disabled.models.filter((item) => !(item.provider === action.provider && item.model === action.model)) : [...enableState.disabled.models.filter((item) => !(item.provider === action.provider && item.model === action.model)), { provider: action.provider, model: action.model }])
              : enableState.disabled.models,
          },
        }
        enableState = view
        return { ok: true, status: 200, json: async () => ({ ok: true, view }) }
      }
      gets.push(url)
      const status = opts.modelEnableStatus ?? 200
      if (status < 200 || status >= 300) {
        return { ok: false, status, json: async () => ({ error: { code: 'NOT_FOUND', message: 'enable not ready' } }) }
      }
      return { ok: true, status, json: async () => ({ ok: true, ...enableState }) }
    }
    if (init?.body !== undefined) {
      puts.push({ url, body: init.body })
      const status = opts.putStatus ?? 200
      if (status < 200 || status >= 300) {
        return { ok: false, status, json: async () => ({ error: { code: 'IO_ERROR', message: 'boom' } }) }
      }
      const parsed = JSON.parse(init.body) as { model?: string; level?: 'high' | 'medium' | 'low'; weight?: number | null; default?: number; provider?: string; limit?: number | null }
      if (url.endsWith('/model-weights')) {
        return { ok: true, status: 200, json: async () => ({ entry: { provider: parsed.provider, model: parsed.model, weight: parsed.weight } }) }
      }
      if (url.endsWith('/provider-concurrency')) {
        return { ok: true, status: 200, json: async () => ({ default: parsed.default ?? 5, limits: parsed.provider !== undefined && parsed.limit !== null && parsed.limit !== undefined ? { [parsed.provider]: parsed.limit } : {} }) }
      }
      return { ok: true, status: 200, json: async () => ({ entry: { provider: '*', model: parsed.model, level: parsed.level, source: 'explicit' } }) }
    }
    gets.push(url)
    const status = opts.getStatus ?? 200
    if (url.endsWith('/provider-concurrency')) {
      const cc = opts.concurrency ?? { path: '/tmp/cc.json', default: 5, limits: {} as Record<string, number>, active: {} as Record<string, number> }
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => (status >= 200 && status < 300 ? cc : { error: { code: 'NOT_FOUND', message: 'not ready' } }),
      }
    }
    const snap = opts.snapshot ?? { path: undefined, catalogUnavailable: false, entries: [], problem: undefined }
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => (status >= 200 && status < 300 ? snap : { error: { code: 'NOT_FOUND', message: 'not ready' } }),
    }
  }) as FetchImpl
  return { fetch: fetchImpl, puts, gets }
}

/** 假 api：GET/PUT 复用注入的 fetchImpl（与真实 api 的校验口径一致）；其余给空壳。 */
function makeApi(fetchImpl: FetchImpl): CollaborationApi {
  return {
    readModelLevels: (async () => {
      const res = await fetchImpl('/router/collaboration/model-levels', { headers: { accept: 'application/json' } })
      const body = await res.json()
      if (!res.ok) {
        const err = (body as { error?: { message?: string } })?.error
        throw new Error(err?.message ?? `router: HTTP ${res.status}`)
      }
      if (body === null || typeof body !== 'object' || !Array.isArray((body as { entries?: unknown }).entries)) {
        throw new Error('router: model-levels response missing snapshot')
      }
      return body as CollaborationModelLevelsSnapshot
    }),
    saveModelLevel: (async (model: string, level: 'high' | 'medium' | 'low' | null) => {
      const res = await fetchImpl('/router/collaboration/model-levels', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, level }),
      })
      const body = await res.json() as { entry?: { level: 'high' | 'medium' | 'low'; source: 'explicit' | 'preset' | 'default' }; error?: { message?: string } }
      if (!res.ok || body.entry === undefined) throw new Error(body.error?.message ?? `router: HTTP ${res.status}`)
      return { level: body.entry.level, source: body.entry.source }
    }),
    saveModelWeight: (async (provider: string, model: string, weight: number | null) => {
      const res = await fetchImpl('/router/collaboration/model-weights', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, model, weight }),
      })
      const body = await res.json() as { entry?: { model: string; weight: number | null }; error?: { message?: string } }
      if (!res.ok || body.entry === undefined) throw new Error(body.error?.message ?? `router: HTTP ${res.status}`)
      return { model: body.entry.model, weight: body.entry.weight }
    }),
    readProviderConcurrency: (async () => {
      const res = await fetchImpl('/router/collaboration/provider-concurrency', { headers: { accept: 'application/json' } })
      const body = await res.json()
      if (!res.ok) {
        const err = (body as { error?: { message?: string } })?.error
        throw new Error(err?.message ?? `router: HTTP ${res.status}`)
      }
      return body as { path: string; default: number; limits: Record<string, number>; active: Record<string, number> }
    }),
    saveProviderConcurrencyDefault: (async (value: number) => {
      const res = await fetchImpl('/router/collaboration/provider-concurrency', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ default: value }),
      })
      const body = await res.json() as { default?: number; limits?: Record<string, number>; error?: { message?: string } }
      if (!res.ok || body.default === undefined) throw new Error(body.error?.message ?? `router: HTTP ${res.status}`)
      return { default: body.default, limits: body.limits ?? {} }
    }),
    saveProviderConcurrencyLimit: (async (provider: string, limit: number | null) => {
      const res = await fetchImpl('/router/collaboration/provider-concurrency', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, limit }),
      })
      const body = await res.json() as { default?: number; limits?: Record<string, number>; error?: { message?: string } }
      if (!res.ok || body.default === undefined) throw new Error(body.error?.message ?? `router: HTTP ${res.status}`)
      return { default: body.default, limits: body.limits ?? {} }
    }),
    readModelEnableState: (async () => {
      const res = await fetchImpl('/model-enable/state', { headers: { accept: 'application/json' } })
      const body = await res.json() as { ok?: boolean } & ModelEnableState & { error?: { message?: string } }
      if (!res.ok) throw new Error((body as { error?: { message?: string } })?.error?.message ?? `model-enable: HTTP ${res.status}`)
      if (body.ok !== true || !Array.isArray(body.providers)) throw new Error('model-enable: state response missing view')
      return { providers: body.providers, disabled: body.disabled, status: body.status } satisfies ModelEnableState
    }),
    saveModelEnableProvider: (async (provider: string, enabled: boolean) => {
      const res = await fetchImpl('/model-enable/state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'set-provider', provider, enabled }),
      })
      const body = await res.json() as { ok?: boolean; view?: ModelEnableState; error?: { message?: string } }
      if (!res.ok || body.ok !== true || body.view === undefined) throw new Error(body.error?.message ?? `model-enable: HTTP ${res.status}`)
      return body.view
    }),
    saveModelEnableModel: (async (provider: string, model: string, enabled: boolean) => {
      const res = await fetchImpl('/model-enable/state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'set-model', provider, model, enabled }),
      })
      const body = await res.json() as { ok?: boolean; view?: ModelEnableState; error?: { message?: string } }
      if (!res.ok || body.ok !== true || body.view === undefined) throw new Error(body.error?.message ?? `model-enable: HTTP ${res.status}`)
      return body.view
    }),
    listRoleProblems: async () => [],
    listRecords: async () => [],
    readRecord: async () => ({ record: {}, path: '' }),
    listRoles: async () => [],
    saveRole: async (input: { name: string; description: string }) => ({ id: 'x', name: input.name, description: input.description, createdAt: 1, updatedAt: 1 }),
    listModelCatalog: async () => ({ unavailable: true, providers: [] }),
    readRouterPrompt: async () => '',
    saveRouterPrompt: async (text: string) => text,
  } as unknown as CollaborationApi
}

/**
 * 快照：一行一个模型，providers 是全部提供它的家，weights 是各家的权重。
 * 分组顺序按 providers 出现顺序：deepseek → acp:zcode → acp:qwen-office → 未接入可路由目录。
 */
const SNAPSHOT: CollaborationModelLevelsSnapshot = {
  path: '/tmp/model-levels.json',
  catalogUnavailable: false,
  problem: undefined,
  entries: [
    { provider: 'deepseek', providers: ['deepseek'], providerName: 'DeepSeek', model: 'deepseek-chat', modelName: 'Chat', level: 'medium', source: 'preset', weight: 5, weights: { deepseek: 5 }, routable: true },
    { provider: 'deepseek', providers: ['deepseek'], providerName: 'DeepSeek', model: 'deepseek-reasoner', modelName: 'Reasoner', level: 'high', source: 'explicit', weight: 0, weights: { deepseek: 0 }, routable: true },
    { provider: 'acp:zcode', providers: ['acp:zcode', 'acp:qwen-office'], providerName: 'ZCode、千问办公', model: 'glm-4.6', modelName: 'GLM-4.6', level: 'low', source: 'default', weight: 8, weights: { 'acp:zcode': 8, 'acp:qwen-office': 2 }, routable: true },
    { provider: '', providers: [], providerName: 'ghost-model', model: 'ghost-model', modelName: 'Ghost', level: 'medium', source: 'explicit', weight: 5, weights: {}, routable: false },
  ],
}

const CC = {
  path: '/tmp/cc.json',
  default: 5,
  limits: { deepseek: 3 } as Record<string, number>,
  active: { deepseek: 3, 'acp:zcode': 1 } as Record<string, number>,
}

/** key 型 provider 启用清单：只有 deepseek 是 key 型（acp:zcode / acp:qwen-office 是模型行插件家）。 */
const ENABLE: ModelEnableState = {
  providers: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'Chat' }, { id: 'deepseek-reasoner', name: 'Reasoner' }] }],
  disabled: { providers: [], models: [{ provider: 'deepseek', model: 'deepseek-reasoner' }] },
  status: 'ok',
}

/** 某个 provider 分组。 */
function groupOf(provider: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-router-model-levels-group][data-router-model-levels-provider="${provider}"]`)
}

/** 某个 provider 卡片横条（每家一条，key 型与插件家底色不同）。 */
function providerBar(provider: string): HTMLElement | null {
  return groupOf(provider)?.querySelector<HTMLElement>('[data-router-model-levels-provider-bar]') ?? null
}

/** 某个 provider 卡片上的启用开关（每家都画；插件家禁用）。 */
function providerToggle(provider: string): HTMLInputElement | null {
  return groupOf(provider)?.querySelector<HTMLInputElement>(`input[data-router-model-enable-provider="${provider}"]`) ?? null
}

/** 某行上的模型启用勾选（仅 key 型 provider 才有）。 */
function modelCheckbox(provider: string, model: string): HTMLInputElement | null {
  return rowOf(provider, model)?.querySelector<HTMLInputElement>(`input[data-router-model-enable-model="${model}"][data-router-model-enable-model-provider="${provider}"]`) ?? null
}

/** 某个 provider 卡片收起/展开按钮。 */
function collapseButton(provider: string): HTMLButtonElement | null {
  return groupOf(provider)?.querySelector<HTMLButtonElement>(`button[data-router-model-levels-collapse="${provider}"]`) ?? null
}

/** 某个 provider 卡片的表头行（展开且有模型行才有）。 */
function headerOf(provider: string): HTMLElement | null {
  return groupOf(provider)?.querySelector<HTMLElement>('[data-router-model-levels-header]') ?? null
}

/** 点复选框（React 对 checkbox 的 onChange 走 click）。 */
async function clickCheckbox(box: HTMLInputElement): Promise<void> {
  await act(async () => {
    box.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
  })
  await flush()
}

/** 点普通按钮。 */
async function clickButton(button: HTMLElement): Promise<void> {
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
  })
  await flush()
}

/** 某个分组里的某个模型行。 */
function rowOf(provider: string, model: string): HTMLElement | null {
  return groupOf(provider)?.querySelector<HTMLElement>(`[data-router-model-levels-row][data-router-model-levels-model="${model}"]`) ?? null
}

/** 某行的级别下拉。 */
function levelSelect(provider: string, model: string): HTMLSelectElement | null {
  return rowOf(provider, model)?.querySelector<HTMLSelectElement>('select[data-router-model-levels-select]') ?? null
}

/** 某行的权重输入。 */
function weightInput(provider: string, model: string): HTMLInputElement | null {
  return rowOf(provider, model)?.querySelector<HTMLInputElement>('input[data-router-model-levels-weight]') ?? null
}

/** 输入搜索词并等渲染。 */
async function search(value: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>('[data-router-model-levels-search]')!
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await Promise.resolve()
  })
  await flush()
}

/** 给输入框设值并失焦（提交时机 = blur / Enter）。 */
async function setAndBlur(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('focusout', { bubbles: true }))
    await Promise.resolve()
  })
  await flush()
}

describe('ModelLevelsPanel — 按 provider 分组', () => {
  it('外层按 provider 分区，顺序按 entries 里 providers 出现顺序；组内是模型行', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    const groups = [...container.querySelectorAll<HTMLElement>('[data-router-model-levels-group]')]
    const ids = groups.map((group) => group.getAttribute('data-router-model-levels-provider'))
    // 目录里的家在前；已注册、但这份快照里没有的插件家接在后面（只有横条）。
    expect(ids.slice(0, 4)).toEqual(['deepseek', 'acp:zcode', 'acp:qwen-office', ''])
    expect(ids.slice(4)).toEqual(Object.keys(PLUGIN_ENABLE_ROUTES))
    expect(groupOf('deepseek')!.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(2)
    expect(groupOf('acp:zcode')!.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(1)
    expect(groupOf('acp:qwen-office')!.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(1)
    // 同一个模型在两家各出现一行。
    expect(rowOf('acp:zcode', 'glm-4.6')).not.toBeNull()
    expect(rowOf('acp:qwen-office', 'glm-4.6')).not.toBeNull()
    // 没有 provider 的旧版模型级标签落在「未接入可路由目录」。
    expect(groupOf('')!.textContent).toContain('未接入可路由目录')
    expect(rowOf('', 'ghost-model')).not.toBeNull()
  })

  it('provider 标题行：provider 名 + 占用/上限（满了标红注「满」）+ 该家并发输入', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    const deepseek = groupOf('deepseek')!
    expect(deepseek.querySelector('[data-router-model-levels-provider-name]')!.textContent).toBe('deepseek')
    const usage = deepseek.querySelector('[data-router-model-levels-usage]')!
    expect(usage.textContent).toContain('3/3')
    expect(usage.textContent).toContain('满')
    expect((usage as HTMLElement).style.color).toBe('rgb(185, 28, 28)')
    expect(deepseek.querySelector<HTMLInputElement>('input[data-router-model-levels-limit]')!.value).toBe('3')
    // 未单独设置的家按默认上限显示；没跑过也有 0/5。
    const qwen = groupOf('acp:qwen-office')!
    expect(qwen.querySelector('[data-router-model-levels-usage]')!.textContent).toContain('0/5')
    expect(qwen.querySelector<HTMLInputElement>('input[data-router-model-levels-limit]')!.value).toBe('5')
    // 没有 provider 的组没有并发输入。
    expect(groupOf('')!.querySelector('input[data-router-model-levels-limit]')).toBeNull()
  })

  it('模型行显示该家权重与该模型级别', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    expect(weightInput('acp:zcode', 'glm-4.6')!.value).toBe('8')
    expect(weightInput('acp:qwen-office', 'glm-4.6')!.value).toBe('2')
    expect(levelSelect('acp:zcode', 'glm-4.6')!.value).toBe('low')
    expect(levelSelect('acp:qwen-office', 'glm-4.6')!.value).toBe('low')
    // deepseek 的 0 权重照实显示。
    expect(weightInput('deepseek', 'deepseek-reasoner')!.value).toBe('0')
  })
})

describe('ModelLevelsPanel — 模型行表头', () => {
  it('key 型卡片有「启用」列表头；非 key 型没有；权重表头文字含 0–10', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    // key 型（deepseek）：表头带「启用」列。
    const ds = headerOf('deepseek')!
    expect(ds).not.toBeNull()
    expect(ds.textContent).toContain('启用')
    expect(ds.textContent).toContain('模型')
    expect(ds.textContent).toContain('权重 0–10')
    expect(ds.textContent).toContain('级别')
    // 非 key 型（acp:zcode / acp:qwen-office）：有表头但没有「启用」列。
    const zc = headerOf('acp:zcode')!
    expect(zc).not.toBeNull()
    expect(zc.textContent).not.toContain('启用')
    expect(zc.textContent).toContain('模型')
    expect(headerOf('acp:qwen-office')!.textContent).not.toContain('启用')
    // 未接入可路由目录组也有表头（有模型行），无启用列。
    expect(headerOf('')).not.toBeNull()
  })

  it('卡片收起后不渲染表头，展开后恢复', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    expect(headerOf('deepseek')).not.toBeNull()
    await clickButton(collapseButton('deepseek')!)
    expect(headerOf('deepseek')).toBeNull()
    await clickButton(collapseButton('deepseek')!)
    expect(headerOf('deepseek')).not.toBeNull()
  })
})

describe('ModelLevelsPanel — 能力级别按模型联动', () => {
  it('在 acp:zcode 改级别 → 所有分组里同名模型立刻显示新级别，PUT 体只有 { model, level }', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    const select = levelSelect('acp:zcode', 'glm-4.6')!
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    expect(rowOf('acp:zcode', 'glm-4.6')!.getAttribute('data-router-model-levels-level')).toBe('high')
    expect(rowOf('acp:qwen-office', 'glm-4.6')!.getAttribute('data-router-model-levels-level')).toBe('high')
    expect(levelSelect('acp:qwen-office', 'glm-4.6')!.value).toBe('high')
    const puts = f.puts.filter((put) => put.url.endsWith('/model-levels'))
    expect(puts).toHaveLength(1)
    expect(JSON.parse(puts[0]!.body)).toEqual({ model: 'glm-4.6', level: 'high' })
  })

  it('保存失败：所有分组里同名模型一起回滚并标 failed，重试成功后一起恢复', async () => {
    const baseFetch = makeFetch({ snapshot: SNAPSHOT, concurrency: CC }).fetch
    let failPut = true
    const flakyFetch = (async (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => {
      if (init?.body !== undefined && String(input).endsWith('/model-levels') && failPut) {
        return { ok: false, status: 500, json: async () => ({ error: { code: 'E', message: 'boom' } }) }
      }
      return baseFetch(input, init)
    }) as FetchImpl
    await mount(makeApi(flakyFetch))
    const select = levelSelect('acp:zcode', 'glm-4.6')!
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    for (const provider of ['acp:zcode', 'acp:qwen-office']) {
      const row = rowOf(provider, 'glm-4.6')!
      expect(row.getAttribute('data-router-model-levels-level')).toBe('low')
      expect(row.querySelector('[data-router-model-levels-save-failed]')).not.toBeNull()
    }
    failPut = false
    const retry = levelSelect('acp:qwen-office', 'glm-4.6')!
    await act(async () => {
      retry.value = 'high'
      retry.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    expect(rowOf('acp:zcode', 'glm-4.6')!.getAttribute('data-router-model-levels-level')).toBe('high')
    expect(rowOf('acp:qwen-office', 'glm-4.6')!.querySelector('[data-router-model-levels-save-failed]')).toBeNull()
  })
})

describe('ModelLevelsPanel — 权重按 provider 保存', () => {
  it('改某家权重 → PUT 体 { provider, model, weight }，另一家的权重不受影响', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    await setAndBlur(weightInput('acp:qwen-office', 'glm-4.6')!, '4')
    const puts = f.puts.filter((put) => put.url.endsWith('/model-weights'))
    expect(puts).toHaveLength(1)
    expect(JSON.parse(puts[0]!.body)).toEqual({ provider: 'acp:qwen-office', model: 'glm-4.6', weight: 4 })
    expect(weightInput('acp:qwen-office', 'glm-4.6')!.value).toBe('4')
    expect(weightInput('acp:zcode', 'glm-4.6')!.value).toBe('8')
  })

  it('非法权重（>10 / 非整数）不发 PUT，输入框拉回该家原值', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    await setAndBlur(weightInput('acp:zcode', 'glm-4.6')!, '11')
    expect(f.puts.filter((put) => put.url.endsWith('/model-weights'))).toHaveLength(0)
    expect(weightInput('acp:zcode', 'glm-4.6')!.value).toBe('8')
  })

  it('权重保存失败：该行标 failed、输入框回滚，可重试成功', async () => {
    const baseFetch = makeFetch({ snapshot: SNAPSHOT, concurrency: CC }).fetch
    let failPut = true
    const flakyFetch = (async (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => {
      if (init?.body !== undefined && String(input).endsWith('/model-weights') && failPut) {
        return { ok: false, status: 500, json: async () => ({ error: { code: 'E', message: 'boom' } }) }
      }
      return baseFetch(input, init)
    }) as FetchImpl
    await mount(makeApi(flakyFetch))
    await setAndBlur(weightInput('acp:qwen-office', 'glm-4.6')!, '3')
    const row = rowOf('acp:qwen-office', 'glm-4.6')!
    expect(row.querySelector('[data-router-model-levels-weight-failed]')).not.toBeNull()
    expect(weightInput('acp:qwen-office', 'glm-4.6')!.getAttribute('aria-invalid')).toBe('true')
    expect(weightInput('acp:qwen-office', 'glm-4.6')!.value).toBe('2')
    failPut = false
    await setAndBlur(weightInput('acp:qwen-office', 'glm-4.6')!, '4')
    expect(rowOf('acp:qwen-office', 'glm-4.6')!.querySelector('[data-router-model-levels-weight-failed]')).toBeNull()
  })
})

describe('ModelLevelsPanel — 并发保存', () => {
  it('顶部默认并发上限 → PUT 体 { default }，随后重拉快照', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    const input = container.querySelector<HTMLInputElement>('input[data-router-provider-concurrency-default]')!
    expect(input.value).toBe('5')
    await setAndBlur(input, '8')
    const puts = f.puts.filter((put) => put.url.endsWith('/provider-concurrency'))
    expect(puts).toHaveLength(1)
    expect(JSON.parse(puts[0]!.body)).toEqual({ default: 8 })
    // PUT 后重拉：并发 GET 至少两次（挂载 + 重拉）。
    expect(f.gets.filter((url) => url.endsWith('/provider-concurrency')).length).toBeGreaterThanOrEqual(2)
  })

  it('provider 行的并发输入 → PUT 体 { provider, limit }，随后重拉快照', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    await setAndBlur(groupOf('acp:zcode')!.querySelector<HTMLInputElement>('input[data-router-model-levels-limit]')!, '4')
    const puts = f.puts.filter((put) => put.url.endsWith('/provider-concurrency'))
    expect(puts).toHaveLength(1)
    expect(JSON.parse(puts[0]!.body)).toEqual({ provider: 'acp:zcode', limit: 4 })
    expect(f.gets.filter((url) => url.endsWith('/provider-concurrency')).length).toBeGreaterThanOrEqual(2)
  })

  it('并发快照读取失败 → 顶部给错误提示与重试，模型分组照常显示', async () => {
    const baseFetch = makeFetch({ snapshot: SNAPSHOT }).fetch
    const failingCcFetch = (async (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => {
      if (init?.body === undefined && String(input).endsWith('/provider-concurrency')) {
        return { ok: false, status: 500, json: async () => ({ error: { code: 'E', message: 'cc boom' } }) }
      }
      return baseFetch(input, init)
    }) as FetchImpl
    await mount(makeApi(failingCcFetch))
    expect(container.querySelector('[data-router-provider-concurrency-error]')).not.toBeNull()
    expect(container.textContent).toContain('cc boom')
    expect(container.querySelectorAll('[data-router-model-levels-group]')).toHaveLength(4 + Object.keys(PLUGIN_ENABLE_ROUTES).length)
    // 并发不可用时标题行只显示 provider，不画输入。
    expect(groupOf('deepseek')!.querySelector('input[data-router-model-levels-limit]')).toBeNull()
  })
})

describe('ModelLevelsPanel — 搜索、筛选与降级提示', () => {
  it('关键字搜索命中模型名 / 模型 id', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    await search('reasoner')
    expect(container.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(1)
    expect(rowOf('deepseek', 'deepseek-reasoner')).not.toBeNull()
  })

  it('关键字搜索命中 provider，只留该家的行', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    await search('qwen')
    expect(container.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(1)
    expect(groupOf('acp:zcode')).toBeNull()
    expect(rowOf('acp:qwen-office', 'glm-4.6')).not.toBeNull()
  })

  it('按级别筛选只留该级别模型（同名模型在各地的行一起留）', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    const filter = container.querySelector<HTMLSelectElement>('[data-router-model-levels-filter]')!
    await act(async () => {
      filter.value = 'low'
      filter.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    expect(container.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(2)
    expect(rowOf('acp:zcode', 'glm-4.6')).not.toBeNull()
    expect(rowOf('acp:qwen-office', 'glm-4.6')).not.toBeNull()
    expect(container.textContent).not.toContain('Chat')
  })

  it('快照 problem（坏文件）→ 面板内可见提示', async () => {
    const f = makeFetch({ snapshot: { path: '/x', catalogUnavailable: false, entries: [], problem: '标签文件不是合法 JSON' }, concurrency: CC })
    await mount(makeApi(f.fetch))
    expect(container.textContent).toContain('标签文件不是合法 JSON')
  })

  it('router 未就绪（GET 404）→ 给一条说明，不画下拉，不崩', async () => {
    const f = makeFetch({ getStatus: 404 })
    await mount(makeApi(f.fetch))
    expect(container.textContent).toContain('读取失败')
    expect(container.querySelector('select[aria-label^="能力级别"]')).toBeNull()
  })

  it('刷新按钮重拉能力级别与并发两份快照', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    const before = f.gets.length
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-router-model-levels-refresh]')!.dispatchEvent(new Event('click', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    expect(f.gets.length).toBeGreaterThanOrEqual(before + 2)
  })
})

describe('ModelLevelsPanel — key 型 provider 的启用开关与模型勾选', () => {
  it('key 型卡片启用开关可用且带模型勾选（按禁用清单显示）；插件家勾选框画出来但禁用（第二批接入）', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    // key 型（deepseek）：有开关、有模型勾选；模型按 disabled.models 显示。
    expect(providerToggle('deepseek')).not.toBeNull()
    expect(providerToggle('deepseek')!.checked).toBe(true)
    expect(providerToggle('deepseek')!.disabled).toBe(false)
    expect(modelCheckbox('deepseek', 'deepseek-chat')!.checked).toBe(true)
    expect(modelCheckbox('deepseek', 'deepseek-reasoner')!.checked).toBe(false)
    // 插件家（acp:zcode / acp:qwen-office）：路由读不到（测试环境未装）→ 勾选框按家禁用。
    expect(providerToggle('acp:zcode')!.disabled).toBe(true)
    expect(providerToggle('acp:zcode')!.title).toContain('该插件未安装或接口不可用')
    expect(providerToggle('acp:qwen-office')!.disabled).toBe(true)
    expect(modelCheckbox('acp:zcode', 'glm-4.6')).toBeNull()
    expect(modelCheckbox('acp:qwen-office', 'glm-4.6')).toBeNull()
    expect(weightInput('acp:zcode', 'glm-4.6')).not.toBeNull()
    expect(levelSelect('acp:zcode', 'glm-4.6')).not.toBeNull()
    expect(collapseButton('acp:zcode')).not.toBeNull()
    // 未接入可路由目录的兜底组不画启用勾选框（现状保持）。
    expect(providerToggle('')).toBeNull()
  })

  it('provider 横条：每家一条，key 型淡蓝与插件家淡黄两种底色不同', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    expect(providerBar('deepseek')).not.toBeNull()
    expect(providerBar('acp:zcode')).not.toBeNull()
    const keyColor = providerBar('deepseek')!.style.background
    const pluginColor = providerBar('acp:zcode')!.style.background
    expect(keyColor).not.toBe(pluginColor)
    expect(keyColor).not.toBe('')
    // 横条上内容齐：勾选框 + 名称 + 并发占用 + 并发输入 + 收起按钮。
    const bar = providerBar('deepseek')!
    expect(bar.querySelector('input[data-router-model-enable-provider="deepseek"]')).not.toBeNull()
    expect(bar.querySelector('[data-router-model-levels-provider-name]')).not.toBeNull()
    expect(bar.querySelector('[data-router-provider-concurrency-usage]')).not.toBeNull()
    expect(bar.querySelector('input[data-router-model-levels-limit]')).not.toBeNull()
    expect(bar.querySelector('button[data-router-model-levels-collapse="deepseek"]')).not.toBeNull()
  })

  it('模型列表表头与数据行共用同一套 grid 列，表头带浅背景色', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    const header = headerOf('deepseek')!
    expect(header.style.background).not.toBe('')
    const grid = header.style.gridTemplateColumns
    expect(grid).not.toBe('')
    for (const model of ['deepseek-chat', 'deepseek-reasoner']) {
      expect(rowOf('deepseek', model)!.style.gridTemplateColumns).toBe(grid)
    }
    // 非 key 型（acp:zcode）的表头与行也对齐（少一列启用）。
    const zcGrid = headerOf('acp:zcode')!.style.gridTemplateColumns
    expect(zcGrid).not.toBe(grid)
    expect(rowOf('acp:zcode', 'glm-4.6')!.style.gridTemplateColumns).toBe(zcGrid)
  })

  it('点 provider 启用开关 → POST 体 { action:"set-provider", provider, enabled:false }', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    await clickCheckbox(providerToggle('deepseek')!)
    const puts = f.puts.filter((put) => put.url.endsWith('/model-enable/state'))
    expect(puts).toHaveLength(1)
    expect(JSON.parse(puts[0]!.body)).toEqual({ action: 'set-provider', provider: 'deepseek', enabled: false })
    expect(providerToggle('deepseek')!.checked).toBe(false)
  })

  it('provider 被禁用时模型行勾选置灰但保留原值（不发请求）', async () => {
    const f = makeFetch({
      snapshot: SNAPSHOT,
      concurrency: CC,
      modelEnable: { ...ENABLE, disabled: { providers: ['deepseek'], models: [{ provider: 'deepseek', model: 'deepseek-reasoner' }] } },
    })
    await mount(makeApi(f.fetch))
    expect(providerToggle('deepseek')!.checked).toBe(false)
    // 模型行照常渲染；勾选置灰，值按模型级禁用清单保留。
    const chat = modelCheckbox('deepseek', 'deepseek-chat')!
    const reasoner = modelCheckbox('deepseek', 'deepseek-reasoner')!
    expect(chat.disabled).toBe(true)
    expect(chat.checked).toBe(true)
    expect(reasoner.disabled).toBe(true)
    expect(reasoner.checked).toBe(false)
  })

  it('点模型勾选 → POST 体 { action:"set-model", provider, model, enabled:true }', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    await clickCheckbox(modelCheckbox('deepseek', 'deepseek-reasoner')!)
    const puts = f.puts.filter((put) => put.url.endsWith('/model-enable/state'))
    expect(puts).toHaveLength(1)
    expect(JSON.parse(puts[0]!.body)).toEqual({ action: 'set-model', provider: 'deepseek', model: 'deepseek-reasoner', enabled: true })
    expect(modelCheckbox('deepseek', 'deepseek-reasoner')!.checked).toBe(true)
  })

  it('/model-enable/state 读取失败 → 面板提示与重试可用，Router 数据照常显示，不画启用控件', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnableStatus: 500 })
    await mount(makeApi(f.fetch))
    expect(container.querySelector('[data-router-model-enable-error]')).not.toBeNull()
    expect(container.textContent).toContain('启用状态读取失败')
    // 状态读不到时 key 型无从判定：deepseek 按插件家口径画禁用勾选框。
    expect(providerToggle('deepseek')!.disabled).toBe(true)
    expect(modelCheckbox('deepseek', 'deepseek-chat')).toBeNull()
    // Router 自己的数据不受影响：分组与行照常。
    expect(container.querySelectorAll('[data-router-model-levels-group]')).toHaveLength(4 + Object.keys(PLUGIN_ENABLE_ROUTES).length)
    expect(rowOf('deepseek', 'deepseek-chat')).not.toBeNull()
    expect(rowOf('acp:zcode', 'glm-4.6')).not.toBeNull()
  })

  it('启用开关保存失败：回滚（勾选回到原值）、卡片标 failed 可重试', async () => {
    const baseFetch = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE }).fetch
    let failPut = true
    const flakyFetch = (async (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => {
      if (init?.body !== undefined && String(input).endsWith('/model-enable/state') && failPut) {
        return { ok: false, status: 500, json: async () => ({ ok: false, code: 'E', error: 'enable boom' }) }
      }
      return baseFetch(input, init)
    }) as FetchImpl
    const puts: Array<{ url: string; body: string }> = []
    await mount(makeApi((async (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => {
      if (init?.body !== undefined) puts.push({ url: String(input), body: init.body })
      return flakyFetch(input, init)
    }) as FetchImpl))
    await clickCheckbox(providerToggle('deepseek')!)
    // 回滚：开关回到启用；卡片标红可重试。
    expect(providerToggle('deepseek')!.checked).toBe(true)
    expect(groupOf('deepseek')!.querySelector('[data-router-model-enable-provider-failed]')).not.toBeNull()
    // 失败只影响这一处：级别 / 权重控件照常，别的卡片不受影响。
    expect(levelSelect('deepseek', 'deepseek-chat')).not.toBeNull()
    expect(groupOf('acp:zcode')!.querySelector('[data-router-model-enable-provider-failed]')).toBeNull()
    failPut = false
    await clickCheckbox(providerToggle('deepseek')!)
    expect(providerToggle('deepseek')!.checked).toBe(false)
    expect(groupOf('deepseek')!.querySelector('[data-router-model-enable-provider-failed]')).toBeNull()
  })

  it('模型启用保存失败：该行勾选回滚、行标 failed 可重试', async () => {
    const baseFetch = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE }).fetch
    let failPut = true
    const flakyFetch = (async (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => {
      if (init?.body !== undefined && String(input).endsWith('/model-enable/state') && failPut) {
        return { ok: false, status: 500, json: async () => ({ ok: false, code: 'E', error: 'enable boom' }) }
      }
      return baseFetch(input, init)
    }) as FetchImpl
    await mount(makeApi(flakyFetch))
    await clickCheckbox(modelCheckbox('deepseek', 'deepseek-reasoner')!)
    const row = rowOf('deepseek', 'deepseek-reasoner')!
    expect(modelCheckbox('deepseek', 'deepseek-reasoner')!.checked).toBe(false)
    expect(row.querySelector('[data-router-model-enable-save-failed]')).not.toBeNull()
    expect(modelCheckbox('deepseek', 'deepseek-reasoner')!.getAttribute('aria-invalid')).toBe('true')
    // 同卡片其它行不受影响。
    expect(rowOf('deepseek', 'deepseek-chat')!.querySelector('[data-router-model-enable-save-failed]')).toBeNull()
    failPut = false
    await clickCheckbox(modelCheckbox('deepseek', 'deepseek-reasoner')!)
    expect(modelCheckbox('deepseek', 'deepseek-reasoner')!.checked).toBe(true)
    expect(rowOf('deepseek', 'deepseek-reasoner')!.querySelector('[data-router-model-enable-save-failed]')).toBeNull()
  })
})

describe('ModelLevelsPanel — 卡片收起/展开（localStorage 记忆）', () => {
  it('收起后不渲染该卡片的模型行、不发任何请求；展开后恢复', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    expect(groupOf('deepseek')!.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(2)
    const putsBefore = f.puts.length
    const getsBefore = f.gets.length
    await clickButton(collapseButton('deepseek')!)
    // 不渲染模型行；标题行（占用/上限、并发输入、开关）还在。
    expect(groupOf('deepseek')!.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(0)
    expect(providerToggle('deepseek')).not.toBeNull()
    expect(groupOf('deepseek')!.querySelector<HTMLInputElement>('input[data-router-model-levels-limit]')).not.toBeNull()
    expect(collapseButton('deepseek')!.textContent).toBe('展开')
    // 没有发出任何请求。
    expect(f.puts.length).toBe(putsBefore)
    expect(f.gets.length).toBe(getsBefore)
    // 其它卡片不受影响。
    expect(groupOf('acp:zcode')!.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(1)
    // 展开后恢复。
    await clickButton(collapseButton('deepseek')!)
    expect(groupOf('deepseek')!.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(2)
  })

  it('收起状态写入 localStorage（router 前缀键），重新打开面板按记忆恢复；没记忆默认展开', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE })
    // 没记忆 → 默认展开。
    await mount(makeApi(f.fetch))
    expect(groupOf('deepseek')!.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(2)
    await clickButton(collapseButton('deepseek')!)
    expect(localStorage.getItem(COLLAPSED_STORAGE_KEY)).toBe(JSON.stringify(['deepseek']))
    // 重新挂载（模拟重开面板）：按记忆恢复收起。
    await act(async () => { root.render(createElement(ModelLevelsPanel, { api: makeApi(f.fetch) })) })
    await flush()
    expect(groupOf('deepseek')!.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(0)
    expect(collapseButton('deepseek')!.textContent).toBe('展开')
    // 展开后记忆更新（移出收起清单）。
    await clickButton(collapseButton('deepseek')!)
    expect(localStorage.getItem(COLLAPSED_STORAGE_KEY)).toBe(JSON.stringify([]))
    expect(groupOf('deepseek')!.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(2)
  })

  it('localStorage 里损坏的记忆按默认展开处理，不崩', async () => {
    localStorage.setItem(COLLAPSED_STORAGE_KEY, '{not json')
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    expect(groupOf('deepseek')!.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(2)
  })
})

describe('ModelLevelsPanel — key 型 provider 缺席模型目录时仍可开关', () => {
  it('启用清单里的 provider 即使没有模型条目，也画卡片与启用开关（并标注未接入目录）', async () => {
    // 现场：如果只在「模型目录里有的 provider」上画卡片，一个暂时不在目录里的 key 型 provider
    // 会连同它的启用开关一起消失，用户再也没法把它打开回来。
    const SNAPSHOT_WITHOUT_KEY: CollaborationModelLevelsSnapshot = {
      path: '/tmp/model-levels.json',
      catalogUnavailable: false,
      problem: undefined,
      entries: [
        { provider: 'deepseek', providers: ['deepseek'], providerName: 'DeepSeek', model: 'deepseek-chat', modelName: 'Chat', level: 'medium', source: 'preset', weight: 5, weights: { deepseek: 5 }, routable: true },
      ],
    }
    const ENABLE = {
      providers: [{ id: 'iquest', name: 'IQuest', models: [{ id: 'IQuest-Q1', name: 'IQuest-Q1' }] }],
      disabled: { providers: [] as string[], models: [] as Array<{ provider: string; model: string }> },
      status: 'ok' as const,
    }
    const f = makeFetch({ snapshot: SNAPSHOT_WITHOUT_KEY, concurrency: { path: '/tmp/cc.json', default: 5, limits: {}, active: {} }, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    const card = container.querySelector('[data-router-model-levels-provider="iquest"]')
    expect(card).toBeTruthy()
    const toggle = card!.querySelector('input[data-router-model-enable-provider="iquest"]') as HTMLInputElement
    expect(toggle).toBeTruthy()
    expect(toggle.checked).toBe(true)
  })
})

describe('ModelLevelsPanel — key 型 provider 缺席目录时也能设并发与权重', () => {
  it('没有目录条目时：卡片画并发输入，模型行来自启用清单且能改权重', async () => {
    const SNAP: CollaborationModelLevelsSnapshot = {
      path: '/tmp/model-levels.json',
      catalogUnavailable: false,
      problem: undefined,
      entries: [
        { provider: 'deepseek', providers: ['deepseek'], providerName: 'DeepSeek', model: 'deepseek-chat', modelName: 'Chat', level: 'medium', source: 'preset', weight: 5, weights: { deepseek: 5 }, routable: true },
      ],
    }
    const ENABLE = {
      providers: [{ id: 'iquest', name: 'IQuest', models: [{ id: 'IQuest-Q1', name: 'IQuest-Q1' }] }],
      disabled: { providers: [] as string[], models: [] as Array<{ provider: string; model: string }> },
      status: 'ok' as const,
    }
    const f = makeFetch({ snapshot: SNAP, concurrency: { path: '/tmp/cc.json', default: 5, limits: {}, active: {} }, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    const card = groupOf('iquest')!
    // 并发输入在卡片标题行上
    const limit = card.querySelector<HTMLInputElement>('input[data-router-model-levels-limit]')
    expect(limit).toBeTruthy()
    expect(limit!.value).toBe('5')
    // 模型行来自启用清单，且有权重输入
    const weight = card.querySelector<HTMLInputElement>('input[data-router-model-levels-weight]')
    expect(weight).toBeTruthy()
    expect(weight!.value).toBe('5')
  })
})

describe('ModelLevelsPanel — 插件家启用同步（第二轮）', () => {
  it('注册表有条目的插件家：勾选框可用、半选渲染、保存走适配器并触发目录刷新', async () => {
    const saves: boolean[] = []
    let state: boolean | 'partial' = 'partial'
    providerEnableAdapters.set('acp:zcode', {
      load: async () => state,
      save: async (enabled) => { saves.push(enabled); state = enabled },
    })
    try {
      const refreshes: number[] = []
      const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
      await act(async () => { root.render(createElement(ModelLevelsPanel, { api: makeApi(f.fetch), onRefreshCatalog: () => { refreshes.push(1) } })) })
      await flush()
      const toggle = providerToggle('acp:zcode')!
      expect(toggle.disabled).toBe(false)
      expect(toggle.indeterminate).toBe(true)
      await clickCheckbox(toggle)
      expect(saves).toEqual([true])
      expect(providerToggle('acp:zcode')!.checked).toBe(true)
      expect(providerToggle('acp:zcode')!.indeterminate).toBe(false)
      expect(refreshes).toHaveLength(1)
    } finally {
      providerEnableAdapters.delete('acp:zcode')
    }
  })

  it('插件家保存失败：勾选回滚，横条下写出原因', async () => {
    providerEnableAdapters.set('acp:zcode', {
      load: async () => false,
      save: async () => { throw new Error('boom') },
    })
    try {
      const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
      await mount(makeApi(f.fetch))
      const toggle = providerToggle('acp:zcode')!
      expect(toggle.disabled).toBe(false)
      await clickCheckbox(toggle)
      expect(providerToggle('acp:zcode')!.checked).toBe(false)
      const failed = groupOf('acp:zcode')!.querySelector('[data-router-model-enable-provider-failed]')
      expect(failed).not.toBeNull()
      expect(failed!.textContent).toContain('boom')
      expect(failed!.textContent).toContain('已回滚')
      // 别的插件家照常（qwen-office 无条目 → 路由读不到 → 按家禁用）。
      expect(providerToggle('acp:qwen-office')!.disabled).toBe(true)
    } finally {
      providerEnableAdapters.delete('acp:zcode')
    }
  })

  it('目录里没有的插件家仍画横条；接口 404 时勾选框禁用', async () => {
    // beforeEach 把 12 家重种成 404。快照里没有 acp:acp-trae-cn，卡片仍应在。
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC, modelEnable: ENABLE })
    await mount(makeApi(f.fetch))
    const card = groupOf('acp:acp-trae-cn')
    expect(card).not.toBeNull()
    expect(card!.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(0)
    const toggle = providerToggle('acp:acp-trae-cn')!
    expect(toggle.disabled).toBe(true)
    expect(toggle.title).toContain('该插件未安装或接口不可用')
    expect(card!.querySelector('[data-router-model-levels-provider-name]')).not.toBeNull()
    expect(card!.querySelector('button[data-router-model-levels-collapse="acp:acp-trae-cn"]')).not.toBeNull()
  })

  it('清单为空时勾选框禁用，并注明拿不到清单', async () => {
    providerEnableAdapters.set('acp:zcode', {
      load: async () => ({ unavailable: true, reason: EMPTY_CATALOG_REASON }),
      save: async () => { throw new Error('should not save') },
    })
    try {
      const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
      await mount(makeApi(f.fetch))
      const toggle = providerToggle('acp:zcode')!
      expect(toggle.disabled).toBe(true)
      expect(toggle.checked).toBe(false)
      expect(toggle.title).toContain(EMPTY_CATALOG_REASON)
    } finally {
      providerEnableAdapters.delete('acp:zcode')
    }
  })
})
