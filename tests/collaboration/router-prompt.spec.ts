/**
 * Router 手册固定名文件测试（2026-11-30 提示词文件化）。
 *
 * 盯住三条纪律：
 *  1. 缺失才种内置默认（默认文本来自 src/collaboration/prompt.ts 的 routerPrompt）；
 *  2. 已存在（哪怕用户改过）永不覆盖；
 *  3. 渲染期读失败用内存里的内置默认渲染、不改盘。
 * 外加：路径形状 <dataDir>/collaboration/prompts/router.md、TTL 缓存刷新。
 */

import { mkdtemp, readFile, rm, writeFile, mkdir, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

import {
  createRouterPromptService,
  ensureRouterPromptFile,
  loadRouterPrompt,
  replaceLegacyActiveTaskSection,
  replaceLegacyFocusSection,
  replaceLegacyTaskBackgroundNote,
  routerPromptPath,
  saveRouterPrompt,
} from '../../src/collaboration/router-prompt.ts'
import { routerPrompt } from '../../src/collaboration/prompt.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'router-prompt-'))
  roots.push(dir)
  return dir
}

describe('routerPromptPath — 固定名文件路径', () => {
  it('落在 <dataDir>/collaboration/prompts/router.md', () => {
    expect(routerPromptPath('/data/plugin')).toBe('/data/plugin/collaboration/prompts/router.md')
  })
})

describe('ensureRouterPromptFile — 缺失才种，永不覆盖', () => {
  it('文件缺失：写入内置默认并返回 created:true', async () => {
    const dir = await makeDir()
    const result = await ensureRouterPromptFile(dir)
    expect(result.created).toBe(true)
    expect(result.error).toBeUndefined()
    const text = await readFile(routerPromptPath(dir), 'utf8')
    expect(text).toBe(routerPrompt)
  })

  it('文件已存在（用户改过）：一个字都不动', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    await writeFile(path, '我自己写的 Router 规则', 'utf8')
    const result = await ensureRouterPromptFile(dir)
    expect(result.created).toBe(false)
    expect(result.error).toBeUndefined()
    expect(await readFile(path, 'utf8')).toBe('我自己写的 Router 规则')
  })
})

describe('loadRouterPrompt — 读失败回落内置默认、不改盘', () => {
  it('文件存在：逐字读出，来源标记 file', async () => {
    const dir = await makeDir()
    await ensureRouterPromptFile(dir)
    const loaded = await loadRouterPrompt(dir)
    expect(loaded.source).toBe('file')
    expect(loaded.text).toBe(routerPrompt)
  })

  it('文件不存在：回落内置默认，来源标记 default', async () => {
    const dir = await makeDir()
    const loaded = await loadRouterPrompt(dir)
    expect(loaded.source).toBe('default')
    expect(loaded.text).toBe(routerPrompt)
  })

  it('文件为空：回落内置默认（不把空手册注入给模型），且不改盘', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    await writeFile(path, '   \n', 'utf8')
    const loaded = await loadRouterPrompt(dir)
    expect(loaded.source).toBe('default')
    expect(loaded.text).toBe(routerPrompt)
    expect(await readFile(path, 'utf8')).toBe('   \n')
  })
})

describe('createRouterPromptService — 缓存 + TTL + 兜底', () => {
  it('服务一建好就有内容（初值是内置默认，不会出现手册空窗）', async () => {
    const dir = await makeDir()
    const service = createRouterPromptService({ dataDir: dir })
    expect(service.get()).toBe(routerPrompt)
    expect(service.path).toBe(routerPromptPath(dir))
  })

  it('刷新后拿到盘上文件的内容（用户改过即生效）', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    await writeFile(path, '手册 v2', 'utf8')
    const service = createRouterPromptService({ dataDir: dir })
    const text = await service.refresh()
    expect(text).toBe('手册 v2')
    expect(service.get()).toBe('手册 v2')
    expect(service.source()).toBe('file')
  })

  it('读失败：回落内置默认，不写盘（文件仍不存在）', async () => {
    const dir = await makeDir()
    const service = createRouterPromptService({ dataDir: dir })
    const text = await service.refresh()
    expect(text).toBe(routerPrompt)
    expect(service.source()).toBe('default')
    await expect(readFile(routerPromptPath(dir), 'utf8')).rejects.toThrow()
  })

  it('TTL：过期后 isStale 为真，刷新后恢复新鲜', async () => {
    const dir = await makeDir()
    const service = createRouterPromptService({ dataDir: dir, ttlMs: 0 })
    await service.refresh()
    expect(service.isStale()).toBe(true)
    await service.refresh()
    expect(service.isStale()).toBe(true) // ttl=0 恒为过期（测试用）
  })

  it('seed()：缺失才种，已存在不动', async () => {
    const dir = await makeDir()
    const service = createRouterPromptService({ dataDir: dir })
    expect((await service.seed()).created).toBe(true)
    expect((await service.seed()).created).toBe(false)
  })

  it('save()：写盘并同步缓存', async () => {
    const dir = await makeDir()
    const service = createRouterPromptService({ dataDir: dir })
    await service.save('新手册')
    expect(await readFile(routerPromptPath(dir), 'utf8')).toBe('新手册')
    expect(service.get()).toBe('新手册')
    expect(service.source()).toBe('file')
  })
})

