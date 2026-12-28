/**
 * 轻量协作宿主薄路由（计划 Task 3，Layer 4）。
 *
 * 前缀 `/router/collaboration`，五条只读/模板路由：
 *   GET  /records?rootSessionId=&taskId=&kind=  → WorkRecord[]（复用 RecordStore.list）
 *   GET  /record?rootSessionId=&taskId=&recordId= → SavedRecord（复用 RecordStore.read）
 *   GET  /roles                                 → RoleTemplate[]（复用 RoleStore.list）
 *   POST /roles {id?,name,description}         → RoleTemplate（带 id 按 ID 更新、不带 id 新建）
 *   GET  /models                                → 可路由模型清单（sessionController.modelCatalog；缺席时 200 且 unavailable）
 *   GET/PUT /prompt                             → Router 手册（固定名文件；PUT 原子写盘）
 *
 * 第一版工作台只读任务资料：记录修改由模型工具负责，宿主不挂任务写/控制路由
 * （旧 /router/tasks/control 等一概不注册）。本文件只折叠 HTTP，逻辑全部在注入的
 * 真实 RecordStore/RoleStore——与模型工具 router_role_list/router_role_save 共享同一
 * RoleStore 单实例（routes_reuse_store）。不 import 旧 host/routes（旧 core 依赖树）。
 *
 * 准入与错误口径（与现有 same-origin 协议一致）：
 *  - 每条请求先过 connection.admit 同一登录准入，再进 datastore IO（admit 拒绝零 IO）；
 *  - 未识别方法 405（带 allow 头）；坏 JSON 400；POST 体 1MiB 上限 413；
 *  - CollaborationError 按 code 映射：INVALID_INPUT 400 / NOT_FOUND 404 /
 *    CORRUPT_RECORD 500 / IO_ERROR 500；
 *  - 原始失败一律 `{error:{code,message}}` 透出，不伪装成 200/空列表。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

import { CollaborationError, type RecordQuery, type RecordStore, type RoleProblem, type RoleStore } from './types.ts'
import { emptyDispatchedSessionsSnapshot, type DispatchedSessionsSource } from './dispatched-sessions.ts'
import type { RouterPromptService } from './router-prompt.ts'
import type { SessionRulesRefreshResult } from './session-rules.ts'
import { isValidSessionId } from './path-guard.ts'
import { createModelWeightsStore, DEFAULT_MODEL_WEIGHT } from './model-weights.ts'
import { createProviderConcurrencyStore, createProviderConcurrencyGate } from './provider-concurrency.ts'
import { createModelLevelsStore, effectiveLevelOf, presetPairs, type ModelLevel, type ModelLevelEntry, type ModelLevelsRead, MODEL_WIDE_PROVIDER, explicitLevelFor } from './model-levels.ts'

/**
 * GET model-levels 应答里的一个条目：在生效结果上带显示名。
 * `ModelLevelEntry`（model-levels.ts）不带名字；这里按「provider 有名字就用名字、
 * 否则回落 id」补出，面板直接渲染。
 */
type ModelLevelEntryWithNames = ModelLevelEntry & { providerName: string; modelName: string }

/** 给生效条目补显示名（缺省回落 id；GET 应答统一形状）。 */
function withNames(
  entry: ModelLevelEntry,
  providerName: string,
  modelName: string,
): ModelLevelEntryWithNames {
  return {
    provider: entry.provider,
    model: entry.model,
    level: entry.level,
    source: entry.source,
    providerName: providerName === '' ? entry.provider : providerName,
    modelName: modelName === '' ? entry.model : modelName,
  }
}

/** 三条路由前缀（与客户端 api 一侧逐字对齐）。 */
export const COLLABORATION_RECORDS_PATH = '/router/collaboration/records'
export const COLLABORATION_RECORD_PATH = '/router/collaboration/record'
export const COLLABORATION_ROLES_PATH = '/router/collaboration/roles'
export const COLLABORATION_MODELS_PATH = '/router/collaboration/models'
export const COLLABORATION_PROMPT_PATH = '/router/collaboration/prompt'
/** 模型能力级别（GET 一次读全部 / PUT 单条改；§3.5）。 */
export const COLLABORATION_MODEL_LEVELS_PATH = '/router/collaboration/model-levels'
/** 坏角色文件清单（只读；不改 GET /roles 响应）。 */
export const COLLABORATION_ROLE_PROBLEMS_PATH = '/router/collaboration/role-problems'
/**
 * Router 派出的子会话汇总（左侧会话树形列表的数据源，设计文档 §5.1）。
 * GET → { rows, generatedAt }，带 ETag；If-None-Match 命中返回 304。只读。
 */
