/**
 * 宿主薄路由测试（计划 Task 3，Layer 4）。
 *
 * brief 命名断言：
 *  - routes_reuse_store：UI 模板保存与模型工具共享同一 RoleStore（routes 只折叠 HTTP，
 *    逻辑全在注入的 RecordStore/RoleStore）；未登录沿用宿主 connection.admit 拒绝；
 *    保存错误不返回 200；旧 /router/tasks/control 等控制路由未注册。
 *  - request_bad_type/method/body：坏查询/坏方法/坏 JSON 各映射到明确状态码。
 *  - store_io_error_not_200：存储抛 IO_ERROR → 500（不伪装成 200/空列表）。
 *  - admit_denied_zero_io：connection.admit 拒绝时 datastore 零 IO。
 *
 * 用真实 owned stores（createRecordStore/createRoleStore + 真实临时目录），不用玩具 ctx 嵌套。
 */

import { afterAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRecordStore } from '../../src/collaboration/records.ts'
import { createRoleStore } from '../../src/collaboration/roles.ts'
import { createModelLevelsStore } from '../../src/collaboration/model-levels.ts'
import type { RoleProblem } from '../../src/collaboration/types.ts'
import { CollaborationError, type RecordStore, type RoleStore } from '../../src/collaboration/types.ts'
import { createRouterPromptService, type RouterPromptService } from '../../src/collaboration/router-prompt.ts'
import { registerCollaborationRoutes, type CollaborationRouteContext } from '../../src/collaboration/routes.ts'
import { createSessionRulesService } from '../../src/collaboration/session-rules.ts'
import { createRoleCatalogCache } from '../../src/collaboration/roles.ts'
import { COLLABORATION_RECORDS_PATH, COLLABORATION_RECORD_PATH, COLLABORATION_ROLES_PATH, COLLABORATION_MODELS_PATH, COLLABORATION_PROMPT_PATH, COLLABORATION_MODEL_LEVELS_PATH, COLLABORATION_ROLE_PROBLEMS_PATH, COLLABORATION_DISPATCHED_SESSIONS_PATH, type CollaborationSessionController, type CollaborationLlm } from '../../src/collaboration/routes.ts'
import { createDispatchedSessionsSource, type DispatchedSessionsSource } from '../../src/collaboration/dispatched-sessions.ts'

const scratch: string[] = []
afterAll(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true })
})

async function freshDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'router-routes-'))
  scratch.push(dir)
  return dir
}

/** 把 POST 体拆成任意块序列喂给 handler 的假请求（可逐字节拆字、可末尾追加 end）。 */
function fakeReqChunks(method: string, url: string, chunks: Buffer[], headers?: Record<string, string>): {
  method: string | undefined
  url: string | undefined
  headers?: Record<string, string>
  on(event: string, listener: (chunk?: Buffer) => void): unknown
} {
  const listeners: Record<string, Array<(chunk?: Buffer) => void>> = {}
  const req = {
    method,
    url,
    ...(headers === undefined ? {} : { headers }),
    on(event: string, listener: (chunk?: Buffer) => void) {
      ;(listeners[event] ??= []).push(listener)
      return req
    },
  }
  queueMicrotask(() => {
    for (const chunk of chunks) for (const listener of listeners['data'] ?? []) listener(chunk)
    for (const listener of listeners['end'] ?? []) listener()
  })
  return req
}

function fakeRes(): {
  statusCode: number
  headers: Record<string, string>
  body: string
  writeHead(status: number, headers?: Record<string, string>): void
  end(body?: string): void
} {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers ?? {}
    },
    end(body) {
      this.body = body ?? ''
    },
  }
}

interface RegisteredRoute {
  path: string
  handler: (request: unknown, response: unknown) => void | Promise<void>
}

/** 注册上下文 + 已注册路由表 + admit 行为。 */
function harness(opts: {
  records: RecordStore
  roles: RoleStore
  routerPrompt?: RouterPromptService
  sessionController?: () => CollaborationSessionController | undefined
  llm?: () => CollaborationLlm
  admit?: (request: unknown) => { rejection: number } | { peer: unknown }
  modelLevels?: ReturnType<typeof createModelLevelsStore>
  roleProblems?: () => Promise<RoleProblem[]>
  dispatchedSessions?: DispatchedSessionsSource
  sessionRules?: { refresh(sessionId: string): Promise<{ ok: boolean; contentHash?: string; previousHash?: string; code?: string; message?: string }>; refreshRoleCatalog?: () => unknown }
  prefixStats?: { snapshot(sessionId: string): unknown }
  /** 已先被别的插件占用的 exact 路径：让假 webServer 按宿主的规则抛重复路由错误。 */
  takenPaths?: string[]
}): {
  ctx: CollaborationRouteContext
  routes: RegisteredRoute[]
  invoke(method: string, pathAndQuery: string, body?: string | Buffer[], headers?: Record<string, string>): Promise<{ status: number; body: string; headers: Record<string, string> }>
} {
  const routes: RegisteredRoute[] = []
  const ctx: CollaborationRouteContext = {
    effect: (factory) => factory(),
    webServer: {
      register: (route) => {
        const registered = route as RegisteredRoute
        if (opts.takenPaths?.includes(registered.path) === true) {
          throw new Error(`webserver: duplicate exact route "${registered.path}"`)
        }
        routes.push(registered)
        return () => {}
      },
    },
    connection: {
      admit: (request) => opts.admit?.(request) ?? { peer: {} },
    },
  }
  registerCollaborationRoutes(ctx, { records: opts.records, roles: opts.roles, routerPrompt: opts.routerPrompt, sessionController: opts.sessionController, llm: opts.llm, modelLevels: opts.modelLevels, roleProblems: opts.roleProblems, dispatchedSessions: opts.dispatchedSessions, sessionRules: opts.sessionRules, prefixStats: opts.prefixStats })
  const invoke = async (method: string, pathAndQuery: string, body?: string | Buffer[], headers?: Record<string, string>) => {
    const [path, query] = pathAndQuery.split('?')
    const route = routes.find((r) => r.path === path)
    if (route === undefined) return { status: 404, body: '', headers: {} }
    const chunks = body === undefined ? [] : (typeof body === 'string' ? [Buffer.from(body, 'utf8')] : body)
    const req = fakeReqChunks(method, pathAndQuery, chunks, headers)
    const res = fakeRes()
    await route.handler(req, res)
    // 等待 handler 内的异步逻辑（readBody 用 queueMicrotask 喂数据）。
    await new Promise((resolve) => setTimeout(resolve, 0))
    return { status: res.statusCode, body: res.body, headers: res.headers }
  }
  return { ctx, routes, invoke }
}

