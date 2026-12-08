/**
 * 模型能力级别面板（settings.models.footer 插槽，跨 provider 统一配置）组件测试。
 *
 * 断言（对照设计 §7 分工 B 验收）：
 *  - 数据来自 GET /model-levels 快照：跨 provider 分组渲染，行带级别与来源；
 *  - 工具栏：关键字搜索（provider/model 名称或 id）与按级别筛选；
 *  - 行选择即保存：picker.onChange 闭包各自 provider（PUT 体 provider 正确）；
 *  - 失败提示：快照 problem（坏文件）在面板内可见；
 *  - router 未就绪（GET 404/网络）：面板给一条说明、不画下拉、不崩。
 *
 * 用 jsdom + React createRoot/act 渲染真组件（与 view.spec 同款范式，不引测试库）；
 * api / fetchImpl 注入假实现。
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
async function mount(api: CollaborationApi, fetchImpl: Parameters<typeof ModelLevelsPanel>[0]['fetchImpl']): Promise<void> {
  await act(async () => { root.render(createElement(ModelLevelsPanel, { api, fetchImpl })) })
  await flush()
}

/** 假 fetch：记录 PUT 调用，GET 按注入快照 / 状态应答。 */
function makeFetch(opts: {
  snapshot?: CollaborationModelLevelsSnapshot
  getStatus?: number
}): {
  fetch: NonNullable<Parameters<typeof ModelLevelsPanel>[0]['fetchImpl']>
  puts: Array<{ url: string; body: string }>
} {
  const puts: Array<{ url: string; body: string }> = []
  const fetchImpl = (async (input: string, init?: Readonly<{ headers?: Record<string, string>; body?: string }>) => {
    const url = String(input)
    if (init?.body !== undefined) {
      puts.push({ url, body: init.body })
      return { ok: true, status: 200, json: async () => ({ entry: { provider: 'p', model: 'm', level: 'high', source: 'explicit' } }) }
    }
    const status = opts.getStatus ?? 200
    const snap = opts.snapshot ?? { path: undefined, catalogUnavailable: false, entries: [], problem: undefined }
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => (status >= 200 && status < 300 ? snap : { error: { code: 'NOT_FOUND', message: 'not ready' } }),
    }
  }) as NonNullable<Parameters<typeof ModelLevelsPanel>[0]['fetchImpl']>
  return { fetch: fetchImpl, puts }
}

/** 假 api：readModelLevels 复用注入的 fetchImpl；404/坏 shape 抛错（与真实 api 校验一致）；其余给空壳。 */
function makeApi(fetchImpl: NonNullable<Parameters<typeof ModelLevelsPanel>[0]['fetchImpl']>): CollaborationApi {
  return {
    readModelLevels: (async () => {
      const res = await fetchImpl('/router/collaboration/model-levels', { headers: { accept: 'application/json' } }) as { ok: boolean; status: number; json(): Promise<unknown> }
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

const SNAPSHOT: CollaborationModelLevelsSnapshot = {
  path: '/tmp/model-levels.json',
  catalogUnavailable: false,
  problem: undefined,
  entries: [
    { provider: 'deepseek', providerName: 'DeepSeek', model: 'deepseek-chat', modelName: 'Chat', level: 'medium', source: 'preset', routable: true },
    { provider: 'deepseek', providerName: 'DeepSeek', model: 'deepseek-reasoner', modelName: 'Reasoner', level: 'high', source: 'explicit', routable: true },
    { provider: 'acp:zcode', providerName: 'ZCode', model: 'glm-4.6', modelName: 'GLM-4.6', level: 'low', source: 'default', routable: false },
  ],
}

/** 找某 aria-label 的 select。 */
function levelSelect(label: string): HTMLSelectElement | null {
  return container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)
}

describe('ModelLevelsPanel — 渲染与分组', () => {
  it('跨 provider 分组渲染，行带模型名；未接入可路由目录的 provider 有标注', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch), f.fetch)
    expect(container.textContent).toContain('Chat')
    expect(container.textContent).toContain('DeepSeek')
    expect(container.textContent).toContain('ZCode')
    expect(container.textContent).toContain('未接入可路由目录')
    expect(container.textContent).toContain('GLM-4.6')
  })

  it('每行有级别下拉，aria-label 含模型名，值取当前级别', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch), f.fetch)
    const select = levelSelect('能力级别（Chat）')
    expect(select).not.toBeNull()
    expect(select!.value).toBe('medium')
  })
})

