/** 协作界面：任务树/结果、独立任务图、角色编辑与根会话切换。 */
// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CollaborationView, type CollaborationViewProps } from '../../src/client/collaboration-view.tsx'
import { startCollaborationStore } from '../../src/client/collaboration-store.ts'
import type { CollaborationApi, CollaborationModelCatalog } from '../../src/client/collaboration-api.ts'
import type { RoleTemplate, SavedRecord, WorkRecord } from '../../src/collaboration/types.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* ---- 固定记录 ---- */

const taskRecord: WorkRecord = {
  id: 'r-task',
  taskId: 'T1',
  rootSessionId: 'root-1',
  kind: 'task',
  title: '登录模块改造',
  body: '把登录模块改造为统一认证',
  createdAt: 1,
  updatedAt: 1,
}

const assignmentRecord: WorkRecord = {
  id: 'r-a1',
  taskId: 'T1',
  rootSessionId: 'root-1',
  kind: 'assignment',
  title: '前端分工',
  body: '负责登录页',
  workLabel: '进行中',
  sessions: [{ sessionId: 'w1', label: '前端成员' }],
  createdAt: 2,
  updatedAt: 2,
}

const reportRecord: WorkRecord = {
  id: 'r-rep1',
  taskId: 'T1',
  rootSessionId: 'root-1',
  kind: 'report',
  title: '成员报告',
  body: '完成了登录模块',
  workLabel: '进行中',
  sessions: [{ sessionId: 'child-sess-9', label: '成员' }],
  artifacts: [{ location: '/tmp/report.md', label: '报告文件' }],
  createdAt: 3,
  updatedAt: 3,
}

const otherTaskRecord: WorkRecord = {
  id: 'r-task2',
  taskId: 'T2',
  rootSessionId: 'root-1',
  kind: 'task',
  title: '支付模块改造',
  body: '改造支付流程',
  createdAt: 4,
  updatedAt: 90,
}

/* ---- API stub ---- */

function scriptedApi(overrides: {
  records?: WorkRecord[]
  record?: SavedRecord
  roles?: RoleTemplate[]
}): { api: CollaborationApi; setRecords: (r: WorkRecord[]) => void } {
  let records = overrides.records ?? []
  const api: CollaborationApi = {
    // 按根过滤（与真实 API 同语义：listRecords(rootSessionId, query)）。
    listRecords: async (rootSessionId: string) => records.filter((record) => record.rootSessionId === rootSessionId),
    readRecord: async () => overrides.record ?? { record: {} as WorkRecord, path: '' },
    listRoles: async () => overrides.roles ?? [],
    saveRole: async (input) => ({ id: '55555555-5555-4555-8555-555555555555', name: input.name, description: input.description, createdAt: 1, updatedAt: 1 }),
    listModelCatalog: async () => ({ unavailable: true, providers: [] }),
    readRouterPrompt: async () => '',
    saveRouterPrompt: async (text) => text,
    readModelLevels: async () => ({ path: undefined, catalogUnavailable: true, entries: [], problem: undefined }),
    saveModelLevel: async (_model, level) => ({ level: level ?? 'medium', source: 'explicit' }),
        saveModelWeight: async (_provider, model, weight) => ({ model, weight }),
        readProviderConcurrency: async () => ({ path: '/tmp/cc.json', default: 5, limits: {}, active: {} }),
        saveProviderConcurrencyDefault: async (value) => ({ default: value, limits: {} }),
        saveProviderConcurrencyLimit: async (provider, limit) => ({ default: 5, limits: limit === null ? {} : { [provider]: limit } }),
        readModelEnableState: async () => ({ providers: [], disabled: { providers: [], models: [] }, status: 'ok' }),
        saveModelEnableProvider: async () => ({ providers: [], disabled: { providers: [], models: [] }, status: 'ok' }),
        saveModelEnableModel: async () => ({ providers: [], disabled: { providers: [], models: [] }, status: 'ok' }),
    listRoleProblems: async () => [],
  }
  return { api, setRecords: (r) => { records = r } }
}

/* ---- 会话标准属性 stub（与真实 face 同形） ---- */