describe('routes_reuse_store — UI 模板保存与模型工具共享同一 RoleStore，控制路由不注册', () => {
  it('注册协作路由（含派发子会话汇总）+ 三条扩展路径，旧控制路由未注册', async () => {
    const dataDir = await freshDir()
    const { routes } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const paths = routes.map((r) => r.path).sort()
    expect(paths).toEqual([COLLABORATION_RECORDS_PATH, COLLABORATION_RECORD_PATH, COLLABORATION_ROLES_PATH, COLLABORATION_MODELS_PATH, COLLABORATION_PROMPT_PATH, COLLABORATION_MODEL_LEVELS_PATH, COLLABORATION_ROLE_PROBLEMS_PATH, COLLABORATION_DISPATCHED_SESSIONS_PATH, '/router/collaboration/session-rules/refresh', '/router/collaboration/prefix-stats', '/model-levels/levels', '/router/collaboration/model-weights', '/router/collaboration/provider-concurrency'].sort())
    // 旧事务协议控制路由一概不挂（首版工作台只读，记录修改由工具负责）。
    for (const legacy of ['/router/tasks/control', '/router/breaker/unfreeze', '/router/emergency-pause', '/router/state']) {
      expect(paths).not.toContain(legacy)
    }
  })

  it('模型级别别名已被其它插件占用时只跳过该别名，不牵连同组其它路由', async () => {
    const dataDir = await freshDir()
    const { routes } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      takenPaths: ['/model-levels/levels'],
    })
    const paths = routes.map((r) => r.path)
    // 正主（dsh-model-levels）占着这条路径时，dsh-router 让位，不再重复注册。
    expect(paths).not.toContain('/model-levels/levels')
    // 其余路由一条都不能因为这次让位而消失。
    expect(paths).toContain(COLLABORATION_MODEL_LEVELS_PATH)
    expect(paths).toContain(COLLABORATION_RECORDS_PATH)
    expect(paths).toContain(COLLABORATION_ROLE_PROBLEMS_PATH)
    expect(paths).toContain('/router/collaboration/model-weights')
    expect(paths).toContain('/router/collaboration/provider-concurrency')
  })

  it('GET/PUT /prompt 读写固定名 Router 手册', async () => {
    const dataDir = await freshDir()
    const routerPrompt = createRouterPromptService({ dataDir })
    await routerPrompt.save('初始手册')
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir), routerPrompt })
    const first = await invoke('GET', COLLABORATION_PROMPT_PATH)
    expect(first.status).toBe(200)
    expect(JSON.parse(first.body)).toMatchObject({ prompt: '初始手册' })
    const saved = await invoke('PUT', COLLABORATION_PROMPT_PATH, JSON.stringify({ prompt: '新手册' }))
    expect(saved.status).toBe(200)
    expect(JSON.parse(saved.body)).toMatchObject({ prompt: '新手册' })
    const after = await invoke('GET', COLLABORATION_PROMPT_PATH)
    expect(JSON.parse(after.body)).toMatchObject({ prompt: '新手册' })
  })

  it('POST /roles 走同一 RoleStore：保存后 GET /roles 与模型工具读到同一条', async () => {
    const dataDir = await freshDir()
    const roles = createRoleStore(dataDir)
    const { invoke } = harness({ records: createRecordStore(dataDir), roles })
    // 用户经工作台保存一条角色模板。
    const saved = await invoke('POST', COLLABORATION_ROLES_PATH, JSON.stringify({ name: '前端开发', description: '负责 UI' }))
    expect(saved.status).toBe(200)
    const savedBody = JSON.parse(saved.body) as { id: string; name: string }
    expect(savedBody.name).toBe('前端开发')
    // 同一 RoleStore 的 list 读到同一条（与模型工具 router_role_list 共享）。
    const listed = await invoke('GET', COLLABORATION_ROLES_PATH)
    expect(listed.status).toBe(200)
    const listBody = JSON.parse(listed.body) as Array<{ name: string }>
    expect(listBody.map((r) => r.name)).toEqual([savedBody.name])
    // 模型工具直接读同一 store 也看得到。
    const viaStore = await roles.list()
    expect(viaStore.map((r) => r.name)).toEqual([savedBody.name])
  })

  it('保存错误不返回 200：空 name 返回 400 {error:{code,message}}', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('POST', COLLABORATION_ROLES_PATH, JSON.stringify({ name: '', description: 'x' }))
    expect(res.status).toBe(400)
    const body = JSON.parse(res.body) as { error: { code: string; message: string } }
    expect(body.error.code).toBe('INVALID_INPUT')
    expect(typeof body.error.message).toBe('string')
  })

  it('GET /records 复用 RecordStore.list；GET /record 复用 RecordStore.read', async () => {
    const dataDir = await freshDir()
    const records = createRecordStore(dataDir)
    // 经 store 直接落一条任务记录（模拟模型已保存）。
    const task = await records.create('root-sess-1', { kind: 'task', title: '任务A', body: '目标' })
    await records.create('root-sess-1', { kind: 'report', taskId: task.record.id, title: '报告', body: '成果', workLabel: '进行中' })
    const { invoke } = harness({ records, roles: createRoleStore(dataDir) })
    const list = await invoke('GET', `${COLLABORATION_RECORDS_PATH}?rootSessionId=root-sess-1`)
    expect(list.status).toBe(200)
    const listBody = JSON.parse(list.body) as Array<{ kind: string; title: string }>
    expect(listBody.map((r) => r.title)).toEqual(['任务A', '报告'])
    const one = await invoke('GET', `${COLLABORATION_RECORD_PATH}?rootSessionId=root-sess-1&taskId=${task.record.id}&recordId=${task.record.id}`)
    expect(one.status).toBe(200)
    const oneBody = JSON.parse(one.body) as { record: { id: string }; path: string }
    expect(oneBody.record.id).toBe(task.record.id)
    expect(typeof oneBody.path).toBe('string')
  })
})

describe('request_bad_type/method/body — 坏输入映射到明确状态码', () => {
  it('坏方法（POST 到 GET-only 的 /records）返回 405 且带 allow 头', async () => {
    const dataDir = await freshDir()
    const { invoke, routes } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('POST', `${COLLABORATION_RECORDS_PATH}?rootSessionId=x`, JSON.stringify({}))
    expect(res.status).toBe(405)
    expect(res.headers['allow']).toContain('GET')
    expect(routes.find((r) => r.path === COLLABORATION_RECORDS_PATH)).toBeTruthy()
  })

  it('坏 JSON（POST /roles 非法 JSON）返回 400', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('POST', COLLABORATION_ROLES_PATH, '{ not json')
    expect(res.status).toBe(400)
    const body = JSON.parse(res.body) as { error: { code: string } }
    expect(body.error.code).toBe('INVALID_INPUT')
  })

  it('GET /records 缺 rootSessionId 返回 400；坏 kind 枚举返回 400', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const missing = await invoke('GET', COLLABORATION_RECORDS_PATH)
    expect(missing.status).toBe(400)
    const badKind = await invoke('GET', `${COLLABORATION_RECORDS_PATH}?rootSessionId=x&kind=bogus`)
    expect(badKind.status).toBe(400)
  })

  it('POST /roles 非对象体（数组）返回 400', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('POST', COLLABORATION_ROLES_PATH, JSON.stringify([1, 2, 3]))
    expect(res.status).toBe(400)
  })

  it('未识别路径返回 404（不挂到别处）', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('GET', '/router/collaboration/nope')
    expect(res.status).toBe(404)
  })
})

describe('store_io_error_not_200 — 存储错误映射明确状态码，不伪装成功', () => {
  it('RecordStore.read 抛 IO_ERROR → 500 {error:{code:IO_ERROR}}', async () => {
    const dataDir = await freshDir()
    // 真实 store，但 fs.readFile 抛非 ENOENT 错 → 读记录时包成 IO_ERROR。
    const records = createRecordStore(dataDir, {
      fs: {
        mkdirp: async () => {},
        readFile: async () => { throw new Error('disk on fire') },
        readdir: async () => [],
        writeFile: async () => {},
        rename: async () => {},
        remove: async () => {},
        lstat: async () => ({ isSymbolicLink: () => false, isFile: () => true }),
      },
    })
    const { invoke } = harness({ records, roles: createRoleStore(dataDir) })
    const res = await invoke('GET', `${COLLABORATION_RECORD_PATH}?rootSessionId=x&taskId=11111111-1111-4111-8111-111111111111&recordId=22222222-2222-4222-8222-222222222222`)
    expect(res.status).toBe(500)
    const body = JSON.parse(res.body) as { error: { code: string } }
    expect(body.error.code).toBe('IO_ERROR')
  })

  it('RecordStore.read 缺记录 → NOT_FOUND 404（不返回空 200）', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('GET', `${COLLABORATION_RECORD_PATH}?rootSessionId=x&taskId=11111111-1111-4111-8111-111111111111&recordId=22222222-2222-4222-8222-222222222222`)
    expect(res.status).toBe(404)
    const body = JSON.parse(res.body) as { error: { code: string } }
    expect(body.error.code).toBe('NOT_FOUND')
  })

  it('坏 UUID taskId 返回 400 INVALID_INPUT', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('GET', `${COLLABORATION_RECORD_PATH}?rootSessionId=x&taskId=..%2Fetc&recordId=22222222-2222-4222-8222-222222222222`)
    expect(res.status).toBe(400)
  })
})

