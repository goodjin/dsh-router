/**
 * 模型能力级别标签（model-levels.ts）测试：存储、预填表与生效级别纯函数。
 *
 * 覆盖设计 §7.1：缺文件=空；写后读回；rename 失败保旧文件；并发 20 次 set 不丢更新；
 * 坏 JSON / 错版本 / 坏条目 / 符号链接 → corrupt 且读不抛；corrupt 时写被拒；
 * 预填大小写不敏感匹配；生效级别 显式>预填>默认；默认中；set null 回落。
 * 测试用临时目录（mkdtemp + afterAll 清理），不读写真实的 ~/.dsh。
 */

import { afterAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createModelLevelsStore,
  effectiveLevelOf,
  explicitLevelFor,
  PRESET_MODEL_LEVELS,
  presetConflicts,
  presetLevel,
  presetPairs,
} from '../../src/collaboration/model-levels.ts'
import { makeCollabFs } from './collab-test-fs.ts'

const roots: string[] = []
async function makeStore(): Promise<{ dir: string; store: ReturnType<typeof createModelLevelsStore>; collab: ReturnType<typeof makeCollabFs> }> {
  const dir = await mkdtemp(join(tmpdir(), 'router-model-levels-'))
  roots.push(dir)
  const collab = makeCollabFs()
  const store = createModelLevelsStore(dir, { fs: collab.fs })
  return { dir, store, collab }
}

afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

describe('预填表', () => {
  it('共 46 对（跨 provider 对齐后：高 28 + 低 18；幽灵对 acp:acp-qwen-office/step-5 仍不列）', () => {
    const high = PRESET_MODEL_LEVELS.high.length
    const low = PRESET_MODEL_LEVELS.low.length
    expect(high).toBe(28)
    expect(low).toBe(15)
    expect(high + low).toBe(43)
    const all = [...PRESET_MODEL_LEVELS.high, ...PRESET_MODEL_LEVELS.low]
    for (const [provider, model] of all) {
      expect([provider, model]).not.toEqual(['acp:acp-qwen-office', 'step-5'])
    }
    expect(PRESET_MODEL_LEVELS.high.some(([, m]) => m === 'GLM-5.3')).toBe(true)
  })

  it('provider 精确、model 去空白后大小写不敏感', () => {
    expect(presetLevel('acp:acp-zcode', 'glm-5.3')).toBe('high')
    expect(presetLevel('acp:acp-zcode', '  GLM-5.3 ')).toBe('high')
    expect(presetLevel('acp:acp-zcode', 'GLM-5.3-Flash')).toBeUndefined()
    // 用户口径（2026-12-09）：step-5 与 iquest 都是「中」——即不列预填、按默认档；
    // 大小写不敏感仍生效（把它们写成大写/小写都该落到同一个「无预填」结论）。
    expect(presetLevel('acp:opencode-global', 'STEP-5')).toBeUndefined()
    expect(presetLevel('iquest', 'IQuest-Q1')).toBeUndefined()
    expect(presetLevel('iquest', 'iquest-q1')).toBeUndefined()
    expect(presetLevel('acp:acp-qoder-global', 'kmodel_latest')).toBe('high') // 2026-12-08 补：上游别名
    expect(presetLevel('acp:acp-qodercn', 'kmodel_latest')).toBe('high')
    expect(presetLevel('acp:acp-workbuddy', 'hy4std')).toBe('low')
    expect(presetLevel('unknown-provider', 'whatever')).toBeUndefined()
  })

  it('presetPairs 按级别给对，且只在指定 provider 名单内的才算', () => {
    expect(presetPairs('high')).toEqual(PRESET_MODEL_LEVELS.high)
    const filtered = presetPairs('low', ['acp:acp-qwen-office', 'acp:acp-qodercn'])
    expect(filtered).toEqual([
      ['acp:acp-qwen-office', 'qwen4-max'],
      ['acp:acp-qodercn', 'qmodel_latest'],
    ])
    // iquest 按用户口径归「中」，不再进低档预填；只为未列的 provider 名单过滤时结果应为空。
    expect(presetPairs('low', ['iquest'])).toEqual([])
  })
})