describe('ModelLevelsPanel — 搜索与筛选', () => {
  it('关键字搜索只留命中行（匹配 provider/model 名称或 id）', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch), f.fetch)
    const search = container.querySelector<HTMLInputElement>('[data-router-model-levels-search]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(search, 'glm')
      search.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    expect(container.textContent).not.toContain('Chat')
    expect(container.textContent).toContain('GLM-4.6')
  })

  it('按级别筛选只留该级别行', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch), f.fetch)
    const filter = container.querySelector<HTMLSelectElement>('[data-router-model-levels-filter]')!
    await act(async () => {
      filter.value = 'high'
      filter.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    expect(container.textContent).not.toContain('Chat')
    expect(container.textContent).toContain('Reasoner')
    expect(container.textContent).not.toContain('GLM-4.6')
  })
})

describe('ModelLevelsPanel — 选择即保存', () => {
  it('改某行级别 → PUT 体带正确 provider 与 model', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch), f.fetch)
    const select = levelSelect('能力级别（Chat）')!
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    expect(f.puts).toHaveLength(1)
    expect(JSON.parse(f.puts[0]!.body)).toEqual({ provider: 'deepseek', model: 'deepseek-chat', level: 'high' })
  })
})

describe('ModelLevelsPanel — 失败与降级提示', () => {
  it('快照 problem（坏文件）→ 面板内可见提示', async () => {
    const f = makeFetch({ snapshot: { path: '/x', catalogUnavailable: false, entries: [], problem: '标签文件不是合法 JSON' } })
    await mount(makeApi(f.fetch), f.fetch)
    expect(container.textContent).toContain('标签文件不是合法 JSON')
  })

  it('router 未就绪（GET 404）→ 给一条说明，不画下拉，不崩', async () => {
    const f = makeFetch({ getStatus: 404 })
    await mount(makeApi(f.fetch), f.fetch)
    expect(container.textContent).toContain('读取失败')
    expect(container.querySelector('select[aria-label^="能力级别"]')).toBeNull()
  })
})

// d92c3002 P1-9：面板必须真实使用 GET 快照作为显示/筛选来源，保存/刷新后反映真实值，
// saving/failed 可见。根因：controller 从不 load → getRow 恒 medium；订阅对比恒 0 → 保存后不重渲染。
describe('ModelLevelsPanel — P1-9 快照驱动显示与保存反馈', () => {
  it('初始即显示快照里的真实级别（high/low 行，而非恒 medium）', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch), f.fetch)
    // deepseek-reasoner 行 = high（快照里的值），getRow 必须反映，而非 medium/default。
    const reasoner = container.querySelector('[data-router-model-levels-model="deepseek-reasoner"]')!
    expect(reasoner.getAttribute('data-router-model-levels-level')).toBe('high')
    const glm = container.querySelector('[data-router-model-levels-model="glm-4.6"]')!
    expect(glm.getAttribute('data-router-model-levels-level')).toBe('low')
  })

  it('保存成功：值已更新到所选项（乐观值保留，重渲染反映）', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch), f.fetch)
    const select = levelSelect('能力级别（Chat）') as HTMLSelectElement
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    // 成功后行级别 = high（PUT 返回 echo 的 entry level）。
    const row = container.querySelector('[data-router-model-levels-model="deepseek-chat"]')!
    expect(row.getAttribute('data-router-model-levels-level')).toBe('high')
    expect(f.puts).toHaveLength(1)
  })

  it('保存失败：行回滚到原级别（failed 后显示原值）', async () => {
    const okFetch = makeFetch({ snapshot: SNAPSHOT }).fetch
    const failFetch = (async (input: string, init?: Readonly<{ headers?: Record<string, string>; body?: string }>) => {
      if (init?.body !== undefined) {
        return { ok: false, status: 500, json: async () => ({ error: { code: 'E', message: 'boom' } }) }
      }
      return okFetch(input, init)
    }) as typeof okFetch
    await mount(makeApi(failFetch), failFetch)
    const select = levelSelect('能力级别（Chat）') as HTMLSelectElement
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    // 失败回滚：行级别回到原 medium（快照里 Chat=medium）。
    const row = container.querySelector('[data-router-model-levels-model="deepseek-chat"]')!
    expect(row.getAttribute('data-router-model-levels-level')).toBe('medium')
  })

  it('保存中：PUT 挂起时该行下拉 disabled（saving 可见）', async () => {
    const okFetch = makeFetch({ snapshot: SNAPSHOT }).fetch
    let releasePut: () => void = () => {}
    const blockedFetch = (async (input: string, init?: Readonly<{ headers?: Record<string, string>; body?: string }>) => {
      if (init?.body !== undefined) {
        return new Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>((resolve) => {
          releasePut = () => resolve({ ok: true, status: 200, json: async () => ({ entry: {} }) })
        })
      }
      return okFetch(input, init)
    }) as typeof okFetch
    await mount(makeApi(blockedFetch), blockedFetch)
    const select = levelSelect('能力级别（Chat）') as HTMLSelectElement
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    // saving 态：该行下拉被禁用（disabled={state === 'saving'}），且此刻 PUT 尚未返回。
    expect(select.disabled).toBe(true)
    releasePut()
    await flush()
  })

  it('保存后刷新一致：保存改 high 后点刷新，GET 重新拉回，显示不丢', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch), f.fetch)
    // 把 Chat（原 medium）改成 high。
    const select = levelSelect('能力级别（Chat）') as HTMLSelectElement
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    const chatRow = container.querySelector('[data-router-model-levels-model="deepseek-chat"]')!
    expect(chatRow.getAttribute('data-router-model-levels-level')).toBe('high')
    // 刷新：再点一次（GET 重新拉回），该行仍在（显示与刷新一致）。
    const refresh = container.querySelector<HTMLButtonElement>('[data-router-model-levels-refresh]')!
    await act(async () => {
      refresh.dispatchEvent(new Event('click', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    expect(container.querySelector('[data-router-model-levels-model="deepseek-chat"]')).not.toBeNull()
  })
})