describe('admit_denied_zero_io — connection.admit 拒绝时 datastore 零 IO', () => {
  it('admit 返回 rejection（401/403）时直接拒绝，不调用 store', async () => {
    const dataDir = await freshDir()
    let readCalled = false
    const records = createRecordStore(dataDir, {
      fs: {
        mkdirp: async () => {},
        readFile: async () => { readCalled = true; throw new Error('should not be called') },
        readdir: async () => { readCalled = true; return [] },
        writeFile: async () => {},
        rename: async () => {},
        remove: async () => {},
        lstat: async () => ({ isSymbolicLink: () => false, isFile: () => true }),
      },
    })
    let roleSaved = false
    const roles = createRoleStore(dataDir, {
      fs: {
        mkdirp: async () => {},
        readFile: async () => { throw new Error('nope') },
        readdir: async () => [],
        writeFile: async () => { roleSaved = true },
        rename: async () => {},
        remove: async () => {},
        lstat: async () => ({ isSymbolicLink: () => false, isFile: () => true }),
      },
    })
    const { invoke } = harness({
      records,
      roles,
      admit: () => ({ rejection: 401 }),
    })
    const res = await invoke('GET', `${COLLABORATION_RECORDS_PATH}?rootSessionId=x`)
    expect(res.status).toBe(401)
    expect(readCalled).toBe(false)
    const post = await invoke('POST', COLLABORATION_ROLES_PATH, JSON.stringify({ name: 'x', description: '' }))
    expect(post.status).toBe(401)
    expect(roleSaved).toBe(false)
  })
})

describe('error contract — 原始失败以 {error:{code,message}} 透出', () => {
  it('CORRUPT_RECORD 映射 500，INVALID_INPUT 映射 400（同一路由按 store 错误分流）', async () => {
    const dataDir = await freshDir()
    // 一个会抛 CORRUPT_RECORD 的 read（坏盘结构）。
    const records = createRecordStore(dataDir, {
      fs: {
        mkdirp: async () => {},
        readFile: async () => JSON.stringify({ not: 'a valid record' }),
        readdir: async () => ['11111111-1111-4111-8111-111111111111'],
        writeFile: async () => {},
        rename: async () => {},
        remove: async () => {},
        lstat: async () => ({ isSymbolicLink: () => false, isFile: () => true }),
      },
    })
    const { invoke } = harness({ records, roles: createRoleStore(dataDir) })
    const res = await invoke('GET', `${COLLABORATION_RECORD_PATH}?rootSessionId=x&taskId=11111111-1111-4111-8111-111111111111&recordId=11111111-1111-4111-8111-111111111111`)
    expect(res.status).toBe(500)
    const body = JSON.parse(res.body) as { error: { code: string; message: string } }
    expect(body.error.code).toBe('CORRUPT_RECORD')
    expect(typeof body.error.message).toBe('string')
  })
})

describe('POST body transport — 跨块多字节解码 + 1MiB 累计字节上限 413', () => {
  const LIMIT = 1024 * 1024

  it('跨块拆字的多字节字符（中文）一次性解码：逐字落盘读回一致', async () => {
    const dataDir = await freshDir()
    const roles = createRoleStore(dataDir)
    const { invoke } = harness({ records: createRecordStore(dataDir), roles })
    const payload = Buffer.from(JSON.stringify({ name: '中文角色', description: '负责界面' }), 'utf8')
    // 逐字节喂（最激进拆字）：每个字节一个 data 事件，把「中」的 UTF-8 字节拆到不同块。
    const chunks = [...payload].map((byte) => Buffer.from([byte]))
    const res = await invoke('POST', COLLABORATION_ROLES_PATH, chunks)
    expect(res.status).toBe(200)
    const saved = JSON.parse(res.body) as { name: string; description: string }
    expect(saved.name).toBe('中文角色')
    expect(saved.description).toBe('负责界面')
    // 同一 store 读回逐字一致（持久化无替换符乱码）。
    const listed = await roles.list()
    expect(listed.map((r) => r.name)).toEqual(['中文角色'])
    expect(listed.map((r) => r.description)).toEqual(['负责界面'])
  })

  it('恰好 1MiB 的合法 JSON 允许；多 1 字节返回 413 BODY_TOO_LARGE', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const overhead = Buffer.byteLength(JSON.stringify({ name: 'x', description: '' }), 'utf8')
    const exactBody = JSON.stringify({ name: 'x', description: 'y'.repeat(LIMIT - overhead) })
    expect(Buffer.byteLength(exactBody, 'utf8')).toBe(LIMIT)
    const ok = await invoke('POST', COLLABORATION_ROLES_PATH, exactBody)
    expect(ok.status).toBe(200)
    // 多 1 字节：超限 413（不是 400 INVALID_INPUT）。
    const over = await invoke('POST', COLLABORATION_ROLES_PATH, `${exactBody}x`)
    expect(over.status).toBe(413)
    const overBody = JSON.parse(over.body) as { error: { code: string; message: string } }
    expect(overBody.error.code).toBe('BODY_TOO_LARGE')
    expect(typeof overBody.error.message).toBe('string')
  })

  it('超限拒绝时不写 store（零落盘）', async () => {
    const dataDir = await freshDir()
    const roles = createRoleStore(dataDir)
    const { invoke } = harness({ records: createRecordStore(dataDir), roles })
    const overhead = Buffer.byteLength(JSON.stringify({ name: 'x', description: '' }), 'utf8')
    const overBody = JSON.stringify({ name: 'x', description: 'y'.repeat(LIMIT - overhead + 1) })
    const res = await invoke('POST', COLLABORATION_ROLES_PATH, overBody)
    expect(res.status).toBe(413)
    expect(await roles.list()).toHaveLength(0)
  })

  it('分块体超限：拒绝后收到 end 仍干净返回 413（不崩、不 200、不半写）', async () => {
    const dataDir = await freshDir()
    const roles = createRoleStore(dataDir)
    const { invoke } = harness({ records: createRecordStore(dataDir), roles })
    // name 本身就超过 1MiB；分两块喂，第一块未过半、第二块越过上限后 end 才到。
    const overhead = Buffer.byteLength(JSON.stringify({ name: '', description: '' }), 'utf8')
    const payload = Buffer.from(JSON.stringify({ name: 'x'.repeat(LIMIT - overhead + 10), description: '' }), 'utf8')
    const mid = Math.floor(payload.length / 2)
    const res = await invoke('POST', COLLABORATION_ROLES_PATH, [payload.subarray(0, mid), payload.subarray(mid)])
    expect(res.status).toBe(413)
    expect((JSON.parse(res.body) as { error: { code: string } }).error.code).toBe('BODY_TOO_LARGE')
    expect(await roles.list()).toHaveLength(0)
  })
})

