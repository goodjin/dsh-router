/**
 * 模型能力级别标签（高 / 中 / 低）：显式设置存储 + 内置预填表 + 生效级别纯函数。
 *
 * 取代 model-tiers.ts（角色重/轻推导与固定降级池）：级别按「提供方 + 模型」全局
 * 一份，派发（dispatch.ts）与界面（各插件行下拉、统一面板）共用这一份口径。
 *
 * 生效级别 = 显式标签 > 预填 > 默认 medium；来源 source ∈ {explicit, preset, default}
 * 一并透出，界面据此显示「预填 / 默认」标记。级别值用英文 id（high/medium/low），
 * 与现有 mode/kind 参数一致，避开编码与大小写问题。
 *
 * 文件：<base>/levels.json，base 缺省 $DSH_HOME/model-levels（2026-12-09 起与 dsh-model-levels
 * 插件共用同一份，是跨插件唯一事实源；旧 router 落点 <dataDir>/collaboration/model-levels.json
 * 等由 migrate() 一次性搬过来，旧文件保留不删）。
 * 形状 { version: 1, levels: { provider: { model: level } } }，只存显式条目——默认中由代码给、
 * 不落盘；预填是代码常量、永远不落盘。用户手改坏了这份文件不影响派发（读坏按空表 + 进程内
 * 告警一次），写入则被拒绝，不覆盖可能手改坏的文件。
 *
 * 原子写与目录/符号链接防护照搬 roles.ts（同目录临时文件 + rename、失败删临时文件、
 * PathGuard）；进程内写队列串行：读改写从入口排队，按提交顺序执行。
 */

import { readFile, rename, rm, mkdir, writeFile, lstat, open, stat as statRaw } from 'node:fs/promises'
import { join } from 'node:path'

import { CollaborationError, type CollaborationFs } from './types.ts'
import { PathGuard } from './path-guard.ts'

/** 能力级别。medium 是缺省值，文件里不出现。 */
export type ModelLevel = 'high' | 'medium' | 'low'

/** 生效级别的来源：用户显式设置 > 内置预填 > 默认。 */
export type ModelLevelSource = 'explicit' | 'preset' | 'default'

/** 一条生效结果。 */
export interface ModelLevelEntry {
  provider: string
  model: string
  level: ModelLevel
  source: ModelLevelSource
}

/** 一次读取的结果：显式条目（可能为空，含损坏情形）+ 问题。 */
export interface ModelLevelsRead {
  /** 文件里读到的显式条目；文件不存在 = 空。损坏时同样按空处理。 */
  entries: ModelLevelEntry[]
  /** 'corrupt' = JSON 坏/版本不对/形状不对/级别不在枚举/键为空；正常时缺省。 */
  problem?: 'corrupt'
  /** 'io' = 其它读错误（含最终文件是符号链接、目录是符号链接）；正常时缺省。 */
  problemIo?: 'io'
  /** 判定 io 的原因（进错误体与告警用；正常时缺省）。 */
  ioReason?: string
  /** 落盘文件的绝对路径（GET 面板要回显给界面）。 */
  path: string
}

/** set() 的结果。 */
export interface ModelLevelsSetResult {
  entry: ModelLevelEntry
  /** 写盘前的完整文件内容（界面可用来确认落盘字节）。 */
  file: { version: 1; levels: Record<string, Record<string, ModelLevel>> }
}

/** set() 可抛的结构性错误码（形状不对用）。 */
export type ModelLevelsSetErrorCode = 'INVALID_INPUT'

/** 文件形状版本号。形状变了才升。 */
const FILE_VERSION = 1

/** 文件相对 base 目录的文件名（base 缺省 $DSH_HOME/model-levels，2026-12-09 起为跨插件唯一事实源）。 */
const FILE_NAME = 'levels.json'

/** 文件锁过期判定：锁文件 mtime 超过此时长视为持有者已死，可清理接管。 */
const LOCK_STALE_MS = 5000

/** 抢锁重试窗口：超过后降级为无锁写（不阻塞写，极端并发下可能丢一条）。不小于 stale 阈值：活着的慢持有者（<5s）不该被绕过。 */
const LOCK_RETRY_MS = 5000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 文件级互斥：`<file>.lock`，open(...,'wx') 独占创建 + 短重试；锁文件 mtime 超过
 * LOCK_STALE_MS 视为 stale、清理后重试；重试窗口耗尽则降级为无锁执行（不阻塞写）。
 * 只在 atomicWrite 外层包一层（set 与 migrate 共用），不新开第二条写队列——
 * 同进程仍靠 enqueue 串行，跨实例（两个插件各持 store）靠这份锁互斥。
 */
