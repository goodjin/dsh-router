/**
 * 角色 md 文件的三段结构（角色围栏 / 职责正文 / 候选围栏）：字节、往返、坏围栏、
 * 保存保留/清空、ID 派生，以及预置升级只看职责正文。
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { buildCollaborationContext } from '../../src/collaboration/context.ts'
import { composeDispatchInstruction } from '../../src/collaboration/dispatch.ts'
import { HISTORICAL_PRESET_DESCRIPTIONS, PRESET_ROLE_TEMPLATES, RETIRED_PRESET_ROLES } from '../../src/collaboration/preset-roles.ts'
import { deriveRoleId, parseRoleDocument, ROLE_FENCE_START, serializeRoleFile, shuffleCandidates } from '../../src/collaboration/role-models.ts'
import { createRoleStore, seedPresetRoles } from '../../src/collaboration/roles.ts'
import type { RoleStore, RoleTemplate } from '../../src/collaboration/types.ts'
import { makeCollabFs } from './collab-test-fs.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeStore(): Promise<{ store: RoleStore; rolesDir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'router-role-models-'))
  roots.push(dir)
  const store = createRoleStore(dir, { fs: makeCollabFs().fs })
  return { store, rolesDir: join(dir, 'collaboration', 'roles') }
}

const START = '<!-- dsh-router:models -->'
const END = '<!-- /dsh-router:models -->'

describe('role models fence', () => {
  it('无候选围栏：职责正文等于正文段，models 缺省；save 不写候选标记', async () => {
    const { store, rolesDir } = await makeStore()
    const duty = '第一行\n第二行'
    const saved = await store.save({ name: '执行者', description: duty })
    const text = await readFile(join(rolesDir, `${saved.id}.md`), 'utf8')
    expect(text).toContain(ROLE_FENCE_START)
    expect(text.endsWith(duty)).toBe(true)
    expect(saved.description).toBe(duty)
    expect(saved.models).toBeUndefined()
    const read = await store.read('执行者')
    expect(read.description).toBe(duty)
    expect(read.models).toBeUndefined()
    expect(text).not.toContain('dsh-router:models')
  })

  it('有围栏：职责切片不含标记和 JSON，往返稳定，存 trim 后的值', async () => {
    const { store, rolesDir } = await makeStore()
    const saved = await store.save({
      name: '执行者',
      description: '职责正文',
      models: [{ provider: ' deepseek ', model: ' deepseek-chat ' }],
    })
    const text = await readFile(join(rolesDir, `${saved.id}.md`), 'utf8')
    const parsed = parseRoleDocument(saved.id, text)
    expect(parsed.id).toBe(saved.id)
    expect(parsed.name).toBe('执行者')
    expect(parsed.description).toBe('职责正文\n')
    expect(parsed.description).not.toContain('dsh-router:models')
    expect(parsed.description).not.toContain('deepseek')
    expect(parsed.models).toEqual([{ provider: 'deepseek', model: 'deepseek-chat' }])
    expect(serializeRoleFile({ id: saved.id, name: '执行者', description: parsed.description, models: parsed.models })).toBe(text)
    const again = await store.save({ id: saved.id, name: '执行者', description: parsed.description, models: parsed.models })
    expect(await readFile(join(rolesDir, `${saved.id}.md`), 'utf8')).toBe(text)
    expect(again.models).toEqual(parsed.models)
  })

  it('坏围栏在 read 逐行容错（带 modelsIssue），save 仍严格拒绝', async () => {
    const { store, rolesDir } = await makeStore()
    const saved = await store.save({ name: '执行者', description: '原职责', models: [{ provider: 'p', model: 'm' }] })
    const path = join(rolesDir, `${saved.id}.md`)
    const before = await readFile(path, 'utf8')
    // 逐行容错：缺结束标记（围栏延伸到文末）、围栏内坏行（非法 JSON / 坏条目 / 空围栏）
    // 均按「无候选 + modelsIssue 说明」返回，不抛；结束标记之后的多余内容照旧丢弃、围栏正常解析。
    // （read 靠角色围栏的 name 匹配，故坏文本都保留角色围栏。）
    const fence = `<!-- dsh-router:role -->\n${JSON.stringify({ id: saved.id, name: '执行者' })}\n<!-- /dsh-router:role -->\n`
    const broken = [
      `${before}尾部`, // 有效文档后拖尾：照旧解析
      `${fence}职责\n<!-- dsh-router:models -->\n{`, // 缺结束标记：围栏延伸到文末，空围栏带 issue
      `${fence}职责\n<!-- dsh-router:models -->\n{"provider":"p"}\n<!-- /dsh-router:models -->\n`, // 缺 model
      `${fence}职责\n<!-- dsh-router:models -->\n{"provider":" ","model":"m"}\n<!-- /dsh-router:models -->\n`, // 空 provider
      `${fence}职责\n<!-- dsh-router:models -->\n{"provider":"p","model":"m","extra":1}\n<!-- /dsh-router:models -->\n`, // extra 字段
      `${fence}职责\n<!-- dsh-router:models -->\n[]\n<!-- /dsh-router:models -->\n`, // 空围栏
      `${fence}职责\n<!-- dsh-router:models -->\n{"provider":"p","model":"m"}\n<!-- /dsh-router:models -->\n多余\n`, // 结束标记后多余内容：丢弃，围栏正常
    ]
    await writeFile(path, broken[0]!, 'utf8')
    expect((await store.read('执行者')).modelsIssue).toBeUndefined()
    const withIssue = broken.slice(1, 6) // 缺结束标记 / 缺 model / 空 provider / extra 字段 / 空围栏
    for (const text of withIssue) {
      await writeFile(path, text, 'utf8')
      const parsed = await store.read('执行者')
      expect(parsed.modelsIssue).toBeTruthy() // 逐行容错的说明
    }
    // 结束标记之后的多余内容照旧丢弃、围栏正常解析（无 issue）。
    await writeFile(path, broken[6]!, 'utf8')
    expect((await store.read('执行者')).modelsIssue).toBeUndefined()
    await writeFile(path, before, 'utf8')
    for (const models of [null, 'x', [{ provider: 'p' }], [{ provider: ' ', model: 'm' }], [{ provider: 'p', model: 'm', extra: 1 }]]) {
      await expect(store.save({ id: saved.id, name: '执行者', description: '改了', models })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      expect(await readFile(path, 'utf8')).toBe(before)
    }
  })

  it('形状合法但不在清单里的 id 可以保存；存储不去重', async () => {
    const { store } = await makeStore()
    const models = [
      { provider: 'not-registered', model: 'no-such' },
      { provider: 'not-registered', model: 'no-such' },
    ]
    const saved = await store.save({ name: '执行者', description: '职责', models })
    expect(saved.models).toEqual(models)
    expect((await store.read('执行者')).models).toEqual(models)
  })

  it('models 缺省保留旧候选；models: [] 清空且文件不再含标记', async () => {
    const { store, rolesDir } = await makeStore()
    const saved = await store.save({ name: '执行者', description: '旧', models: [{ provider: 'p', model: 'm' }] })
    const kept = await store.save({ id: saved.id, name: '执行者', description: '新职责' })
    expect(kept.models).toEqual([{ provider: 'p', model: 'm' }])
    expect(kept.description).not.toContain('dsh-router:models')
    const cleared = await store.save({ id: saved.id, name: '执行者', description: '只剩职责', models: [] })
    expect(cleared.models).toBeUndefined()
    const text = await readFile(join(rolesDir, `${saved.id}.md`), 'utf8')
    expect(text.endsWith('只剩职责')).toBe(true)
    expect(text).not.toContain(START)
    expect(text).not.toContain(END)
  })

  it('一个坏围栏不再拖垮 list：坏文件带 modelsIssue 返回，其余照常', async () => {
    const { store, rolesDir } = await makeStore()
    await store.save({ name: '完好', description: '职责' })
    await writeFile(join(rolesDir, '损坏.md'), `职责\n${START}\n{\n`, 'utf8')
    const list = await store.list()
    const broken = list.find((r) => r.name === '损坏')
    expect(broken).toBeDefined()
    expect(broken!.modelsIssue).toBeTruthy()
    expect(list.find((r) => r.name === '完好')).toBeDefined()
  })

  it('解析后的 description 进的是上下文与职责段，指令里只有任务；都不含标记与 provider', () => {
    const text = `职责首行\n\n详细正文\n${START}\n{"provider":"deepseek","model":"deepseek-chat"}\n${END}\n`
    const parsed = parseRoleDocument('执行者-abc123', text)
    const instruction = composeDispatchInstruction({
      task: '改造登录',
      taskId: 'task-1',
      rootSessionId: 'root-1',
    })
    const context = buildCollaborationContext({
      sessionId: 'session-1',
      dataDir: '/tmp/router-role-models',
      roles: [{ name: '执行者', description: parsed.description }],
      duty: { roleName: '执行者', description: parsed.description },
    })
    expect(instruction).not.toContain('职责首行')
    expect(instruction).not.toContain('dsh-router:models')
    expect(instruction).not.toContain('deepseek')
    expect(context).toContain('职责首行')
    expect(context).not.toContain('dsh-router:models')
    expect(context).not.toContain('deepseek')
    // 职责段标明是「你的角色与职责」，并带上角色名。
    expect(context).toContain('你的角色与职责')
    expect(context).toContain('执行者')
  })
})

describe('seedPresetRoles 与围栏', () => {
  it('正文等于历史文本就升级（只看正文，忽略围栏）；带候选也照升，候选保留', async () => {
    const historical = HISTORICAL_PRESET_DESCRIPTIONS['执行者']![0]!
    const saved: Array<{ id?: string; name: string; description: string; models?: unknown }> = []
    const roles: RoleTemplate[] = [
      { id: 'zhixing-1a2b3c', name: '执行者', description: historical, models: [{ provider: 'p', model: 'm' }] },
    ]
    const store: Pick<RoleStore, 'list' | 'save' | 'remove'> = {
      list: async () => roles,
      save: async (input) => {
        saved.push(input)
        return { id: input.id ?? 'new-id', name: input.name, description: input.description }
      },
      remove: async () => true,
    }
    await seedPresetRoles(store)
    // 升级带同一个 ID（路径不变），且不带 models（候选保留）。
    const executorSaves = saved.filter((input) => input.name === '执行者')
    expect(executorSaves).toHaveLength(1)
    expect(executorSaves[0]!.id).toBe('zhixing-1a2b3c')
    expect(executorSaves[0]!.description).not.toBe(historical)
    expect('models' in executorSaves[0]!).toBe(false)
  })

  it('正文等于历史文本仍升级，写出的文件没有候选围栏', async () => {
    const { store, rolesDir } = await makeStore()
    const historical = HISTORICAL_PRESET_DESCRIPTIONS['执行者']![0]!
    const saved = await store.save({ name: '执行者', description: historical })
    await seedPresetRoles(store)
    const latest = PRESET_ROLE_TEMPLATES.find((role) => role.name === '执行者')!.description
    const text = await readFile(join(rolesDir, `${saved.id}.md`), 'utf8')
    expect(text.endsWith(latest)).toBe(true)
    expect(text).not.toContain('dsh-router:models')
    expect((await store.read('执行者')).models).toBeUndefined()
  })

  it('用户改过的职责仍不覆盖', async () => {
    const custom = '我们组自己的执行者，不是预置。'
    const saved: string[] = []
    const store: Pick<RoleStore, 'list' | 'save' | 'remove'> = {
      list: async () => [{ id: 'zhixing-1a2b3c', name: '执行者', description: custom }],
      save: async (input) => {
        saved.push(input.name)
        return { id: input.id ?? 'new-id', name: input.name, description: input.description }
      },
      remove: async () => false,
    }
    await seedPresetRoles(store)
    expect(saved).not.toContain('执行者')
  })
})

describe('shuffleCandidates — 去重 + 均匀洗牌（Fisher–Yates）', () => {
  it('无候选 / undefined → 空数组', () => {
    expect(shuffleCandidates(undefined)).toEqual([])
    expect(shuffleCandidates([])).toEqual([])
  })

  it('去重语义（先出现者保留），去重后再洗牌', () => {
    const models = [
      { provider: 'p', model: 'm1' },
      { provider: 'p', model: 'm2' },
      { provider: 'p', model: 'm1' },
      { provider: 'p', model: 'm3' },
    ]
    const shuffled = shuffleCandidates(models, () => 0.5)
    expect(shuffled).toHaveLength(3)
    expect([...shuffled].map((item) => item.model).sort()).toEqual(['m1', 'm2', 'm3'])
  })

  it('固定随机源 → 固定洗牌结果：Fisher–Yates 逐位交换（j = floor(r*(i+1))）', () => {
    const models = [
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
      { provider: 'p3', model: 'm3' },
      { provider: 'p4', model: 'm4' },
      { provider: 'p5', model: 'm5' },
    ]
    // 全程 0.999：j = floor(0.999*(i+1)) = i（与自身交换）→ 顺序不变。
    expect(shuffleCandidates(models, () => 0.999).map((item) => item.model)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
    // 全程 0：j = 0，每轮与首位交换。
    // i=4: 交换 idx4,idx0 → [m5,m2,m3,m4,m1]
    // i=3: 交换 idx3,idx0 → [m4,m2,m3,m5,m1]
    // i=2: 交换 idx2,idx0 → [m3,m2,m4,m5,m1]
    // i=1: 交换 idx1,idx0 → [m2,m3,m4,m5,m1]
    expect(shuffleCandidates(models, () => 0).map((item) => item.model)).toEqual(['m2', 'm3', 'm4', 'm5', 'm1'])
    // 0.5：j = floor(0.5*(i+1))。
    // i=4: j=2 → [m1,m2,m5,m4,m3]（交换 idx4,idx2）
    // i=3: j=2 → [m1,m2,m5,m4,m3]（交换 idx3,idx2）→ 等等，重算：
    //   初始 [m1,m2,m3,m4,m5]
    //   i=4: j=floor(0.5*5)=2，交换 4,2 → [m1,m2,m5,m4,m3]
    //   i=3: j=floor(0.5*4)=2，交换 3,2 → [m1,m2,m4,m5,m3]
    //   i=2: j=floor(0.5*3)=1，交换 2,1 → [m1,m4,m2,m5,m3]
    //   i=1: j=floor(0.5*2)=1，交换 1,1 → 不变
    expect(shuffleCandidates(models, () => 0.5).map((item) => item.model)).toEqual(['m1', 'm4', 'm2', 'm5', 'm3'])
    // 原数组不被修改（洗的是副本）。
    expect(models.map((item) => item.model)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
  })

  it('随机源坏值（NaN、越界）跳过该次交换，不抛、不失败', () => {
    const models = [
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
      { provider: 'p3', model: 'm3' },
    ]
    expect(shuffleCandidates(models, () => Number.NaN)).toHaveLength(3)
    expect(shuffleCandidates(models, () => -1)).toHaveLength(3)
    expect(shuffleCandidates(models, () => 2)).toHaveLength(3)
    // 随机源抛错：当前实现不吞异常（与旧实现不同），改为断言会抛。
    expect(() => shuffleCandidates(models, () => { throw new Error('random down') })).toThrow('random down')
  })

  it('同一集合多次洗牌：成员不变、顺序随随机源变化', () => {
    const models = [
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
      { provider: 'p3', model: 'm3' },
      { provider: 'p4', model: 'm4' },
    ]
    const seen = new Set<string>()
    for (const value of [0.1, 0.4, 0.8, 0.25, 0.75]) {
      const shuffled = shuffleCandidates(models, () => value)
      expect([...shuffled].map((item) => item.model).sort()).toEqual(['m1', 'm2', 'm3', 'm4'])
      seen.add(shuffled.map((item) => item.model).join(','))
    }
    expect(seen.size).toBeGreaterThan(1)
  })
})


describe('角色围栏与 ID 派生', () => {
  it('ID 按名称确定性派生：同名同 ID，不同名不同 ID，ID 是安全的文件名主干', () => {
    expect(deriveRoleId('执行者')).toBe(deriveRoleId('执行者'))
    expect(deriveRoleId('执行者')).not.toBe(deriveRoleId('评审员'))
    expect(deriveRoleId('  执行者  ')).toBe(deriveRoleId('执行者'))
    for (const name of ['执行者', 'a/b', 'a\\b', '.hidden', '..', '  ', 'X'.repeat(200)]) {
      const id = deriveRoleId(name)
      expect(id).not.toMatch(/[/\\]/)
      expect(id.startsWith('.')).toBe(false)
      expect(id.length).toBeLessThanOrEqual(64)
    }
  })

  it('新格式文件解析出 id 与 name；旧格式文件（无角色围栏）按旧口径兼容', () => {
    const id = deriveRoleId('执行者')
    const text = serializeRoleFile({ id, name: '执行者', description: '职责正文' })
    const parsed = parseRoleDocument(id, text)
    expect(parsed.id).toBe(id)
    expect(parsed.name).toBe('执行者')
    expect(parsed.description).toBe('职责正文')
    expect(parsed.models).toBeUndefined()
    // 旧格式：没有角色围栏 → id/name 缺省，职责就是全部字节。
    const legacy = parseRoleDocument('旧角色', '旧职责\n')
    expect(legacy.id).toBeUndefined()
    expect(legacy.name).toBeUndefined()
    expect(legacy.description).toBe('旧职责\n')
  })

  it('角色围栏坏了 → INVALID_INPUT（不当成没围栏）', () => {
    const broken = [
      '<!-- dsh-router:role -->\n{',
      '<!-- dsh-router:role -->\n{"id":"x"}\n<!-- /dsh-router:role -->\n',
      '<!-- dsh-router:role -->\n{"id":"","name":"x"}\n<!-- /dsh-router:role -->\n',
      '<!-- dsh-router:role -->\n{"id":"x","name":""}\n<!-- /dsh-router:role -->\n',
      '<!-- dsh-router:role -->\n{"id":"x","name":"y"}\n',
    ]
    for (const text of broken) {
      expect(() => parseRoleDocument('x', text)).toThrow()
    }
  })
})