interface SessionsStateStub {
  projectionsBySession: Record<string, { values?: { subagentCatalog?: Array<{ id: string; label?: string }> } } | undefined>
  byId: Record<string, { title?: string; running?: boolean } | undefined>
}

function sessionsHooks(state: SessionsStateStub, statuses: Map<string, { running?: boolean }>): Pick<CollaborationViewProps, 'useSessions' | 'useSessionStatus'> {
  return {
    useSessions: (<T,>(selector: (value: SessionsStateStub) => T) => selector(state)) as CollaborationViewProps['useSessions'],
    useSessionStatus: (<T,>(selector: (value: Map<string, { running?: boolean }>) => T) => selector(statuses)) as CollaborationViewProps['useSessionStatus'],
  }
}

const DEFAULT_SESSIONS: SessionsStateStub = {
  projectionsBySession: {
    'root-1': { values: { subagentCatalog: [{ id: 'w1', label: '前端成员' }, { id: 'w-other', label: '别的任务成员' }] } },
    w1: { values: { subagentCatalog: [] } },
    'w-other': { values: { subagentCatalog: [] } },
  },
  byId: {},
}

/* ---- 渲染与交互工具 ---- */

function render(props: CollaborationViewProps): { root: Root; container: HTMLElement } {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  return { root, container }
}

function click(el: Element): void {
  act(() => { (el as HTMLElement).click() })
}

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
}

/* ---- 角色候选清单 fixture 与工具 ---- */

function setFieldValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

/** 进入某块的编辑态：三块默认只读，点「编辑」才出现该块的输入与保存/取消。 */
function startEdit(container: HTMLElement, block: 'name' | 'desc'): void {
  const button = container.querySelector(`[data-router-collab-role-${block}-edit]`)
  if (button === null) throw new Error(`edit button not found: ${block}`)
  click(button)
}

/** 点某块的「保存」（每块只有自己的保存按钮）。 */
function saveBlock(container: HTMLElement, block: 'name' | 'desc'): void {
  const button = container.querySelector(`[data-router-collab-role-${block}-save]`)
  if (button === null) throw new Error(`save button not found: ${block}`)
  click(button)
}

function catalogApi(catalog: CollaborationModelCatalog, overrides?: Partial<CollaborationApi>): CollaborationApi {
  return {
    listRecords: async () => [],
    readRecord: async () => ({ record: {} as WorkRecord, path: '' }),
    listRoles: async () => [],
    listModelCatalog: async () => catalog,
    saveRole: async (input) => ({
      id: input.id ?? `id-${input.name}`,
      name: input.name,
      description: input.description,
    }),
    readRouterPrompt: async () => '',
    saveRouterPrompt: async (text) => text,
    readModelLevels: async () => ({ path: undefined, catalogUnavailable: true, entries: [], problem: undefined }),
    saveModelLevel: async (_model, level) => ({ level: level ?? 'medium', source: 'explicit' }),
        saveModelWeight: async (_provider, model, weight) => ({ model, weight }),
        readProviderConcurrency: async () => ({ path: '/tmp/cc.json', default: 5, limits: {}, active: {} }),
        saveProviderConcurrencyDefault: async (value) => ({ default: value, limits: {} }),
        saveProviderConcurrencyLimit: async (provider, limit) => ({ default: 5, limits: limit === null ? {} : { [provider]: limit } }),
        readModelEnableState: async () => ({ providers: [], disabled: { providers: [], models: [] }, status: 'ok' }),
        saveModelEnableProvider: async () => ({ providers: [], disabled: { providers: [], models: [] }, status: 'ok' }),
        saveModelEnableModel: async () => ({ providers: [], disabled: { providers: [], models: [] }, status: 'ok' }),
    listRoleProblems: async () => [],
    ...overrides,
  }
}

let openSession: ReturnType<typeof vi.fn>
let refreshProjection: ReturnType<typeof vi.fn>
beforeEach(() => {
  openSession = vi.fn()
  refreshProjection = vi.fn()
})
afterEach(() => { document.body.innerHTML = '' })