async function withFileLock<T>(fs: CollaborationFs, lockPath: string, task: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LOCK_RETRY_MS
  for (;;) {
    let handle: Awaited<ReturnType<typeof open>>
    try {
      handle = await open(lockPath, 'wx')
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'EEXIST') throw error
      // 锁被占：先看是否 stale（mtime 过期 = 持有者已死），是则清掉重抢。
      try {
        const stat = await statRaw(lockPath)
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          // 先 rename 到唯一临时名再删：若持有者其实活着、刚换新锁，rename 会失败（原锁已被换走/重建），
          // 不会误删别人的新锁；rename 成功才说明我们接管的是那份 stale 锁本身。
          tmpSeq += 1
          const stalePath = `${lockPath}.stale-${Date.now()}-${process.pid}-${tmpSeq}`
          try {
            await fs.rename(lockPath, stalePath)
          } catch {
            continue // rename 失败 = 锁已被换走或消失，直接重抢。
          }
          await fs.remove(stalePath).catch(() => {})
          continue
        }
      } catch {
        continue // 锁刚好消失，直接重抢。
      }
      if (Date.now() >= deadline) {
        // 降级为无锁写：极端并发下可能丢一条，打一条 warn 自报状态（不静默）。
        console.warn(`[router] 模型能力级别文件锁重试超时（> ${LOCK_RETRY_MS}ms），降级为无锁写: ${lockPath}`)
        return await task()
      }
      await sleep(25)
      continue
    }
    try {
      return await task()
    } finally {
      await handle.close().catch(() => {})
      await fs.remove(lockPath).catch(() => {})
    }
  }
}

let tmpSeq = 0

