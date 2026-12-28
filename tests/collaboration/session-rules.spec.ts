/**
 * 会话级固定规则快照测试（方案 B 第一块）。
 *
 * 覆盖：路径/版本/哈希校验、懒生成、原子写、损坏降级、不覆盖、两把锁（刷新等懒写、
 * 不因正在写而跳过、失败明确报错）、刷新、移除、安全层（内容哈希、只增采纳、空安全段
 * 不产生额外文本）、同步角色目录缓存。
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import {
  createSessionRulesService,
  isValidSessionId,
  parseRulesFile,
  type SessionRulesService,
} from '../../src/collaboration/session-rules.ts'
import { createRoleCatalogCache, createRoleStore, readRoleCatalogSync } from '../../src/collaboration/roles.ts'
import { unavailableRulesText } from '../../src/collaboration/context.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')
const rulesFile = (dir: string, sessionId: string): string =>
  join(dir, 'collaboration', 'sessions', `${sha(sessionId)}.rules.json`)
const safetyFile = (dir: string, sessionId: string): string =>
  join(dir, 'collaboration', 'sessions', `${sha(sessionId)}.safety.json`)
const securityFile = (dir: string): string => join(dir, 'collaboration', 'security.json')

function makeService(dir: string, options: {
  handbook?: () => string
  ready?: () => boolean
  kindOf?: (sessionId: string) => 'root' | 'child' | 'unknown'
  resolveChildForRefresh?: (sessionId: string) => Promise<{
    sessionId: string; rootSessionId: string; parentSessionId?: string; taskId: string; roleName: string; description: string
  } | undefined>
  hooks?: { beforeWrite?: (target: string, kind: 'lazy' | 'refresh' | 'freeze') => Promise<void> | void }
} = {}): SessionRulesService {
  return createSessionRulesService({
    dataDir: dir,
    handbook: options.handbook ?? (() => '## Router 手册\n手册正文 v1'),
    ready: options.ready,
    roleCatalog: createRoleCatalogCache(dir),
    kindOf: options.kindOf ?? (() => 'root'),
    resolveChildForRefresh: options.resolveChildForRefresh,
    hooks: options.hooks,
  })
}

async function writeSecurity(dir: string, value: unknown): Promise<void> {
  await mkdir(join(dir, 'collaboration'), { recursive: true })
  await writeFile(securityFile(dir), JSON.stringify(value), 'utf8')
}

describe('路径与文件校验', () => {
  it('sessionId 合法性：拒绝空串与路径分隔符/空字节', () => {
    expect(isValidSessionId('session-abc')).toBe(true)
    expect(isValidSessionId('')).toBe(false)
    expect(isValidSessionId('   ')).toBe(false)
    expect(isValidSessionId('a/b')).toBe(false)
    expect(isValidSessionId('a\\b')).toBe(false)
    expect(isValidSessionId('a\0b')).toBe(false)
  })

  it('parseRulesFile 校验 version / 正文 / contentHash；不对就是 undefined', () => {
    const text = '规则正文'
    const good = { version: 1, sessionId: 's', kind: 'root', frozenAt: 1, contentHash: sha(text), sources: {}, text }
    expect(parseRulesFile(JSON.stringify(good))?.text).toBe(text)
    expect(parseRulesFile(JSON.stringify({ ...good, version: 2 }))).toBeUndefined()
    expect(parseRulesFile(JSON.stringify({ ...good, text: '   ' }))).toBeUndefined()
    expect(parseRulesFile(JSON.stringify({ ...good, contentHash: 'bad' }))).toBeUndefined()
    expect(parseRulesFile('{bad')).toBeUndefined()
  })

  it('无效 sessionId：textFor 返回固定常量；refresh 返回 INVALID_INPUT', async () => {
    const dir = await tempDir('router-rules-bad-')
    const service = makeService(dir)
    expect(service.textFor('a/b')).toBe(unavailableRulesText(dir))
    const result = await service.refresh('a/b')
    expect(result).toMatchObject({ ok: false, code: 'INVALID_INPUT' })
  })
})

describe('懒生成 / 原子写 / 损坏降级 / 不覆盖', () => {
  it('根会话首次组装懒生成快照：写盘（version 1 / contentHash / 正文），连续调用逐字相同', async () => {
    const dir = await tempDir('router-rules-lazy-')
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '按分工完成改动并自检。\n\n详细正文。' })
    const service = makeService(dir)
    const first = service.textFor('root-1')
    expect(first).toContain('## Router 手册')
    expect(first).toContain('手册正文 v1')
    expect(first).toContain('根会话')
    expect(first).toContain('rootSessionId = 本会话 ID（root-1）')
    expect(first).not.toContain('角色模板（专业类型）')
    expect(first).not.toContain('按分工完成改动并自检')
    expect(first).toContain('router_role_list')
    // 连续组装逐字相同（固定前缀）
    expect(service.textFor('root-1')).toBe(first)
    await service.flush()
    const raw = await readFile(rulesFile(dir, 'root-1'), 'utf8')
    const parsed = parseRulesFile(raw)!
    expect(parsed).toMatchObject({ version: 1, sessionId: 'root-1', kind: 'root', text: first })
    expect(parsed.contentHash).toBe(sha(first))
    expect(parsed.sources.handbook).toBe(sha('## Router 手册\n手册正文 v1'))
    // 没有残留临时文件
    const names = await readdir(join(dir, 'collaboration', 'sessions'))
    expect(names.filter((name) => name.includes('.tmp-'))).toEqual([])
    // 换一个服务实例（模拟重启）直接读盘，不重新生成
    const cold = makeService(dir, { handbook: () => '## Router 手册\n改过的 v2' })
    expect(cold.textFor('root-1')).toBe(first)
  })

  it('懒生成不覆盖已有文件（损坏文件保留原样，进程内继续用生成的文本）', async () => {
    const dir = await tempDir('router-rules-noverwrite-')
    const path = rulesFile(dir, 'root-1')
    await mkdir(join(dir, 'collaboration', 'sessions'), { recursive: true })
    await writeFile(path, '不是 JSON', 'utf8')
    const service = makeService(dir)
    const first = service.textFor('root-1')
    expect(first).toContain('## Router 手册')
    await service.flush()
    expect(await readFile(path, 'utf8')).toBe('不是 JSON')
    expect(service.textFor('root-1')).toBe(first)
  })

  it('损坏 / 版本不对 / 哈希不对：都当成没有文件，重新懒生成且不抛', async () => {
    for (const bad of [
      '{bad json',
      JSON.stringify({ version: 2, sessionId: 'root-1', kind: 'root', text: 'x', contentHash: sha('x') }),
      JSON.stringify({ version: 1, sessionId: 'root-1', kind: 'root', text: 'x', contentHash: 'wrong' }),
    ]) {
      const dir = await tempDir('router-rules-corrupt-')
      await mkdir(join(dir, 'collaboration', 'sessions'), { recursive: true })
      await writeFile(rulesFile(dir, 'root-1'), bad, 'utf8')
      const service = makeService(dir)
      const text = service.textFor('root-1')
      expect(text).toContain('## Router 手册')
      await service.flush()
      // 不覆盖损坏文件
      expect(await readFile(rulesFile(dir, 'root-1'), 'utf8')).toBe(bad)
    }
  })

  it('同一会话的懒生成只开一份写（后来的组装只返回内存文本）', async () => {
    const dir = await tempDir('router-rules-single-')
    let calls = 0
    const service = makeService(dir, { hooks: { beforeWrite: () => { calls += 1 } } })
    const a = service.textFor('root-1')
    const b = service.textFor('root-1')
    expect(a).toBe(b)
    await service.flush()
    expect(calls).toBe(1)
  })
})

describe('刷新（单独锁、等待懒写、读回校验、失败明确报错）', () => {
  it('刷新必须等正在进行的懒写结束，然后覆盖并返回 { ok, contentHash, previousHash }', async () => {
    const dir = await tempDir('router-rules-refresh-')
    let handbook = '## Router 手册\n旧手册 v1'
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let lazyStarted!: () => void
    const started = new Promise<void>((resolve) => { lazyStarted = resolve })
    let lazyWrites = 0
    const service = makeService(dir, {
      handbook: () => handbook,
      hooks: {
        beforeWrite: async (_target, kind) => {
          if (kind === 'lazy') {
            lazyWrites += 1
            lazyStarted()
            await gate
          }
        },
      },
    })
    const oldText = service.textFor('root-1')
    await started
    handbook = '## Router 手册\n新手册 v2'
    let settled = false
    const refreshPromise = service.refresh('root-1').then((result) => { settled = true; return result })
    await Promise.resolve()
    expect(settled).toBe(false) // 正在等懒写
    release()
    const result = await refreshPromise
    expect(result.ok).toBe(true)
    expect(result.contentHash).toBe(sha(service.textFor('root-1')))
    expect(result.previousHash).toBe(sha(oldText))
    expect(lazyWrites).toBe(1)
    const parsed = parseRulesFile(await readFile(rulesFile(dir, 'root-1'), 'utf8'))!
    expect(parsed.text).toContain('新手册 v2')
    expect(parsed.contentHash).toBe(result.contentHash)
    // 刷新后固定：再改手册也不变
    handbook = '## Router 手册\n再改 v3'
    expect(service.textFor('root-1')).toContain('新手册 v2')
  })

  it('刷新失败明确返回错误（不静默成功）', async () => {
    const dir = await tempDir('router-rules-refresh-fail-')
    const service = makeService(dir, {
      hooks: {
        beforeWrite: (_target, kind) => {
          if (kind === 'refresh') throw new Error('磁盘只读')
        },
      },
    })
    service.textFor('root-1')
    await service.flush()
    const result = await service.refresh('root-1')
    expect(result.ok).toBe(false)
    expect(result.code).toBe('IO_ERROR')
    expect(result.message).toContain('磁盘只读')
  })

  it('刷新只影响点名会话；未写过快照的会话 previousHash 缺省', async () => {
    const dir = await tempDir('router-rules-refresh-scope-')
    let handbook = '手册 A'
    const service = makeService(dir, { handbook: () => handbook })
    const old = service.textFor('root-old')
    await service.flush()
    handbook = '手册 B'
    const result = await service.refresh('root-new')
    expect(result.ok).toBe(true)
    expect(result.previousHash).toBeUndefined()
    expect(service.textFor('root-old')).toBe(old)
    expect(service.textFor('root-new')).toContain('手册 B')
    await service.flush()
  })

  it('子会话刷新：用绑定解析出的职责重建快照', async () => {
    const dir = await tempDir('router-rules-refresh-child-')
    const service = makeService(dir, {
      kindOf: (id) => (id === 'child-1' ? 'child' : 'root'),
      resolveChildForRefresh: async (id) => id === 'child-1'
        ? { sessionId: id, rootSessionId: 'root-1', parentSessionId: 'parent-1', taskId: 'task-1', roleName: '执行者', description: '职责正文。' }
        : undefined,
    })
    const result = await service.refresh('child-1')
    expect(result.ok).toBe(true)
    const parsed = parseRulesFile(await readFile(rulesFile(dir, 'child-1'), 'utf8'))!
    expect(parsed.kind).toBe('child')
    expect(parsed.text).toContain('你的角色：执行者。')
    expect(parsed.text).toContain('职责正文。')
    expect(parsed.text).not.toContain('## Router 手册')
    expect(parsed.parentSessionId).toBe('parent-1')
  })

  it('remove 删除规则/安全文件并清内存状态', async () => {
    const dir = await tempDir('router-rules-remove-')
    const service = makeService(dir)
    service.textFor('root-1')
    await service.flush()
    expect(existsSync(rulesFile(dir, 'root-1'))).toBe(true)
    await service.remove('root-1')
    expect(existsSync(rulesFile(dir, 'root-1'))).toBe(false)
    expect(existsSync(safetyFile(dir, 'root-1'))).toBe(false)
  })
})

describe('安全层（security.json：内容哈希、只增采纳、空安全段不加文本）', () => {
  it('缺安全文件：最终文本与快照逐字相同，不写 .safety.json', async () => {
    const dir = await tempDir('router-safety-none-')
    const service = makeService(dir)
    const text = service.textFor('root-1')
    await service.flush()
    expect(existsSync(safetyFile(dir, 'root-1'))).toBe(false)
    const parsed = parseRulesFile(await readFile(rulesFile(dir, 'root-1'), 'utf8'))!
    expect(text).toBe(parsed.text) // 没有额外空段 / 空行
  })

  it('收紧立即生效：工具名与通知按字典序渲染，写入 .safety.json；内容相同（顺序/空白不同）不重复改动', async () => {
    const dir = await tempDir('router-safety-basic-')
    const service = makeService(dir)
    const base = service.textFor('root-1')
    await service.flush()
    await writeSecurity(dir, {
      revokedToolNames: ['tool-b', 'tool-a', 'tool-a'],
      notices: [{ id: 'n2', text: '第二条通知' }, { id: 'n1', text: '第一条通知' }],
    })
    const tightened = service.textFor('root-1')
    expect(tightened).toBe(service.textFor('root-1'))
    expect(tightened.startsWith(base)).toBe(true)
    expect(tightened).toContain('## 安全收紧（立即生效）')
    expect(tightened).toContain('已撤销的工具：tool-a、tool-b')
    expect(tightened.indexOf('第一条通知')).toBeLessThan(tightened.indexOf('第二条通知'))
    const safety = JSON.parse(await readFile(safetyFile(dir, 'root-1'), 'utf8')) as { adoptedIds: string[]; text: string }
    expect(safety.text).toContain('tool-a')
    expect(safety.adoptedIds).toEqual([...safety.adoptedIds].sort())
    expect(safety.adoptedIds.filter((id) => id.startsWith('tool:'))).toEqual(['tool:tool-a', 'tool:tool-b'])
    // 规范化内容相同（顺序不同）：哈希一致 → 不改文本、不重写文件
    const before = await readFile(safetyFile(dir, 'root-1'), 'utf8')
    await writeSecurity(dir, {
      revokedToolNames: ['tool-a', 'tool-b'],
      notices: [{ id: 'n1', text: '第一条通知' }, { id: 'n2', text: '第二条通知' }],
    })
    expect(service.textFor('root-1')).toBe(tightened)
    expect(await readFile(safetyFile(dir, 'root-1'), 'utf8')).toBe(before)
  })

  it('只增不减：改松后新实例（模拟重启）仍保持已采纳的收紧文本', async () => {
    const dir = await tempDir('router-safety-sticky-')
    const service = makeService(dir)
    service.textFor('root-1')
    await service.flush()
    await writeSecurity(dir, { revokedToolNames: ['tool-a'], notices: [] })
    const tight = service.textFor('root-1')
    expect(tight).toContain('tool-a')
    await writeSecurity(dir, { revokedToolNames: [], notices: [] })
    expect(service.textFor('root-1')).toBe(tight)
    // 新服务实例（重启）从 .safety.json 恢复已采纳文本
    const cold = makeService(dir)
    expect(cold.textFor('root-1')).toBe(tight)
  })

  it('改写旧通知正文不算收紧（保持已采纳文本）；新增条目才算真超集', async () => {
    const dir = await tempDir('router-safety-rewrite-')
    const service = makeService(dir)
    service.textFor('root-1')
    await service.flush()
    await writeSecurity(dir, { revokedToolNames: [], notices: [{ id: 'n1', text: '旧通知正文' }] })
    const withNotice = service.textFor('root-1')
    expect(withNotice).toContain('旧通知正文')
    // 同 id 改写正文：不算收紧，保持旧文本
    await writeSecurity(dir, { revokedToolNames: [], notices: [{ id: 'n1', text: '改写后的正文' }] })
    const afterRewrite = service.textFor('root-1')
    expect(afterRewrite).toBe(withNotice)
    expect(afterRewrite).not.toContain('改写后的正文')
    // 真超集（旧通知正文不变 + 新增一个工具）→ 采纳并包含新旧条目
    await writeSecurity(dir, { revokedToolNames: ['tool-new'], notices: [{ id: 'n1', text: '旧通知正文' }] })
    const superset = service.textFor('root-1')
    expect(superset).not.toBe(withNotice)
    expect(superset).toContain('tool-new')
    expect(superset).toContain('旧通知正文')
  })

  it('空安全文件不产生额外系统消息（final === snapshot）', async () => {
    const dir = await tempDir('router-safety-empty-')
    const service = makeService(dir)
    const base = service.textFor('root-1')
    await service.flush()
    await writeSecurity(dir, { revokedToolNames: [], notices: [] })
    expect(service.textFor('root-1')).toBe(base)
    expect(existsSync(safetyFile(dir, 'root-1'))).toBe(false)
  })
})

describe('同步角色目录缓存', () => {
  it('同步读 collaboration/roles/*.md（名称 + 职责首行摘要，坏文件跳过）', async () => {
    const dir = await tempDir('router-rolesync-')
    const roles = createRoleStore(dir)
    await roles.save({ name: '测试工程师', description: '写用例并跑回归。\n\n详细职责不进摘要。' })
    await roles.save({ name: '执行者', description: '按分工完成改动并自检。' })
    await writeFile(join(dir, 'collaboration', 'roles', 'broken.md'), '<!-- dsh-router:role -->\nnot json\n<!-- /dsh-router:role -->', 'utf8')
    const snapshot = readRoleCatalogSync(dir)
    expect(snapshot.status).toBe('ok')
    if (snapshot.status !== 'ok') throw new Error('unreachable')
    expect(snapshot.entries.map((entry) => entry.name)).toEqual(['执行者', '测试工程师'])
    expect(snapshot.entries.find((entry) => entry.name === '测试工程师')?.summary).toBe('写用例并跑回归。')
    expect(snapshot.entries.find((entry) => entry.name === '测试工程师')?.summary).not.toContain('详细职责不进摘要')
  })

  it('目录不存在 → ok 空清单；缓存 refresh 后看到新保存的角色', async () => {
    const dir = await tempDir('router-rolesync-miss-')
    const cache = createRoleCatalogCache(dir)
    expect(cache.get()).toEqual({ status: 'ok', entries: [] })
    const roles = createRoleStore(dir)
    await roles.save({ name: '调研员', description: '只读调查并给证据位置。' })
    const refreshed = cache.refresh()
    expect(refreshed.status).toBe('ok')
    if (refreshed.status !== 'ok') throw new Error('unreachable')
    expect(refreshed.entries.map((entry) => entry.name)).toEqual(['调研员'])
  })

  it('sessionRules.refreshRoleCatalog 重读同步缓存', async () => {
    const dir = await tempDir('router-rolesync-service-')
    const service = makeService(dir)
    const roles = createRoleStore(dir)
    await roles.save({ name: '评审员', description: '对照验收条件逐条检查。' })
    const refreshed = service.refreshRoleCatalog()
    expect(refreshed.status).toBe('ok')
    if (refreshed.status !== 'ok') throw new Error('unreachable')
    expect(refreshed.entries.map((entry) => entry.name)).toEqual(['评审员'])
  })
})

describe('onRulesTextChanged — 刷新 / 安全收紧通知前缀统计', () => {
  it('刷新改变最终文本 → rules；安全收紧采纳 → safety；未改变不通知', async () => {
    const dir = await tempDir('router-rules-change-')
    let handbook = '## Router 手册\n手册 A'
    const changes: Array<{ sessionId: string; change: string }> = []
    const service = createSessionRulesService({
      dataDir: dir,
      handbook: () => handbook,
      roleCatalog: createRoleCatalogCache(dir),
      kindOf: () => 'root',
      onRulesTextChanged: (sessionId, change) => { changes.push({ sessionId, change }) },
    })
    service.textFor('root-1')
    await service.flush()
    handbook = '## Router 手册\n手册 B'
    expect((await service.refresh('root-1')).ok).toBe(true)
    expect(changes).toEqual([{ sessionId: 'root-1', change: 'rules' }])
    // 同内容再刷新：不通知
    expect((await service.refresh('root-1')).ok).toBe(true)
    expect(changes).toHaveLength(1)
    // 安全收紧：只在真正改变最终文本时通知 safety
    await writeSecurity(dir, { revokedToolNames: ['tool-a'], notices: [] })
    service.textFor('root-1')
    expect(changes).toEqual([{ sessionId: 'root-1', change: 'rules' }, { sessionId: 'root-1', change: 'safety' }])
    // 改松不通知
    await writeSecurity(dir, { revokedToolNames: [], notices: [] })
    service.textFor('root-1')
    expect(changes).toHaveLength(2)
  })
})

describe('启动就绪门槛（B-1 / D3）', () => {
  it('未就绪不懒生成/不落盘/不冻结，返回固定常量；就绪后生成完整目录与盘上手册', async () => {
    const dir = await tempDir('router-rules-ready-')
    let ready = false
    let handbook = '## Router 手册\n内置默认（尚未读盘）'
    const cache = createRoleCatalogCache(dir)
    const service = createSessionRulesService({
      dataDir: dir,
      ready: () => ready,
      handbook: () => handbook,
      roleCatalog: cache,
      kindOf: () => 'root',
    })
    // 启动初始化未完成（角色未种入、手册未读盘）：不生成、不落盘、返回固定常量。
    expect(service.textFor('root-1')).toBe(unavailableRulesText(dir))
    expect(existsSync(rulesFile(dir, 'root-1'))).toBe(false)
    expect(await service.freezeRoot('root-1')).toMatchObject({ ok: false })
    expect((await service.refresh('root-1')).ok).toBe(false)
    expect(existsSync(rulesFile(dir, 'root-1'))).toBe(false)

    // 模拟启动链写入种子角色与用户手册，但门槛仍未放开：仍不冻结空/旧内容。
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '按分工完成改动并自检。' })
    handbook = '## Router 手册\n用户改过的手册正文'
    cache.refresh() // 启动链在种入完成后同步重读角色目录
    expect(service.textFor('root-1')).toBe(unavailableRulesText(dir))
    expect(existsSync(rulesFile(dir, 'root-1'))).toBe(false)

    // 就绪后：下一次组装生成完整快照并落盘（角色目录不内联，含 router_role_list 指引与盘上手册）。
    ready = true
    const text = service.textFor('root-1')
    expect(text).toContain('router_role_list')
    expect(text).not.toContain('- 执行者：')
    expect(text).toContain('用户改过的手册正文')
    await service.flush()
    const parsed = parseRulesFile(await readFile(rulesFile(dir, 'root-1'), 'utf8'))!
    expect(parsed.text).toContain('router_role_list')
    expect(parsed.text).toContain('用户改过的手册正文')
    expect(service.textFor('root-1')).toBe(parsed.text)
  })
})

describe('写队列串行（刷新 / 懒写 / 冻结）', () => {
  it('刷新先入队、期间 textFor 触发懒写：刷新最后落盘且读回一致（懒写不覆盖新快照）', async () => {
    const dir = await tempDir('router-rules-race-')
    let handbook = '## Router 手册\n手册 v1'
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let refreshStarted!: () => void
    const started = new Promise<void>((resolve) => { refreshStarted = resolve })
    let lazyAttempts = 0
    const service = makeService(dir, {
      handbook: () => handbook,
      hooks: {
        beforeWrite: async (_target, kind) => {
          if (kind === 'refresh') {
            refreshStarted()
            await gate
          } else if (kind === 'lazy') {
            lazyAttempts += 1
          }
        },
      },
    })
    handbook = '## Router 手册\n手册 v2'
    const refreshPromise = service.refresh('root-1')
    await started // 刷新已入队并暂停在写前；此时还没有状态与文件
    handbook = '## Router 手册\n手册 v3'
    const during = service.textFor('root-1') // 触发懒写，排在刷新之后
    expect(during).toContain('手册 v3')
    release()
    const result = await refreshPromise
    expect(result.ok).toBe(true)
    await service.flush()
    const parsed = parseRulesFile(await readFile(rulesFile(dir, 'root-1'), 'utf8'))!
    expect(parsed.text).toContain('手册 v2')
    expect(parsed.text).not.toContain('手册 v3')
    expect(result.contentHash).toBe(parsed.contentHash)
    expect(service.textFor('root-1')).toBe(parsed.text)
    expect(lazyAttempts).toBe(1) // 懒写排在刷新之后，发现目标已存在直接跳过
  })

  it('内存状态超过 256 个会话仍正确：淘汰后旧会话从磁盘快照读回，文本一致', async () => {
    const dir = await tempDir('router-rules-cap-')
    const service = makeService(dir, { handbook: () => '## Router 手册\n容量测试手册' })
    const ids = Array.from({ length: 260 }, (_, index) => `root-cap-${index}`)
    const first = service.textFor(ids[0]!)
    for (const id of ids.slice(1)) service.textFor(id)
    await service.flush()
    expect(service.textFor(ids[0]!)).toBe(first)
    expect(service.textFor(ids[259]!)).toContain('root-cap-259')
  })
})

describe('根快照协议升级（v1 内联角色目录 → v2 按需查询）', () => {
  it('盘上存在旧 protocol 的根快照时，重启后自动用最新手册重建一次并落盘、不内联角色目录；第二次直接读新文件', async () => {
    const dir = await tempDir('router-proto-upgrade-')
    const roles = createRoleStore(dir)
    await roles.save({ name: '执行者', description: '按分工完成改动并自检。' })
    const cache = createRoleCatalogCache(dir)
    cache.refresh()

    const first = createSessionRulesService({
      dataDir: dir,
      handbook: () => '## Router 手册\n旧版手册 v1',
      roleCatalog: cache,
      kindOf: () => 'root',
    })
    // 正常生成一份新快照后，把它改回 v1 协议与内联角色目录格式，模拟历史遗留落盘文件。
    expect(first.textFor('legacy-root')).toContain('旧版手册 v1')
    await first.flush()
    const target = rulesFile(dir, 'legacy-root')
    const raw = JSON.parse(await readFile(target, 'utf8')) as Record<string, unknown>
    const legacyText = `${String(raw.text)}\n\n角色模板（专业类型）\n- 执行者：按分工完成改动并自检。`
    const legacyFile = {
      ...raw,
      text: legacyText,
      contentHash: sha(legacyText),
      sources: { ...(raw.sources as Record<string, unknown>), protocol: sha('router-rules-v1') },
    }
    await writeFile(target, JSON.stringify(legacyFile), 'utf8')

    let rebuiltHandbook = ''
    const second = createSessionRulesService({
      dataDir: dir,
      handbook: () => { rebuiltHandbook = '## Router 手册\n升级后的最新手册'; return rebuiltHandbook },
      roleCatalog: cache,
      kindOf: () => 'root',
    })
    const upgraded = second.textFor('legacy-root')
    expect(rebuiltHandbook).toBe('## Router 手册\n升级后的最新手册')
    expect(upgraded).toContain('升级后的最新手册')
    expect(upgraded).not.toContain('角色模板（专业类型）')
    expect(upgraded).not.toContain('- 执行者：')
    await second.flush()

    const persisted = parseRulesFile(await readFile(target, 'utf8'))!
    expect(persisted.contentHash).toBe(sha(persisted.text))
    expect(persisted.text).not.toContain('角色模板（专业类型）')

    const third = createSessionRulesService({
      dataDir: dir,
      handbook: () => '不应被重读的手册',
      roleCatalog: cache,
      kindOf: () => 'root',
    })
    expect(third.textFor('legacy-root')).toBe(upgraded)
  })
})