export const COLLABORATION_DISPATCHED_SESSIONS_PATH = '/router/collaboration/dispatched-sessions'
/** 工作台显式刷新某个会话的规则快照（人管理面；模型没有对应工具）。 */
export const COLLABORATION_SESSION_RULES_REFRESH_PATH = '/router/collaboration/session-rules/refresh'
/** 前缀一致性与缓存统计（GET ?sessionId=；只返回累计数字与哈希，不返回原文）。 */
export const COLLABORATION_PREFIX_STATS_PATH = '/router/collaboration/prefix-stats'

/** 模型切换（派发时自动选模型）用的 llm 最小面。不要放进 webServer 那组必需 inject。 */
export interface CollaborationLlm {
  listProviders(): Promise<ReadonlyArray<{ id: string; name: string }>> | ReadonlyArray<{ id: string; name: string }>
  listModels(provider: string): Promise<ReadonlyArray<{ id: string; name: string }>> | ReadonlyArray<{ id: string; name: string }>
}

/** Host 模型目录里的一个可路由模型（只取 id/name，其余宿主字段忽略）。 */
export interface ModelCatalogModel {
  id: string
  name: string
  description?: string
  reasoning?: unknown
}

/** Host 模型目录里的一个可路由提供方分组（界面模型选择器同一份）。 */
export interface ModelProviderGroup {
  id: string
  name: string
  models: readonly ModelCatalogModel[]
}

/** Host 模型目录里拿不到的提供方（界面模型选择器不显示）。 */
export interface ModelCatalogFailure {
  id: string
  name: string
  message: string
}

/** sessionController.modelCatalog() 的返回（宿主类型定义；界面模型选择器同一份）。 */
export interface ModelCatalog {
  default: unknown
  routableProviders: readonly string[]
  groups: readonly ModelProviderGroup[]
  failures: readonly ModelCatalogFailure[]
}

export type CollaborationModelCatalog = ModelCatalog

/** 会话控制器最小面（models 路由用；可选依赖，缺席即清单 unavailable）。 */
export interface CollaborationSessionController {
  modelCatalog?(): Promise<ModelCatalog> | ModelCatalog
  /** dsh 0.4+ 的 modelController 由调用方适配成 modelCatalog 注入本面。 */
}

/** 从会话控制器（≤0.3）或模型控制器（≥0.4，`catalog()`）读取目录的最小包装。 */
export function wrapCatalogReader(
  getSc: () => { modelCatalog?: () => Promise<ModelCatalog> | ModelCatalog } | undefined,
  getMc: () => { catalog: () => Promise<ModelCatalog> | ModelCatalog } | undefined,
): () => CollaborationSessionController | undefined {
  return () => {
    const sc = getSc()
    if (sc !== undefined && typeof sc.modelCatalog === 'function') return { modelCatalog: sc.modelCatalog.bind(sc) }
    const mc = getMc()
    if (mc !== undefined && typeof mc.catalog === 'function') return { modelCatalog: () => mc.catalog() }
    return undefined
  }
}

/** POST 体上限：1MiB（1024×1024）简单 UI 传输限（非源存储约束）；按累计字节计，非 string 长度。 */
const BODY_LIMIT = 1024 * 1024

/**
 * 请求体超过 1MiB 上限。HTTP 层传输契约错误，**不进** CollaborationError 枚举
 * （该枚举只容记录/模板四码），由 errorStatus 映射 413、errorCodeOf 给 BODY_TOO_LARGE。
 */
class BodyTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BodyTooLargeError'
  }
}

/** 路由需要的最小宿主面（webServer/connection 可缺席：缺席即不挂路由）。 */
export interface CollaborationRouteContext {
  effect(factory: () => unknown, label?: string): unknown
  webServer?: {
    register(route: {
      kind: 'exact'
      path: string
      handler(request: IncomingMessage, response: ServerResponse, peer?: unknown): void | Promise<void>
    }): unknown
  }
  connection?: {
    admit(request: IncomingMessage): { rejection: number } | { peer: unknown }
  }
}