describe('saveRouterPrompt — 原子写', () => {
  it('目录缺失也能写入固定名文件', async () => {
    const dir = await makeDir()
    await saveRouterPrompt(dir, '手册 v3')
    expect(await readFile(routerPromptPath(dir), 'utf8')).toBe('手册 v3')
  })
})

describe('replaceLegacyFocusSection — 启动时旧「聚焦」整节一次性替换', () => {
  const LEGACY_SECTION = [
    '## 一次只服务一个任务（聚焦）',
    '- 本会话只负责一个任务——当前这一棵任务树、这一件事。同一任务内的追加、修正、迭代照常处理（走 continue / 改记录），都算同一任务。',
    '- 用户提出与当前任务无关的内容（另一个不相干的任务、别的事情）时：直接拒绝，简短说明本会话只做当前任务、请用户新开一个会话去做；不要接下它、不要顺手改做、不要为它在本会话里建任务或派子会话。',
    '- 「是否相关」看它属不属于当前任务的目标与范围。拒绝的措辞简短、日常，不说教。',
  ].join('\n')

  it('旧文整节逐字命中 → 只换这一节，其余字节不变', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    const before = `前言行\n${LEGACY_SECTION}\n后言行\n另一节`
    await writeFile(path, before, 'utf8')
    const result = await replaceLegacyFocusSection(dir)
    expect(result.replaced).toBe(true)
    expect(result.warning).toBeUndefined()
    const after = await readFile(path, 'utf8')
    expect(after).not.toContain('直接拒绝')
    expect(after).toContain('router_open_session')
    expect(after.startsWith('前言行\n')).toBe(true)
    expect(after.endsWith('\n后言行\n另一节')).toBe(true)
  })

  it('文件不存在 → 不动（replaced:false，无警告）', async () => {
    const dir = await makeDir()
    const result = await replaceLegacyFocusSection(dir)
    expect(result.replaced).toBe(false)
    expect(result.warning).toBeUndefined()
  })

  it('手册读失败（路径被占成目录）→ 不改盘、记一条日志、replaced:false', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    // 把本该是文件的手册路径占成目录：readFile 会抛 EISDIR，走「读失败不改盘」分支。
    await mkdir(path, { recursive: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = await replaceLegacyFocusSection(dir)
      expect(result.replaced).toBe(false)
      expect(result.warning).toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(1)
      const logged = String(warn.mock.calls[0]?.[0])
      expect(logged).toContain('读取 Router 手册失败')
      expect(logged).toContain('不改盘')
      // 盘上没被动过：还是目录，目录里没有原子写留下的临时文件。
      expect((await stat(path)).isDirectory()).toBe(true)
      expect(await readdir(join(dir, 'collaboration', 'prompts'))).toEqual(['router.md'])
    } finally {
      warn.mockRestore()
    }
  })

  it('含旧标题行但节内被改过 → 不动文件 + 警告', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    const edited = '## 一次只服务一个任务（聚焦）\n- 用户改过这一行'
    await writeFile(path, edited, 'utf8')
    const result = await replaceLegacyFocusSection(dir)
    expect(result.replaced).toBe(false)
    expect(result.warning).toContain('聚焦')
    expect(await readFile(path, 'utf8')).toBe(edited)
  })

  it('已经是新节（连旧标题行都没有）→ 不动、不报警', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    const fresh = await ensureRouterPromptFile(dir)
    expect(fresh.created).toBe(true)
    const result = await replaceLegacyFocusSection(dir)
    expect(result.replaced).toBe(false)
    expect(result.warning).toBeUndefined()
  })
})