function baseProps(store: ReturnType<typeof startCollaborationStore>, extra?: Partial<CollaborationViewProps>): CollaborationViewProps {
  return {
    store,
    uiWorkspace: { openSession },
    refreshProjection,
    ...sessionsHooks(DEFAULT_SESSIONS, new Map([['w1', { running: true }], ['child-sess-9', { running: false }]])),
    ...extra,
  }
}

/* ---- 测试 ---- */

describe('任务树与任务结果', () => {
  async function show(records: WorkRecord[]) {
    const store = startCollaborationStore({ api: scriptedApi({ records }).api })
    store.setCurrentSession('root-1')
    const props = baseProps(store)
    const { root, container } = render(props)
    await act(async () => { root.render(createElement(CollaborationView, props)) })
    await flush()
    return { root, container }
  }
  it('根任务与子任务按真实派发嵌套，可收起；详情只显示内容和结果', async () => {
    const { root, container: c } = await show([{...taskRecord, sessions:[{sessionId:'root-1',label:'Router'}]}, otherTaskRecord, {...assignmentRecord,taskId:'T2'}, reportRecord])
    const sub = () => c.querySelector('[data-router-collab-task-item="T2"]')
    expect(sub()?.closest('ul')?.parentElement?.getAttribute('data-task-branch')).toBe('T1')
    const toggle = c.querySelector('[aria-label="收起登录模块改造"]')!
    click(toggle); expect(sub()).toBeNull(); click(toggle); expect(sub()).toBeTruthy()
    click(c.querySelector('[data-router-collab-task-item="T1"]')!)
    const detail = c.querySelector('[data-router-collab-task-detail]')!
    expect(detail.textContent).toContain('完成了登录模块'); expect(detail.textContent).toContain('/tmp/report.md')
    expect(detail.querySelector('[data-router-collab-node], [data-router-collab-record]')).toBeNull()
    expect(refreshProjection).toHaveBeenCalledWith('w1')
    click(c.querySelector('[data-router-collab-tab="graph"]')!)
    expect(c.querySelector('[data-router-collab-task-title="T1"]')?.textContent).toBe(taskRecord.title)
    expect(c.querySelectorAll('svg path')).toHaveLength(1)
    expect(c.querySelector('[data-router-collab-task-detail]')).toBeNull()
    await act(async () => root.unmount())
  })
  it('报告提到其他会话并不代表派发', async () => {
    const {root,container:c}=await show([{...taskRecord,sessions:[{sessionId:'root-1',label:'Router'}]},otherTaskRecord,{...reportRecord,taskId:'T2',sessions:[{sessionId:'w1',label:'参考'}]}])
    click(c.querySelector('[data-router-collab-tab="graph"]')!)
    expect(c.querySelectorAll('svg path')).toHaveLength(0)
    await act(async () => root.unmount())
  })
  it('单一主任务可见，结果优先用最新汇总', async () => {
    const {root, container:c} = await show([taskRecord, reportRecord, {...reportRecord,id:'sum1',kind:'summary',body:'旧版'}, {...reportRecord,id:'sum2',kind:'summary',body:'最终结论',updatedAt:10}])
    const text=c.querySelector('[data-router-collab-task-detail]')?.textContent
    expect(text).toContain('最终结论'); expect(text).not.toContain('旧版'); expect(text).not.toContain(reportRecord.body)
    click(c.querySelector('[data-router-collab-tab="graph"]')!)
    expect(c.querySelector('[data-router-collab-task-title="T1"]')?.textContent).toBe(taskRecord.title)
    await act(async () => root.unmount())
  })
})

describe('composer_hidden_when_view_open — 协作视图打开时隐藏输入框', () => {
  it('视图挂载：body 打标记并注入隐藏规则；卸载：撤掉标记，输入框恢复', async () => {
    const { api } = scriptedApi({ records: [taskRecord] })
    const store = startCollaborationStore({ api })
    store.setCurrentSession('root-1')
    const props = baseProps(store)
    const { root, container } = render(props)
    await act(async () => { root.render(createElement(CollaborationView, props)) })
    await flush()
    expect(document.body.getAttribute('data-router-collab-active')).toBe('1')
    const style = document.getElementById('router-collab-hide-composer')
    expect(style).toBeTruthy()
    expect(style!.textContent).toContain('[data-composer-dock]')
    await act(async () => { root.unmount() })
    expect(document.body.getAttribute('data-router-collab-active')).toBeNull()
  })
})

