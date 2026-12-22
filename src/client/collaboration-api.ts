/**
 * 协作工作台客户端 API（计划 Task 3，Layer 4）。
 *
 * 方法与宿主薄路由（/router/collaboration/*）逐字对齐：
 *   listRecords(rootSessionId, query?) → WorkRecord[]
 *   readRecord(rootSessionId, taskId, recordId) → SavedRecord
 *   listRoles() → RoleTemplate[]
 *   saveRole({id?,name,description}) → RoleTemplate（带 id 按 ID 更新）
 *   listModelCatalog() → 已注册模型清单（GET /models）
 *   readRouterPrompt() / saveRouterPrompt(text) → Router 手册（GET/PUT /prompt）
 *
 * 浏览器半边纪律：fetch 可注入（缺省 globalThis.fetch，同源会话登录传输沿用宿主既有
 * transport，不自建传输层）；失败**不**变成空数组——抛 CollaborationApiError 并保留
 * {error:{code,message}} 的 code/message/status，调用方据此显示错误与重试。只 type-only
 * 引入新类型（types.ts 零 node 依赖），不 bundle node:path/fs/oldcore。
 */

import type { RecordQuery, RoleTemplate, SavedRecord, WorkRecord } from '../collaboration/types.ts'

/** 宿主路由前缀（与 src/collaboration/routes.ts 逐字对齐；此处重复字符串，避免客户端 import 宿主 node 模块）。 */
export const COLLABORATION_API_RECORDS_PATH = '/router/collaboration/records'
export const COLLABORATION_API_RECORD_PATH = '/router/collaboration/record'
export const COLLABORATION_API_ROLES_PATH = '/router/collaboration/roles'
export const COLLABORATION_API_MODELS_PATH = '/router/collaboration/models'
export const COLLABORATION_API_PROMPT_PATH = '/router/collaboration/prompt'
export const COLLABORATION_API_MODEL_LEVELS_PATH = '/router/collaboration/model-levels'
export const COLLABORATION_API_MODEL_WEIGHTS_PATH = '/router/collaboration/model-weights'
export const COLLABORATION_API_PROVIDER_CONCURRENCY_PATH = '/router/collaboration/provider-concurrency'
export const COLLABORATION_API_ROLE_PROBLEMS_PATH = '/router/collaboration/role-problems'
/** 派发子会话汇总（左侧会话树形列表数据源；与宿主 routes.ts 的 COLLABORATION_DISPATCHED_SESSIONS_PATH 逐字对齐）。 */
export const COLLABORATION_API_DISPATCHED_SESSIONS_PATH = '/router/collaboration/dispatched-sessions'

/** 宿主 dsh-model-enable 插件的同源接口（GET/POST /model-enable/state；不引它的包，直接走 fetch）。 */
export const MODEL_ENABLE_STATE_PATH = '/model-enable/state'

/**
 * GET /model-levels 快照（面板数据源；key-type 提供方也在此）。
 *
 * 一处聚合口径：entries **一行一个模型**（host 按模型 id 归并），provider 只是「第一个提供它的家」，
 * providers 是全部提供它的家；providerName 是这些家的显示名（多家用「、」拼好）。保存只认 model。
 */
export interface CollaborationModelLevelsSnapshot {
  path: string | undefined
  catalogUnavailable: boolean
  entries: Array<{
    provider: string
    providers: string[]
    providerName: string
    model: string
    modelName: string
    level: 'high' | 'medium' | 'low'
    source: 'explicit' | 'preset' | 'default'
    /** 模型权重（0–10；缺省 = 默认 5，派发侧 0 = 永不选）。兼容字段：第一个 provider 的值。 */
    weight: number
    /** 该模型在每家 provider 各自的权重（0–10；面板按家分组展示）。 */
    weights: Record<string, number>
    routable: boolean
  }>
  problem?: string
}