/** 三条路由背后的逻辑面（根服务单实例提供的真实 RecordStore/RoleStore）。 */
export interface CollaborationRouteDeps {
  records: RecordStore
  roles: RoleStore
  /** Router 手册服务（固定名文件）。工作台路由用它读/写 router.md。 */
  routerPrompt?: RouterPromptService
  /** 会话控制器可选依赖（models 路由用）：缺席则清单 unavailable。 */
  sessionController?: () => CollaborationSessionController | undefined
  /**
   * 宿主 llm 面（listProviders/listModels）。model-levels GET 用它取「已安装 provider」名单
   * （与 dispatch 同源）；缺席或调用失败时 installed 退回 catalog.groups，不扩可路由集合、不 500。
   */
  llm?: () => CollaborationLlm | undefined
  /** 模型能力级别存储（GET/PUT model-levels 用；缺省 = 面板不可用时面板给空）。 */
  modelLevels?: ReturnType<typeof createModelLevelsStore>
  /** 模型权重存储（GET model-levels 带出权重 + PUT model-weights）。缺省 = 全部默认权重。 */
  modelWeights?: ReturnType<typeof createModelWeightsStore>
  /** 每家并发上限存储 + 实时占用（GET/PUT provider-concurrency）。缺省 = 不做并发限制。 */
  concurrency?: { store: ReturnType<typeof createProviderConcurrencyStore>; gate: ReturnType<typeof createProviderConcurrencyGate> }
  /** 坏角色文件清单（GET role-problems 用）。缺省 = 空清单。 */
  roleProblems?: () => Promise<RoleProblem[]>
  /** 派发子会话汇总来源（GET dispatched-sessions 用）。缺省 = 空清单（带空清单 ETag）。 */
  dispatchedSessions?: DispatchedSessionsSource
  /** 会话级规则快照服务（刷新路由用；可选——缺席时刷新路由明确返回不可用）。 */
  sessionRules?: {
    refresh(sessionId: string): Promise<SessionRulesRefreshResult>
    refreshRoleCatalog?: () => unknown
  }
  /** 前缀统计服务（GET prefix-stats 用；可选——缺席时返回 500 明确错误）。 */
  prefixStats?: { snapshot(sessionId: string): unknown }
}

/** CollaborationError.code → HTTP 状态。 */
function errorStatus(error: unknown): number {
  if (error instanceof BodyTooLargeError) return 413 // 体超限：传输契约，先于坏 JSON 判定
  if (error instanceof SyntaxError) return 400 // 坏 JSON
  if (error instanceof CollaborationError) {
    switch (error.code) {
      case 'INVALID_INPUT':
        return 400
      case 'NOT_FOUND':
        return 404
      case 'CORRUPT_RECORD':
      case 'IO_ERROR':
        return 500
      default:
        return 500
    }
  }
  return 500
}

/** 错误体里的 code：让客户端按 code 分流（store 错误用其 code，其余给传输码）。 */

/** 宿主 webServer 对重复 (kind, path) 的拒绝：别名路由据此让位。 */
function isDuplicateRouteError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('webserver: duplicate ')
}

function errorCodeOf(error: unknown, status: number): string {
  if (error instanceof CollaborationError) return error.code
  if (error instanceof SyntaxError) return 'INVALID_INPUT'
  if (status === 405) return 'METHOD_NOT_ALLOWED'
  if (status === 413) return 'BODY_TOO_LARGE'
  return 'INTERNAL_ERROR'
}

/** JSON 应答：no-store + 显式长度；可带额外响应头（如 ETag）。304 无体。 */
function respondJson(response: ServerResponse, status: number, body: string, headers?: Record<string, string>): void {
  const base: Record<string, string | number> = {
    'cache-control': 'no-store',
    ...(headers ?? {}),
  }
  if (status !== 304) {
    base['content-type'] = 'application/json'
    base['content-length'] = Buffer.byteLength(body)
  }
  response.writeHead(status, base)
  if (status === 304) {
    response.end()
    return
  }
  response.end(body)
}

/**
 * 读请求体：按**累计字节**（Buffer.length，非解码后 string 长度）限 1MiB。
 * 跨块的多字节字符在 `end` 时一次性 `Buffer.concat` 解码，避免逐块 toString 把中文拆字成替换符。
 * 越限即拒（停止累计、不销毁 socket，让 413 正常回出）；拒绝后再来的 data/end/error 一律忽略。
 */
function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    request.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > BODY_LIMIT) {
        settled = true
        reject(new BodyTooLargeError(`请求体过大（超过 ${BODY_LIMIT} 字节上限）`))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
  })
}

/**
 * 挂 exact 路由。webServer/connection 缺席时不挂（不挡装载）；
 * 每条路由先过 connection.admit 同一登录准入，再校验方法，再进逻辑。
 */