/** 生产用 node:fs/promises 适配器（与 roles.ts 同款）。 */
function nodeFs(): CollaborationFs {
  return {
    mkdirp: async (dir) => {
      await mkdir(dir, { recursive: true })
    },
    readFile: (p) => readFile(p, 'utf8'),
    readdir: () => Promise.reject(new Error('readdir 不支持')),
    writeFile: (p, content) => writeFile(p, content, 'utf8'),
    rename: (from, to) => rename(from, to),
    remove: (p) => rm(p, { force: true }),
    lstat: (p) => lstat(p),
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 校验一个 (provider, model) 对：去两端空白后非空、无空字节、无反斜杠、无超过 200 字符。允许正斜杠（OpenRouter 路由 id 如 openai/gpt-6.2-astra）。 */
function validatePair(rawProvider: unknown, rawModel: unknown): { provider: string; model: string } | undefined {
  if (typeof rawProvider !== 'string' || typeof rawModel !== 'string') return undefined
  const provider = rawProvider.trim()
  const model = rawModel.trim()
  if (provider === '' || model === '') return undefined
  if (provider.length > 200 || model.length > 200) return undefined
  if (provider.includes('\0') || model.includes('\0')) return undefined
  if (provider.includes('\\') || model.includes('\\')) return undefined
  return { provider, model }
}

function isModelLevel(value: unknown): value is ModelLevel {
  return value === 'high' || value === 'medium' || value === 'low'
}

/* ------------------------------------------------------------------ */
/* 预填表（代码常量，不写进文件）                                        */
/* ------------------------------------------------------------------ */

/**
 * 内置预填：只列高、低（中靠默认）。匹配口径：provider 精确、model 去空白后大小写不敏感。
 *
 * 每对的核实依据（2026-12-08 静态核实，对照各插件仓 cordis.patch.yml 的挂载行 models 白名单、
 * 目录源码兜底表，以及盘上的角色模板候选围栏；证据随对注明）：
 * - acp-zcode/glm-5.4：dsh-zcode/cordis.patch.yml 挂载行 models 只声明 GLM-5.3/GLM-5.3-Flash/
 *   GLM-5.2；glm-5.4 来自网关动态目录（models.ts 头注释实测到 glm-4.5 … glm-5.4）。
 *   —— 动态，实机核对。
 * - acp-acp-qwen-office/glm-5.4、glm-5.3：dsh-qwen-office/cordis.patch.yml 挂载行 models 白名单
 *   含 glm-5.4（第 46 行）、glm-5.3；FALLBACK_MODELS 两份都在。静态核实为真。
 *   注：step-5-preview 已从上游消失、不再列（qwen-office models.ts 头注释与 FALLBACK_MODELS
 *   均无），原预填表里的 step-5 对是幽灵对、已删。
 * - acp:acp-workbuddy/kimi-k3.1-pro：dsh-workbuddy/cordis.patch.yml 挂载行 models 白名单含
 *   kimi-k3.1-pro。静态核实为真。
 * - acp:acp-trae-cn/minimax-m4、acp:acp-trae-cn/glm-5.3：dsh-trae-cn/cordis.patch.yml 挂载行
 *   models: []（空占位，真实清单 entry 挂载时读 state.vscdb 覆盖，用 src/trae-cn/models.ts 的
 *   FALLBACK_MODELS 兜底）；FALLBACK_MODELS 含 minimax-m4、glm-5.3。静态核实为真。
 * - acp:acp-qoder-global/gmodel、acp:acp-qoder-global/kmodel_latest：qoder/cordis.patch.yml 挂载行 models
 *   白名单含 gmodel（GLM-5.3 x0.8，第 46 行）、kmodel_latest（Kimi-K3.1-Pro x1，第 67 行）。
 *   静态核实为真。别名换绑风险：上游把「最新/推荐」编成别名（gmodel→GLM-5.3、
 *   kmodel_latest→Kimi-K3.1-Pro；model-tiers.ts 头注释已记过），上游换绑会让预填静默
 *   错档——界面始终显示预填值、用户可覆盖，列为已知风险而非再加机制。
 * - acp:acp-qodercn/gmodel、acp:acp-qodercn/kmodel_latest：qodercn/cordis.patch.yml 挂载行
 *   models 白名单含 gmodel、kmodel_latest（第 103 行）。静态核实为真；别名换绑风险同 qoder。
 * - acp:acp-codex-global/gpt-6-astra：dsh-codex/cordis.patch.yml 挂载行 models 含 gpt-6-astra。
 *   静态核实为真。
 * - acp:grok-global/grok-4.7：dsh-grok/cordis.patch.yml 挂载行 models 第一条即 grok-4.7。
 *   静态核实为真。
 * - acp:opencode-global/step-5、gemini-4-argon、hy4：dsh-opencode/cordis.patch.yml 只声明
 *   presetId、无静态 models 白名单（官方全量清单动态拉取）。仓内快照文档
 *   （docs/opencode-go-models.snapshot.json）含 step-5-preview、gemini-4-argon、hy4 ——
 *   —— 动态，实机核对。
 * - iquest/IQuest-Q1：桌面 profile 直连模型（~/.dsh/profiles/desktop/cordis.patch.yml 与
 *   superpowers 预设用 iquest/IQuest-Q1，大小写并存）；宿主 apikey 型 provider，不在任何
 *   插件挂载行里。静态核实为真（以桌面 profile 为源）。
 * - acp:acp-qwen-office/qwen4-max：qwen-office/cordis.patch.yml 挂载行 models 含 qwen4-max。
 *   静态核实为真。
 * - acp:acp-trae-cn/mimo-v2.6-pro：trae-cn FALLBACK_MODELS 含 mimo-v2.6-pro。静态核实为真。
 * - acp:acp-workbuddy/mimo-v2.6-pro、acp:acp-workbuddy/hy4std：workbuddy/cordis.patch.yml 挂载行
 *   models 白名单含 mimo-v2.6-pro、hy4std（第 36 行；WorkBuddy 的 Hy4 即 hy4std，用户原话
 *   「hy=hy4」）。hy4free 不在昨天的池里 → 默认中。静态核实为真。
 * - acp:acp-qodercn/jmodel、qmodel_latest：qodercn/cordis.patch.yml 挂载行 models 含 jmodel
 *   （Step-5-Preview）、qmodel_latest（Qwen4-Max）。静态核实为真。
 */
export const PRESET_MODEL_LEVELS: Readonly<Record<'high' | 'low', ReadonlyArray<readonly [string, string]>>> = {
  high: [
    ['acp:acp-zcode', 'GLM-5.3'],
    ['acp:acp-zcode', 'glm-5.4'], // 动态，实机核对（网关动态目录）
    ['acp:acp-qwen-office', 'glm-5.3'],
    ['acp:acp-qwen-office', 'glm-5.4'],
    ['acp:acp-workbuddy', 'glm-5.3'],
    ['acp:acp-workbuddy', 'kimi-k3.1-pro'],
    ['acp:acp-trae-cn', 'glm-5.3'],
    ['acp:acp-trae-cn', 'minimax-m4'],
    ['acp:acp-qoder-global', 'gmodel'],
    ['acp:acp-qoder-global', 'kmodel_latest'],
    ['acp:acp-qodercn', 'gmodel'],
    ['acp:acp-qodercn', 'kmodel_latest'],
    ['acp:acp-codex-global', 'gpt-6-astra'],
    ['acp:acp-codex-global', 'gpt-6.2-astra'], // 契约里同步存在；被隐藏时不会进目录，预填无害
    ['acp:grok-global', 'grok-4.7'],
    // ── 跨 provider 对齐（同一模型 id 在各家必须同档，见下方 MODEL_INDEX 的断言）──
    ['acp:acp-qwen-office', 'kimi-k3.1-pro'],
    ['acp:acp-trae-cn', 'kimi-k3.1-pro'],
    ['acp:opencode-global', 'kimi-k3.1-pro'], // 动态清单，实机核对
    ['acp:acp-openrouter', 'moonshotai/kimi-k3.1-pro'],
    ['acp:opencode-global', 'glm-5.3'],
    ['acp:opencode-global', 'glm-5.4'],
    ['acp:acp-openrouter', 'z-ai/glm-5.3'],
    ['acp:acp-qwen-office', 'minimax-m4'],
    ['acp:acp-minimax', 'MiniMax-M4'],
    ['acp:opencode-global', 'minimax-m4'],
    ['acp:opencode-global', 'grok-4.7'],
    ['acp:acp-openrouter', 'x-ai/grok-4.7'],
    ['acp:acp-openrouter', 'openai/gpt-6.2-astra'],
  ],
  low: [
    ['acp:opencode-global', 'gemini-4-argon'], // 动态，实机核对
    ['acp:opencode-global', 'hy4'], // 动态，实机核对
    ['acp:acp-qwen-office', 'qwen4-max'],
    ['acp:acp-trae-cn', 'mimo-v2.6-pro'],
    ['acp:acp-trae-cn', 'qwen4-max'],
    ['acp:acp-workbuddy', 'mimo-v2.6-pro'],
    ['acp:acp-workbuddy', 'mimo-flash'],
    ['acp:opencode-global', 'mimo-flash'],
    ['acp:acp-workbuddy', 'hy4std'],
    ['acp:acp-qodercn', 'qmodel_latest'],
    // ── 跨 provider 对齐 ──
    ['acp:opencode-global', 'qwen4-max'],
    ['acp:acp-openrouter', 'qwen/qwen4-max'],
    ['acp:opencode-global', 'mimo-v2.6-pro'],
    ['acp:acp-openrouter', 'xiaomi/mimo-v2.6-pro'],
    ['acp:acp-openrouter', 'tencent/hy4'],
  ],
}

/** 预填索引（进程内常量，启动时建一次）：provider → 小写 model → 级别。 */
const PRESET_INDEX: ReadonlyMap<string, ReadonlyMap<string, ModelLevel>> = (() => {
  const byProvider = new Map<string, Map<string, ModelLevel>>()
  for (const [level, pairs] of Object.entries(PRESET_MODEL_LEVELS) as Array<[ModelLevel, ReadonlyArray<readonly [string, string]>]>) {
    for (const [provider, model] of pairs) {
      let byModel = byProvider.get(provider)
      if (byModel === undefined) {
        byModel = new Map()
        byProvider.set(provider, byModel)
      }
      byModel.set(model.trim().toLowerCase(), level)
    }
  }
  return byProvider
})()

/**
 * 「模型 → 级别」全局索引（按小写 model id 归并）。
 *
 * 为什么要有它：级别是对**模型**的判断，不是对「某家 provider 的某个模型」的判断。
 * 同一个模型出现在多家 provider 下（kimi-k3.1-pro 在千问办公/WorkBuddy/Trae/OpenCode 都有）
 * 时，用户看到的选择器不该一家显示「高」、另一家显示「中」。预填对负责「这家有没有这个模型」，
 * 这张表负责「这个模型该是哪一档」——对表里没有列到的 provider 也回落到同一档。
 *
 * 同 id 配了两个不同档位就是数据写错了，这里保持先出现者并留断言在测试里钉住，不静默改档。
 */
const MODEL_INDEX: ReadonlyMap<string, ModelLevel> = (() => {
  const byModel = new Map<string, ModelLevel>()
  for (const [level, pairs] of Object.entries(PRESET_MODEL_LEVELS) as Array<[ModelLevel, ReadonlyArray<readonly [string, string]>]>) {
    for (const [, model] of pairs) {
      const key = model.trim().toLowerCase()
      if (!byModel.has(key)) byModel.set(key, level)
    }
  }
  return byModel
})()

/** 预填级别查询（派发与面板用）：某 (provider, model) 的预填级别；provider 精确、model 大小写不敏感。 */
export function presetLevel(provider: string, model: string): ModelLevel | undefined {
  const key = model.trim().toLowerCase()
  const byModel = PRESET_INDEX.get(provider)
  const hit = byModel?.get(key)
  if (hit !== undefined) return hit
  // 这家 provider 没在预填表里列到这个模型时，按「模型本身」的档位回落：跨家同档。
  return MODEL_INDEX.get(key)
}

/** 模型级标签的保留 provider 键：一条记录代表「这个模型」，与哪家 provider 提供它无关。 */
export const MODEL_WIDE_PROVIDER = '*'

/** 规范化后的模型键（去空白 + 小写）：级别是模型的属性，大小写不该分裂成两条。 */
export function modelKey(model: string): string {
  return model.trim().toLowerCase()
}

/**
 * 取某个模型的显式档位。先认 (provider, model) 精确项（历史数据、以及按家单独覆盖的场景），
 * 再认模型级记录（provider = `*`）——后者正是「同一个模型只设一次、对哪家都生效」的载体。
 */
export function explicitLevelFor(
  provider: string,
  model: string,
  explicit: ReadonlyMap<string, ModelLevel>,
): ModelLevel | undefined {
  const key = modelKey(model)
  const exact = explicit.get(`${provider}\0${key}`) ?? explicit.get(`${provider}\0${model}`)
  if (exact !== undefined) return exact
  return explicit.get(`${MODEL_WIDE_PROVIDER}\0${key}`) ?? explicit.get(`${MODEL_WIDE_PROVIDER}\0${model}`)
}

/** 只读给测试与面板用：同一模型是否被配了两个档位（数据错误的护栏）。 */
export function presetConflicts(): readonly string[] {
  const seen = new Map<string, ModelLevel>()
  const conflicts: string[] = []
  for (const [level, pairs] of Object.entries(PRESET_MODEL_LEVELS) as Array<[ModelLevel, ReadonlyArray<readonly [string, string]>]>) {
    for (const [, model] of pairs) {
      const key = model.trim().toLowerCase()
      const prev = seen.get(key)
      if (prev === undefined) seen.set(key, level)
      else if (prev !== level) conflicts.push(key)
    }
  }
  return conflicts
}

/**
 * 某级别的预填对，且只返回 provider 在给定名单内的（派发与面板用：没装的提供方不算数）。
 * @param level 级别
 * @param providers 宿主认识的 provider 名单；省略 = 不限制
 */
export function presetPairs(
  level: Exclude<ModelLevel, 'medium'>,
  providers?: ReadonlyArray<string> | undefined,
): ReadonlyArray<readonly [string, string]> {
  const pairs = PRESET_MODEL_LEVELS[level]
  if (providers === undefined) return pairs
  const allowed = new Set(providers)
  return pairs.filter(([provider]) => allowed.has(provider))
}

/* ------------------------------------------------------------------ */
/* 存储                                                                */
/* ------------------------------------------------------------------ */

/** 落盘文件形状（显式条目两层表，按 provider、model 排序序列化）。 */
export type ModelLevelsFile = { version: 1; levels: Record<string, Record<string, ModelLevel>> }

/** 校验并归一化文件形状；不合法抛 CollaborationError('CORRUPT_RECORD')。 */
function parseFile(text: string): ModelLevelsFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new CollaborationError('CORRUPT_RECORD', '标签文件不是合法 JSON')
  }
  if (!isRecord(parsed)) throw new CollaborationError('CORRUPT_RECORD', '标签文件不是对象')
  if (parsed['version'] !== FILE_VERSION) {
    throw new CollaborationError('CORRUPT_RECORD', `标签文件版本不是 ${FILE_VERSION}`)
  }
  const levels = parsed['levels']
  if (!isRecord(levels)) throw new CollaborationError('CORRUPT_RECORD', '标签文件的 levels 不是对象')
  const normalized: Record<string, Record<string, ModelLevel>> = Object.create(null)
  for (const [rawProvider, models] of Object.entries(levels)) {
    const pair = validatePair(rawProvider, rawProvider)
    if (pair === undefined) throw new CollaborationError('CORRUPT_RECORD', `标签文件提供方名非法: ${rawProvider}`)
    if (!isRecord(models)) throw new CollaborationError('CORRUPT_RECORD', `标签文件 ${rawProvider} 下的模型表不是对象`)
    const table: Record<string, ModelLevel> = Object.create(null)
    for (const [rawModel, level] of Object.entries(models)) {
      const entry = validatePair(pair.provider, rawModel)
      if (entry === undefined) throw new CollaborationError('CORRUPT_RECORD', `标签文件模型名非法: ${rawProvider}/${rawModel}`)
      if (!isModelLevel(level)) throw new CollaborationError('CORRUPT_RECORD', `标签文件级别不在枚举: ${rawProvider}/${rawModel}`)
      table[entry.model] = level
    }
    if (Object.keys(table).length > 0) normalized[pair.provider] = table
  }
  return { version: FILE_VERSION, levels: normalized }
}

