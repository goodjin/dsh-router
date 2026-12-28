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

/** 旧「聚焦」节的标题行（判定「含旧标题行但整节没命中」的警告；也用于从内置默认切新节）。 */
const LEGACY_FOCUS_TITLE_LINE = '## 一次只服务一个任务（聚焦）'

/**
 * 历史「聚焦」整节原文（设计修订版 §4，收录后只追加不删）。
 * 用途：启动时对盘上文件做一次性替换——整节逐字命中才换成新节，其余字节不动。
 * 以后旧文再变（如再改一版手册），把旧文追加进这个清单。
 */
const LEGACY_FOCUS_SECTIONS = [
  [
    '## 一次只服务一个任务（聚焦）',
    '- 本会话只负责一个任务——当前这一棵任务树、这一件事。同一任务内的追加、修正、迭代照常处理（走 continue / 改记录），都算同一任务。',
    '- 用户提出与当前任务无关的内容（另一个不相干的任务、别的事情）时：直接拒绝，简短说明本会话只做当前任务、请用户新开一个会话去做；不要接下它、不要顺手改做、不要为它在本会话里建任务或派子会话。',
    '- 「是否相关」看它属不属于当前任务的目标与范围。拒绝的措辞简短、日常，不说教。',
  ].join('\n'),
] as const

/** 新「聚焦」整节：直接取自内置默认 prompt.ts 的对应节（单一来源，避免抄两份漂移）。 */
const FOCUS_SECTION_NEW = extractFocusSection(builtInRouterPrompt)

/**
 * 从手册全文里切出「聚焦」整节（标题行起，到下一个 `## ` 标题或文末）。
 * 替换旧节时用它保证与内置默认逐字一致；切不出（手册结构大变）返回 undefined。
 */