describe('生效级别（纯函数：显式 > 预填 > 默认）', () => {
  it('显式标签覆盖预填与默认', () => {
    expect(effectiveLevelOf('acp:acp-zcode', 'GLM-5.3', 'low')).toMatchObject({ level: 'low', source: 'explicit' })
    expect(effectiveLevelOf('iquest', 'IQuest-Q1', 'high')).toMatchObject({ level: 'high', source: 'explicit' })
  })
  it('无显式时回落预填（大小写无关）', () => {
    expect(effectiveLevelOf('acp:acp-zcode', 'glm-5.3', null)).toMatchObject({ level: 'high', source: 'preset' })
    expect(effectiveLevelOf('acp:acp-workbuddy', 'KIMI-K3.1-PRO', null)).toMatchObject({ level: 'high', source: 'preset' })
  })
  it('都不是时默认 medium、source=default', () => {
    expect(effectiveLevelOf('some-provider', 'some-model', null)).toMatchObject({ level: 'medium', source: 'default' })
    expect(effectiveLevelOf('acp:acp-zcode', 'GLM-5.3-Flash', undefined)).toMatchObject({ level: 'medium', source: 'default' })
  })
})

describe('读：缺文件 = 空', () => {
  it('文件不存在 → entries 空、无 problem', async () => {
    const { dir, store } = await makeStore()
    const result = await store.read()
    expect(result.entries).toEqual([])
    expect(result.problem).toBeUndefined()
    expect(result.problemIo).toBeUndefined()
    expect(result.path).toBe(join(dir, 'levels.json'))
  })
})