/** 序列化：按 provider、model 排序，同一份内容永远同一份字节。 */
function serializeFile(file: ModelLevelsFile): string {
  const levels: Record<string, Record<string, ModelLevel>> = Object.create(null)
  for (const provider of Object.keys(file.levels).sort()) {
    const table = file.levels[provider]
    if (table === undefined) continue
    const sorted: Record<string, ModelLevel> = Object.create(null)
    for (const model of Object.keys(table).sort()) {
      const level = table[model]
      if (level !== undefined) sorted[model] = level
    }
    if (Object.keys(sorted).length > 0) levels[provider] = sorted
  }
  return `${JSON.stringify({ version: FILE_VERSION, levels }, null, 2)}\n`
}

/** 原子写主体（不加锁）：同目录临时文件 → rename 覆盖；失败删临时文件、旧文件不动（照 roles.ts）。 */
async function writeFileAtomic(fs: CollaborationFs, target: string, content: string): Promise<void> {
  const tmp = `${target}.tmp-${process.pid}-${++tmpSeq}`
  try {
    await fs.mkdirp(join(target, '..'))
    await fs.writeFile(tmp, content)
    await fs.rename(tmp, target)
  } catch (error) {
    await fs.remove(tmp).catch(() => {})
    throw new CollaborationError('IO_ERROR', `写入失败: ${target}`, { cause: error })
  }
}