describe('view_task_selection — 多任务切换', () => {
  it('任务图点节点：跳回任务标签并选中该任务显示详情', async () => {
    const { api } = scriptedApi({ records: [taskRecord, assignmentRecord, reportRecord, otherTaskRecord] })
    const store = startCollaborationStore({ api })
    store.setCurrentSession('root-1')
    const props = baseProps(store)
    const { root, container } = render(props)
    await act(async () => { root.render(createElement(CollaborationView, props)) })
    await flush()
    click(container.querySelector('[data-router-collab-tab="graph"]')!)
    await flush()
    click(container.querySelector('[data-router-collab-task-node="T2"]')!)
    await flush()
    // 跳回任务标签并显示 T2 详情。
    expect(container.querySelector('[data-router-collab-tab="tasks"]')!.getAttribute('aria-selected')).toBe('true')
    expect(container.querySelector('[data-router-collab-task-brief]')!.textContent).toContain('改造支付流程')
    expect(container.querySelector('[data-router-collab-task-node]')).toBeNull()
    // T2 无关联会话：整树保留（无剪枝），w-other 可见。
    expect(container.querySelector('[data-router-collab-task-detail]')?.textContent).toContain('暂无结果')
    await act(async () => { root.unmount() })
  })
})

describe('role edit — 角色编辑区分块独立编辑与保存（候选模型已退役）', () => {
  interface RolePost {
    id?: string
    name: string
    description: string
  }

  /** 角色列表可变、保存请求留痕的 API（复刻服务端语义：带 id 按 ID 更新）。 */
  function rolesApi(
    initial: Array<Omit<RoleTemplate, 'id'> & { id?: string }>,
  ): { api: CollaborationApi; posts: RolePost[]; roles: RoleTemplate[] } {
    const roles: RoleTemplate[] = initial.map((role) => ({
      id: role.id ?? `id-${role.name}`,
      name: role.name,
      description: role.description,
    }))
    const posts: RolePost[] = []
    const api: CollaborationApi = {
      listRecords: async () => [],
      readRecord: async () => ({ record: {} as WorkRecord, path: '' }),
      listRoles: async () => roles,
      listModelCatalog: async () => ({ unavailable: true, providers: [] }),
      saveRole: async (input) => {
        posts.push({
          ...(input.id !== undefined ? { id: input.id } : {}),
          name: input.name,
          description: input.description,
        })
        const target = input.id !== undefined
          ? roles.find((role) => role.id === input.id)
          : roles.find((role) => role.name === input.name)
        const next: RoleTemplate = {
          id: target?.id ?? `id-${input.name}`,
          name: input.name,
          description: input.description,
        }
        if (target !== undefined) roles[roles.indexOf(target)] = next
        else roles.push(next)
        return next
      },
      readRouterPrompt: async () => '',
      saveRouterPrompt: async (text) => text,
      readModelLevels: async () => ({ path: undefined, catalogUnavailable: true, entries: [], problem: undefined }),
      saveModelLevel: async (_model, level) => ({ level: level ?? 'medium', source: 'explicit' }),
      saveModelWeight: async (_provider, model, weight) => ({ model, weight }),
      readProviderConcurrency: async () => ({ path: '/tmp/cc.json', default: 5, limits: {}, active: {} }),
      saveProviderConcurrencyDefault: async (value) => ({ default: value, limits: {} }),
      saveProviderConcurrencyLimit: async (provider, limit) => ({ default: 5, limits: limit === null ? {} : { [provider]: limit } }),
      readModelEnableState: async () => ({ providers: [], disabled: { providers: [], models: [] }, status: 'ok' }),
      saveModelEnableProvider: async () => ({ providers: [], disabled: { providers: [], models: [] }, status: 'ok' }),
      saveModelEnableModel: async () => ({ providers: [], disabled: { providers: [], models: [] }, status: 'ok' }),
      listRoleProblems: async () => [],
    }
    return { api, posts, roles }
  }

  async function mountRoles(api: CollaborationApi, roleName?: string): Promise<{ root: Root; container: HTMLElement }> {
    const store = startCollaborationStore({ api })
    const props = baseProps(store)
    const { root, container } = render(props)
    await act(async () => { root.render(createElement(CollaborationView, props)) })
    await flush()
    click(container.querySelector('[data-router-collab-tab="roles"]')!)
    await flush()
    if (roleName !== undefined) {
      click(container.querySelector(`[data-router-collab-role-item="${roleName}"]`)!)
      await flush()
    }
    return { root, container }
  }

  it('Router 手册条目：默认只读，编辑保存写回固定名文件', async () => {
    let text = '旧手册'
    const api = catalogApi({ unavailable: true, providers: [] }, {
      readRouterPrompt: async () => text,
      saveRouterPrompt: async (next) => { text = next; return next },
    })
    const store = startCollaborationStore({ api })
    const props = baseProps(store)
    const { root, container } = render(props)
    await act(async () => { root.render(createElement(CollaborationView, props)) })
    await flush()
    click(container.querySelector('[data-router-collab-tab="roles"]')!)
    await flush()
    click(container.querySelector('[data-router-collab-role-item="Router"]')!)
    await flush()
    expect(container.querySelector('[data-router-collab-router-prompt-text]')!.textContent).toContain('旧手册')
    click(container.querySelector('[data-router-collab-router-prompt-edit]')!)
    await flush()
    await act(async () => { setFieldValue(container.querySelector<HTMLTextAreaElement>('[data-router-collab-router-prompt]')!, '新手册') })
    click(container.querySelector('[data-router-collab-router-prompt-save]')!)
    await flush()
    await flush()
    expect(text).toBe('新手册')
    expect(container.querySelector('[data-router-collab-router-prompt-text]')!.textContent).toContain('新手册')
    await act(async () => { root.unmount() })
  })

  it('两块默认只读：页面上没有可编辑输入，也没有统一保存按钮，也没有候选模型块', async () => {
    const { api } = rolesApi([{ name: '测试工程师', description: '写测试用例并报告' }])
    const { root, container } = await mountRoles(api, '测试工程师')
    expect(container.querySelector('[data-router-collab-role-name]')).toBeNull()
    expect(container.querySelector('[data-router-collab-role-desc]')).toBeNull()
    expect(container.querySelector('[data-router-collab-role-models]')).toBeNull()
    expect(container.querySelector('[data-router-collab-role-save]')).toBeNull()
    // 编辑器里一个 input/textarea 都没有。
    expect(container.querySelectorAll('[data-router-collab-role-editor] input, [data-router-collab-role-editor] textarea')).toHaveLength(0)
    // 只读文本在。
    expect(container.querySelector('[data-router-collab-role-name-text]')?.textContent).toContain('测试工程师')
    expect(container.querySelector('[data-router-collab-role-desc-text]')?.textContent).toContain('写测试用例并报告')
    await act(async () => { root.unmount() })
  })

  it('点各块的「编辑」才出现该块的输入与保存/取消，其它块仍只读', async () => {
    const { api } = rolesApi([{ name: '主管', description: '旧说明' }])
    const { root, container } = await mountRoles(api, '主管')
    // 名称块。
    startEdit(container, 'name')
    expect(container.querySelector('[data-router-collab-role-name]')).toBeTruthy()
    expect(container.querySelector('[data-router-collab-role-name-save]')).toBeTruthy()
    expect(container.querySelector('[data-router-collab-role-name-cancel]')).toBeTruthy()
    expect(container.querySelector('[data-router-collab-role-desc]')).toBeNull()
    click(container.querySelector('[data-router-collab-role-name-cancel]')!)
    expect(container.querySelector('[data-router-collab-role-name]')).toBeNull()
    // 说明块。
    startEdit(container, 'desc')
    expect(container.querySelector('[data-router-collab-role-desc]')).toBeTruthy()
    expect(container.querySelector('[data-router-collab-role-desc-save]')).toBeTruthy()
    expect(container.querySelector('[data-router-collab-role-desc-cancel]')).toBeTruthy()
    expect(container.querySelector('[data-router-collab-role-name]')).toBeNull()
    click(container.querySelector('[data-router-collab-role-desc-cancel]')!)
    expect(container.querySelector('[data-router-collab-role-desc]')).toBeNull()
    await act(async () => { root.unmount() })
  })

  it('名称块保存：请求体是新名 + 当前说明，不带 models', async () => {
    const { api, posts, roles } = rolesApi([{ name: '主管', description: '旧说明' }])
    const { root, container } = await mountRoles(api, '主管')
    startEdit(container, 'name')
    await act(async () => { setFieldValue(container.querySelector<HTMLInputElement>('[data-router-collab-role-name]')!, '新名字') })
    saveBlock(container, 'name')
    await flush()
    await flush()
    expect(posts).toHaveLength(1)
    expect(posts[0]!.name).toBe('新名字')
    expect(posts[0]!.description).toBe('旧说明')
    expect('models' in posts[0]!).toBe(false)
    // 角色还是那个角色（ID 不变）。
    expect(roles).toHaveLength(1)
    expect(roles[0]!.id).toBe('id-主管')
    expect(roles[0]!.name).toBe('新名字')
    // 保存后该块回到只读，显示新名字。
    expect(container.querySelector('[data-router-collab-role-name]')).toBeNull()
    expect(container.querySelector('[data-router-collab-role-name-text]')?.textContent).toContain('新名字')
    await act(async () => { root.unmount() })
  })

  it('名称块保存带角色 id：改名只改名字，列表里不多出角色', async () => {
    const { api, posts, roles } = rolesApi([{ name: '主管', description: '旧说明' }])
    const { root, container } = await mountRoles(api, '主管')
    startEdit(container, 'name')
    await act(async () => { setFieldValue(container.querySelector<HTMLInputElement>('[data-router-collab-role-name]')!, '高级主管') })
    saveBlock(container, 'name')
    await flush()
    await flush()
    // 请求体带 id（按 ID 更新，服务端文件路径不动）。
    expect(posts[0]!.id).toBe('id-主管')
    expect(posts[0]!.name).toBe('高级主管')
    expect(roles).toHaveLength(1)
    expect(roles[0]!.id).toBe('id-主管')
    expect(roles[0]!.name).toBe('高级主管')
    expect(container.querySelectorAll('[data-router-collab-role-item]')).toHaveLength(2)
    // 列表项仍指向同一个 ID（改名不孤儿化）。
    expect(container.querySelector('[data-router-collab-role-id="id-主管"]')).toBeTruthy()
    await act(async () => { root.unmount() })
  })

  it('说明块保存带角色 id：请求体是当前名 + 新说明，不带 models', async () => {
    const { api, posts, roles } = rolesApi([{ name: '主管', description: '旧说明' }])
    const { root, container } = await mountRoles(api, '主管')
    startEdit(container, 'desc')
    await act(async () => { setFieldValue(container.querySelector<HTMLTextAreaElement>('[data-router-collab-role-desc]')!, '新说明') })
    saveBlock(container, 'desc')
    await flush()
    await flush()
    expect(posts).toHaveLength(1)
    expect(posts[0]!.id).toBe('id-主管')
    expect(posts[0]!.name).toBe('主管')
    expect(posts[0]!.description).toBe('新说明')
    expect('models' in posts[0]!).toBe(false)
    expect(roles.find((r) => r.name === '主管')?.description).toBe('新说明')
    expect(container.querySelector('[data-router-collab-role-desc]')).toBeNull()
    expect(container.querySelector('[data-router-collab-role-desc-text]')?.textContent).toContain('新说明')
    await act(async () => { root.unmount() })
  })

  it('取消：丢弃该块改动、恢复只读显示值，不发请求也不动其它块', async () => {
    const { api, posts } = rolesApi([{ name: '主管', description: '旧说明' }])
    const { root, container } = await mountRoles(api, '主管')
    startEdit(container, 'name')
    await act(async () => { setFieldValue(container.querySelector<HTMLInputElement>('[data-router-collab-role-name]')!, '改坏了') })
    click(container.querySelector('[data-router-collab-role-name-cancel]')!)
    await flush()
    expect(posts).toHaveLength(0)
    expect(container.querySelector('[data-router-collab-role-name]')).toBeNull()
    expect(container.querySelector('[data-router-collab-role-name-text]')?.textContent).toContain('主管')
    expect(container.querySelector('[data-router-collab-role-desc-text]')?.textContent).toContain('旧说明')
    await act(async () => { root.unmount() })
  })

  it('页面上不存在统一保存按钮：只有两块各自的「保存」「取消」', async () => {
    const { api } = rolesApi([{ name: '主管', description: '旧说明' }])
    const { root, container } = await mountRoles(api, '主管')
    // 两块都进编辑态。
    startEdit(container, 'name')
    startEdit(container, 'desc')
    // 旧的统一保存选择器不复用。
    expect(container.querySelectorAll('[data-router-collab-role-save]')).toHaveLength(0)
    const saves = [...container.querySelectorAll('button')].filter((button) => button.textContent === '保存')
    expect(saves).toHaveLength(2)
    for (const button of saves) {
      const owned = button.hasAttribute('data-router-collab-role-name-save')
        || button.hasAttribute('data-router-collab-role-desc-save')
      expect(owned).toBe(true)
    }
    const cancels = [...container.querySelectorAll('button')].filter((button) => button.textContent === '取消')
    expect(cancels).toHaveLength(2)
    await act(async () => { root.unmount() })
  })

  it('新建角色：名称块保存后进列表，说明块再保存落盘', async () => {
    const { api, posts, roles } = rolesApi([])
    const { root, container } = await mountRoles(api)
    click(container.querySelector('[data-router-collab-role-new]')!)
    await flush()
    startEdit(container, 'name')
    await act(async () => { setFieldValue(container.querySelector<HTMLInputElement>('[data-router-collab-role-name]')!, '新执行者') })
    saveBlock(container, 'name')
    await flush()
    await flush()
    expect(posts).toHaveLength(1)
    expect(posts[0]!.name).toBe('新执行者')
    expect(posts[0]!.id).toBeUndefined()
    startEdit(container, 'desc')
    await act(async () => { setFieldValue(container.querySelector<HTMLTextAreaElement>('[data-router-collab-role-desc]')!, '职责说明') })
    saveBlock(container, 'desc')
    await flush()
    await flush()
    expect(posts).toHaveLength(2)
    expect(posts[1]!.id).toBe('id-新执行者')
    expect(roles.find((r) => r.name === '新执行者')?.description).toBe('职责说明')
    await act(async () => { root.unmount() })
  })

  it('未保存提示按块给：只有动过的那块显示「未保存」', async () => {
    const { api } = rolesApi([{ name: '主管', description: '旧说明' }])
    const { root, container } = await mountRoles(api, '主管')
    startEdit(container, 'name')
    await act(async () => { setFieldValue(container.querySelector<HTMLInputElement>('[data-router-collab-role-name]')!, '改名') })
    await flush()
    expect(container.querySelector('[data-router-collab-role-name-dirty]')).toBeTruthy()
    expect(container.querySelector('[data-router-collab-role-desc-dirty]')).toBeNull()
    await act(async () => { root.unmount() })
  })

  it('保存失败：块内显示错误，草稿还在该块的编辑态里', async () => {
    const { api } = rolesApi([{ name: '主管', description: '旧说明' }])
    const failing: CollaborationApi = { ...api, saveRole: async () => { throw new Error('保存失败：网络') } }
    const { root, container } = await mountRoles(failing, '主管')
    startEdit(container, 'name')
    await act(async () => { setFieldValue(container.querySelector<HTMLInputElement>('[data-router-collab-role-name]')!, '新名字') })
    saveBlock(container, 'name')
    await flush()
    await flush()
    expect(container.querySelector('[data-router-collab-role-error]')?.textContent).toContain('保存失败：网络')
    // 草稿还在编辑态。
    expect(container.querySelector('[data-router-collab-role-name]')).toBeTruthy()
    await act(async () => { root.unmount() })
  })

  it('左侧预览只用职责', async () => {
    const { api } = rolesApi([{ name: '测试工程师', description: '写测试用例并报告' }])
    const { root, container } = await mountRoles(api)
    const item = container.querySelector('[data-router-collab-role-item="测试工程师"]')
    expect(item?.textContent).toContain('写测试用例并报告')
    await act(async () => { root.unmount() })
  })

})