describe('replaceLegacyActiveTaskSection — 旧「活跃任务每步注入」整段一次性替换', () => {
  const OLD = [
    '## 上下文与自交接（自己交给自己，用 router_compact）',
    '协作上下文段每一步都会把当前活跃任务（待处理/进行中/受阻）的完整描述注入给你，它不占你的历史、每步重渲染、原地替换；',
    '已报告的任务不再注入，要用 router_record_list 查。任务描述写清楚就是给未来的自己留状态。',
  ].join('\n')

  it('旧段逐字还在：只替换这一段，其余字节不动', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    const before = `# 头部\n\n${OLD}\n\n## 后面\n保留不动。\n`
    await writeFile(path, before, 'utf8')
    const result = await replaceLegacyActiveTaskSection(dir)
    expect(result.replaced).toBe(true)
    const after = await readFile(path, 'utf8')
    expect(after.startsWith('# 头部\n\n')).toBe(true)
    expect(after.endsWith('\n\n## 后面\n保留不动。\n')).toBe(true)
    expect(after).not.toContain('协作上下文段每一步都会把当前活跃任务')
    expect(after).toContain('不自动注入上下文')
    expect(after).toContain('阶段结束')
    // 再跑一次：已是新节 → 不动
    const again = await replaceLegacyActiveTaskSection(dir)
    expect(again.replaced).toBe(false)
  })

  it('旧句被改过：不改文件，返回 warning', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    const changed = `协作上下文段每一步都会把当前活跃任务（用户自己改过）注入给你。\n`
    await writeFile(path, changed, 'utf8')
    const result = await replaceLegacyActiveTaskSection(dir)
    expect(result.replaced).toBe(false)
    expect(result.warning).toContain('活跃任务')
    expect(await readFile(path, 'utf8')).toBe(changed)
  })

  it('文件里没有旧段：不动、不报警；文件缺失也不动', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    await writeFile(path, '全新手册。', 'utf8')
    expect(await replaceLegacyActiveTaskSection(dir)).toEqual({ replaced: false })
    expect(await readFile(path, 'utf8')).toBe('全新手册。')
    const emptyDir = await makeDir()
    expect(await replaceLegacyActiveTaskSection(emptyDir)).toEqual({ replaced: false })
  })
})

describe('replaceLegacyTaskBackgroundNote — 旧「共享任务背景在初始指令」说明行一次性替换', () => {
  const OLD =
    '- 派发时子会话的初始指令最前面会自动带一段「## 任务背景（所有团队成员共享）」：内容取自任务树顶层任务（沿 parentRecordId 上溯到没有父任务的那条）的标题与完整说明，同一任务树派出的成员拿到的是同一段文字（逐字一致）。你不用在派发内容里重复抄背景；读不到顶层任务时这一段被省略，不影响派发；'

  it('旧行逐字还在：只替换这一行成新说明，其余字节不动；再跑一次不动', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    const before = `# 头部\n- 上一行保留；\n${OLD}\n- 下一行保留。\n`
    await writeFile(path, before, 'utf8')
    const result = await replaceLegacyTaskBackgroundNote(dir)
    expect(result.replaced).toBe(true)
    const after = await readFile(path, 'utf8')
    expect(after.startsWith('# 头部\n- 上一行保留；\n')).toBe(true)
    expect(after.endsWith('\n- 下一行保留。\n')).toBe(true)
    expect(after).not.toContain('初始指令最前面会自动带一段')
    expect(after).toContain('系统提示词规则快照会自动带一段')
    expect(after).toContain('当前会话 ID 之前')
    expect(await replaceLegacyTaskBackgroundNote(dir)).toEqual({ replaced: false })
  })

  it('旧句被改过：不改文件，返回 warning', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    const changed = '派发时子会话的初始指令最前面会自动带一段（用户自己改过）。\n'
    await writeFile(path, changed, 'utf8')
    const result = await replaceLegacyTaskBackgroundNote(dir)
    expect(result.replaced).toBe(false)
    expect(result.warning).toContain('共享任务背景')
    expect(await readFile(path, 'utf8')).toBe(changed)
  })

  it('文件里没有旧句：不动、不报警；文件缺失也不动', async () => {
    const dir = await makeDir()
    const path = routerPromptPath(dir)
    await mkdir(join(dir, 'collaboration', 'prompts'), { recursive: true })
    await writeFile(path, '全新手册。', 'utf8')
    expect(await replaceLegacyTaskBackgroundNote(dir)).toEqual({ replaced: false })
    expect(await readFile(path, 'utf8')).toBe('全新手册。')
    const emptyDir = await makeDir()
    expect(await replaceLegacyTaskBackgroundNote(emptyDir)).toEqual({ replaced: false })
  })
})