describe('GET /router/collaboration/models', () => {
  it('没有 sessionController 时 200 且 unavailable', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('GET', COLLABORATION_MODELS_PATH)
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ unavailable: true, providers: [] })
  })

  it('modelCatalog() 抛错时仍是 200 unavailable，不让角色路由整组失败', async () => {
    const dataDir = await freshDir()
    const roles = createRoleStore(dataDir)
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles,
      sessionController: () => ({
        modelCatalog: async () => { throw new Error('catalog down') },
      }),
    })
    const res = await invoke('GET', COLLABORATION_MODELS_PATH)
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ unavailable: true, providers: [] })
    const saved = await invoke('POST', COLLABORATION_ROLES_PATH, JSON.stringify({ name: '执行者', description: '职责' }))
    expect(saved.status).toBe(200)
  })

  it('sessionController 提供 groups 时只返回这些分组里的模型，failures 不进清单', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      sessionController: () => ({
        modelCatalog: async () => ({
          default: { provider: 'deepseek', model: 'deepseek-chat' },
          routableProviders: ['deepseek', 'openai'],
          groups: [
            { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'Chat' }, { id: 'deepseek-reasoner', name: 'Reasoner' }] },
            { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-4o', name: 'GPT-4o' }] },
          ],
          failures: [{ id: 'blocked', name: 'Blocked', message: 'no route' }],
        }),
      }),
    })
    const res = await invoke('GET', COLLABORATION_MODELS_PATH)
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({
      unavailable: false,
      providers: [
        { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'Chat' }, { id: 'deepseek-reasoner', name: 'Reasoner' }] },
        { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-4o', name: 'GPT-4o' }] },
      ],
    })
  })

  it('modelCatalog() 返回坏形状（无 groups）→ 200 unavailable，绝不退回全集', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      sessionController: () => ({ modelCatalog: async () => ({ notGroups: true }) } as unknown as CollaborationSessionController),
    })
    const res = await invoke('GET', COLLABORATION_MODELS_PATH)
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ unavailable: true, providers: [] })
  })
})

describe('POST /roles（候选模型已退役：请求体不再收 models）', () => {
  it('不带 models 保存成功；响应与文件都不再带候选', async () => {
    const dataDir = await freshDir()
    const roles = createRoleStore(dataDir)
    const { invoke } = harness({ records: createRecordStore(dataDir), roles })
    const created = await invoke('POST', COLLABORATION_ROLES_PATH, JSON.stringify({
      name: '执行者',
      description: '旧',
    }))
    expect(created.status).toBe(200)
    const createdRole = JSON.parse(created.body) as { id: string; name: string }
    expect(createdRole.id).not.toBe('')
    expect('models' in JSON.parse(created.body)).toBe(false)
    // 带 id = 按该 ID 更新。
    const kept = await invoke('POST', COLLABORATION_ROLES_PATH, JSON.stringify({ id: createdRole.id, name: '执行者', description: '新职责' }))
    expect(kept.status).toBe(200)
    expect(JSON.parse(kept.body).description).toBe('新职责')
    expect((await roles.read('执行者')).description).toBe('新职责')
  })

  it('不带 id 且名字已被占用 → 400（不静默产生两个同名角色）', async () => {
    const dataDir = await freshDir()
    const roles = createRoleStore(dataDir)
    const { invoke } = harness({ records: createRecordStore(dataDir), roles })
    const first = await invoke('POST', COLLABORATION_ROLES_PATH, JSON.stringify({ name: '执行者', description: '第一个' }))
    expect(first.status).toBe(200)
    const again = await invoke('POST', COLLABORATION_ROLES_PATH, JSON.stringify({ name: '执行者', description: '第二个' }))
    expect(again.status).toBe(400)
    expect(JSON.parse(again.body).error.code).toBe('INVALID_INPUT')
    expect((await roles.read('执行者')).description).toBe('第一个')
  })

  it('带 id 改名：ID 与文件路径不变，列表里不多出角色', async () => {
    const dataDir = await freshDir()
    const roles = createRoleStore(dataDir)
    const { invoke } = harness({ records: createRecordStore(dataDir), roles })
    const created = await invoke('POST', COLLABORATION_ROLES_PATH, JSON.stringify({ name: '执行者', description: '职责' }))
    const createdRole = JSON.parse(created.body) as { id: string }
    const renamed = await invoke('POST', COLLABORATION_ROLES_PATH, JSON.stringify({ id: createdRole.id, name: '高级执行者', description: '职责' }))
    expect(renamed.status).toBe(200)
    expect(JSON.parse(renamed.body).id).toBe(createdRole.id)
    const listed = await invoke('GET', COLLABORATION_ROLES_PATH)
    const rolesJson = JSON.parse(listed.body) as Array<{ id: string; name: string }>
    expect(rolesJson).toHaveLength(1)
    expect(rolesJson[0]!.name).toBe('高级执行者')
    expect(rolesJson[0]!.id).toBe(createdRole.id)
  })
})

describe('GET model-levels：同一个模型不因大小写分裂成两条', () => {
  it('目录里的 `glm-5.3` 与显式标签 `GLM-5.3` 归并成一条，档位取显式', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    await modelLevels.set({ provider: 'acp:acp-zcode', model: 'GLM-5.3', level: 'low' })
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      modelLevels,
      sessionController: () => ({
        modelCatalog: async () => ({
          default: { provider: 'deepseek', model: 'deepseek-chat' },
          routableProviders: ['acp:acp-zcode'],
          groups: [{ id: 'acp:acp-zcode', name: 'ZCode', models: [{ id: 'glm-5.3', name: 'GLM-5.3' }] }],
          failures: [],
        }),
      }),
    })
    const res = await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)
    const entries = (JSON.parse(res.body) as { entries: Array<{ provider: string; model: string; level: string; source: string; routable: boolean }> }).entries
    const matched = entries.filter(entry => entry.provider === 'acp:acp-zcode' && entry.model.toLowerCase() === 'glm-5.3')
    expect(matched).toHaveLength(1)
    expect(matched[0]!.level).toBe('low')
    expect(matched[0]!.source).toBe('explicit')
    expect(matched[0]!.routable).toBe(true)
  })
})

describe('插件侧统一路径 /model-levels/levels（别名）', () => {
  it('GET 与 PUT 都可用，且与 Router 主路径共用同一份存储', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir), modelLevels })
    const got = await invoke('GET', '/model-levels/levels')
    expect(got.status).toBe(200)
    expect(Array.isArray((JSON.parse(got.body) as { entries: unknown[] }).entries)).toBe(true)
    const put = await invoke('PUT', '/model-levels/levels', JSON.stringify({ model: 'kimi-k3.1-pro', level: 'low' }))
    expect(put.status).toBe(200)
    const reread = JSON.parse((await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)).body) as { entries: Array<{ model: string; level: string; source: string }> }
    const hit = reread.entries.find(entry => entry.model.toLowerCase() === 'kimi-k3.1-pro')
    expect(hit?.level).toBe('low')
    expect(hit?.source).toBe('explicit')
  })
})

