/**
 * Router 手册文件（固定名文件，2026-11-30 起）。
 *
 * Router 的行事规则不再塞进预设级 persona（那份 preset 是所有会话共享的，根会话与子会话
 * 都会收到），而是落到**角色库之外的一个固定名文件**：
 * `<DSH_HOME>/router/collaboration/prompts/router.md`（dataDir 默认 DSH_HOME/router）。
 * 用户可以直接改这个文件改 Router 的规则，改完不需要重建插件——TTL 内或重启后生效。
 *
 * 三条纪律（与预置角色种入同款精神）：
 * 1. **缺失才种**：插件启动时文件不存在 → 写入内置默认（src/collaboration/prompt.ts 的
 *    routerPrompt，唯一内置来源）；
 * 2. **已存在永不覆盖**：文件在（哪怕用户改过）→ 一个字都不动；
 * 3. **渲染期读失败不改盘**：读不到（权限、盘坏、并发写坏）→ 用内存里的内置默认渲染，
 *    绝不借机写盘、绝不把用户改过的内容覆盖回去。
 *
 * 读取带短 TTL 缓存：过期后台刷新、渲染仍用上一份（stale-while-revalidate），
 * 模式参考现有角色清单缓存与 role-duty 缓存。缓存初值就是内置默认——所以即便文件还没读到，
 * 根会话也拿得到完整手册，不会出现「手册缺席」的空窗。
 *
 * **注入判据不在本模块**：只有「确认不是被派发子会话」的会话（根会话）才渲染手册，
 * 判据由 role-duty 的 kind() 给（会话绑定文件），见 collaboration/context.ts。
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { CollaborationError } from './types.ts'
import { routerPrompt as builtInRouterPrompt } from './prompt.ts'

/** 协作命名空间（与 RecordStore/RoleStore 一致）。 */
const NAMESPACE = 'collaboration'
/** 提示词目录名（collaboration/prompts/）。 */
const PROMPTS_DIR = 'prompts'
/** 固定名文件名（collaboration/prompts/router.md）。 */
const PROMPTS_FILE = 'router.md'

/** 缓存有效期默认 10 秒（短 TTL：用户改完文件不用重启插件）。 */
const DEFAULT_TTL_MS = 10_000

