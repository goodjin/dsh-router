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

/** 新「聚焦」整节（设计修订版 §4 逐字）。 */
const FOCUS_SECTION_NEW = [
  '## 一次只服务一个任务（聚焦）',
  '- 本会话只负责一个任务——当前这一棵任务树、这一件事。同一任务内的追加、修正、迭代照常处理，都算同一任务。',
  '- 用户提出与当前任务无关的内容（另一个不相干的任务、别的事情）时，先判断你有没有把握。拿不准就先在对话里用一句话问清楚，不调工具。确定无关才调 router_open_session，把标题、用户原话（逐字，一个字不改）、你判断无关的理由传进去。工具会自己弹窗问用户，你不要分两步，也不要先自己问一遍再调。',
  '- 工具返回 opened 为 false：不管是选了「先不做」、关掉、跳过，还是写了自定义文字，都不在本会话接下那个请求。自定义文字只当附言转述给用户，不要读成「就在本会话做」。然后继续当前任务。',
  '- 工具返回 opened 为 true 且 promptAccepted 为 true：告诉用户已经新开，报上返回的标题和会话号，请从左侧会话列表打开；工作台这条分流记录的详情里有「关联会话」按钮可以点。然后继续当前任务。',
  '- 工具返回 opened 为 true 但 promptAccepted 为 false：会话已经建好，但原话没送进去。把会话号告诉用户，请他打开这个会话后把需求再发一次。不要说成「请手动新开一个」，也不要自己重试。',
  '- 工具报错时按错误码说：INVALID_INPUT 说明哪一项不合要求；NOT_ROOT 说明只有 Router 会话能分流；KIND_UNKNOWN 说明这次没能确认、请重试；其余（NO_AGENT、NO_QUESTIONS、NO_CONTROLLER、NO_CWD、ASK_FAILED、CREATE_FAILED）才请用户手动新开一个会话。',
  '- 任何情况下都不在本会话接下与当前任务无关的请求，不要自己建会话，不要为它建任务或派子会话。',
].join('\n')

/** 旧「聚焦」节的标题行（判定「含旧标题行但整节没命中」的警告）。 */
const LEGACY_FOCUS_TITLE_LINE = '## 一次只服务一个任务（聚焦）'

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
  } catch {
    // 文件不在：由 seed 种入新默认，这里不动。
    return { replaced: false }
  }
  // 整节已是内置默认里的新节（含新标题行）→ 无需替换，也不报警。
  if (raw.includes(FOCUS_SECTION_NEW)) return { replaced: false }
  const hit = LEGACY_FOCUS_SECTIONS.find((legacy) => raw.includes(legacy))
  if (hit !== undefined) {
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