describe('GET/PUT /router/collaboration/model-levels — 面板读模型与设置（§3.5）', () => {
  it('GET 没有 modelLevels 依赖时 200 + catalogUnavailable，entries 空（不抛）', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({ catalogUnavailable: true, entries: [] })
  })

  it('GET 组合显式 ∪ 可路由目录 ∪ 预填，source 分别标注 explicit/preset/default', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    // 显式：deepseek-chat=low；另一个不在目录的 provider 显式标签（面板要显示「设了但不在目录」）。
    await modelLevels.set({ provider: 'deepseek', model: 'deepseek-chat', level: 'low' })
    await modelLevels.set({ provider: 'ghost', model: 'ghost-model', level: 'high' })
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      modelLevels,
      sessionController: () => ({
        modelCatalog: async () => ({
          default: { provider: 'deepseek', model: 'deepseek-chat' },
          routableProviders: ['deepseek'],
          groups: [
            { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'Chat' }, { id: 'deepseek-reasoner', name: 'Reasoner' }] },
          ],
          failures: [],
        }),
      }),
    })
    const res = await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)
    expect(res.status).toBe(200)
    const body = JSON.parse(res.body) as { catalogUnavailable: boolean; entries: Array<{ provider: string; model: string; level: string; source: string }> }
    expect(body.catalogUnavailable).toBe(false)
    const byKey = new Map(body.entries.map((e) => [`${e.provider}\0${e.model}`, e]))
    // 显式标签覆盖目录与预填。
    expect(byKey.get('deepseek\0deepseek-chat')).toMatchObject({ level: 'low', source: 'explicit' })
    // 目录里没显式标签的：source 为 preset 或 default（deepseek-reasoner 是否预填取决于内置表，只断言非 explicit）。
    const reasoner = byKey.get('deepseek\0deepseek-reasoner')
    expect(reasoner).toBeTruthy()
    expect(reasoner!.source).not.toBe('explicit')
    // 不在目录的显式标签也显示。
    expect(byKey.get('ghost\0ghost-model')).toMatchObject({ level: 'high', source: 'explicit' })
    // 每条都带显示名（面板行用）。
    expect(body.entries.every((e) => typeof e.provider === 'string' && typeof e.model === 'string')).toBe(true)
  })

  it('GET 目录读不到时 catalogUnavailable=true，但仍给显式 ∪ 预填（不挡配置）', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    await modelLevels.set({ provider: 'deepseek', model: 'deepseek-chat', level: 'high' })
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      modelLevels,
      sessionController: () => ({ modelCatalog: async () => { throw new Error('catalog down') } }),
    })
    const res = await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)
    expect(res.status).toBe(200)
    const body = JSON.parse(res.body) as { catalogUnavailable: boolean; entries: Array<{ provider: string; model: string; source: string }> }
    expect(body.catalogUnavailable).toBe(true)
    expect(body.entries.some((e) => e.provider === 'deepseek' && e.model === 'deepseek-chat' && e.source === 'explicit')).toBe(true)
  })

  it('GET 标签文件损坏 → 200 + problem，按空表继续（预填仍给，不抛）', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir, {
      fs: {
        mkdirp: async () => {},
        readFile: async () => '{ not json',
        readdir: async () => [],
        writeFile: async () => {},
        rename: async () => {},
        remove: async () => {},
        lstat: async () => ({ isSymbolicLink: () => false, isFile: () => true }),
      },
    })
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir), modelLevels })
    const res = await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)
    expect(res.status).toBe(200)
    const body = JSON.parse(res.body) as { problem?: string; entries: unknown[] }
    expect(body.problem).toBe('corrupt')
    expect(Array.isArray(body.entries)).toBe(true)
  })

  it('PUT 设置成功 → 200 {entry:{...,source:explicit}}，落到同一 store', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir), modelLevels })
    const res = await invoke('PUT', COLLABORATION_MODEL_LEVELS_PATH, JSON.stringify({ provider: 'deepseek', model: 'deepseek-chat', level: 'high' }))
    expect(res.status).toBe(200)
    // 2026-12-09 起级别按模型写入（provider 记作 `*`）：同一个模型只设一次、对哪家都生效。
    expect(JSON.parse(res.body)).toMatchObject({ entry: { provider: '*', model: 'deepseek-chat', level: 'high', source: 'explicit' } })
    const read = await modelLevels.read()
    expect(read.entries).toEqual([{ provider: '*', model: 'deepseek-chat', level: 'high', source: 'explicit' }])
  })

  it('PUT level=null 恢复预填/默认 → 200 source 非 explicit', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    await modelLevels.set({ provider: '*', model: 'deepseek-chat', level: 'low' })
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir), modelLevels })
    const res = await invoke('PUT', COLLABORATION_MODEL_LEVELS_PATH, JSON.stringify({ model: 'deepseek-chat', level: null }))
    expect(res.status).toBe(200)
    expect((JSON.parse(res.body) as { entry: { source: string } }).entry.source).not.toBe('explicit')
    expect(await modelLevels.read()).toMatchObject({ entries: [] })
  })

  it('PUT 坏输入 → 400 INVALID_INPUT（缺字段 / level 越界 / 非对象）', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir), modelLevels })
    const missing = await invoke('PUT', COLLABORATION_MODEL_LEVELS_PATH, JSON.stringify({ provider: 'deepseek', level: 'high' }))
    expect(missing.status).toBe(400)
    expect(JSON.parse(missing.body).error.code).toBe('INVALID_INPUT')
    const badLevel = await invoke('PUT', COLLABORATION_MODEL_LEVELS_PATH, JSON.stringify({ provider: 'deepseek', model: 'deepseek-chat', level: 'ultra' }))
    expect(badLevel.status).toBe(400)
    const notObject = await invoke('PUT', COLLABORATION_MODEL_LEVELS_PATH, JSON.stringify([1, 2]))
    expect(notObject.status).toBe(400)
    // 失败不落盘。
    expect(await modelLevels.read()).toMatchObject({ entries: [] })
  })

  it('PUT 无 modelLevels 依赖 → 400 INVALID_INPUT', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('PUT', COLLABORATION_MODEL_LEVELS_PATH, JSON.stringify({ provider: 'deepseek', model: 'deepseek-chat', level: 'high' }))
    expect(res.status).toBe(400)
    expect(JSON.parse(res.body).error.code).toBe('INVALID_INPUT')
  })

  it('坏方法（DELETE）返回 405 且带 allow 头', async () => {
    const dataDir = await freshDir()
    const { invoke, routes } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir), modelLevels: createModelLevelsStore(dataDir) })
    const res = await invoke('DELETE', COLLABORATION_MODEL_LEVELS_PATH)
    expect(res.status).toBe(405)
    const allow = String(res.headers['allow'] ?? '')
    expect(allow).toContain('GET')
    expect(allow).toContain('PUT')
    expect(routes.find((r) => r.path === COLLABORATION_MODEL_LEVELS_PATH)).toBeTruthy()
  })

  it('admit 拒绝时 model-levels/role-problems 零 IO', async () => {
    const dataDir = await freshDir()
    let readCalled = false
    const modelLevels = createModelLevelsStore(dataDir, {
      fs: {
        mkdirp: async () => {},
        readFile: async () => { readCalled = true; throw new Error('nope') },
        readdir: async () => { readCalled = true; return [] },
        writeFile: async () => {},
        rename: async () => {},
        remove: async () => {},
        lstat: async () => ({ isSymbolicLink: () => false, isFile: () => true }),
      },
    })
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      modelLevels,
      roleProblems: async () => { readCalled = true; return [] },
      admit: () => ({ rejection: 403 }),
    })
    expect((await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)).status).toBe(403)
    expect((await invoke('GET', COLLABORATION_ROLE_PROBLEMS_PATH)).status).toBe(403)
    expect(readCalled).toBe(false)
  })

  // ── d92c3002 P1-8：按 (provider, model) 唯一合并，不出现同一对两条 ──
  it('P1-8 唯一性：目录 + 显式 + 预填覆盖同一对时只出一条（显式覆盖目录）', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    // 显式 deepseek-chat=high，覆盖目录的 default(medium)。
    await modelLevels.set({ provider: 'deepseek', model: 'deepseek-chat', level: 'high' })
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      modelLevels,
      sessionController: () => ({
        modelCatalog: async () => ({
          default: { provider: 'deepseek', model: 'deepseek-chat' },
          routableProviders: ['deepseek'],
          groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'Chat' }] }],
          failures: [],
        }),
      }),
    })
    const res = await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)
    const body = JSON.parse(res.body) as { entries: Array<{ provider: string; model: string; level: string; routable: boolean; source: string }> }
    const matches = body.entries.filter((e) => e.provider === 'deepseek' && e.model === 'deepseek-chat')
    expect(matches).toHaveLength(1)
    // 显式级别覆盖目录；在目录里 → routable=true。
    expect(matches[0]).toMatchObject({ level: 'high', routable: true, source: 'explicit' })
  })

  it('P1-8 显式覆盖目录保留 providerName/modelName；不在目录的显式条目 routable=false', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    await modelLevels.set({ provider: 'deepseek', model: 'deepseek-chat', level: 'high' })
    await modelLevels.set({ provider: 'ghost', model: 'ghost-model', level: 'low' })
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      modelLevels,
      sessionController: (() => ({
        modelCatalog: async () => ({
          routableProviders: ['deepseek'],
          groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'Chat' }] }],
          failures: [],
        }),
      })) as unknown as () => CollaborationSessionController,
    })
    const res = await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)
    const body = JSON.parse(res.body) as { entries: Array<{ provider: string; model: string; level: string; routable: boolean; providerName: string; modelName: string }> }
    const byKey = new Map(body.entries.map((e) => [`${e.provider}\0${e.model}`, e]))
    // 目录里的：保留目录的显示名。
    expect(byKey.get('deepseek\0deepseek-chat')).toMatchObject({ providerName: 'DeepSeek', modelName: 'Chat', routable: true })
    // 只在显式里的（不在目录）：routable=false，名称回落 provider/model。
    expect(byKey.get('ghost\0ghost-model')).toMatchObject({ routable: false, providerName: 'ghost', modelName: 'ghost-model' })
  })

  it('P1-8 routable 两态：目录内 true，仅显式/预填的 false；预填覆盖已安装但无 group 的 provider', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    // 显式一个不在目录的 provider（installed 但目录无 group）——预填应补它的内置对。
    await modelLevels.set({ provider: 'acp:acp-zcode', model: 'GLM-5.3', level: 'high' })
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      modelLevels,
      // 目录只装了 deepseek；acp:acp-zcode 不在目录 groups，由 llm.listProviders 提供（installed）。
      sessionController: (() => ({
        modelCatalog: async () => ({
          routableProviders: ['deepseek'],
          groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'Chat' }] }],
          failures: [],
        }),
      })) as unknown as () => CollaborationSessionController,
      llm: () => ({ listProviders: () => Promise.resolve([{ id: 'deepseek', name: 'DeepSeek' }, { id: 'acp:acp-zcode', name: 'ZCode' }]), listModels: () => Promise.resolve([]) }),
    })
    const res = await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)
    const body = JSON.parse(res.body) as { catalogUnavailable: boolean; entries: Array<{ provider: string; model: string; routable: boolean; level: string; source: string }> }
    expect(body.catalogUnavailable).toBe(false)
    const byKey = new Map(body.entries.map((e) => [`${e.provider}\0${e.model}`, e]))
    // 目录内 → true。
    expect(byKey.get('deepseek\0deepseek-chat')?.routable).toBe(true)
    // 已安装（llm.listProviders）但无 group 的 provider：预填对补进来，routable=false。
    const glm = byKey.get('acp:acp-zcode\0GLM-5.3')
    expect(glm).toBeTruthy()
    expect(glm!.routable).toBe(false)
  })

  // F2（终审）：installed-provider 列表必须来自宿主 llm 面的 listProviders（dispatch 用的
  // 同一个），不能靠 sessionController.listProviders（真实 sessionController 没这方法）。已安装但
  // 无 group 的 provider 要靠 llm.listProviders 进 installed，其预填对才补进来。本测试**不**预先
  // 在 modelLevels 里写死该 provider 的 preset 对（靠预填表补），并断言注入的 llm 面确实被调用过。
  it('F2 级别按模型聚合：预填表不再凭空造行，行只来自目录与显式标签', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    // 不预写 acp:acp-zcode/GLM-5.3 —— 它必须经预填表补（证明 installed 来自 llm.listProviders）。
    let listProvidersCalls = 0
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      modelLevels,
      // 目录只装 deepseek；acp:acp-zcode 不在 groups，只由 llm.listProviders 提供。
      sessionController: (() => ({
        modelCatalog: async () => ({
          routableProviders: ['deepseek'],
          groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'Chat' }] }],
          failures: [],
        }),
      })) as unknown as () => CollaborationSessionController,
      llm: () => {
        listProvidersCalls += 1
        return { listProviders: () => Promise.resolve([{ id: 'deepseek', name: 'DeepSeek' }, { id: 'acp:acp-zcode', name: 'ZCode' }]), listModels: () => Promise.resolve([]) }
      },
    })
    const res = await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)
    const body = JSON.parse(res.body) as { catalogUnavailable: boolean; entries: Array<{ provider: string; model: string; routable: boolean; level: string; source: string }> }
    // 宿主 llm 面确实被调用过（不是靠预先写死的 explicit label）。
    expect(listProvidersCalls).toBeGreaterThan(0)
    expect(body.catalogUnavailable).toBe(false)
    const byKey = new Map(body.entries.map((e) => [`${e.provider}\0${e.model}`, e]))
    // 目录内 → true。
    expect(byKey.get('deepseek\0deepseek-chat')?.routable).toBe(true)
    // acp:acp-zcode 虽已安装（llm.listProviders），但没有 group 也没有显式标签 →
    // 不再靠预填表凭空造出一行；面板只列真实存在的模型（2026-12-09 口径）。
    expect(byKey.get('acp:acp-zcode\0glm-5.3')).toBeUndefined()
    expect(body.entries).toHaveLength(1)
  })

  it('F2 显式标签单独成行（routable=false、source=explicit）；预填表不额外造行', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    // 再写一条显式标签（acp:acp-zcode/zcode-chat，不在预填表）——与预填对 GLM-5.3 共存。
    await modelLevels.set({ provider: 'acp:acp-zcode', model: 'zcode-chat', level: 'low' })
    let listProvidersCalls = 0
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      modelLevels,
      // 目录空；acp:acp-zcode 只由 llm.listProviders 提供。
      sessionController: (() => ({
        modelCatalog: async () => ({ routableProviders: [], groups: [], failures: [] }),
      })) as unknown as () => CollaborationSessionController,
      llm: () => {
        listProvidersCalls += 1
        return { listProviders: () => Promise.resolve([{ id: 'acp:acp-zcode', name: 'ZCode' }]), listModels: () => Promise.resolve([]) }
      },
    })
    const res = await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)
    const body = JSON.parse(res.body) as { entries: Array<{ provider: string; model: string; routable: boolean; level: string; source: string }> }
    expect(listProvidersCalls).toBeGreaterThan(0)
    const byKey = new Map(body.entries.map((e) => [`${e.provider}\0${e.model}`, e]))
    // 显式条目在 entries 里、routable=false、source=explicit。
    const explicit = byKey.get('acp:acp-zcode\0zcode-chat')
    expect(explicit).toBeTruthy()
    expect(explicit!.routable).toBe(false)
    expect(explicit!.source).toBe('explicit')
    // 预填表不再单独造行：目录为空时，只有显式标签那一条。
    expect(body.entries).toHaveLength(1)
    expect(byKey.get('acp:acp-zcode\0glm-5.3')).toBeUndefined()
  })

  // F2 降级：llm.listProviders 抛错时，installed 只由 catalog.groups 构成，不 500、不把 provider
  // 当已安装、不扩大可路由集合。目录里的 deepseek 仍 routable=true；只在 llm 名单里的
  // acp:acp-zcode 预填对不出现（拿不到名单就不算已安装）。
  it('F2 llm.listProviders 抛错 → 降级：不 500、installed 退回 groups、不扩可路由集合', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    let listProvidersCalls = 0
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      modelLevels,
      sessionController: (() => ({
        modelCatalog: async () => ({
          routableProviders: ['deepseek'],
          groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'Chat' }] }],
          failures: [],
        }),
      })) as unknown as () => CollaborationSessionController,
      llm: () => {
        listProvidersCalls += 1
        return { listProviders: () => { throw new Error('llm down') }, listModels: () => Promise.resolve([]) }
      },
    })
    const res = await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)
    // 不 500，仍 200。
    expect(res.status).toBe(200)
    expect(listProvidersCalls).toBeGreaterThan(0)
    const body = JSON.parse(res.body) as { catalogUnavailable: boolean; entries: Array<{ provider: string; model: string; routable: boolean }> }
    // 目录读到了 → catalogUnavailable=false（llm 抛错不影响目录可用性）。
    expect(body.catalogUnavailable).toBe(false)
    const byKey = new Map(body.entries.map((e) => [`${e.provider}\0${e.model}`, e]))
    // 目录内 deepseek 仍 routable=true。
    expect(byKey.get('deepseek\0deepseek-chat')?.routable).toBe(true)
    // 只在 llm 名单里的 acp:acp-zcode 预填对不出现（降级后不算已安装）。
    expect(byKey.has('acp:acp-zcode\0GLM-5.3')).toBe(false)
  })

  it('P1-8 catalogUnavailable 降级：目录读不到时所有条目 routable=false，显式仍给', async () => {
    const dataDir = await freshDir()
    const modelLevels = createModelLevelsStore(dataDir)
    await modelLevels.set({ provider: 'deepseek', model: 'deepseek-chat', level: 'high' })
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      modelLevels,
      sessionController: () => ({ modelCatalog: async () => { throw new Error('down') } }),
    })
    const res = await invoke('GET', COLLABORATION_MODEL_LEVELS_PATH)
    const body = JSON.parse(res.body) as { catalogUnavailable: boolean; entries: Array<{ provider: string; model: string; routable: boolean; source: string }> }
    expect(body.catalogUnavailable).toBe(true)
    // 降级时没有任何目录条目 → 全部 routable=false。
    expect(body.entries.every((e) => e.routable === false)).toBe(true)
    expect(body.entries.some((e) => e.provider === 'deepseek' && e.model === 'deepseek-chat' && e.source === 'explicit')).toBe(true)
  })
})