/** Router 手册文件路径（dataDir 是插件数据根，内部拼 collaboration/prompts/）。 */
export function routerPromptPath(dataDir: string): string {
  return join(dataDir, NAMESPACE, PROMPTS_DIR, PROMPTS_FILE)
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 种文件的结果。 */
export interface RouterPromptSeedResult {
  /** 文件路径。 */
  path: string
  /** 本次是否真的创建了文件（false = 已存在或失败）。 */
  created: boolean
  /** 失败原因（成功时缺席）。 */
  error?: string
}

/**
 * 种固定名文件：缺失 → 写入内置默认；已存在 → 什么都不做（永不覆盖用户改动）。
 *
 * 用 `wx` 打开（独占创建）：文件已存在时直接 EEXIST 失败，不会截断既有内容。
 */
export async function ensureRouterPromptFile(
  dataDir: string,
  defaultText: string = builtInRouterPrompt,
): Promise<RouterPromptSeedResult> {
  const path = routerPromptPath(dataDir)
  try {
    await mkdir(join(dataDir, NAMESPACE, PROMPTS_DIR), { recursive: true })
    await writeFile(path, defaultText, { encoding: 'utf8', flag: 'wx' })
    return { path, created: true }
  } catch (error) {
    if (isErrno(error, 'EEXIST')) return { path, created: false }
    return { path, created: false, error: errorText(error) }
  }
}

/**
 * 写 Router 手册（原子写：先写同目录临时文件，再 rename 覆盖目标）。
 *
 * 只做「写文件」这一件事；调用方（HTTP 路由）负责准入与请求体校验。写成功后由
 * createRouterPromptService 的 save 同步更新缓存。
 */
export async function saveRouterPrompt(dataDir: string, text: string): Promise<void> {
  const path = routerPromptPath(dataDir)
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  try {
    await mkdir(join(dataDir, NAMESPACE, PROMPTS_DIR), { recursive: true })
    await writeFile(tmp, text, { encoding: 'utf8' })
    await rename(tmp, path)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw new CollaborationError('IO_ERROR', `写入 Router 手册失败: ${path}`, { cause: error })
  }
}

/** 读一次文件的结果：来源是盘上文件还是内置默认。 */
export interface RouterPromptLoad {
  /** 生效文本。 */
  text: string
  /** 'file' = 读到盘上文件；'default' = 读失败或内容为空，用了内置默认。 */
  source: 'file' | 'default'
}

/**
 * 读一次 Router 手册：读不到（文件缺失/权限/盘坏）或内容为空 → 用内置默认。
 * **只读不写**：渲染期读失败绝不改盘。
 */
export async function loadRouterPrompt(
  dataDir: string,
  defaultText: string = builtInRouterPrompt,
): Promise<RouterPromptLoad> {
  try {
    const raw = await readFile(routerPromptPath(dataDir), 'utf8')
    if (raw.trim() === '') return { text: defaultText, source: 'default' }
    return { text: raw, source: 'file' }
  } catch {
    return { text: defaultText, source: 'default' }
  }
}

/** Router 手册服务面：同步读缓存 + 后台刷新 + 启动种文件。 */
export interface RouterPromptService {
  /** 文件路径（诊断与注入时告知用户可改）。 */
  readonly path: string
  /** 同步读缓存：永远有值（初值是内置默认），不会因读失败而空窗。 */
  get(): string
  /** 当前内容来自盘上文件还是内置默认。 */
  source(): 'file' | 'default'
  /** 缓存是否已过期（过期由调用方触发一次后台刷新）。 */
  isStale(): boolean
  /** 后台刷新：读盘；失败则回落内置默认（不改盘）。返回生效文本。 */
  refresh(): Promise<string>
  /** 保存手册：原子写盘并同步缓存。失败抛错、缓存保持旧值。 */
  save(text: string): Promise<void>
  /** 种文件：缺失才写，已存在永不覆盖。 */
  seed(): Promise<RouterPromptSeedResult>
}

/** 创建 Router 手册服务（缓存 + TTL；启动即读一次盘）。 */
export function createRouterPromptService(deps: {
  dataDir: string
  defaultText?: string
  ttlMs?: number
}): RouterPromptService {
  const defaultText = deps.defaultText ?? builtInRouterPrompt
  const ttlMs = typeof deps.ttlMs === 'number' && Number.isFinite(deps.ttlMs) && deps.ttlMs >= 0
    ? deps.ttlMs
    : DEFAULT_TTL_MS
  const path = routerPromptPath(deps.dataDir)
  const cache: { text: string; source: 'file' | 'default'; at: number } = {
    text: defaultText,
    source: 'default',
    at: -Infinity,
  }
  let pending: Promise<string> | undefined

  const refresh = async (): Promise<string> => {
    // 已有在途刷新就等它（不并发读盘，也不把旧缓存当结果返回）。
    if (pending !== undefined) return pending
    pending = (async () => {
      try {
        const loaded = await loadRouterPrompt(deps.dataDir, defaultText)
        cache.text = loaded.text
        cache.source = loaded.source
        cache.at = Date.now()
        return cache.text
      } finally {
        pending = undefined
      }
    })()
    return pending
  }

  const save = async (text: string): Promise<void> => {
    await saveRouterPrompt(deps.dataDir, text)
    cache.text = text
    cache.source = 'file'
    cache.at = Date.now()
  }

  const service: RouterPromptService = {
    path,
    get: () => cache.text,
    source: () => cache.source,
    isStale: () => Date.now() - cache.at >= ttlMs,
    // loadRouterPrompt 内部已把读失败吃掉并回落内置默认（不改盘），这里不再包一层
    // 走不到的 catch；真出错就让调用方自己的 .catch 接住。
    refresh,
    save,
    seed: () => ensureRouterPromptFile(deps.dataDir, defaultText),
  }

  // 启动即读一次盘：文件里的用户改动尽快进缓存（渲染前就能命中）。
  void service.refresh().catch(() => {})
  return service
}