// R1（独立评审 d6e7001c）：显示与筛选必须同源——都从当前 snapshot（每次 GET/保存后更新）派生，
// 不能显示用 controller.getRow、筛选用裸 snapshot.entry.level。旧实现 seedFetch 闭包冻住首次
// 快照、筛选读裸快照 level，保存后显示更新但筛选不更新 → 按新级别筛选时该行消失。还有：
// 刷新必须让第二次 GET 响应覆盖旧快照（两次不同响应，第二次赢）。
describe('ModelLevelsPanel — R1 显示与筛选同源、刷新替换快照', () => {
  it('保存成功后按新级别筛选，该行仍在（筛选与显示同源，不读裸快照）', async () => {
    const f = makeFetch({ snapshot: SNAPSHOT })
    await mount(makeApi(f.fetch), f.fetch)
    // Chat 原 medium，改成 high。
    const select = levelSelect('能力级别（Chat）') as HTMLSelectElement
    await act(async () => {
      select.value = 'high'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    // 显示已是 high。
    const chatRow = container.querySelector('[data-router-model-levels-model="deepseek-chat"]')!
    expect(chatRow.getAttribute('data-router-model-levels-level')).toBe('high')
    // 按 high 筛选：该行必须仍在（筛选从 controller.getRow 取级别，与显示同源）。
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

  it('刷新用第二次 GET 响应替换旧快照（两次不同响应，第二次赢）', async () => {
    // 第一次 GET：Chat=medium；第二次 GET（刷新）：Chat=low。第二次必须赢。
    let call = 0
    const baseFetch = makeFetch({ snapshot: SNAPSHOT }).fetch
    const fetchImpl = (async (input: string, init?: Readonly<{ headers?: Record<string, string>; body?: string }>) => {
      if (init?.body !== undefined) {
        return baseFetch(input, init)
      }
      call += 1
      if (call === 1) return baseFetch(input, init)
      // 第二次（刷新）起：Chat 变 low。
      const snap = await baseFetch(input, init) as { json(): Promise<CollaborationModelLevelsSnapshot> }
      const body = await snap.json()
      return { ok: true, status: 200, json: async () => ({ ...body, entries: body.entries.map((e) => e.model === 'deepseek-chat' ? { ...e, level: 'low' } : e) }) }
    }) as typeof baseFetch
    await mount(makeApi(fetchImpl), fetchImpl)
    // 首次：Chat=medium。
    let chatRow = container.querySelector('[data-router-model-levels-model="deepseek-chat"]')!
    expect(chatRow.getAttribute('data-router-model-levels-level')).toBe('medium')
    // 刷新：第二次 GET 赢 → Chat=low。
    const refresh = container.querySelector<HTMLButtonElement>('[data-router-model-levels-refresh]')!
    await act(async () => {
      refresh.dispatchEvent(new Event('click', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    chatRow = container.querySelector('[data-router-model-levels-model="deepseek-chat"]')!
    expect(chatRow.getAttribute('data-router-model-levels-level')).toBe('low')
  })
})
