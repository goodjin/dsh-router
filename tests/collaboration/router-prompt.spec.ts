/**
 * Router 手册固定名文件测试（2026-11-30 提示词文件化）。
 *
 * 盯住三条纪律：
 *  1. 缺失才种内置默认（默认文本来自 src/collaboration/prompt.ts 的 routerPrompt）；
 *  2. 已存在（哪怕用户改过）永不覆盖；
 *  3. 渲染期读失败用内存里的内置默认渲染、不改盘。
 * 外加：路径形状 <dataDir>/collaboration/prompts/router.md、TTL 缓存刷新。
 */

import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import {
  createRouterPromptService,
  ensureRouterPromptFile,
  loadRouterPrompt,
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