export function registerCollaborationRoutes(
  ctx: CollaborationRouteContext,
  deps: CollaborationRouteDeps,
): void {
  if (ctx.webServer === undefined || ctx.connection === undefined) return

  const handle = (
    path: string,
    methods: readonly ('GET' | 'POST' | 'PUT')[],
    logic: (request: IncomingMessage) => Promise<{ status: number; body: string; headers?: Record<string, string> }>,
    options?: { optional?: boolean },
  ): void => {
    const allow = methods.join(', ')
    ctx.effect(
      () => {
        try {
          return ctx.webServer?.register({
          kind: 'exact',
          path,
          async handler(request, response, peer?: unknown) {
            // 1) 登录准入（普通宿主鉴权，先于任何 datastore IO）。
            // 0.3.0 宿主 authorize 通过后经第三参给可信 peer，不再触碰 ctx.connection（其内部属性受 inject 守卫）；
            // 0.2.2 无第三参，回退既有 connection.admit，行为不变。
            const admission = peer !== undefined ? { peer } : ctx.connection?.admit(request)
            if (admission !== undefined && 'rejection' in admission) {
              response.writeHead(admission.rejection)
              response.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
              return
            }
            // 2) 方法校验（未识别方法 405 + allow 头）。
            if (request.method === undefined || !methods.includes(request.method as 'GET' | 'POST' | 'PUT')) {
              response.writeHead(405, { allow })
              response.end(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: `method not allowed（允许 ${allow}）` } }))
              return
            }
            // 3) 逻辑（store IO 在准入之后）。
            try {
              const { status, body, headers } = await logic(request)
              respondJson(response, status, body, headers)
            } catch (error) {
              const status = errorStatus(error)
              // 5xx 原始 message 可能带绝对路径/堆栈，对外只给通用文案；4xx 域错误 message 受控。
              const code = errorCodeOf(error, status)
              const message = status >= 500
                ? (error instanceof CollaborationError ? error.message : 'internal error')
                : error instanceof Error ? error.message : String(error)
              respondJson(response, status, JSON.stringify({ error: { code, message } }))
            }
          },
          })
        } catch (error) {
          // 别名类路由只提供默认后端：同路径已被别的插件注册时让位，不能拖垮同组其它路由。
          if (options?.optional === true && isDuplicateRouteError(error)) {
            console.warn(`[dsh-router] 路由 ${path} 已被其它插件注册，跳过该别名（不挡其它路由）`)
            return () => {}
          }
          throw error
        }
      },
      `dsh-router: collaboration ${allow} ${path}`,
    )
  }

  handle(COLLABORATION_RECORDS_PATH, ['GET'], async (request) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const rootSessionId = url.searchParams.get('rootSessionId') ?? ''
    if (rootSessionId === '') throw new CollaborationError('INVALID_INPUT', 'rootSessionId 查询参数必填')
    const taskId = url.searchParams.get('taskId') ?? undefined
    const kindParam = url.searchParams.get('kind') ?? undefined
    const query: RecordQuery = {}
    if (taskId !== undefined) query.taskId = taskId
    if (kindParam !== undefined) {
      // 非法 kind 由 store.list 校验为 INVALID_INPUT（不在此重复枚举）。
      query.kind = kindParam as RecordQuery['kind']
    }
    const records = await deps.records.list(rootSessionId, query)
    return { status: 200, body: JSON.stringify(records) }
  })

  handle(COLLABORATION_RECORD_PATH, ['GET'], async (request) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const rootSessionId = url.searchParams.get('rootSessionId') ?? ''
    const taskId = url.searchParams.get('taskId') ?? ''
    const recordId = url.searchParams.get('recordId') ?? ''
    if (rootSessionId === '') throw new CollaborationError('INVALID_INPUT', 'rootSessionId 查询参数必填')
    if (taskId === '') throw new CollaborationError('INVALID_INPUT', 'taskId 查询参数必填')
    if (recordId === '') throw new CollaborationError('INVALID_INPUT', 'recordId 查询参数必填')
    const saved = await deps.records.read(rootSessionId, taskId, recordId)
    return { status: 200, body: JSON.stringify(saved) }
  })

  handle(COLLABORATION_ROLES_PATH, ['GET', 'POST'], async (request) => {
    if (request.method === 'GET') {
      const roles = await deps.roles.list()
      return { status: 200, body: JSON.stringify(roles) }
    }
    // POST：readBody 在 JSON 解析 try 之外——传输层错误（超限 413/中断）直接透出，
    // 不被「坏 JSON」的 INVALID_INPUT 包装吞掉；只有 JSON.parse 失败才映射 400。
    const raw = await readBody(request)
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new CollaborationError('INVALID_INPUT', `请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CollaborationError('INVALID_INPUT', '请求体须为 JSON 对象')
    }
    const body = parsed as { id?: unknown; name?: unknown; description?: unknown }
    const input: { id?: string; name: string; description: string } = {
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : '',
    }
    // 带 id = 按该角色 ID 更新（改名只改内容、文件路径不动）；不带 id = 新建。
    if (typeof body.id === 'string' && body.id.trim() !== '') input.id = body.id.trim()
    // name 非空、名称唯一与 id 合法性由 RoleStore.save 校验（INVALID_INPUT）。
    const saved = await deps.roles.save(input)
    // 角色保存成功后同步重读角色目录缓存（只影响之后才生成的快照，不改已有快照）。
    try {
      deps.sessionRules?.refreshRoleCatalog?.()
    } catch { /* 缓存刷新失败不影响保存结果；下次保存或重启会重读。 */ }
    return { status: 200, body: JSON.stringify(saved) }
  })

  handle(COLLABORATION_PROMPT_PATH, ['GET', 'PUT'], async (request) => {
    const routerPrompt = deps.routerPrompt
    if (routerPrompt === undefined) {
      throw new CollaborationError('INVALID_INPUT', 'Router 手册服务不可用')
    }
    if (request.method === 'GET') {
      // 先刷一次缓存再取值，保证协作页拿到的是盘上最新文本。
      await routerPrompt.refresh()
      return { status: 200, body: JSON.stringify({ prompt: routerPrompt.get(), path: routerPrompt.path }) }
    }
    const raw = await readBody(request)
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new CollaborationError('INVALID_INPUT', `请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CollaborationError('INVALID_INPUT', '请求体须为 JSON 对象')
    }
    const body = parsed as { prompt?: unknown }
    if (typeof body.prompt !== 'string') {
      throw new CollaborationError('INVALID_INPUT', 'prompt 必须是字符串')
    }
    if (body.prompt.trim() === '') {
      throw new CollaborationError('INVALID_INPUT', 'Router 手册不能为空')
    }
    await routerPrompt.save(body.prompt)
    return { status: 200, body: JSON.stringify({ prompt: body.prompt, path: routerPrompt.path }) }
  })

  handle(COLLABORATION_MODELS_PATH, ['GET'], async () => {
    const sc = deps.sessionController?.()
    if (sc === undefined || typeof sc.modelCatalog !== 'function') {
      return { status: 200, body: JSON.stringify({ unavailable: true, providers: [] }) }
    }
    try {
      // 目录与界面模型选择器同一份：只取可路由的 groups，failures 不进清单，绝不回退全集。
      const catalog: unknown = await sc.modelCatalog()
      if (catalog === null || typeof catalog !== 'object' || !Array.isArray((catalog as { groups?: unknown }).groups)) {
        return { status: 200, body: JSON.stringify({ unavailable: true, providers: [] }) }
      }
      const groups = (catalog as { groups: readonly ModelProviderGroup[] }).groups
      const providers = groups.flatMap((group) => {
        if (group === null || typeof group !== 'object' || typeof group.id !== 'string') return []
        const name = typeof group.name === 'string' ? group.name : group.id
        const models = Array.isArray(group.models)
          ? group.models.flatMap((item) => (
            item !== null && typeof item === 'object' && typeof item.id === 'string' && typeof item.name === 'string'
              ? [{ id: item.id, name: item.name }]
              : []
          ))
          : []
        return [{ id: group.id, name, models }]
      })
      return { status: 200, body: JSON.stringify({ unavailable: false, providers }) }
    } catch {
      return { status: 200, body: JSON.stringify({ unavailable: true, providers: [] }) }
    }
  })

  /**
   * 模型能力级别面板与 12 个消费仓行下拉共用的读模型（§3.5）：
   *   entries = 可路由目录（sessionController）∪ 显式标签 ∪ 已安装 provider 的预填对；
   *   catalogUnavailable：目录读不到（同 models 路由口径，不挡配置）；
   *   problem：标签文件损坏（corrupt/io），按空表 + 提示；损坏时预填仍给（面板可改）。
   * 预填对只在其 provider 出现在宿主名单（groups ∪ listProviders）里才算（没装的不显示）。
   */
  /** 读请求体并解析成 JSON 对象（坏 JSON / 非对象都按 INVALID_INPUT 拒）。 */
  async function parseJsonObject(request: IncomingMessage): Promise<Record<string, unknown>> {
    const raw = await readBody(request)
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new CollaborationError('INVALID_INPUT', `请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CollaborationError('INVALID_INPUT', '请求体须为 JSON 对象')
    }
    return parsed as Record<string, unknown>
  }

  /** 能力级别的读写逻辑：Router 自己的路由与插件侧的统一路径共用同一份实现。 */
  const modelLevelsLogic = async (request: IncomingMessage) => {
    if (request.method === 'GET') {
      const store = deps.modelLevels
      if (store === undefined) {
        return { status: 200, body: JSON.stringify({ path: undefined, catalogUnavailable: true, entries: [], problem: 'model-levels store unavailable' }) }
      }
      const read: ModelLevelsRead = await store.read()
      const sc = deps.sessionController?.()
      const installed = new Set<string>()
      let catalogUnavailable = true
      const catalogGroups: ModelProviderGroup[] = []
      if (sc !== undefined && typeof sc.modelCatalog === 'function') {
        try {
          const catalog: unknown = await sc.modelCatalog()
          if (catalog !== null && typeof catalog === 'object' && Array.isArray((catalog as { groups?: unknown }).groups)) {
            catalogUnavailable = false
            for (const group of (catalog as { groups: readonly ModelProviderGroup[] }).groups) {
              if (group !== null && typeof group === 'object' && typeof group.id === 'string') {
                installed.add(group.id)
                catalogGroups.push(group)
              }
            }
          }
        } catch {
          catalogUnavailable = true
        }
      }
      // F2（终审）：installed 名单要真正来自宿主 llm 面的 listProviders（与 dispatch 同一个），
      // 不能靠 sessionController.listProviders（真实 sessionController 没这方法）。已安装但无
      // group 的 provider（隐藏 / 分组失败）也要进 installed，否则它的预填对补不进来。llm 是可选
      // 能力：缺席或调用失败时按原口径降级——installed 退回只用 groups/failures，不扩可路由集合、不 500。
      const llm = deps.llm?.()
      if (llm !== undefined && typeof llm.listProviders === 'function') {
        try {
          const providers: unknown = await llm.listProviders()
          if (Array.isArray(providers)) {
            for (const provider of providers) {
              if (provider !== null && typeof provider === 'object' && typeof (provider as { id?: unknown }).id === 'string') {
                installed.add((provider as { id: string }).id)
              }
            }
          }
        } catch { /* 额外名单只为补全 installed，绝不扩大可路由集合；失败按原样继续。 */ }
      }
      // ── 按「模型」唯一合并（2026-12-09 用户口径：能力级别是模型的属性，与 provider 无关）──
      // 一条记录 = 一个模型；`providers` 只作展示（哪些家提供它），不再参与档位判断。
      // 因此同一模型在任何一家 provider 下都只能看到同一档，界面里也不会出现「同一个模型好几行」。
      // 权重：与级别一起给面板（一条记录一个模型），缺省 5。
      // 权重按 (provider, model)：面板按家分组展示，所以这里给每行一份 provider→权重 的表。
      const weightMap = new Map<string, number>()
      try {
        const savedWeights = await deps.modelWeights?.read()
        for (const entry of savedWeights?.entries ?? []) weightMap.set(`${entry.provider}\0${entry.model.trim().toLowerCase()}`, entry.weight)
      } catch { /* 权重读失败按默认值继续。 */ }
      const explicitByKey = new Map<string, ModelLevel>()
      for (const e of read.entries) explicitByKey.set(`${e.provider}\0${e.model.trim().toLowerCase()}`, e.level)
      const modelKeyOf = (model: string): string => model.trim().toLowerCase()
      // 合并表：模型小写键 → 一行；模型显示名优先用目录里的写法。
      const merged = new Map<string, { model: string; modelName: string; providers: string[]; providerNames: string[]; routable: boolean }>()
      for (const group of catalogGroups) {
        const providerName = typeof group.name === 'string' && group.name !== '' ? group.name : group.id
        if (!Array.isArray(group.models)) continue
        for (const model of group.models) {
          if (model === null || typeof model !== 'object' || typeof model.id !== 'string' || typeof model.name !== 'string') continue
          const key = modelKeyOf(model.id)
          const row = merged.get(key)
          if (row === undefined) {
            merged.set(key, { model: model.id, modelName: model.name, providers: [group.id], providerNames: [providerName], routable: true })
          } else {
            if (!row.providers.includes(group.id)) { row.providers.push(group.id); row.providerNames.push(providerName) }
            row.routable = true
          }
        }
      }
      // 显式标签里目录没有的模型也列出来（routable=false），让用户看得见自己设过什么。
      for (const e of read.entries) {
        if (e.provider === MODEL_WIDE_PROVIDER) {
          const key = modelKeyOf(e.model)
          const row = merged.get(key)
          if (row === undefined) merged.set(key, { model: e.model, modelName: e.model, providers: [], providerNames: [], routable: false })
          continue
        }
        const key = modelKeyOf(e.model)
        const row = merged.get(key)
        if (row === undefined) {
          merged.set(key, { model: e.model, modelName: e.model, providers: [e.provider], providerNames: [e.provider], routable: false })
        } else if (!row.providers.includes(e.provider)) {
          row.providers.push(e.provider)
          row.providerNames.push(e.provider)
        }
      }
      const entries = [...merged.values()]
        .map((row) => {
          const probe = row.providers[0] ?? ''
          const resolved = effectiveLevelOf(probe, row.model, explicitLevelFor(probe, row.model, explicitByKey))
          const modelId = row.model.trim().toLowerCase()
          const weights: Record<string, number> = {}
          for (const provider of row.providers) {
            weights[provider] = weightMap.get(`${provider}\0${modelId}`) ?? weightMap.get(`\0${modelId}`) ?? DEFAULT_MODEL_WEIGHT
          }
          const weight = weights[probe] ?? weightMap.get(`\0${modelId}`) ?? DEFAULT_MODEL_WEIGHT
          return {
            provider: probe,
            providers: [...row.providers],
            providerName: row.providerNames.join('、') || row.model,
            model: row.model,
            modelName: row.modelName,
            level: resolved.level,
            source: resolved.source,
            weight,
            weights,
            routable: row.routable,
          }
        })
        .sort((left, right) => left.model.localeCompare(right.model))
      const body = {
        path: read.path,
        catalogUnavailable,
        entries,
        ...(read.problem === undefined && read.problemIo === undefined
          ? {}
          : { problem: read.problem ?? read.problemIo! }),
      }
      return { status: 200, body: JSON.stringify(body) }
    }

    // PUT：{ model, level }（level 为 high/medium/low 或 null = 恢复预填/默认）。
    // provider 已不参与：能力级别是模型的属性，一次写入对所有提供该模型的 provider 生效。
    const store = deps.modelLevels
    if (store === undefined) {
      throw new CollaborationError('INVALID_INPUT', '模型能力级别存储不可用')
    }
    const raw = await readBody(request)
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new CollaborationError('INVALID_INPUT', `请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CollaborationError('INVALID_INPUT', '请求体须为 JSON 对象')
    }
    const body = parsed as { provider?: unknown; model?: unknown; level?: unknown }
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    if (model === '') {
      throw new CollaborationError('INVALID_INPUT', 'model 必填')
    }
    // provider 仍接受但不再使用：老客户端会带上它，按模型级写入即可（同一个模型只设一次）。
    const provider = MODEL_WIDE_PROVIDER
    if (body.level !== null && body.level !== 'high' && body.level !== 'medium' && body.level !== 'low') {
      throw new CollaborationError('INVALID_INPUT', 'level 须为 high / medium / low 或 null')
    }
    const level = body.level as ModelLevel | null
    const result = await store.set({ provider, model, level })
    return { status: 200, body: JSON.stringify({ entry: { provider: result.entry.provider, model: result.entry.model, level: result.entry.level, source: result.entry.source } }) }
  }

  // 主路径：Router 工作台自己用。
  handle(COLLABORATION_MODEL_LEVELS_PATH, ['GET', 'PUT'], modelLevelsLogic)
  // 插件侧统一路径：各模型行插件的共享卡片（dsh-model-settings-ui）按这个相对路径读写；
  // 同一个宿主的 webServer 上直接提供别名，免得每个插件各写一份代理路由。
  // optional：dsh-model-levels 插件在宿主上时它才是这条路径的正主，本插件让位而不是抢注册
  //（否则后注册的一方整组路由失败）。
  handle('/model-levels/levels', ['GET', 'PUT'], modelLevelsLogic, { optional: true })

  /** 模型权重：GET 列已保存的权重；PUT { model, weight }（weight 为 0–10 或 null = 回到默认 5）。 */
  handle(COLLABORATION_MODEL_WEIGHTS_PATH, ['GET', 'PUT'], async (request) => {
    const store = deps.modelWeights
    if (store === undefined) {
      throw new CollaborationError('INVALID_INPUT', '模型权重存储不可用')
    }
    if (request.method === 'GET') {
      const read = await store.read()
      return { status: 200, body: JSON.stringify({ path: read.path, default: DEFAULT_MODEL_WEIGHT, entries: read.entries, ...(read.problem === undefined ? {} : { problem: read.problem }) }) }
    }
    const body = await parseJsonObject(request)
    const model = typeof body['model'] === 'string' ? body['model'] : ''
    const provider = typeof body['provider'] === 'string' ? body['provider'] : ''
    const weight = body['weight'] === null ? null : body['weight']
    if (weight !== null && weight !== undefined && typeof weight !== 'number') {
      throw new CollaborationError('INVALID_INPUT', 'weight 须为数字或 null')
    }
    const saved = await store.set({ provider, model, weight: (weight ?? null) as number | null })
    return { status: 200, body: JSON.stringify({ entry: saved }) }
  })

  /** 每家并发上限：GET 返回默认值、各家覆盖与当前占用；PUT { default } 或 { provider, limit }（limit null = 回到默认）。 */
  handle(COLLABORATION_PROVIDER_CONCURRENCY_PATH, ['GET', 'PUT'], async (request) => {
    const concurrency = deps.concurrency
    if (concurrency === undefined) {
      throw new CollaborationError('INVALID_INPUT', '并发配置不可用')
    }
    if (request.method === 'GET') {
      const read = await concurrency.store.read(concurrency.gate)
      return { status: 200, body: JSON.stringify(read) }
    }
    const body = await parseJsonObject(request)
    const def = typeof body['default'] === 'number' ? body['default'] : undefined
    const provider = typeof body['provider'] === 'string' ? body['provider'] : undefined
    const limit = body['limit'] === null ? null : (typeof body['limit'] === 'number' ? body['limit'] : undefined)
    const saved = await concurrency.store.set({ ...(def === undefined ? {} : { default: def }), ...(provider === undefined ? {} : { provider, limit: limit ?? null }) }, concurrency.gate)
    return { status: 200, body: JSON.stringify({ default: saved.default, limits: saved.limits }) }
  })

  /**
   * 工作台显式刷新某个会话的规则快照（人管理面；模型没有对应工具，不做跨会话程序化通道）。
   * 只刷新操作者点名的一个会话；服务端校验 sessionId 合法（非空、无路径分隔符），
   * 目标文件由服务端用 PathGuard 守在 collaboration/sessions 里；安全文件不动。
   * 成功 → { ok:true, contentHash, previousHash }（contentHash 为落盘后再读回校验的哈希）；
   * 失败 → 非 200 + { ok:false, code, message }，不装成功。
   */
  handle(COLLABORATION_SESSION_RULES_REFRESH_PATH, ['POST'], async (request) => {
    const body = await parseJsonObject(request)
    const sessionId = body.sessionId
    if (!isValidSessionId(sessionId)) {
      return { status: 400, body: JSON.stringify({ ok: false, code: 'INVALID_INPUT', message: 'sessionId 必须是非空字符串，且不含路径分隔符或空字节' }) }
    }
    const service = deps.sessionRules
    if (service === undefined) {
      return { status: 500, body: JSON.stringify({ ok: false, code: 'IO_ERROR', message: '会话规则快照服务不可用' }) }
    }
    const result = await service.refresh(sessionId)
    if (!result.ok) {
      const code = result.code ?? 'IO_ERROR'
      const status = code === 'INVALID_INPUT' ? 400 : code === 'NOT_FOUND' ? 404 : 500
      return { status, body: JSON.stringify({ ok: false, code, message: result.message ?? '刷新规则失败' }) }
    }
    return {
      status: 200,
      body: JSON.stringify({ ok: true, contentHash: result.contentHash, previousHash: result.previousHash ?? null }),
    }
  })

  /** 前缀一致性与缓存统计累计（GET ?sessionId=）：只返回数字、变化点计数与工具表哈希/字节，不含原文。 */
  handle(COLLABORATION_PREFIX_STATS_PATH, ['GET'], async (request) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const sessionId = url.searchParams.get('sessionId') ?? ''
    if (!isValidSessionId(sessionId)) {
      throw new CollaborationError('INVALID_INPUT', 'sessionId 查询参数必填，且不得含路径分隔符或空字节')
    }
    if (deps.prefixStats === undefined) {
      throw new CollaborationError('IO_ERROR', '前缀统计服务不可用')
    }
    return { status: 200, body: JSON.stringify(deps.prefixStats.snapshot(sessionId)) }
  })

  // 主路径：Router 工作台自己用。
  handle(COLLABORATION_ROLE_PROBLEMS_PATH, ['GET'], async () => {
    const problems = deps.roleProblems === undefined ? [] : await deps.roleProblems()
    return { status: 200, body: JSON.stringify({ problems }) }
  })

  /**
   * 派发子会话汇总（左侧会话树形列表数据源，设计文档 §5.1）。
   * 覆盖全部根会话的一次性薄路由（浏览器不按会话行逐个请求）；只读。
   * ETag 是 rows 的稳定哈希；If-None-Match 命中返回 304（无体，仅带 ETag）。
   */
  handle(COLLABORATION_DISPATCHED_SESSIONS_PATH, ['GET'], async (request) => {
    const snapshot = deps.dispatchedSessions === undefined
      ? emptyDispatchedSessionsSnapshot()
      : await deps.dispatchedSessions.list()
    const etag = snapshot.etag
    const rawHeader = request.headers?.['if-none-match']
    const ifNoneMatch = Array.isArray(rawHeader) ? rawHeader.join(',') : rawHeader
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim() !== '') {
      const candidates = ifNoneMatch.split(',').map((value) => value.trim().replace(/^W\//, ''))
      if (candidates.includes(etag)) {
        return { status: 304, body: '', headers: { etag } }
      }
    }
    return {
      status: 200,
      body: JSON.stringify({ rows: snapshot.rows, generatedAt: snapshot.generatedAt }),
      headers: { etag },
    }
  })
}

/** 权重路由路径（面板读写单个模型的权重）。 */
export const COLLABORATION_MODEL_WEIGHTS_PATH = '/router/collaboration/model-weights'
/** 并发路由路径（面板读写每家的并发上限）。 */
export const COLLABORATION_PROVIDER_CONCURRENCY_PATH = '/router/collaboration/provider-concurrency'
