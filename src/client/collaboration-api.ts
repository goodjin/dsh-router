/**
 * 协作工作台客户端 API（计划 Task 3，Layer 4）。
 *
 * 方法与宿主薄路由（/router/collaboration/*）逐字对齐：
 *   listRecords(rootSessionId, query?) → WorkRecord[]
 *   readRecord(rootSessionId, taskId, recordId) → SavedRecord
 *   listRoles() → RoleTemplate[]
 *   saveRole({id?,name,description,models?}) → RoleTemplate（带 id 按 ID 更新；models 缺省不写入请求体）
 *   listModelCatalog() → 已注册模型清单（GET /models）
 *   readRouterPrompt() / saveRouterPrompt(text) → Router 手册（GET/PUT /prompt）
 *
 * 浏览器半边纪律：fetch 可注入（缺省 globalThis.fetch，同源会话登录传输沿用宿主既有
 * transport，不自建传输层）；失败**不**变成空数组——抛 CollaborationApiError 并保留
 * {error:{code,message}} 的 code/message/status，调用方据此显示错误与重试。只 type-only
 * 引入新类型（types.ts 零 node 依赖），不 bundle node:path/fs/oldcore。
 */

import type { RecordQuery, RoleModelCandidate, RoleTemplate, SavedRecord, WorkRecord } from '../collaboration/types.ts'

/** 宿主路由前缀（与 src/collaboration/routes.ts 逐字对齐；此处重复字符串，避免客户端 import 宿主 node 模块）。 */
export const COLLABORATION_API_RECORDS_PATH = '/router/collaboration/records'
export const COLLABORATION_API_RECORD_PATH = '/router/collaboration/record'
export const COLLABORATION_API_ROLES_PATH = '/router/collaboration/roles'
export const COLLABORATION_API_MODELS_PATH = '/router/collaboration/models'
export const COLLABORATION_API_PROMPT_PATH = '/router/collaboration/prompt'
export const COLLABORATION_API_MODEL_LEVELS_PATH = '/router/collaboration/model-levels'
export const COLLABORATION_API_ROLE_PROBLEMS_PATH = '/router/collaboration/role-problems'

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
    routable: boolean
  }>
  problem?: string
}

/** PUT /model-levels 的保存结果（host 回显生效级别）。 */
export interface CollaborationModelLevel {
  level: 'high' | 'medium' | 'low'
  source: 'explicit' | 'preset' | 'default'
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
  saveRole(input: { id?: string; name: string; description: string; models?: RoleModelCandidate[] }): Promise<RoleTemplate>
  listModelCatalog(): Promise<CollaborationModelCatalog>
  readModelLevels(): Promise<CollaborationModelLevelsSnapshot>
  /** 设一个模型的能力级别（对全 provider 生效）；level=null 恢复预填/默认。 */
  saveModelLevel(model: string, level: 'high' | 'medium' | 'low' | null): Promise<CollaborationModelLevel>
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

export function createCollaborationApi(deps: CollaborationApiDeps = {}): CollaborationApi {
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

    async saveRole(input: { id?: string; name: string; description: string; models?: RoleModelCandidate[] }): Promise<RoleTemplate> {
      // 带 id = 按该角色 ID 更新（改名只改内容、文件路径不动）；不带 id = 新建。
      const payload: { id?: string; name: string; description: string; models?: RoleModelCandidate[] } =
        input.id !== undefined && input.id !== ''
          ? { id: input.id, name: input.name, description: input.description }
          : { name: input.name, description: input.description }
      if (input.models !== undefined) payload.models = input.models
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
  }
}