describe('GET /router/collaboration/role-problems — 角色页坏文件告警源', () => {
  it('200 {problems:[...]}，缺依赖时为空数组', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('GET', COLLABORATION_ROLE_PROBLEMS_PATH)
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ problems: [] })
  })

  it('透出 roleProblems() 的坏文件清单', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      roleProblems: async () => [{ file: 'broken', path: '/x/broken.json', code: 'INVALID_INPUT', message: '围栏坏' }],
    })
    const res = await invoke('GET', COLLABORATION_ROLE_PROBLEMS_PATH)
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ problems: [{ file: 'broken', path: '/x/broken.json', code: 'INVALID_INPUT', message: '围栏坏' }] })
  })

  it('坏方法（POST）返回 405 且带 allow 头', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('POST', COLLABORATION_ROLE_PROBLEMS_PATH)
    expect(res.status).toBe(405)
    expect(res.headers['allow']).toContain('GET')
  })
})

describe('GET /router/collaboration/dispatched-sessions — 派发子会话汇总（树形列表数据源）', () => {
  /** 写一条 assignment 记录（真实 RecordStore 落盘）并返回数据根。 */
  async function seed(): Promise<{ dataDir: string; records: RecordStore }> {
    const dataDir = await freshDir()
    const records = createRecordStore(dataDir)
    const task = await records.create('root-a', { kind: 'task', title: '任务 A', body: '目标' })
    await records.create('root-a', {
      kind: 'assignment',
      taskId: task.record.taskId,
      title: '执行者：做一件事',
      body: '正文',
      workLabel: '进行中',
      sessions: [{ sessionId: 'child-1', label: '执行者', parentSessionId: 'parent-a' }],
    })
    const taskB = await records.create('root-b', { kind: 'task', title: '任务 B', body: '目标' })
    await records.create('root-b', {
      kind: 'assignment',
      taskId: taskB.record.taskId,
      title: '调研员：查一件事',
      body: '正文',
      workLabel: '待处理',
      // 旧记录：没有 parentSessionId（只增不改的可选字段缺省）。
      sessions: [{ sessionId: 'child-2', label: '调研员' }],
    })
    return { dataDir, records }
  }

  it('跨全部根会话汇总，200 {rows, generatedAt} 且带 ETag', async () => {
    const { dataDir } = await seed()
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      dispatchedSessions: createDispatchedSessionsSource({ dataDir }),
    })
    const res = await invoke('GET', COLLABORATION_DISPATCHED_SESSIONS_PATH)
    expect(res.status).toBe(200)
    const body = JSON.parse(res.body) as { rows: Array<Record<string, unknown>>; generatedAt: number }
    expect(typeof body.generatedAt).toBe('number')
    expect(body.rows.map((r) => r.childSessionId).sort()).toEqual(['child-1', 'child-2'])
    const row1 = body.rows.find((r) => r.childSessionId === 'child-1')!
    expect(row1).toMatchObject({ parentSessionId: 'parent-a', roleName: '执行者', workLabel: '进行中', rootSessionId: 'root-a' })
    const row2 = body.rows.find((r) => r.childSessionId === 'child-2')!
    expect(row2.parentSessionId).toBeUndefined()
    expect(row2).toMatchObject({ roleName: '调研员', workLabel: '待处理', rootSessionId: 'root-b' })
    expect(typeof res.headers.etag).toBe('string')
    expect(res.headers.etag!.startsWith('"')).toBe(true)
  })

  it('If-None-Match 命中 ETag → 304 无体（仍带 ETag）；不命中 → 200', async () => {
    const { dataDir } = await seed()
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      dispatchedSessions: createDispatchedSessionsSource({ dataDir }),
    })
    const first = await invoke('GET', COLLABORATION_DISPATCHED_SESSIONS_PATH)
    const etag = first.headers.etag!
    const second = await invoke('GET', COLLABORATION_DISPATCHED_SESSIONS_PATH, undefined, { 'if-none-match': etag })
    expect(second.status).toBe(304)
    expect(second.body).toBe('')
    expect(second.headers.etag).toBe(etag)
    // 弱 ETag 形状 W/"..." 也认。
    const weak = await invoke('GET', COLLABORATION_DISPATCHED_SESSIONS_PATH, undefined, { 'if-none-match': `W/${etag}` })
    expect(weak.status).toBe(304)
    const stale = await invoke('GET', COLLABORATION_DISPATCHED_SESSIONS_PATH, undefined, { 'if-none-match': '"stale"' })
    expect(stale.status).toBe(200)
  })

  it('来源缺席时返回空清单（200），坏方法 POST → 405 allow GET', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    const res = await invoke('GET', COLLABORATION_DISPATCHED_SESSIONS_PATH)
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body).rows).toEqual([])
    const wrong = await invoke('POST', COLLABORATION_DISPATCHED_SESSIONS_PATH)
    expect(wrong.status).toBe(405)
    expect(wrong.headers.allow).toBe('GET')
  })

  it('admit 拒绝时零 IO（不调用汇总来源）', async () => {
    const dataDir = await freshDir()
    let called = false
    const source: DispatchedSessionsSource = {
      list: async () => {
        called = true
        return { rows: [], generatedAt: 0, etag: '"x"' }
      },
    }
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      dispatchedSessions: source,
      admit: () => ({ rejection: 403 }),
    })
    const res = await invoke('GET', COLLABORATION_DISPATCHED_SESSIONS_PATH)
    expect(res.status).toBe(403)
    expect(called).toBe(false)
  })
})