/** 原子写：先建父目录，再在文件锁（<target>.lock）内做原子覆盖——跨实例写互斥；锁不可得时降级为无锁写。 */
async function atomicWrite(fs: CollaborationFs, target: string, content: string): Promise<void> {
  await fs.mkdirp(join(target, '..'))
  await withFileLock(fs, `${target}.lock`, () => writeFileAtomic(fs, target, content))
}

/** 把读到的显式表拍平成按 provider、model 排序的条目列表。 */
function flatten(levels: Record<string, Record<string, ModelLevel>>): ModelLevelEntry[] {
  const out: ModelLevelEntry[] = []
  for (const provider of Object.keys(levels).sort()) {
    const table = levels[provider]!
    for (const model of Object.keys(table).sort()) {
      out.push({ provider, model, level: table[model]!, source: 'explicit' })
    }
  }
  return out
}

/**
 * 创建模型级别存储。base 是落盘目录（缺省调用方传 $DSH_HOME/model-levels——2026-12-09 起的
 * 跨插件唯一事实源，与 dsh-model-levels 插件同一文件）；legacyPaths 是迁移来源（按序取第一个
 * 可读的，只读不删），由调用方按旧落点拼绝对路径传入，缺省无。
 */
export function createModelLevelsStore(base: string, deps: { fs?: CollaborationFs; legacyPaths?: readonly string[] } = {}) {
  const path = join(base, FILE_NAME)
  const legacyPaths = deps.legacyPaths ?? []
  const fs = deps.fs ?? nodeFs()
  const guard = new PathGuard(fs, base)

  /** 进程内写队列：完整写操作从调用入口排队，按提交顺序而非 IO 完成时刻排序。 */
  let writeChain: Promise<unknown> = Promise.resolve()
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(task, task)
    writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  /** 进程内告警一次（损坏按空表继续，不抛、不挡派发）。 */
  let warnedCorrupt = false
  let warnedIo = false

  return {
    /** 文件路径（GET 回显给界面）。 */
    path,

    /**
     * 一次性、幂等、永不抛错的旧文件迁移：与 set() 走同一个串行写队列（enqueue），
     * 队列内写前重新校验目标状态——只有目标「明确不存在（NOT_FOUND）」才读旧文件搬新；
     * 目标已存在（任何状态：合法 / 损坏 / 符号链接 / IO 错 / 版本不对）一律 no-op、绝不覆盖。
     * 用途：旧实现曾把级别写在 <dataDir>/levels.json 或 <dataDir>/model-levels/levels.json；
     * 改到 <dataDir>/collaboration/model-levels.json 后，已有用户的标签在这两个旧位置，不迁就丢标签。
     *
     * 不变量：并发「用户先 set(high) 成功 → 迁移稍后完成」下，新保存不会被旧文件内容覆盖。
     * 走同一队列保证 migrate 与 set 互斥串行；写前用 assertRegularFile 重新检查目标，
     * NOT_FOUND 才搬，目标已存在（含 set 刚写好的新文件）直接返回。
     * 全程 try/catch 兜底：任何读/写失败都吞掉（迁移失败绝不能挡装载/派发），按空表继续。
     */
    async migrate(): Promise<void> {
      await enqueue(async () => {
        try {
          // 写前重新检查目标：只有明确 NOT_FOUND（不存在）才迁移；INVALID_INPUT（符号链接）、
          // IO_ERROR、甚至「存在且合法」都直接 no-op，绝不覆盖用户可能在改/已写好的新文件。
          try {
            await guard.assertRegularFile(path, '模型能力级别文件')
            return // 目标已存在（任何状态）→ no-op。
          } catch (error) {
            if (!(error instanceof CollaborationError)) return
            if (error.code !== 'NOT_FOUND') return // 非 NOT_FOUND（符号链接/IO 等）→ 不迁移。
          }
          // 目标明确不存在 → 按序找旧落点，第一个可读的就原子搬到新文件（旧文件保留不删）。
          for (const legacy of legacyPaths) {
            let text: string
            try {
              text = await fs.readFile(legacy)
            } catch {
              continue // 这个旧落点没有/读不了，试下一个。
            }
            // 旧文件内容不校验：坏 JSON 也照搬（搬过去后 read() 仍按空表 + corrupt 处理，
            // 与「旧文件本身坏」行为一致，不丢用户可能想手改的内容）。
            try {
              await guard.assertDirChain(path)
              await atomicWrite(fs, path, text)
            } catch {
              /* 写失败：吞掉，下次装载再试。 */
            }
            return
          }
        } catch {
          /* 迁移永不抛错。 */
        }
      })
    },

    /** 现读不缓存：文件不存在 = 空；坏 JSON/版本/形状/枚举/键 → corrupt；其它读错误 → io。读不抛。 */
    async read(): Promise<ModelLevelsRead> {
      try {
        await guard.assertDirChain(path) // 父链符号链接防护
        await guard.assertRegularFile(path, '模型能力级别文件')
        const text = await fs.readFile(path)
        try {
          const file = parseFile(text)
          return { entries: flatten(file.levels), path }
        } catch (error) {
          if (error instanceof CollaborationError && error.code === 'CORRUPT_RECORD') {
            if (!warnedCorrupt) {
              warnedCorrupt = true
              console.warn(`[dsh-router] 模型能力级别文件损坏，按空表继续（用户显式标签暂不生效）: ${path}（${error.message}）`)
            }
            return { entries: [], problem: 'corrupt', path }
          }
          throw error
        }
      } catch (error) {
        if (error instanceof CollaborationError) {
          if (error.code === 'NOT_FOUND') return { entries: [], path }
          if (error.code === 'CORRUPT_RECORD') {
            if (!warnedCorrupt) {
              warnedCorrupt = true
              console.warn(`[dsh-router] 模型能力级别文件损坏，按空表继续（用户显式标签暂不生效）: ${path}（${error.message}）`)
            }
            return { entries: [], problem: 'corrupt', path }
          }
          // INVALID_INPUT = 符号链接（PathGuard 判定的）或目录是符号链接；其它 stat 错误归 IO。
          if (error.code === 'INVALID_INPUT') {
            const ioReason = error.message
            if (!warnedIo) {
              warnedIo = true
              console.warn(`[dsh-router] 模型能力级别文件不可读（io），按空表继续: ${path}（${ioReason}）`)
            }
            return { entries: [], problemIo: 'io', ioReason, path }
          }
          const ioReason = error instanceof Error ? error.message : String(error)
          if (!warnedIo) {
            warnedIo = true
            console.warn(`[dsh-router] 模型能力级别文件不可读（io），按空表继续: ${path}（${ioReason}）`)
          }
          return { entries: [], problemIo: 'io', ioReason, path }
        }
        if (isEnoent(error)) return { entries: [], path }
        const ioReason = error instanceof Error ? error.message : String(error)
        if (!warnedIo) {
          warnedIo = true
          console.warn(`[dsh-router] 模型能力级别文件不可读（io），按空表继续: ${path}（${ioReason}）`)
        }
        return { entries: [], problemIo: 'io', ioReason, path }
      }
    },

    /**
     * 写入一条显式标签；level 为 null = 删该条回落预填/默认。进程内串行 → 读改写 →
     * 原子覆盖（失败删临时文件、旧文件不动）。corrupt/io 状态下拒绝（返回错误，
     * 不覆盖用户可能手改坏的文件）。形状不合法在入队前拒绝。
     */
    async set(input: { provider: string; model: string; level: ModelLevel | null }): Promise<ModelLevelsSetResult> {
      const pair = validatePair(input.provider, input.model)
      if (pair === undefined) {
        throw new CollaborationError('INVALID_INPUT', '提供方或模型名非法（空、超 200 字符或含路径分隔符）')
      }
      if (input.level !== null && !isModelLevel(input.level)) {
        throw new CollaborationError('INVALID_INPUT', `级别不在枚举: ${String(input.level)}`)
      }
      return enqueue(async () => {
        // 目录不存在时先建出来：锁文件也在这个目录里，先建才能抢锁（base 缺省 $DSH_HOME/model-levels，
        // 全新 DSH_HOME / 目录被删时第一次 set 不能 ENOENT）。父链符号链接防护仍在锁内、写前校验。
        await fs.mkdirp(join(path, '..'))
        // 整个「读-改-写」在文件锁内：跨实例（两个插件各持 store）的读改写互斥，
        // 不只是 rename 那一步——否则 A 读到旧内容后 B 写入，A 会用旧内容覆盖掉 B 的条目。
        return withFileLock(fs, `${path}.lock`, async () => {
        const current = await this.read()
        if (current.problem === 'corrupt') {
          throw new CollaborationError('CORRUPT_RECORD', `模型能力级别文件已损坏，拒绝写入以免覆盖: ${path}（删除该文件即可恢复）`)
        }
        if (current.problemIo === 'io') {
          throw new CollaborationError('IO_ERROR', `模型能力级别文件不可读，拒绝写入: ${path}${current.ioReason === undefined ? '' : `（${current.ioReason}）`}`)
        }
        // 从读到的显式表重建（保证未动过的其它条目原样保留、序列化稳定）。
        const levels = Object.create(null) as Record<string, Record<string, ModelLevel>>
        for (const entry of current.entries) {
          let table = levels[entry.provider]
          if (table === undefined) {
            table = Object.create(null) as Record<string, ModelLevel>
            levels[entry.provider] = table
          }
          table[entry.model] = entry.level
        }
        // 模型级写入（provider = `*`）时，无论设值还是清除，都先处理同模型旧行：
        // 读侧 exact > `*`，不清理的话旧精确行会盖住新值（或「已清除」的状态），「改完立刻生效」落空。
        if (pair.provider === MODEL_WIDE_PROVIDER) {
          const key = modelKey(pair.model)
          // 同一模型的 `*` 行只留一条：大小写不同的旧键归并到本次写法（否则读侧会看到两条同模型）。
          const wide = levels[MODEL_WIDE_PROVIDER]
          if (wide !== undefined) {
            for (const model of Object.keys(wide)) {
              if (model !== pair.model && modelKey(model) === key) delete wide[model]
            }
          }
          for (const provider of Object.keys(levels)) {
            if (provider === MODEL_WIDE_PROVIDER) continue
            const table = levels[provider]!
            for (const model of Object.keys(table)) {
              if (modelKey(model) === key || model === pair.model) delete table[model]
            }
            if (Object.keys(table).length === 0) delete levels[provider]
          }
        }
        if (input.level === null) {
          const table = levels[pair.provider]
          if (table !== undefined) {
            delete table[pair.model]
            if (Object.keys(table).length === 0) delete levels[pair.provider]
          }
        } else {
          let table = levels[pair.provider]
          if (table === undefined) {
            table = Object.create(null) as Record<string, ModelLevel>
            levels[pair.provider] = table
          }
          table[pair.model] = input.level
        }
        const file: ModelLevelsFile = { version: FILE_VERSION, levels }
        await guard.assertDirChain(path) // 父链符号链接防护：写前校验
        await fs.mkdirp(join(path, '..'))
        await writeFileAtomic(fs, path, serializeFile(file)) // 已在锁内，不加锁直接写
        return { entry: effectiveLevelOf(pair.provider, pair.model, input.level), file }
        })
      })
    },
  }
}

/** 生效级别纯函数：显式标签 > 预填 > 默认 medium。 */
export function effectiveLevelOf(
  provider: string,
  model: string,
  explicit: ModelLevel | null | undefined,
): ModelLevelEntry {
  if (explicit !== null && explicit !== undefined) {
    return { provider, model, level: explicit, source: 'explicit' }
  }
  const preset = presetLevel(provider, model)
  if (preset !== undefined) return { provider, model, level: preset, source: 'preset' }
  return { provider, model, level: 'medium', source: 'default' }
}