function extractFocusSection(text: string): string | undefined {
  const start = text.indexOf(LEGACY_FOCUS_TITLE_LINE)
  if (start < 0) return undefined
  const rest = text.slice(start + LEGACY_FOCUS_TITLE_LINE.length)
  const nextHeading = rest.search(/\n## /)
  const end = nextHeading < 0 ? text.length : start + LEGACY_FOCUS_TITLE_LINE.length + 1 + nextHeading
  return text.slice(start, end).replace(/\n+$/, '')
}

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

/** 启动时替换「聚焦」一节的结果。 */
export interface RouterPromptReplaceResult {
  /** 是否替换了某一节（替换成功记一条日志）。 */
  replaced: boolean
  /** 含旧标题行但整节没逐字命中时的警告说明（文件没动）。 */
  warning?: string
}

/**
 * 启动时一次性替换旧「聚焦」整节（设计修订版 §4）：盘上文件里若仍是历史旧文，
 * 换成新节，其余字节一个不动；用户改过的内容不动；文件不在不动（由 seed 种）。
 *
 * 判定（按序）：
 * - 某版旧文整节逐字命中 → 原子替换该节，replaced 为 true；
 * - 含旧标题行但没有任何旧文整节命中（用户动过节内）→ 不动文件，warning 说明；
 * - 连旧标题行都没有（已是新节 / 用户把这节删了）→ 不动、不报警。
 *
 * 读失败：抛错，调用方只告警不改盘。
 */
export async function replaceLegacyFocusSection(
  dataDir: string,
  defaultText: string = builtInRouterPrompt,
): Promise<RouterPromptReplaceResult> {
  let raw: string
  try {
    raw = await readFile(routerPromptPath(dataDir), 'utf8')
  } catch (error) {
    // 读文件失败按「读失败不改盘」处理（设计纪律），但留一条日志便于排查（文件不在除外——那由 seed 种）。
    if (isErrno(error, 'ENOENT')) return { replaced: false }
    console.warn(`[dsh-router] 读取 Router 手册失败，本次未做「聚焦」节替换（不改盘）：${errorText(error)}`)
    return { replaced: false }
  }
  // 整节已是内置默认里的新节（含新标题行）→ 无需替换，也不报警。
  if (FOCUS_SECTION_NEW !== undefined && raw.includes(FOCUS_SECTION_NEW)) return { replaced: false }
  const hit = LEGACY_FOCUS_SECTIONS.find((legacy) => raw.includes(legacy))
  if (hit !== undefined && FOCUS_SECTION_NEW !== undefined) {
    const next = raw.replace(hit, FOCUS_SECTION_NEW)
    await saveRouterPrompt(dataDir, next)
    return { replaced: true }
  }
  if (raw.includes(LEGACY_FOCUS_TITLE_LINE)) {
    return {
      replaced: false,
      warning: 'Router 手册「聚焦」一节被改过，本次未替换，请对照内置默认手动更新',
    }
  }
  return { replaced: false }
}

/**
 * 旧「活跃任务每步注入」整段的原文（方案 B 之前的内置默认）。
 * 启动时对盘上文件做一次性替换：整段逐字命中才换成新段，其余字节一个不动。
 */
const LEGACY_ACTIVE_TASK_TITLE_LINE = '## 上下文与自交接（自己交给自己，用 router_compact）'
const LEGACY_ACTIVE_TASK_START_MARK = '协作上下文段每一步都会把当前活跃任务'
const LEGACY_ACTIVE_TASK_SECTION = [
  LEGACY_ACTIVE_TASK_TITLE_LINE,
  '协作上下文段每一步都会把当前活跃任务（待处理/进行中/受阻）的完整描述注入给你，它不占你的历史、每步重渲染、原地替换；',
  '已报告的任务不再注入，要用 router_record_list 查。任务描述写清楚就是给未来的自己留状态。',
].join('\n')

/**
 * 新段：直接取自内置默认 prompt.ts 的对应块（标题行 + 紧随的非空行，到空行或下一个 `## ` 为止）。
 * 单一来源，避免抄两份漂移；只切这一块（不是整节全文），替换旧块时不会把后续段落重复一遍。
 */
function extractActiveTaskBlock(text: string): string | undefined {
  const start = text.indexOf(LEGACY_ACTIVE_TASK_TITLE_LINE)
  if (start < 0) return undefined
  const block: string[] = []
  for (const line of text.slice(start).split('\n')) {
    if (line.trim() === '') break
    if (block.length > 0 && line.startsWith('## ')) break
    block.push(line)
  }
  return block.join('\n')
}

const ACTIVE_TASK_SECTION_NEW = extractActiveTaskBlock(builtInRouterPrompt)

/**
 * 启动时一次性替换旧「活跃任务每步注入」段（方案 B，设计 §9）：
 * - 整段逐字命中 → 只替换这一整节（用内置默认的新节），其余字节不动；
 * - 能认出旧段开头（或旧标题仍在且含旧句）但整段没逐字命中 → 不改文件，warning 请人对照新默认手工改；
 * - 文件里已经没有这段（已是新节 / 用户删了）→ 不动、不报警。
 */
export async function replaceLegacyActiveTaskSection(
  dataDir: string,
  defaultText: string = builtInRouterPrompt,
): Promise<RouterPromptReplaceResult> {
  let raw: string
  try {
    raw = await readFile(routerPromptPath(dataDir), 'utf8')
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { replaced: false }
    console.warn(`[dsh-router] 读取 Router 手册失败，本次未做「活跃任务」段替换（不改盘）：${errorText(error)}`)
    return { replaced: false }
  }
  const newSection = extractActiveTaskBlock(defaultText)
  if (newSection !== undefined && raw.includes(newSection)) return { replaced: false }
  const hit = raw.includes(LEGACY_ACTIVE_TASK_SECTION)
  if (hit && newSection !== undefined) {
    const next = raw.replace(LEGACY_ACTIVE_TASK_SECTION, newSection)
    await saveRouterPrompt(dataDir, next)
    return { replaced: true }
  }
  if (raw.includes(LEGACY_ACTIVE_TASK_START_MARK)) {
    return {
      replaced: false,
      warning: 'Router 手册「活跃任务每步注入」一段被改过，本次未替换，请对照内置默认手动更新',
    }
  }
  return { replaced: false }
}

/**
 * 旧版手册里「共享任务背景写在初始指令最前面」的那条说明行（2026-12-28 之前的内置默认；
 * 当时背景确实在初始指令里，之后写进子会话系统提示词规则快照的共享头之后）。
 */
const LEGACY_BACKGROUND_NOTE =
  '- 派发时子会话的初始指令最前面会自动带一段「## 任务背景（所有团队成员共享）」：内容取自任务树顶层任务（沿 parentRecordId 上溯到没有父任务的那条）的标题与完整说明，同一任务树派出的成员拿到的是同一段文字（逐字一致）。你不用在派发内容里重复抄背景；读不到顶层任务时这一段被省略，不影响派发；'

/** 新说明行的识别前缀（从内置默认或传入 defaultText 里取整行，避免抄两份漂移）。 */
const BACKGROUND_NOTE_PREFIX = '- 派发时子会话的系统提示词规则快照会自动带一段'

/**
 * 启动时一次性替换旧「共享任务背景在初始指令最前面」说明行（2026-12-28）：
 * - 旧行整行逐字命中 → 换成内置默认里的新说明行（其余字节一个不动）；
 * - 旧句还在但整行被改过 → 不改文件，warning 请人对照新默认手工改；
 * - 文件里已经没有旧句（已是新句 / 用户删了）→ 不动、不报警。
 */
export async function replaceLegacyTaskBackgroundNote(
  dataDir: string,
  defaultText: string = builtInRouterPrompt,
): Promise<RouterPromptReplaceResult> {
  let raw: string
  try {
    raw = await readFile(routerPromptPath(dataDir), 'utf8')
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { replaced: false }
    console.warn(`[dsh-router] 读取 Router 手册失败，本次未做「共享任务背景」说明替换（不改盘）：${errorText(error)}`)
    return { replaced: false }
  }
  const newLine = defaultText.split('\n').find((line) => line.startsWith(BACKGROUND_NOTE_PREFIX))
  if (newLine !== undefined && raw.includes(newLine)) return { replaced: false }
  if (raw.includes(LEGACY_BACKGROUND_NOTE) && newLine !== undefined) {
    const next = raw.replace(LEGACY_BACKGROUND_NOTE, newLine)
    await saveRouterPrompt(dataDir, next)
    return { replaced: true }
  }
  if (raw.includes('派发时子会话的初始指令最前面会自动带一段')) {
    return {
      replaced: false,
      warning: 'Router 手册「共享任务背景」说明被改过，本次未替换，请对照内置默认手动更新',
    }
  }
  return { replaced: false }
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