describe('session-rules refresh — 工作台显式刷新路由', () => {
  const PATH = '/router/collaboration/session-rules/refresh'

  it('成功：POST { sessionId } → 200 { ok:true, contentHash, previousHash }，只刷新点名会话', async () => {
    const dataDir = await freshDir()
    const calls: string[] = []
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      sessionRules: {
        refresh: async (sessionId: string) => {
          calls.push(sessionId)
          return { ok: true, contentHash: 'hash-new', previousHash: 'hash-old' }
        },
      },
    })
    const res = await invoke('POST', PATH, JSON.stringify({ sessionId: 'session-1' }))
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ ok: true, contentHash: 'hash-new', previousHash: 'hash-old' })
    expect(calls).toEqual(['session-1'])
    // 方法不对 → 405
    const wrong = await invoke('GET', PATH)
    expect(wrong.status).toBe(405)
  })

  it('失败：返回非 200 + { ok:false, code, message }，不装成功', async () => {
    const dataDir = await freshDir()
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      sessionRules: { refresh: async () => ({ ok: false, code: 'IO_ERROR', message: '落盘校验失败' }) },
    })
    const res = await invoke('POST', PATH, JSON.stringify({ sessionId: 'session-1' }))
    expect(res.status).toBe(500)
    expect(JSON.parse(res.body)).toEqual({ ok: false, code: 'IO_ERROR', message: '落盘校验失败' })
  })

  it('sessionId 缺失或含路径分隔符 → 400，不调用服务', async () => {
    const dataDir = await freshDir()
    let called = 0
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      sessionRules: { refresh: async () => { called += 1; return { ok: true } } },
    })
    expect((await invoke('POST', PATH, JSON.stringify({}))).status).toBe(400)
    expect((await invoke('POST', PATH, JSON.stringify({ sessionId: 'a/b' }))).status).toBe(400)
    expect((await invoke('POST', PATH, JSON.stringify({ sessionId: '../x' }))).status).toBe(400)
    expect(called).toBe(0)
  })

  it('登录准入拒绝 → 403，不调用服务', async () => {
    const dataDir = await freshDir()
    let called = 0
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      sessionRules: { refresh: async () => { called += 1; return { ok: true } } },
      admit: () => ({ rejection: 403 }),
    })
    const res = await invoke('POST', PATH, JSON.stringify({ sessionId: 'session-1' }))
    expect(res.status).toBe(403)
    expect(called).toBe(0)
  })

  it('真实规则服务：刷新覆盖该会话快照并返回落盘后读回校验的哈希（previousHash 可为 null）', async () => {
    const dataDir = await freshDir()
    let handbook = '## Router 手册\n手册 v1'
    const sessionRules = createSessionRulesService({
      dataDir,
      handbook: () => handbook,
      roleCatalog: createRoleCatalogCache(dataDir),
      kindOf: () => 'root',
    })
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      sessionRules,
    })
    const first = await invoke('POST', PATH, JSON.stringify({ sessionId: 'root-1' }))
    expect(first.status).toBe(200)
    const firstBody = JSON.parse(first.body) as { ok: boolean; contentHash: string; previousHash: string | null }
    expect(firstBody.ok).toBe(true)
    expect(firstBody.contentHash).toMatch(/^[0-9a-f]{64}$/)
    expect(firstBody.previousHash).toBeNull()
    handbook = '## Router 手册\n手册 v2'
    const second = await invoke('POST', PATH, JSON.stringify({ sessionId: 'root-1' }))
    expect(second.status).toBe(200)
    const secondBody = JSON.parse(second.body) as { ok: boolean; contentHash: string; previousHash: string }
    expect(secondBody.ok).toBe(true)
    expect(secondBody.previousHash).toBe(firstBody.contentHash)
    expect(secondBody.contentHash).not.toBe(firstBody.contentHash)
  })
})