/** PUT /model-levels 的保存结果（host 回显生效级别）。 */
export interface CollaborationModelLevel {
  level: 'high' | 'medium' | 'low'
  source: 'explicit' | 'preset' | 'default'
}

/** PUT /model-weights 的保存结果（host 回显生效权重）。 */
export interface CollaborationModelWeight {
  model: string
  /** 0–10；null = 回到默认 5。 */
  weight: number | null
}

/** GET /provider-concurrency 快照：默认上限、各家覆盖与当前占用。 */
export interface CollaborationProviderConcurrencySnapshot {
  path: string
  /** 默认并发上限（作用于未单独设置的家）。 */
  default: number
  limits: Record<string, number>
  active: Record<string, number>
  problem?: string
}

/** PUT /provider-concurrency 的保存结果。 */
export interface CollaborationProviderConcurrencySaved {
  default: number
  limits: Record<string, number>
}

/** GET /model-enable/state 的视图（宿主 dsh-model-enable 插件；disabled 是禁用清单）。 */
export interface ModelEnableState {
  providers: Array<{ id: string; name: string; models: Array<{ id: string; name: string }> }>
  disabled: { providers: string[]; models: Array<{ provider: string; model: string }> }
  status: string
}

/**
 * 左侧会话树形列表的数据源契约（与 threadharbor 的树形浏览器对齐，字段名逐字一致，设计文档 §4.5 / §5.1）：
 * 一条 = 一个 Router 派出的子会话。
 */
export interface RouterChildRow {
  readonly childSessionId: string
  /** 父会话 id（派发时已知；旧记录可能缺省，由数据源条目用会话清单的父子关系补）。 */
  readonly parentSessionId?: string
  /** 角色名（分工记录 sessions[].label；缺失时回退 title 里「：」前的部分）。 */
  readonly roleName: string
  /** 工作状态（分工记录 workLabel，原样透传）。 */
  readonly workLabel: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** GET /dispatched-sessions 的应答行（在契约字段之外多带排查字段；数据源条目只取契约字段）。 */
export interface DispatchedSessionRow extends RouterChildRow {
  readonly rootSessionId?: string
  readonly taskId?: string
}

/** GET /dispatched-sessions 的客户端结果：304 时 notModified=true（沿用上次数据）。 */
export interface DispatchedSessionsResult {
  notModified: boolean
  rows: RouterChildRow[]
  generatedAt: number
  etag?: string
}

/** 数据源条目要用的取数面（与 CollaborationApi 分开，避免改动既有 stub 的形状）。 */
export interface DispatchedSessionsApi {
  /** GET /router/collaboration/dispatched-sessions；可带上次的 ETag（If-None-Match），命中时 notModified=true。 */
  listDispatchedSessions(ifNoneMatch?: string): Promise<DispatchedSessionsResult>
}

/** GET /role-problems 的一个坏角色文件条目。 */
export interface CollaborationRoleProblem {
  file: string
  path: string
  code: string
  message: string
}

/** GET /models 的页面清单。只用 id 与 name。 */
export interface CollaborationModelCatalog {
  unavailable: boolean
  providers: Array<{
    id: string
    name: string
    models: Array<{ id: string; name: string }>
    error?: string
  }>
}

/** 请求失败（网络/HTTP 错误体）；code 是宿主错误码（INVALID_INPUT/NOT_FOUND/…），status 是 HTTP 状态。 */
export class CollaborationApiError extends Error {
  readonly code?: string
  readonly status?: number

