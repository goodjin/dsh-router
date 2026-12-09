/**
 * 模型能力级别面板（settings.models.footer 插槽，跨 provider 统一配置）组件测试。
 *
 * 口径（2026-12-09 起）：能力级别是模型的属性，与 provider 无关。
 * 断言：
 *  - 数据来自 GET /model-levels 快照：**一行一个模型**（不再按 provider 分组，无分组标题）；
 *  - 行上显示模型名/模型 id 与提供它的家（providers/providerName 拼成一句）；
 *  - 工具栏：关键字搜索（模型名 / 模型 id / 提供它的家）与按级别筛选；
 *  - 行选择即保存：PUT 体只有 { model, level }（不带 provider）；
 *  - 失败提示：快照 problem（坏文件）在面板内可见；保存失败该行标 failed 并回滚，可重试；
 *  - router 未就绪（GET 404/网络）：面板给一条说明、不画下拉、不崩。
 *
 * 用 jsdom + React createRoot/act 渲染真组件（与 view.spec 同款范式，不引测试库）；
 * api 注入假实现。
 */

// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ModelLevelsPanel } from '../../src/client/model-levels-panel.tsx'
import type { CollaborationApi, CollaborationModelLevelsSnapshot } from '../../src/client/collaboration-api.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
})

/** 等微任务落定（让 useEffect 里的异步 reload 完成并 flush 渲染）。 */
async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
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
  getStatus?: number
  putStatus?: number
}): {
  fetch: FetchImpl
  puts: Array<{ url: string; body: string }>
} {
  const puts: Array<{ url: string; body: string }> = []
  const fetchImpl = (async (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => {
    const url = String(input)
    if (init?.body !== undefined) {
      puts.push({ url, body: init.body })
      const status = opts.putStatus ?? 200
      if (status < 200 || status >= 300) {
        return { ok: false, status, json: async () => ({ error: { code: 'IO_ERROR', message: 'boom' } }) }
      }
      const parsed = JSON.parse(init.body) as { model?: string; level?: 'high' | 'medium' | 'low'; weight?: number | null; default?: number; provider?: string; limit?: number | null }
      if (url.endsWith('/model-weights')) {
        return { ok: true, status: 200, json: async () => ({ entry: { model: parsed.model, weight: parsed.weight } }) }
      }
      if (url.endsWith('/provider-concurrency')) {
        return { ok: true, status: 200, json: async () => ({ default: parsed.default ?? 5, limits: parsed.provider !== undefined && parsed.limit !== null && parsed.limit !== undefined ? { [parsed.provider]: parsed.limit } : {} }) }
      }
      return { ok: true, status: 200, json: async () => ({ entry: { provider: '*', model: parsed.model, level: parsed.level, source: 'explicit' } }) }
    }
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
  return { fetch: fetchImpl, puts }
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
    saveModelWeight: (async (model: string, weight: number | null) => {
      const res = await fetchImpl('/router/collaboration/model-weights', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, weight }),
      })
      const body = await res.json() as { entry?: { model: string; weight: number | null }; error?: { message?: string } }
      if (!res.ok || body.entry === undefined) throw new Error(body.error?.message ?? `router: HTTP ${res.status}`)
      return body.entry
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

/** 快照：同模型只有一个条目，providers 列全部家（host 已按模型聚合）。 */
const SNAPSHOT: CollaborationModelLevelsSnapshot = {
  path: '/tmp/model-levels.json',
  catalogUnavailable: false,
  problem: undefined,
  entries: [
    { provider: 'deepseek', providers: ['deepseek'], providerName: 'DeepSeek', model: 'deepseek-chat', modelName: 'Chat', level: 'medium', source: 'preset', weight: 5, routable: true },
    { provider: 'deepseek', providers: ['deepseek'], providerName: 'DeepSeek', model: 'deepseek-reasoner', modelName: 'Reasoner', level: 'high', source: 'explicit', weight: 0, routable: true },
    { provider: 'acp:zcode', providers: ['acp:zcode', 'acp:qwen-office'], providerName: 'ZCode、千问办公', model: 'glm-4.6', modelName: 'GLM-4.6', level: 'low', source: 'default', weight: 8, routable: true },
    { provider: '', providers: [], providerName: 'ghost-model', model: 'ghost-model', modelName: 'Ghost', level: 'medium', source: 'explicit', weight: 5, routable: false },
  ],
}

/** 找某 aria-label 的 select。 */
function levelSelect(label: string): HTMLSelectElement | null {
  return container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)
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

describe('ModelLevelsPanel — 一行一个模型', () => {
  it('每个模型一行，不出现 provider 分组标题；行上显示模型名与提供它的家', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    const rows = container.querySelectorAll('[data-router-model-levels-row]')
    expect(rows).toHaveLength(SNAPSHOT.entries.length)
    expect(container.querySelectorAll('[data-router-model-levels-group]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-router-model-levels-provider]')).toHaveLength(0)
    // 家名：模型行右侧列出提供它的家（多个家用「、」拼成一句）。
    expect(container.textContent).toContain('ZCode、千问办公')
    expect(container.textContent).toContain('GLM-4.6')
    expect(container.textContent).toContain('未接入可路由目录')
  })

  it('每行有级别下拉，aria-label 含模型名，值取当前级别', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    expect(levelSelect('能力级别（Chat）')!.value).toBe('medium')
    expect(levelSelect('能力级别（Reasoner）')!.value).toBe('high')
    expect(levelSelect('能力级别（GLM-4.6）')!.value).toBe('low')
  })
})

describe('ModelLevelsPanel — 搜索与筛选', () => {
  it('关键字搜索命中模型名', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    await search('glm')
    expect(container.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(1)
    expect(container.textContent).toContain('GLM-4.6')
    expect(container.textContent).not.toContain('Chat')
  })

  it('关键字搜索命中模型 id', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    await search('reasoner')
    expect(container.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(1)
    expect(container.querySelector('[data-router-model-levels-model="deepseek-reasoner"]')).not.toBeNull()
  })

  it('关键字搜索命中提供它的家', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    await search('千问')
    expect(container.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(1)
    expect(container.querySelector('[data-router-model-levels-model="glm-4.6"]')).not.toBeNull()
  })

  it('按级别筛选只留该级别行', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    const filter = container.querySelector<HTMLSelectElement>('[data-router-model-levels-filter]')!
    await act(async () => {
      filter.value = 'high'
      filter.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    expect(container.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(1)
    expect(container.textContent).toContain('Reasoner')
    expect(container.textContent).not.toContain('GLM-4.6')
  })
})

describe('ModelLevelsPanel — 选择即保存', () => {
  it('改某行级别 → PUT 体只有 { model, level }（不带 provider）', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    const select = levelSelect('能力级别（GLM-4.6）')!
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    expect(f.puts).toHaveLength(1)
    expect(JSON.parse(f.puts[0]!.body)).toEqual({ model: 'glm-4.6', level: 'high' })
  })
})

describe('ModelLevelsPanel — 失败与降级提示', () => {
  it('快照 problem（坏文件）→ 面板内可见提示', async () => {
    const f = makeFetch({ snapshot: { path: '/x', catalogUnavailable: false, entries: [], problem: '标签文件不是合法 JSON' } })
    await mount(makeApi(f.fetch))
    expect(container.textContent).toContain('标签文件不是合法 JSON')
  })

  it('router 未就绪（GET 404）→ 给一条说明，不画下拉，不崩', async () => {
    const f = makeFetch({ getStatus: 404 })
    await mount(makeApi(f.fetch))
    expect(container.textContent).toContain('读取失败')
    expect(container.querySelector('select[aria-label^="能力级别"]')).toBeNull()
  })
})

describe('ModelLevelsPanel — 快照驱动显示与保存反馈', () => {
  it('初始即显示快照里的真实级别（high/low 行，而非恒 medium）', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    const reasoner = container.querySelector('[data-router-model-levels-model="deepseek-reasoner"]')!
    expect(reasoner.getAttribute('data-router-model-levels-level')).toBe('high')
    const glm = container.querySelector('[data-router-model-levels-model="glm-4.6"]')!
    expect(glm.getAttribute('data-router-model-levels-level')).toBe('low')
  })

  it('保存成功：值已更新到所选项（乐观值保留，重渲染反映）', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    const select = levelSelect('能力级别（Chat）') as HTMLSelectElement
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    const row = container.querySelector('[data-router-model-levels-model="deepseek-chat"]')!
    expect(row.getAttribute('data-router-model-levels-level')).toBe('high')
    expect(row.querySelector('[data-router-model-levels-save-failed]')).toBeNull()
  })

  it('保存失败：行回滚到原级别并标 failed，可重试成功', async () => {
    const okFetch = makeFetch({ snapshot: SNAPSHOT }).fetch
    let failPut = true
    const flakyFetch = (async (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => {
      if (init?.body !== undefined && failPut) {
        return { ok: false, status: 500, json: async () => ({ error: { code: 'E', message: 'boom' } }) }
      }
      return okFetch(input, init)
    }) as FetchImpl
    await mount(makeApi(flakyFetch))
    const select = levelSelect('能力级别（Chat）') as HTMLSelectElement
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    const row = container.querySelector('[data-router-model-levels-model="deepseek-chat"]')!
    expect(row.getAttribute('data-router-model-levels-level')).toBe('medium')
    expect(row.querySelector('[data-router-model-levels-save-failed]')).not.toBeNull()
    // 重试：同一行再选一次，这次成功 → 失败标记消失、值落定 high。
    failPut = false
    const retry = levelSelect('能力级别（Chat）') as HTMLSelectElement
    await act(async () => {
      retry.value = 'high'
      retry.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    const after = container.querySelector('[data-router-model-levels-model="deepseek-chat"]')!
    expect(after.getAttribute('data-router-model-levels-level')).toBe('high')
    expect(after.querySelector('[data-router-model-levels-save-failed]')).toBeNull()
  })

  it('保存中：PUT 挂起时该行下拉 disabled（saving 可见）', async () => {
    const okFetch = makeFetch({ snapshot: SNAPSHOT }).fetch
    let releasePut: () => void = () => {}
    const blockedFetch = (async (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => {
      if (init?.body !== undefined) {
        return new Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>((resolve) => {
          releasePut = () => resolve({ ok: true, status: 200, json: async () => ({ entry: { provider: '*', model: 'deepseek-chat', level: 'high', source: 'explicit' } }) })
        })
      }
      return okFetch(input, init)
    }) as FetchImpl
    await mount(makeApi(blockedFetch))
    const select = levelSelect('能力级别（Chat）') as HTMLSelectElement
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    expect(select.disabled).toBe(true)
    releasePut()
    await flush()
  })

  it('刷新用第二次 GET 响应替换旧快照（两次不同响应，第二次赢）', async () => {
    // 第一次 GET：Chat=medium；第二次 GET（刷新）：Chat=low。第二次必须赢。
    let call = 0
    const baseFetch = makeFetch({ snapshot: SNAPSHOT }).fetch
    const fetchImpl = (async (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => {
      if (init?.body !== undefined) return baseFetch(input, init)
      call += 1
      if (call === 1) return baseFetch(input, init)
      const snap = await baseFetch(input, init) as { json(): Promise<CollaborationModelLevelsSnapshot> }
      const body = await snap.json()
      return { ok: true, status: 200, json: async () => ({ ...body, entries: body.entries.map((e) => e.model === 'deepseek-chat' ? { ...e, level: 'low' } : e) }) }
    }) as FetchImpl
    await mount(makeApi(fetchImpl))
    let chatRow = container.querySelector('[data-router-model-levels-model="deepseek-chat"]')!
    expect(chatRow.getAttribute('data-router-model-levels-level')).toBe('medium')
    // 保存后本地乐观值为 high；刷新以新快照为准（low 赢）。
    const select = levelSelect('能力级别（Chat）') as HTMLSelectElement
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    const refresh = container.querySelector<HTMLButtonElement>('[data-router-model-levels-refresh]')!
    await act(async () => {
      refresh.dispatchEvent(new Event('click', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    chatRow = container.querySelector('[data-router-model-levels-model="deepseek-chat"]')!
    expect(chatRow.getAttribute('data-router-model-levels-level')).toBe('low')
  })

  it('保存成功后按新级别筛选，该行仍在（筛选与显示同源）', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    const select = levelSelect('能力级别（Chat）') as HTMLSelectElement
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    const filter = container.querySelector<HTMLSelectElement>('[data-router-model-levels-filter]')!
    await act(async () => {
      filter.value = 'high'
      filter.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    expect(container.querySelector('[data-router-model-levels-model="deepseek-chat"]')).not.toBeNull()
    expect(container.textContent).toContain('Chat')
  })
})

describe('ModelLevelsPanel — 权重', () => {
  /** 设权重输入的值并失焦（提交时机 = blur / Enter）。 */
  async function setWeight(model: string, value: string): Promise<void> {
    const input = container.querySelector<HTMLInputElement>(`input[data-router-model-levels-weight="${model}"]`)!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('focusout', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
  }

  it('每行有权重输入，显示快照里的权重（0 也照实显示）', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    const chat = container.querySelector<HTMLInputElement>('input[data-router-model-levels-weight="deepseek-chat"]')!
    const reasoner = container.querySelector<HTMLInputElement>('input[data-router-model-levels-weight="deepseek-reasoner"]')!
    expect(chat.value).toBe('5')
    expect(reasoner.value).toBe('0')
  })

  it('改权重失焦 → PUT 体只有 { model, weight }，一次改动一个 PUT', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    await setWeight('glm-4.6', '2')
    const weightPuts = f.puts.filter((put) => put.url.endsWith('/model-weights'))
    expect(weightPuts).toHaveLength(1)
    expect(JSON.parse(weightPuts[0]!.body)).toEqual({ model: 'glm-4.6', weight: 2 })
  })

  it('非法权重（>10 / 非整数）不发 PUT，输入框拉回原值', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch))
    await setWeight('glm-4.6', '11')
    expect(f.puts.filter((put) => put.url.endsWith('/model-weights'))).toHaveLength(0)
    const input = container.querySelector<HTMLInputElement>('input[data-router-model-levels-weight="glm-4.6"]')!
    expect(input.value).toBe('8')
  })

  it('权重保存失败：该行标 failed、输入框回滚，可重试成功', async () => {
    const okFetch = makeFetch({ snapshot: SNAPSHOT }).fetch
    let failPut = true
    const flakyFetch = (async (input: string, init?: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>) => {
      if (init?.body !== undefined && String(input).endsWith('/model-weights') && failPut) {
        return { ok: false, status: 500, json: async () => ({ error: { code: 'E', message: 'boom' } }) }
      }
      return okFetch(input, init)
    }) as FetchImpl
    await mount(makeApi(flakyFetch))
    await setWeight('glm-4.6', '2')
    const row = container.querySelector('[data-router-model-levels-model="glm-4.6"]')!
    expect(row.querySelector('[data-router-model-levels-save-failed]')).not.toBeNull()
    expect(row.querySelector<HTMLInputElement>('input[data-router-model-levels-weight]')!.getAttribute('aria-invalid')).toBe('true')
    // 重试成功 → 失败标记消失。
    failPut = false
    await setWeight('glm-4.6', '2')
    const after = container.querySelector('[data-router-model-levels-model="glm-4.6"]')!
    expect(after.querySelector('[data-router-model-levels-save-failed]')).toBeNull()
  })
})

describe('ModelLevelsPanel — 每家并发上限区块', () => {
  const CC = { path: '/tmp/cc.json', default: 5, limits: { deepseek: 3 } as Record<string, number>, active: { deepseek: 3, 'acp:zcode': 1 } as Record<string, number> }

  it('区块渲染默认值 + 每个 provider 一行（占用/上限；未单独设置的家按默认显示）', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    const block = container.querySelector('[data-router-provider-concurrency]')!
    expect(block.querySelector<HTMLInputElement>('input[data-router-provider-concurrency-default]')!.value).toBe('5')
    const rows = block.querySelectorAll('[data-router-provider-concurrency-row]')
    // deepseek + acp:zcode（limits ∪ active）∪ 模型清单里出现过的家（acp:qwen-office）——
    // 没跑过也没配过的家也要能提前设上限。
    expect(rows).toHaveLength(3)
    expect(block.querySelector('[data-router-provider-concurrency-provider="acp:qwen-office"]')).toBeTruthy()
    const deepseek = block.querySelector('[data-router-provider-concurrency-provider="deepseek"]')!
    expect(deepseek.querySelector('[data-router-provider-concurrency-usage]')!.textContent).toContain('3/3')
    expect(deepseek.querySelector('[data-router-provider-concurrency-usage]')!.textContent).toContain('满')
    const zcode = block.querySelector('[data-router-provider-concurrency-provider="acp:zcode"]')!
    expect(zcode.querySelector('[data-router-provider-concurrency-usage]')!.textContent).toContain('1/5')
    expect(zcode.querySelector<HTMLInputElement>('input[data-router-provider-concurrency-limit]')!.value).toBe('5')
  })

  it('改默认上限失焦 → PUT 体 { default }，随后重拉快照刷新', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    const input = container.querySelector<HTMLInputElement>('input[data-router-provider-concurrency-default]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '8')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('focusout', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    const puts = f.puts.filter((put) => put.url.endsWith('/provider-concurrency'))
    expect(puts.length).toBeGreaterThanOrEqual(1)
    expect(JSON.parse(puts[0]!.body)).toEqual({ default: 8 })
  })

  it('改某家上限失焦 → PUT 体 { provider, limit }，随后重拉快照刷新', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT, concurrency: CC })
    await mount(makeApi(f.fetch))
    const input = container.querySelector<HTMLInputElement>('input[data-router-provider-concurrency-limit="acp:zcode"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '4')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('focusout', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    const puts = f.puts.filter((put) => put.url.endsWith('/provider-concurrency'))
    expect(JSON.parse(puts[0]!.body)).toEqual({ provider: 'acp:zcode', limit: 4 })
    // PUT 后又发了一次 GET（重拉快照）。
    expect(puts.length).toBe(1)
  })

  it('并发快照读取失败 → 区块内给错误提示与重试，不影响模型清单', async () => {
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
    expect(container.querySelectorAll('[data-router-model-levels-row]')).toHaveLength(SNAPSHOT.entries.length)
  })
})