describe('prefix-stats GET — 前缀与缓存统计累计', () => {
  const PATH = '/router/collaboration/prefix-stats'

  it('GET ?sessionId= → 200 累计对象（只返回数字/哈希，不返回原文）', async () => {
    const dataDir = await freshDir()
    const snapshot = {
      sessionId: 'session-1',
      requests: 3,
      prefix: { compared: 2, exact: 1, stablePrefixRatio: 0.5, average: 0.75, last: 0.5, normal: { compared: 1, exact: 1, stablePrefixRatio: 1, average: 1 } },
      usage: { inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 30, totalTokens: 60, samples: 1 },
      compaction: { started: 1, succeeded: 1, failed: 0, notSmaller: 0, selfHandoffRejected: 0, failureRate: 0 },
      tools: { bytes: 100, sha256: 'abc' },
      changes: { rules: 0, safety: 0, tools: 0, 'time-context': 0, compaction: 0, tail: 2, unknown: 0 },
      lastChange: 'tail',
    }
    const calls: string[] = []
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      prefixStats: { snapshot: (sessionId) => { calls.push(sessionId); return snapshot } },
    })
    const res = await invoke('GET', `${PATH}?sessionId=session-1`)
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual(snapshot)
    expect(calls).toEqual(['session-1'])
  })

  it('sessionId 缺失或含路径分隔符 → 400；服务缺席 → 500；登录拒绝 → 403 零调用', async () => {
    const dataDir = await freshDir()
    let calls = 0
    const withService = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      prefixStats: { snapshot: () => { calls += 1; return {} } },
    })
    expect((await withService.invoke('GET', PATH)).status).toBe(400)
    expect((await withService.invoke('GET', `${PATH}?sessionId=a/b`)).status).toBe(400)
    expect((await withService.invoke('GET', `${PATH}?sessionId=a%5Cb`)).status).toBe(400)
    expect(calls).toBe(0)

    const noService = harness({ records: createRecordStore(dataDir), roles: createRoleStore(dataDir) })
    expect((await noService.invoke('GET', `${PATH}?sessionId=s1`)).status).toBe(500)

    const denied = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      prefixStats: { snapshot: () => { calls += 1; return {} } },
      admit: () => ({ rejection: 403 }),
    })
    expect((await denied.invoke('GET', `${PATH}?sessionId=s1`)).status).toBe(403)
    expect(calls).toBe(0)
  })

  it('真实统计服务：观察一次请求与 usage 后 GET 返回累计，响应不含消息正文', async () => {
    const dataDir = await freshDir()
    const { createPrefixStatsService } = await import('../../src/collaboration/prefix-stats.ts')
    const service = createPrefixStatsService({ dataDir })
    service.observeRequest({ sessionId: 's1', messages: [{ role: 'user', content: [{ type: 'text', text: 'SECRET_BODY' }] }], tools: [] })
    service.observeRequest({ sessionId: 's1', messages: [{ role: 'user', content: [{ type: 'text', text: 'SECRET_BODY' }] }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }], tools: [] })
    service.observeSessionEvent({ id: 's1' }, { type: 'assistant/message', data: { usage: { inputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 2 } } })
    const { invoke } = harness({
      records: createRecordStore(dataDir),
      roles: createRoleStore(dataDir),
      prefixStats: service,
    })
    const res = await invoke('GET', `${PATH}?sessionId=s1`)
    expect(res.status).toBe(200)
    expect(res.body).not.toContain('SECRET_BODY')
    const body = JSON.parse(res.body) as { requests: number; prefix: { exact: number; compared: number; stablePrefixRatio: number }; usage: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } }
    expect(body.requests).toBe(2)
    expect(body.prefix.compared).toBe(1)
    expect(body.prefix.exact).toBe(1)
    expect(body.prefix.stablePrefixRatio).toBe(1)
    expect(body.usage).toMatchObject({ inputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 2 })
  })
})

// 让 CollaborationError 被引用（类型层使用），避免 lint 误判未使用。
void (null as unknown as CollaborationError)