describe('写：set 后读回', () => {
  it('写显式标签后 read 看到，且生效级别为 explicit', async () => {
    const { store } = await makeStore()
    await store.set({ provider: 'acp:acp-zcode', model: 'GLM-5.3', level: 'low' })
    const result = await store.read()
    expect(result.entries).toEqual([{ provider: 'acp:acp-zcode', model: 'GLM-5.3', level: 'low', source: 'explicit' }])
    // 覆盖预填：显式 low 压过内置 high
    expect(effectiveLevelOf('acp:acp-zcode', 'GLM-5.3', 'low')).toMatchObject({ level: 'low', source: 'explicit' })
  })

  it('set medium 也落盘（默认中只是不写；显式 medium 是用户设置，要存）', async () => {
    const { store } = await makeStore()
    await store.set({ provider: 'p', model: 'm', level: 'medium' })
    const result = await store.read()
    expect(result.entries).toEqual([{ provider: 'p', model: 'm', level: 'medium', source: 'explicit' }])
  })

  it('写出的文件按 provider、model 排序，形状为 {version:1, levels:{...}}', async () => {
    const { dir, store } = await makeStore()
    await store.set({ provider: 'b-prov', model: 'z-model', level: 'high' })
    await store.set({ provider: 'a-prov', model: 'm-model', level: 'low' })
    const text = await (await import('node:fs/promises')).readFile(join(dir, 'levels.json'), 'utf8')
    const parsed = JSON.parse(text)
    expect(parsed.version).toBe(1)
    expect(Object.keys(parsed.levels)).toEqual(['a-prov', 'b-prov'])
    expect(Object.keys(parsed.levels['a-prov'])).toEqual(['m-model'])
    expect(Object.keys(parsed.levels['b-prov'])).toEqual(['z-model'])
  })

  it('rename 失败 → 旧文件不动、临时文件清掉', async () => {
    const { dir, store, collab } = await makeStore()
    await store.set({ provider: 'p', model: 'm1', level: 'high' })
    collab.failRename()
    await expect(store.set({ provider: 'p', model: 'm2', level: 'low' })).rejects.toMatchObject({ code: 'IO_ERROR' })
    collab.healRename()
    const result = await store.read()
    expect(result.entries).toEqual([{ provider: 'p', model: 'm1', level: 'high', source: 'explicit' }])
    // 目录里只剩最终文件，没有残留临时文件
    const { readdir } = await import('node:fs/promises')
    const names = await readdir(join(dir))
    expect(names.filter((n) => n.includes('.tmp-'))).toEqual([])
  })

  it('并发 20 次 set 不丢更新（进程内写队列串行）', async () => {
    const { store } = await makeStore()
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => store.set({ provider: 'p', model: `m${String(i).padStart(2, '0')}`, level: i % 2 === 0 ? 'high' : 'low' })),
    )
    const result = await store.read()
    expect(result.entries).toHaveLength(20)
    const models = new Set(result.entries.map((e) => e.model))
    for (let i = 0; i < 20; i++) expect(models.has(`m${String(i).padStart(2, '0')}`)).toBe(true)
  })

  it('set null = 删该条回落预填/默认', async () => {
    const { store } = await makeStore()
    await store.set({ provider: 'acp:acp-zcode', model: 'GLM-5.3', level: 'low' })
    await store.set({ provider: 'p', model: 'm', level: 'high' })
    await store.set({ provider: 'acp:acp-zcode', model: 'GLM-5.3', level: null })
    await store.set({ provider: 'p', model: 'm', level: null })
    const result = await store.read()
    expect(result.entries).toEqual([])
    // 删除后回落：GLM-5.3 回到预填 high，p/m 回默认
    expect(effectiveLevelOf('acp:acp-zcode', 'GLM-5.3', null)).toMatchObject({ level: 'high', source: 'preset' })
    expect(effectiveLevelOf('p', 'm', null)).toMatchObject({ level: 'medium', source: 'default' })
  })

  it('set 形状不合法 → INVALID_INPUT，不入队', async () => {
    const { store } = await makeStore()
    await expect(store.set({ provider: '', model: 'm', level: 'high' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(store.set({ provider: 'p', model: 'm', level: 'ultra' as unknown as 'high' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(store.set({ provider: 'p', model: 'm\\n', level: 'high' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // 什么都没写
    expect((await store.read()).entries).toEqual([])
  })

  it('P2-11: 含斜杠的 provider/model 能存能读能删（OpenRouter 路由 id）', async () => {
    const { store } = await makeStore()
    // provider 含斜杠
    await store.set({ provider: 'acp/openrouter', model: 'openai/gpt-6.2-astra', level: 'high' })
    const read = await store.read()
    const entry = read.entries.find((e) => e.model === 'openai/gpt-6.2-astra')
    expect(entry).toBeDefined()
    expect(entry!.provider).toBe('acp/openrouter')
    expect(entry!.level).toBe('high')
    // 删
    await store.set({ provider: 'acp/openrouter', model: 'openai/gpt-6.2-astra', level: null })
    expect((await store.read()).entries).toEqual([])
  })

  it('P2-11: __proto__ 键不污染 Object.prototype', async () => {
    const { store } = await makeStore()
    await store.set({ provider: '__proto__', model: 'polluted', level: 'high' })
    // 不应污染 Object.prototype
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    // 能读回
    const entry = (await store.read()).entries.find((e) => e.provider === '__proto__')
    expect(entry).toBeDefined()
    expect(entry!.level).toBe('high')
    // 能删
    await store.set({ provider: '__proto__', model: 'polluted', level: null })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('R4: model=__proto__ 能 set 成功、读回 high、删除，序列化含该键', async () => {
    const { store } = await makeStore()
    await store.set({ provider: 'p', model: '__proto__', level: 'high' })
    // 不污染 Object.prototype
    expect(({} as Record<string, unknown>).high).toBeUndefined()
    // 读回 high（当前实现下 set 后 read 返回空 → 此断言会先红）
    const entry = (await store.read()).entries.find((e) => e.provider === 'p' && e.model === '__proto__')
    expect(entry).toBeDefined()
    expect(entry!.level).toBe('high')
    // set null 删除后读不到
    await store.set({ provider: 'p', model: '__proto__', level: null })
    expect((await store.read()).entries.find((e) => e.model === '__proto__')).toBeUndefined()
    expect(({} as Record<string, unknown>).high).toBeUndefined()
  })

  it('R4: 普通键不受 __proto__ 特殊键影响', async () => {
    const { store } = await makeStore()
    await store.set({ provider: 'p', model: 'normal', level: 'low' })
    await store.set({ provider: 'p', model: '__proto__', level: 'high' })
    const entries = (await store.read()).entries
    const normal = entries.find((e) => e.model === 'normal')
    const proto = entries.find((e) => e.model === '__proto__')
    expect(normal).toBeDefined()
    expect(normal!.level).toBe('low')
    expect(proto).toBeDefined()
    expect(proto!.level).toBe('high')
  })
})

describe('坏文件：读不抛、按空处理、写被拒', () => {
  it('坏 JSON → problem=corrupt，读不抛', async () => {
    const { dir, store } = await makeStore()
    await (await import('node:fs/promises')).writeFile(join(dir, 'levels.json'), '{not json')
    const result = await store.read()
    expect(result.entries).toEqual([])
    expect(result.problem).toBe('corrupt')
  })

  it('错版本 → corrupt', async () => {
    const { dir, store } = await makeStore()
    await (await import('node:fs/promises')).writeFile(join(dir, 'levels.json'), JSON.stringify({ version: 2, levels: {} }))
    const result = await store.read()
    expect(result.problem).toBe('corrupt')
  })

  it('坏条目（级别不在枚举）→ corrupt', async () => {
    const { dir, store } = await makeStore()
    await (await import('node:fs/promises')).writeFile(join(dir, 'levels.json'), JSON.stringify({ version: 1, levels: { p: { m: 'ultra' } } }))
    const result = await store.read()
    expect(result.problem).toBe('corrupt')
  })

  it('形状不对（levels 不是对象）→ corrupt', async () => {
    const { dir, store } = await makeStore()
    await (await import('node:fs/promises')).writeFile(join(dir, 'levels.json'), JSON.stringify({ version: 1, levels: [] }))
    const result = await store.read()
    expect(result.problem).toBe('corrupt')
  })

  it('符号链接（最终文件是软链）→ io，读不抛、按空', async () => {
    const { dir, store } = await makeStore()
    const fsp = await import('node:fs/promises')
    await fsp.mkdir(join(dir, 'collaboration'), { recursive: true })
    await fsp.writeFile(join(dir, 'target.json'), '{}')
    await symlink(join(dir, 'target.json'), join(dir, 'levels.json'))
    const result = await store.read()
    expect(result.entries).toEqual([])
    expect(result.problemIo).toBe('io')
  })

  it('corrupt 时 set 被拒（CORRUPT_RECORD，不覆盖坏文件）', async () => {
    const { dir, store } = await makeStore()
    const bad = '{not json'
    await (await import('node:fs/promises')).writeFile(join(dir, 'levels.json'), bad)
    await expect(store.set({ provider: 'p', model: 'm', level: 'high' })).rejects.toMatchObject({ code: 'CORRUPT_RECORD' })
    // 坏文件原样保留（没被覆盖）
    const text = await (await import('node:fs/promises')).readFile(join(dir, 'levels.json'), 'utf8')
    expect(text).toBe(bad)
  })

  it('io 时 set 被拒（IO_ERROR）', async () => {
    const { dir, store } = await makeStore()
    const fsp = await import('node:fs/promises')
    await fsp.mkdir(join(dir, 'collaboration'), { recursive: true })
    await fsp.writeFile(join(dir, 'target.json'), '{}')
    await symlink(join(dir, 'target.json'), join(dir, 'levels.json'))
    await expect(store.set({ provider: 'p', model: 'm', level: 'high' })).rejects.toMatchObject({ code: 'IO_ERROR' })
  })

  it('P2-15: collaboration 目录是符号链接 → read 判 io/合规处理', async () => {
    const { dir } = await makeStore()
    const fsp = await import('node:fs/promises')
    // 在 dir 外建真实目录，把 collaboration 做成指向它的符号链接
    const realDir = join(dir, 'real-collab')
    await fsp.mkdir(realDir, { recursive: true })
    await fsp.writeFile(join(realDir, 'levels.json'), JSON.stringify({ version: 1, levels: { p: { m: 'high' } } }))
    // 把 storage 根做成指向外部的符号链接：store 根就是链接本身，read 应判 io。
    const linkedBase = join(dir, 'linked-base')
    await symlink(realDir, linkedBase)
    const store2 = createModelLevelsStore(linkedBase, { fs: makeCollabFs().fs })
    const result = await store2.read()
    expect(result.entries).toEqual([])
    expect(result.problemIo).toBe('io')
  })

  it('P2-15: collaboration 目录是符号链接 → set 被拒（IO_ERROR，不写链接外）', async () => {
    const { dir } = await makeStore()
    const fsp = await import('node:fs/promises')
    const realDir = join(dir, 'real-collab')
    await fsp.mkdir(realDir, { recursive: true })
    await fsp.writeFile(join(realDir, 'levels.json'), JSON.stringify({ version: 1, levels: {} }))
    const linkedBase = join(dir, 'linked-base')
    await symlink(realDir, linkedBase)
    const store2 = createModelLevelsStore(linkedBase, { fs: makeCollabFs().fs })
    await expect(store2.set({ provider: 'p', model: 'm', level: 'high' })).rejects.toMatchObject({ code: 'IO_ERROR' })
    // 符号链接外的文件未被写入
    const text = await fsp.readFile(join(realDir, 'levels.json'), 'utf8')
    expect(text).toBe(JSON.stringify({ version: 1, levels: {} }))
  })
})

describe('F1 迁移：旧落点搬到唯一事实源（幂等、永不抛错、旧文件保留）', () => {
  // 生产布局：base = <home>/model-levels（唯一事实源 $DSH_HOME/model-levels/levels.json），
  // 旧落点在 <home>/router（dataDir）下，entry 按序传 collaboration/model-levels.json → levels.json → model-levels/levels.json。
  async function makeMigrateHome(prefix: string) {
    const home = await mkdtemp(join(tmpdir(), prefix))
    roots.push(home)
    const fsp = await import('node:fs/promises')
    const base = join(home, 'model-levels')
    const dataDir = join(home, 'router')
    await fsp.mkdir(join(base), { recursive: true })
    await fsp.mkdir(join(dataDir, 'collaboration'), { recursive: true })
    await fsp.mkdir(join(dataDir, 'model-levels'), { recursive: true })
    const NEW_FILE = join(base, 'levels.json')
    const LEGACY_COLLAB = join(dataDir, 'collaboration', 'model-levels.json')
    const LEGACY_V1 = join(dataDir, 'levels.json')
    const LEGACY_V2 = join(dataDir, 'model-levels', 'levels.json')
    const store = (opts: { fs?: ReturnType<typeof makeCollabFs>['fs'] } = {}) =>
      createModelLevelsStore(base, { fs: opts.fs ?? makeCollabFs().fs, legacyPaths: [LEGACY_COLLAB, LEGACY_V1, LEGACY_V2] })
    return { home, base, dataDir, fsp, NEW_FILE, LEGACY_COLLAB, LEGACY_V1, LEGACY_V2, store }
  }
  const VALID = JSON.stringify({ version: 1, levels: { 'acp:acp-zcode': { 'GLM-5.3': 'high' } } })

  it('旧 router 文件（collaboration/model-levels.json）存在 → migrate 搬到唯一事实源、内容一致、旧文件保留', async () => {
    const m = await makeMigrateHome('router-ml-migrate-collab-')
    await m.fsp.mkdir(join(m.dataDir, 'collaboration'), { recursive: true })
    await m.fsp.writeFile(m.LEGACY_COLLAB, VALID)
    const store = m.store()
    await store.migrate()
    // 新文件生成、内容逐字一致（不解析再序列化，保原字节）。
    expect(await m.fsp.readFile(m.NEW_FILE, 'utf8')).toBe(VALID)
    // 旧文件保留、未删。
    expect(await m.fsp.readFile(m.LEGACY_COLLAB, 'utf8')).toBe(VALID)
    // read 现在读到迁移后的条目。
    const result = await store.read()
    expect(result.entries).toEqual([{ provider: 'acp:acp-zcode', model: 'GLM-5.3', level: 'high', source: 'explicit' }])
  })

  it('旧文件（<dataDir>/levels.json）存在 → migrate 搬到新文件', async () => {
    const m = await makeMigrateHome('router-ml-migrate-v1-')
    await m.fsp.writeFile(m.LEGACY_V1, VALID)
    const store = m.store()
    await store.migrate()
    expect(await m.fsp.readFile(m.NEW_FILE, 'utf8')).toBe(VALID)
    expect(await m.fsp.readFile(m.LEGACY_V1, 'utf8')).toBe(VALID)
  })

  it('旧文件（<dataDir>/model-levels/levels.json）存在 → migrate 搬到新文件', async () => {
    const m = await makeMigrateHome('router-ml-migrate-v2-')
    await m.fsp.mkdir(join(m.dataDir, 'model-levels'), { recursive: true })
    await m.fsp.writeFile(m.LEGACY_V2, VALID)
    const store = m.store()
    await store.migrate()
    expect(await m.fsp.readFile(m.NEW_FILE, 'utf8')).toBe(VALID)
    expect(await m.fsp.readFile(m.LEGACY_V2, 'utf8')).toBe(VALID)
  })

  it('多个旧落点都在 → 按序取第一个（router collaboration 落点优先）', async () => {
    const m = await makeMigrateHome('router-ml-migrate-both-')
    await m.fsp.mkdir(join(m.dataDir, 'collaboration'), { recursive: true })
    await m.fsp.mkdir(join(m.dataDir, 'model-levels'), { recursive: true })
    const c = JSON.stringify({ version: 1, levels: { 'p0': { 'm0': 'medium' } } })
    const v1 = JSON.stringify({ version: 1, levels: { 'p1': { 'm1': 'high' } } })
    const v2 = JSON.stringify({ version: 1, levels: { 'p2': { 'm2': 'low' } } })
    await m.fsp.writeFile(m.LEGACY_COLLAB, c)
    await m.fsp.writeFile(m.LEGACY_V1, v1)
    await m.fsp.writeFile(m.LEGACY_V2, v2)
    const store = m.store()
    await store.migrate()
    // 第一个旧落点（collaboration/model-levels.json）赢。
    expect(await m.fsp.readFile(m.NEW_FILE, 'utf8')).toBe(c)
  })

  it('目标已存在（合法）→ migrate 不动（不被旧文件覆盖）', async () => {
    const m = await makeMigrateHome('router-ml-migrate-exists-')
    const existing = JSON.stringify({ version: 1, levels: { 'new': { 'm': 'high' } } })
    await m.fsp.writeFile(m.NEW_FILE, existing)
    await m.fsp.writeFile(m.LEGACY_COLLAB, VALID)
    const store = m.store()
    await store.migrate()
    // 新文件未被旧文件覆盖。
    expect(await m.fsp.readFile(m.NEW_FILE, 'utf8')).toBe(existing)
  })

  it('目标已存在（损坏）→ migrate 不动、不覆盖坏文件', async () => {
    const m = await makeMigrateHome('router-ml-migrate-badtarget-')
    const bad = '{not json'
    await m.fsp.writeFile(m.NEW_FILE, bad)
    await m.fsp.writeFile(m.LEGACY_COLLAB, VALID)
    const store = m.store()
    await expect(store.migrate()).resolves.toBeUndefined()
    expect(await m.fsp.readFile(m.NEW_FILE, 'utf8')).toBe(bad)
  })

  it('目标是符号链接 → migrate 不执行、不替换链接、不抛（即便旧文件存在）', async () => {
    const m = await makeMigrateHome('router-ml-migrate-linktarget-')
    const external = join(m.home, 'external-target.json')
    await m.fsp.writeFile(external, '{"original":"keep"}')
    await m.fsp.rm(m.base, { recursive: true, force: true }) // 先清掉夹具预建的 base，再放符号链接
    await m.fsp.mkdir(m.base, { recursive: true })
    await symlink(external, m.NEW_FILE)
    await m.fsp.writeFile(m.LEGACY_COLLAB, VALID)
    const store = m.store()
    await expect(store.migrate()).resolves.toBeUndefined()
    // 链接未被替换：仍是符号链接，指向外部文件，外部内容原样。
    const lstat = await m.fsp.lstat(m.NEW_FILE)
    expect(lstat.isSymbolicLink()).toBe(true)
    expect(await m.fsp.readFile(external, 'utf8')).toBe('{"original":"keep"}')
    // 旧文件保留。
    expect(await m.fsp.readFile(m.LEGACY_COLLAB, 'utf8')).toBe(VALID)
  })

  it('旧文件坏了（坏 JSON）→ migrate 不抛错、照搬（坏字节原样到新文件，read 仍按 corrupt 处理）', async () => {
    const m = await makeMigrateHome('router-ml-migrate-corrupt-')
    const bad = '{not json'
    await m.fsp.writeFile(m.LEGACY_V1, bad)
    const store = m.store()
    await expect(store.migrate()).resolves.toBeUndefined()
    // 坏字节照搬到新文件（不丢用户可能想手改的内容）。
    expect(await m.fsp.readFile(m.NEW_FILE, 'utf8')).toBe(bad)
    // read 仍按 corrupt 处理、不抛。
    const result = await store.read()
    expect(result.entries).toEqual([])
    expect(result.problem).toBe('corrupt')
  })

  it('没有任何旧文件 → migrate 不抛错、不建新文件', async () => {
    const m = await makeMigrateHome('router-ml-migrate-empty-')
    const store = m.store()
    await expect(store.migrate()).resolves.toBeUndefined()
    await expect(m.fsp.access(m.NEW_FILE)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('migrate 幂等：跑两次结果与跑一次一致（第二次不重复搬、不报错）', async () => {
    const m = await makeMigrateHome('router-ml-migrate-idem-')
    await m.fsp.writeFile(m.LEGACY_COLLAB, VALID)
    const store = m.store()
    await store.migrate()
    const after1 = await m.fsp.readFile(m.NEW_FILE, 'utf8')
    await store.migrate()
    const after2 = await m.fsp.readFile(m.NEW_FILE, 'utf8')
    expect(after2).toBe(after1)
  })

  it('store 落在传入 base 下（不碰真实 ~/.dsh）：DSH_HOME 隔离', async () => {
    const m = await makeMigrateHome('router-ml-isolation-')
    const store = m.store()
    await store.set({ provider: 'p', model: 'm', level: 'high' })
    const stat = await m.fsp.stat(m.NEW_FILE)
    expect(stat.isFile()).toBe(true)
    expect(store.path).toBe(m.NEW_FILE)
  })

  // ---- 迁移安全（复审必修）：并发竞态 + 目标已存在不覆盖 ----

  it('并发竞态：迁移读旧文件阻塞期间用户 set(high) 入队，放行后迁移先写 low、set 再写高，最终 read=high（旧实现会被旧内容覆盖回 low）', async () => {
    const m = await makeMigrateHome('router-ml-race-')
    const LOW = JSON.stringify({ version: 1, levels: { 'p': { 'm': 'low' } } })
    await m.fsp.writeFile(m.LEGACY_COLLAB, LOW)
    const collab = makeCollabFs()
    // 闸住 migrate 读旧文件的 readFile（路径含 levels.json）。
    const gate = collab.armReadGate('levels.json')
    const store = m.store({ fs: collab.fs })
    // 启动迁移（不 await）：它的读旧文件会被闸住，迁移写盘悬而未决。
    const migrateDone = store.migrate()
    await gate // 等闸被触发（迁移正卡在读旧文件）。
    // 期间用户 set(high) 入队——与迁移走同一串行队列，排在迁移之后（等迁移跑完才执行）。
    const setDone = store.set({ provider: 'p', model: 'm', level: 'high' })
    // 放行迁移：它读旧文件（low）后写新文件，然后轮到 set 读 low 写高。
    collab.releaseReadGate()
    await Promise.all([migrateDone, setDone])
    // 不变量：最终生效的是用户新保存（high），不被旧文件内容（low）覆盖。
    const result = await store.read()
    expect(result.entries).toEqual([{ provider: 'p', model: 'm', level: 'high', source: 'explicit' }])
  })
})

describe('跨 provider 对齐：同一个模型在任何一家 provider 下都是同一档', () => {
  it('重模型在它出现的各家 provider 上都解析成 high', () => {
    const providers = ['acp:acp-workbuddy', 'acp:acp-qwen-office', 'acp:acp-trae-cn', 'acp:opencode-global', 'acp:acp-openrouter']
    for (const provider of providers) expect(presetLevel(provider, 'kimi-k3.1-pro'), provider).toBe('high')
    for (const provider of ['acp:grok-global', 'acp:opencode-global', 'acp:acp-openrouter']) {
      const model = provider === 'acp:acp-openrouter' ? 'x-ai/grok-4.7' : 'grok-4.7'
      expect(presetLevel(provider, model), provider).toBe('high')
    }
  })

  it('轻模型在它出现的各家 provider 上都解析成 low', () => {
    const cases: Array<[string, string]> = [
      ['acp:acp-qwen-office', 'qwen4-max'],
      ['acp:acp-opencode-global', 'qwen4-max'],
      ['acp:acp-openrouter', 'qwen/qwen4-max'],
      ['acp:acp-trae-cn', 'mimo-v2.6-pro'],
      ['acp:acp-workbuddy', 'mimo-v2.6-pro'],
      ['acp:acp-opencode-global', 'mimo-v2.6-pro'],
    ]
    for (const [provider, model] of cases) expect(presetLevel(provider, model), `${provider}/${model}`).toBe('low')
  })

  it('预填表没列到的 provider 也按模型本身回落（跨家同档，不因缺对而掉回默认）', () => {
    expect(presetLevel('acp:acp-some-other-row', 'kimi-k3.1-pro')).toBe('high')
    expect(presetLevel('acp:acp-some-other-row', 'qwen4-max')).toBe('low')
    // 大小写与首尾空格不敏感
    expect(presetLevel('acp:acp-some-other-row', '  Kimi-K3.1-Pro ')).toBe('high')
  })

  it('预填表里没有「同一模型配两个档位」的数据错误', () => {
    expect(presetConflicts()).toEqual([])
  })
})

describe('模型级写入清精确行（写 `*` 即刻生效，不被旧精确行盖住）', () => {
  it('先有精确行，再写 `*` 行 → 精确行被清掉，读到新值', async () => {
    const { store } = await makeStore()
    await store.set({ provider: 'acp:acp-zcode', model: 'GLM-5.3', level: 'low' })
    await store.set({ provider: 'acp:acp-qwen-office', model: 'GLM-5.3', level: 'low' })
    await store.set({ provider: '*', model: 'GLM-5.3', level: 'high' })
    const entries = (await store.read()).entries
    // 精确行全部清掉，只剩模型级一行
    expect(entries).toEqual([{ provider: '*', model: 'GLM-5.3', level: 'high', source: 'explicit' }])
    // 读侧 exact > *：精确行已清，任何 provider 上都读到新值
    const explicit = new Map(entries.map((e) => [`${e.provider}\0${e.model.trim().toLowerCase()}`, e.level]))
    expect(explicitLevelFor('acp:acp-zcode', 'GLM-5.3', explicit)).toBe('high')
    expect(explicitLevelFor('acp:acp-qwen-office', 'glm-5.3', explicit)).toBe('high')
  })

  it('`*` 行按 modelKey 归一清理：大小写不同的精确行也清掉', async () => {
    const { store } = await makeStore()
    await store.set({ provider: 'p1', model: 'Kimi-K3.1-Pro', level: 'low' })
    await store.set({ provider: '*', model: 'kimi-k3.1-pro', level: 'high' })
    const entries = (await store.read()).entries
    expect(entries).toEqual([{ provider: '*', model: 'kimi-k3.1-pro', level: 'high', source: 'explicit' }])
  })

  it('精确行写入不清 `*` 行（按家覆盖场景仍保留模型级记录）', async () => {
    const { store } = await makeStore()
    await store.set({ provider: '*', model: 'm', level: 'high' })
    await store.set({ provider: 'p', model: 'm', level: 'low' })
    const entries = (await store.read()).entries
    expect(entries.some((e) => e.provider === '*' && e.model === 'm')).toBe(true)
    expect(entries.some((e) => e.provider === 'p' && e.model === 'm')).toBe(true)
  })

  it('B2: `*` + level:null 也清精确行（清除档位对精确行生效，与 dsh-model-levels 侧同口径）', async () => {
    const { store } = await makeStore()
    await store.set({ provider: 'acp:acp-zcode', model: 'GLM-5.3', level: 'low' })
    await store.set({ provider: 'acp:acp-qwen-office', model: 'GLM-5.3', level: 'low' })
    await store.set({ provider: '*', model: 'GLM-5.3', level: null })
    // 精确行与 `*` 行全清，文件回到空表
    expect((await store.read()).entries).toEqual([])
    // 清除后任何一家都读不到显式标签（回落预填/默认）
    expect(explicitLevelFor('acp:acp-zcode', 'GLM-5.3', new Map())).toBeUndefined()
  })

  it('B1: base 目录不存在（全新 DSH_HOME）也能 set 成功（建目录先于抢锁）', async () => {
    const home = await mkdtemp(join(tmpdir(), 'router-model-levels-fresh-'))
    roots.push(home)
    const base = join(home, 'model-levels') // 不建目录
    const store = createModelLevelsStore(base, { fs: makeCollabFs().fs })
    await expect(store.set({ provider: 'p', model: 'm', level: 'high' })).resolves.toBeDefined()
    expect((await store.read()).entries).toEqual([{ provider: 'p', model: 'm', level: 'high', source: 'explicit' }])
    const { readdir } = await import('node:fs/promises')
    expect((await readdir(base)).filter((n) => n.endsWith('.lock'))).toEqual([])
  })

  it('S1: 写 `*` 时把同一模型大小写不同的旧 `*` 键归并成一条', async () => {
    const { store } = await makeStore()
    await store.set({ provider: '*', model: 'Kimi-K3.1-Pro', level: 'low' })
    await store.set({ provider: '*', model: 'kimi-k3.1-pro', level: 'high' })
    const entries = (await store.read()).entries
    expect(entries).toEqual([{ provider: '*', model: 'kimi-k3.1-pro', level: 'high', source: 'explicit' }])
  })
})

describe('跨实例写互斥（文件锁）：两个 store 实例交替写不丢条目', () => {
  it('两个实例各交替 set 不同条目 20 次 → 最终文件含全部 40 条', async () => {
    const { dir } = await makeStore()
    const a = createModelLevelsStore(dir, { fs: makeCollabFs().fs })
    const b = createModelLevelsStore(dir, { fs: makeCollabFs().fs })
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        Promise.all([
          a.set({ provider: 'a-prov', model: `a${String(i).padStart(2, '0')}`, level: i % 2 === 0 ? 'high' : 'low' }),
          b.set({ provider: 'b-prov', model: `b${String(i).padStart(2, '0')}`, level: i % 2 === 0 ? 'low' : 'high' }),
        ]),
      ),
    )
    const entries = (await a.read()).entries
    expect(entries).toHaveLength(40)
    const models = new Set(entries.map((e) => `${e.provider}/${e.model}`))
    for (let i = 0; i < 20; i++) {
      expect(models.has(`a-prov/a${String(i).padStart(2, '0')}`)).toBe(true)
      expect(models.has(`b-prov/b${String(i).padStart(2, '0')}`)).toBe(true)
    }
    // 写完锁文件已清理，不残留
    const { readdir } = await import('node:fs/promises')
    const names = await readdir(dir)
    expect(names.filter((n) => n.endsWith('.lock'))).toEqual([])
  })

  it('stale 锁（mtime 超过 5s）→ 被清理接管，写成功', async () => {
    const { dir, store } = await makeStore()
    const { utimes } = await import('node:fs/promises')
    const lockPath = join(dir, 'levels.json.lock')
    await (await import('node:fs/promises')).writeFile(lockPath, '')
    const old = new Date(Date.now() - 6000)
    await utimes(lockPath, old, old)
    await expect(store.set({ provider: 'p', model: 'm', level: 'high' })).resolves.toBeDefined()
    expect((await store.read()).entries).toEqual([{ provider: 'p', model: 'm', level: 'high', source: 'explicit' }])
    const { readdir } = await import('node:fs/promises')
    expect((await readdir(dir)).filter((n) => n.endsWith('.lock'))).toEqual([])
  })
})