describe('staleasyncresultsignored — 切换根后旧响应不落地', () => {
  it('根 A 在途时切到根 B：显示 B 的空态，不出现 A 的记录', async () => {
    let resolveA: (r: WorkRecord[]) => void = () => {}
    const api: CollaborationApi = {
      listRecords: (id) => id === 'root-A' ? new Promise<WorkRecord[]>((resolve) => { resolveA = resolve }) : Promise.resolve([]),
      readRecord: async () => ({ record: {} as WorkRecord, path: '' }),
      listRoles: async () => [],
      saveRole: async (input) => ({ id: input.id ?? `id-${input.name}`, name: input.name, description: input.description }),
      listModelCatalog: async () => ({ unavailable: true, providers: [] }),
      readRouterPrompt: async () => '',
      saveRouterPrompt: async (text) => text,
      readModelLevels: async () => ({ path: undefined, catalogUnavailable: true, entries: [], problem: undefined }),
    saveModelLevel: async (_model, level) => ({ level: level ?? 'medium', source: 'explicit' }),
          saveModelWeight: async (_provider, model, weight) => ({ model, weight }),
          readProviderConcurrency: async () => ({ path: '/tmp/cc.json', default: 5, limits: {}, active: {} }),
          saveProviderConcurrencyDefault: async (value) => ({ default: value, limits: {} }),
          saveProviderConcurrencyLimit: async (provider, limit) => ({ default: 5, limits: limit === null ? {} : { [provider]: limit } }),
          readModelEnableState: async () => ({ providers: [], disabled: { providers: [], models: [] }, status: 'ok' }),
          saveModelEnableProvider: async () => ({ providers: [], disabled: { providers: [], models: [] }, status: 'ok' }),
          saveModelEnableModel: async () => ({ providers: [], disabled: { providers: [], models: [] }, status: 'ok' }),
      listRoleProblems: async () => [],
    }
    const store = startCollaborationStore({ api })
    store.setCurrentSession('root-A')
    const props = baseProps(store)
    const { root, container } = render(props)
    await act(async () => { root.render(createElement(CollaborationView, props)) })
    await flush()
    const input = container.querySelector<HTMLInputElement>('[data-router-collab-root-input]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'root-B')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { resolveA([taskRecord]) })
    await flush()
    expect(container.querySelectorAll('[data-router-collab-task-item]')).toHaveLength(0)
    await act(async () => { root.unmount() })
  })

  it('切到根 B 后同步清掉 A 的记录与正文', async () => {
    const { api } = scriptedApi({ records: [taskRecord, assignmentRecord, reportRecord], record: { record: reportRecord, path: '/p' } })
    const store = startCollaborationStore({ api })
    store.setCurrentSession('root-1')
    const props = baseProps(store)
    const { root, container } = render(props)
    await act(async () => { root.render(createElement(CollaborationView, props)) })
    await flush()
    expect(container.querySelector('[data-router-collab-task-detail]')?.textContent).toContain(reportRecord.body)
    act(() => { store.setCurrentSession('root-B') })
    await flush()
    expect(store.get().records).toEqual([])
    expect(store.get().selectedRecord).toBeUndefined()
    expect(container.querySelectorAll('[data-router-collab-task-item]')).toHaveLength(0)
    expect(container.querySelector('[data-router-collab-task-detail]')).toBeNull()
    await act(async () => { root.unmount() })
  })
})