  constructor(message: string, code?: string, status?: number) {
    super(message)
    this.name = 'CollaborationApiError'
    this.code = code
    this.status = status
  }
}

/** api 需要的 fetch 最小面（结构化，测试可用任何形状相近的对象充当）。 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** createCollaborationApi 的依赖（fetch 可缺省，缺省走浏览器全局）。 */
export interface CollaborationApiDeps {
  fetch?: FetchLike
}

/** 工作台 API 的封装面。失败一律抛 CollaborationApiError，绝不返回空数组冒充成功。 */
export interface CollaborationApi {
  listRecords(rootSessionId: string, query?: RecordQuery): Promise<WorkRecord[]>
  readRecord(rootSessionId: string, taskId: string, recordId: string): Promise<SavedRecord>
  listRoles(): Promise<RoleTemplate[]>
  saveRole(input: { id?: string; name: string; description: string }): Promise<RoleTemplate>
  listModelCatalog(): Promise<CollaborationModelCatalog>
  readModelLevels(): Promise<CollaborationModelLevelsSnapshot>
  /** 设一个模型的能力级别（对全 provider 生效）；level=null 恢复预填/默认。 */
  saveModelLevel(model: string, level: 'high' | 'medium' | 'low' | null): Promise<CollaborationModelLevel>
  /** 设某家 provider 下某个模型的权重；weight=null 恢复默认 5。 */
  saveModelWeight(provider: string, model: string, weight: number | null): Promise<CollaborationModelWeight>
  /** 读每家并发上限快照（默认 + 各家覆盖 + 当前占用）。 */
  readProviderConcurrency(): Promise<CollaborationProviderConcurrencySnapshot>
  /** 设默认并发上限（作用于未单独设置的家）。 */
  saveProviderConcurrencyDefault(value: number): Promise<CollaborationProviderConcurrencySaved>
  /** 设一家的并发上限；limit=null 回到默认。 */
  saveProviderConcurrencyLimit(provider: string, limit: number | null): Promise<CollaborationProviderConcurrencySaved>
  /** 读宿主 key 型 provider 启用清单（dsh-model-enable 的 /model-enable/state）。 */
  readModelEnableState(): Promise<ModelEnableState>
  /** 开关某家 key 型 provider（POST {action:'set-provider'}）；失败抛错。 */
  saveModelEnableProvider(provider: string, enabled: boolean): Promise<ModelEnableState>
  /** 开关某家某模型的启用（POST {action:'set-model'}）；失败抛错。 */
  saveModelEnableModel(provider: string, model: string, enabled: boolean): Promise<ModelEnableState>
  listRoleProblems(): Promise<CollaborationRoleProblem[]>
  readRouterPrompt(): Promise<string>
  saveRouterPrompt(text: string): Promise<string>
}

/** 把响应体收成 JSON；解析失败给 null。 */
async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

/** PUT /provider-concurrency 应答体 { default, limits } 的校验与收形。 */
function readConcurrencySaved(body: unknown): CollaborationProviderConcurrencySaved {
  if (
    body === null
    || typeof body !== 'object'
    || typeof (body as { default?: unknown }).default !== 'number'
    || typeof (body as { limits?: unknown }).limits !== 'object'
    || (body as { limits?: unknown }).limits === null
  ) {
    throw new CollaborationApiError('router: provider-concurrency response missing saved config')
  }
  return body as CollaborationProviderConcurrencySaved
}

/** 从错误体提取 {code,message}；缺则退回 HTTP 状态描述。 */
function errorFromBody(body: unknown, status: number): { code?: string; message: string } {
  if (body !== null && typeof body === 'object') {
    const error = (body as { error?: unknown }).error
    if (error !== null && typeof error === 'object') {
      const code = (error as { code?: unknown }).code
      const message = (error as { message?: unknown }).message
      return {
        code: typeof code === 'string' ? code : undefined,
        message: typeof message === 'string' && message.length > 0 ? message : `router: HTTP ${status}`,
      }
    }
    if (typeof error === 'string' && error.length > 0) {
      return { message: error }
    }
  }
  return { message: `router: HTTP ${status}` }
}

/** GET/POST /model-enable/state 应答体的校验与收形（GET 顶层即视图；POST 是 { ok, view } 或 { ok:false, code, error }）。 */
function readModelEnableResponse(body: unknown): ModelEnableState {
  if (body !== null && typeof body === 'object') {
    const ok = (body as { ok?: unknown }).ok
    if (ok === false) {
      const code = (body as { code?: unknown }).code
      const error = (body as { error?: unknown }).error
      throw new CollaborationApiError(
        typeof error === 'string' && error.length > 0 ? error : 'model-enable: request rejected',
        typeof code === 'string' ? code : undefined,
      )
    }
    const view = (body as { view?: unknown }).view
    const candidate = view !== undefined ? view : body
    if (
      candidate !== null && typeof candidate === 'object'
      && Array.isArray((candidate as { providers?: unknown }).providers)
      && (candidate as { disabled?: unknown }).disabled !== null
      && typeof (candidate as { disabled?: unknown }).disabled === 'object'
    ) {
      return candidate as ModelEnableState
    }
  }
  throw new CollaborationApiError('model-enable: state response missing view')
}

export function createCollaborationApi(deps: CollaborationApiDeps = {}): CollaborationApi & DispatchedSessionsApi {
  const doFetch = deps.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init))

  /** 发请求并解包：非 2xx 抛 CollaborationApiError（保留 code/message/status）。 */
  async function request(path: string, init: RequestInit): Promise<unknown> {
    const response = await doFetch(path, init)
    const body = await readJson(response)
    if (!response.ok) {
      const { code, message } = errorFromBody(body, response.status)
      throw new CollaborationApiError(message, code, response.status)
    }
    return body
  }

  return {
    async listRecords(rootSessionId: string, query?: RecordQuery): Promise<WorkRecord[]> {
      const params = new URLSearchParams({ rootSessionId })
      if (query?.taskId !== undefined) params.set('taskId', query.taskId)
      if (query?.kind !== undefined) params.set('kind', query.kind)
      const body = await request(`${COLLABORATION_API_RECORDS_PATH}?${params.toString()}`, { headers: { accept: 'application/json' } })
      if (!Array.isArray(body)) throw new CollaborationApiError('router: records response missing array')
      return body as WorkRecord[]
    },

    async readRecord(rootSessionId: string, taskId: string, recordId: string): Promise<SavedRecord> {
      const params = new URLSearchParams({ rootSessionId, taskId, recordId })
      const body = await request(`${COLLABORATION_API_RECORD_PATH}?${params.toString()}`, { headers: { accept: 'application/json' } })
      const saved = body as SavedRecord | null
      if (saved === null || typeof saved !== 'object' || typeof saved.record !== 'object' || saved.record === null) {
        throw new CollaborationApiError('router: record response missing record')
      }
      return saved as SavedRecord
    },

    async listRoles(): Promise<RoleTemplate[]> {
      const body = await request(COLLABORATION_API_ROLES_PATH, { headers: { accept: 'application/json' } })
      if (!Array.isArray(body)) throw new CollaborationApiError('router: roles response missing array')
      return body as RoleTemplate[]
    },

    async saveRole(input: { id?: string; name: string; description: string }): Promise<RoleTemplate> {
      // 带 id = 按该角色 ID 更新（改名只改内容、文件路径不动）；不带 id = 新建。
      const payload: { id?: string; name: string; description: string } =
        input.id !== undefined && input.id !== ''
          ? { id: input.id, name: input.name, description: input.description }
          : { name: input.name, description: input.description }
      const body = await request(COLLABORATION_API_ROLES_PATH, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const role = body as RoleTemplate | null
      if (role === null || typeof role !== 'object' || typeof role.name !== 'string') {
        throw new CollaborationApiError('router: roles response missing role')
      }
      return role as RoleTemplate
    },

    async listModelCatalog(): Promise<CollaborationModelCatalog> {
      const body = await request(COLLABORATION_API_MODELS_PATH, { headers: { accept: 'application/json' } })
      if (
        body === null
        || typeof body !== 'object'
        || typeof (body as { unavailable?: unknown }).unavailable !== 'boolean'
        || !Array.isArray((body as { providers?: unknown }).providers)
      ) {
        throw new CollaborationApiError('router: models response missing catalog')
      }
      return body as CollaborationModelCatalog
    },

    async readModelLevels(): Promise<CollaborationModelLevelsSnapshot> {
      const body = await request(COLLABORATION_API_MODEL_LEVELS_PATH, { headers: { accept: 'application/json' } })
      if (
        body === null
        || typeof body !== 'object'
        || typeof (body as { catalogUnavailable?: unknown }).catalogUnavailable !== 'boolean'
        || !Array.isArray((body as { entries?: unknown }).entries)
      ) {
        throw new CollaborationApiError('router: model-levels response missing snapshot')
      }
      return body as CollaborationModelLevelsSnapshot
    },

    async saveModelLevel(model: string, level: 'high' | 'medium' | 'low' | null): Promise<CollaborationModelLevel> {
      // 只发 { model, level }：provider 不参与（能力级别是模型的属性，一次写入对所有家生效）。
      const body = await request(COLLABORATION_API_MODEL_LEVELS_PATH, {
        method: 'PUT',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ model, level }),
      })
      const entry = (body as { entry?: unknown } | null)?.entry
      if (entry === null || typeof entry !== 'object') {
        throw new CollaborationApiError('router: model-levels response missing entry')
      }
      const saved = entry as { level?: unknown; source?: unknown }
      const savedLevel = saved.level === 'high' || saved.level === 'medium' || saved.level === 'low' ? saved.level : undefined
      if (savedLevel === undefined) {
        throw new CollaborationApiError('router: model-levels response missing level')
      }
      const source = saved.source === 'explicit' || saved.source === 'preset' ? saved.source : 'default'
      return { level: savedLevel, source }
    },

    async saveModelWeight(provider, model, weight) {
      // 发 { provider, model, weight }：权重按 provider + model，weight 为 0–10 整数或 null（null = 回到默认 5）。
      const body = await request(COLLABORATION_API_MODEL_WEIGHTS_PATH, {
        method: 'PUT',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ provider, model, weight }),
      })
      const entry = (body as { entry?: unknown } | null)?.entry
      if (entry === null || typeof entry !== 'object' || typeof (entry as { model?: unknown }).model !== 'string') {
        throw new CollaborationApiError('router: model-weights response missing entry')
      }
      const savedWeight = (entry as { weight?: unknown }).weight
      if (savedWeight !== null && (typeof savedWeight !== 'number' || !Number.isInteger(savedWeight) || savedWeight < 0 || savedWeight > 10)) {
        throw new CollaborationApiError('router: model-weights response missing weight')
      }
      return { model: (entry as { model: string }).model, weight: savedWeight as number | null }
    },

    async readProviderConcurrency() {
      const body = await request(COLLABORATION_API_PROVIDER_CONCURRENCY_PATH, { headers: { accept: 'application/json' } })
      if (
        body === null
        || typeof body !== 'object'
        || typeof (body as { path?: unknown }).path !== 'string'
        || typeof (body as { default?: unknown }).default !== 'number'
        || typeof (body as { limits?: unknown }).limits !== 'object'
        || (body as { limits?: unknown }).limits === null
        || typeof (body as { active?: unknown }).active !== 'object'
        || (body as { active?: unknown }).active === null
      ) {
        throw new CollaborationApiError('router: provider-concurrency response missing snapshot')
      }
      return body as CollaborationProviderConcurrencySnapshot
    },

    async saveProviderConcurrencyDefault(value) {
      const body = await request(COLLABORATION_API_PROVIDER_CONCURRENCY_PATH, {
        method: 'PUT',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ default: value }),
      })
      return readConcurrencySaved(body)
    },

    async saveProviderConcurrencyLimit(provider, limit) {
      const body = await request(COLLABORATION_API_PROVIDER_CONCURRENCY_PATH, {
        method: 'PUT',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ provider, limit }),
      })
      return readConcurrencySaved(body)
    },

    async readModelEnableState() {
      const body = await request(MODEL_ENABLE_STATE_PATH, { headers: { accept: 'application/json' } })
      return readModelEnableResponse(body)
    },

    async saveModelEnableProvider(provider, enabled) {
      const body = await request(MODEL_ENABLE_STATE_PATH, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'set-provider', provider, enabled }),
      })
      return readModelEnableResponse(body)
    },

    async saveModelEnableModel(provider, model, enabled) {
      const body = await request(MODEL_ENABLE_STATE_PATH, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'set-model', provider, model, enabled }),
      })
      return readModelEnableResponse(body)
    },

    async listRoleProblems(): Promise<CollaborationRoleProblem[]> {
      const body = await request(COLLABORATION_API_ROLE_PROBLEMS_PATH, { headers: { accept: 'application/json' } })
      if (body === null || typeof body !== 'object' || !Array.isArray((body as { problems?: unknown }).problems)) {
        throw new CollaborationApiError('router: role-problems response missing problems')
      }
      return body as CollaborationRoleProblem[]
    },

    async readRouterPrompt(): Promise<string> {
      const body = await request(COLLABORATION_API_PROMPT_PATH, { headers: { accept: 'application/json' } })
      if (body === null || typeof body !== 'object' || typeof (body as { prompt?: unknown }).prompt !== 'string') {
        throw new CollaborationApiError('router: prompt response missing prompt')
      }
      return (body as { prompt: string }).prompt
    },

    async saveRouterPrompt(text: string): Promise<string> {
      const body = await request(COLLABORATION_API_PROMPT_PATH, {
        method: 'PUT',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: text }),
      })
      if (body === null || typeof body !== 'object' || typeof (body as { prompt?: unknown }).prompt !== 'string') {
        throw new CollaborationApiError('router: prompt response missing prompt')
      }
      return (body as { prompt: string }).prompt
    },

    async listDispatchedSessions(ifNoneMatch?: string): Promise<DispatchedSessionsResult> {
      const headers: Record<string, string> = { accept: 'application/json' }
      if (ifNoneMatch !== undefined && ifNoneMatch !== '') headers['if-none-match'] = ifNoneMatch
      const response = await doFetch(COLLABORATION_API_DISPATCHED_SESSIONS_PATH, { headers })
      const etagHeader = typeof response.headers?.get === 'function' ? response.headers.get('etag') : null
      const etag = typeof etagHeader === 'string' && etagHeader !== '' ? etagHeader : undefined
      // 304 = 没变化（沿用上次数据），不是错误。
      if (response.status === 304) {
        return { notModified: true, rows: [], generatedAt: 0, ...(etag === undefined ? {} : { etag }) }
      }
      const body = await readJson(response)
      if (!response.ok) {
        const { code, message } = errorFromBody(body, response.status)
        throw new CollaborationApiError(message, code, response.status)
      }
      if (body === null || typeof body !== 'object' || !Array.isArray((body as { rows?: unknown }).rows)) {
        throw new CollaborationApiError('router: dispatched-sessions response missing rows')
      }
      const generatedAt = typeof (body as { generatedAt?: unknown }).generatedAt === 'number'
        ? (body as { generatedAt: number }).generatedAt
        : 0
      const rows: RouterChildRow[] = []
      for (const raw of (body as { rows: unknown[] }).rows) {
        if (raw === null || typeof raw !== 'object') continue
        const row = raw as Record<string, unknown>
        if (typeof row.childSessionId !== 'string' || row.childSessionId === '') continue
        rows.push({
          childSessionId: row.childSessionId,
          ...(typeof row.parentSessionId === 'string' && row.parentSessionId !== '' ? { parentSessionId: row.parentSessionId } : {}),
          roleName: typeof row.roleName === 'string' ? row.roleName : '',
          workLabel: typeof row.workLabel === 'string' ? row.workLabel : '',
          createdAt: typeof row.createdAt === 'number' ? row.createdAt : 0,
          updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
        })
      }
      return { notModified: false, rows, generatedAt, ...(etag === undefined ? {} : { etag }) }
    },
  }
}
