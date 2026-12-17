/**
 * 角色 md 文件结构（角色围栏 / 职责正文）与派发候选：字节、往返、坏围栏、
 * 旧候选围栏剔除，以及预置升级只看职责正文。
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

describe('旧候选围栏剔除（候选模型已退役，派发按能力级别选模型）', () => {
  it('无候选围栏：职责正文等于正文段；save 不写候选标记', async () => {
    const { store, rolesDir } = await makeStore()
    const duty = '第一行\n第二行'
    const saved = await store.save({ name: '执行者', description: duty })
    const text = await readFile(join(rolesDir, `${saved.id}.md`), 'utf8')
    expect(text).toContain(ROLE_FENCE_START)
    expect(text.endsWith(duty)).toBe(true)
    expect(saved.description).toBe(duty)
    const read = await store.read('执行者')
    expect(read.description).toBe(duty)
    expect(text).not.toContain('dsh-router:models')
  })

  it('读到旧候选围栏：整段剔除，职责正文不含标记与候选行；保存后围栏消失', async () => {
    const { store, rolesDir } = await makeStore()
    const saved = await store.save({ name: '执行者', description: '职责正文' })
    const path = join(rolesDir, `${saved.id}.md`)
    const fence = `<!-- dsh-router:role -->\n${JSON.stringify({ id: saved.id, name: '执行者' })}\n<!-- /dsh-router:role -->\n`
    const legacy = `${fence}职责正文\n${START}\n{"provider":"deepseek","model":"deepseek-chat"}\n${END}\n`
    await writeFile(path, legacy, 'utf8')
    const parsed = parseRoleDocument(saved.id, legacy)
    expect(parsed.id).toBe(saved.id)
    expect(parsed.name).toBe('执行者')
    expect(parsed.description).toBe('职责正文\n')
    expect(parsed.description).not.toContain('dsh-router:models')
    expect(parsed.description).not.toContain('deepseek')
    // 再次保存（如升级职责）会写出无候选围栏的新格式。
    const again = await store.save({ id: saved.id, name: '执行者', description: parsed.description })
    expect(await readFile(path, 'utf8')).not.toContain(START)
    expect(again.description).toBe(parsed.description)
  })

  it('坏围栏（缺结束标记/坏 JSON 行）也整段剔除，不抛、不进职责', async () => {
    const { store, rolesDir } = await makeStore()
    const saved = await store.save({ name: '执行者', description: '原职责' })
    const path = join(rolesDir, `${saved.id}.md`)
    const fence = `<!-- dsh-router:role -->\n${JSON.stringify({ id: saved.id, name: '执行者' })}\n<!-- /dsh-router:role -->\n`
    const broken = [
      `${fence}职责\n${START}\n{`, // 缺结束标记：围栏延伸到文末
      `${fence}职责\n${START}\n{"provider":"p"}\n${END}\n`, // 围栏内坏行
      `${fence}职责\n${START}\n[]\n${END}\n尾部多余\n`, // 结束标记后多余内容
    ]
    for (const text of broken) {
      await writeFile(path, text, 'utf8')
      const read = await store.read('执行者')
      expect(read.description).toBe('职责\n')
      expect(read.description).not.toContain('dsh-router:models')
    }
    await writeFile(path, fence + '原职责', 'utf8')
  })

  it('一个坏文件不再拖垮 list：其余角色照常', async () => {
    const { store, rolesDir } = await makeStore()
    await store.save({ name: '完好', description: '职责' })
    await writeFile(join(rolesDir, '损坏.md'), '职责\n{坏json', 'utf8')
    const list = await store.list()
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
  it('正文等于历史文本就升级（只看正文，忽略围栏）', async () => {
    const historical = HISTORICAL_PRESET_DESCRIPTIONS['执行者']![0]!
    const saved: Array<{ id?: string; name: string; description: string }> = []
    const roles: RoleTemplate[] = [
      { id: 'zhixing-1a2b3c', name: '执行者', description: historical },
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
    // 升级带同一个 ID（路径不变）。
    const executorSaves = saved.filter((input) => input.name === '执行者')
    expect(executorSaves).toHaveLength(1)
    expect(executorSaves[0]!.id).toBe('zhixing-1a2b3c')
    expect(executorSaves[0]!.description).not.toBe(historical)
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
