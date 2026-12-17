/**
 * 角色派发候选与角色 md 文件结构（角色围栏 / 职责正文）。
 *
 * 文件名 = 角色 ID（稳定，不随名称变）；文件内容：
 *
 *     <!-- dsh-router:role -->
 *     {"id":"<id>","name":"<角色名>"}
 *     <!-- /dsh-router:role -->
 *     <职责正文>
 *
 * 角色围栏缺省 = 旧格式文件（文件名当角色名），解析时按旧口径兼容，
 * 由一次性迁移改写成新格式。职责正文 = 角色围栏之后的切片；
 * 坏围栏是 INVALID_INPUT，不当成空职责。候选模型围栏已退役（派发按能力级别选模型），
 * 读到旧文件里的候选围栏时按职责正文的普通内容处理？——不：围栏行不是职责文本，
 * 读取时把 `<!-- dsh-router:models -->` 围栏整段剔除（不含进职责正文），不解析、不报错。
 */

import { createHash } from 'node:crypto'

import { CollaborationError } from './types.ts'

/** 一次派发的一个有序候选模型（provider + model 对，保存值是 trim 后的非空字符串）。 */
export interface RoleModelCandidate {
  provider: string
  model: string
}

/** 角色元数据围栏：记 id 与 name（文件名是 id，name 可变）。 */
export const ROLE_FENCE_START = '<!-- dsh-router:role -->'
export const ROLE_FENCE_END = '<!-- /dsh-router:role -->'

/** 已退役的候选模型围栏标记：读到就整段剔除，不再解析、不报错。 */
const LEGACY_MODEL_FENCE_START = '<!-- dsh-router:models -->'
const LEGACY_MODEL_FENCE_END = '<!-- /dsh-router:models -->'

export interface ParsedRoleDocument {
  /** 角色围栏里的 id（新格式）；旧格式文件缺省（调用方用文件名兜底）。 */
  id?: string
  /** 角色围栏里的 name（新格式）；旧格式文件缺省（调用方用文件名兜底）。 */
  name?: string
  description: string
}

/**
 * 按角色原始名称派生稳定 ID：同一名称永远得到同一 ID（改名不变）。
 * 形式是「名字的可读片段 + 名称哈希前 6 位」——可读片段方便用户认文件，
 * 哈希保证不同名字几乎不会撞；真撞了由存储层加后缀避让。
 */
export function deriveRoleId(name: string): string {
  const trimmed = name.trim()
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 6)
  const slug = trimmed
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\-_]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '')
  return `${slug === '' ? 'role' : slug}-${hash}`
}

/** 角色围栏块（写文件时放在最前面）。 */
export function roleFenceBlock(id: string, name: string): string {
  return `${ROLE_FENCE_START}\n${JSON.stringify({ id, name })}\n${ROLE_FENCE_END}\n`
}

interface TextLine {
  text: string
  start: number
}

function linesOf(text: string): TextLine[] {
  const lines: TextLine[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines.push({ text: text.slice(start, i), start })
      start = i + 1
    }
  }
  if (start < text.length) lines.push({ text: text.slice(start), start })
  return lines
}

function invalid(name: string, detail: string): CollaborationError {
  return new CollaborationError('INVALID_INPUT', `角色 ${name} 的文档无效：${detail}`)
}

/**
 * 剔除已退役的候选模型围栏：从起始标记行到结束标记行（含）整段删掉；
 * 缺结束标记时延伸到文件末尾。围栏行不是职责文本，不进 description。
 */
function stripLegacyModelsFence(text: string): string {
  const lines = linesOf(text)
  const startIndex = lines.findIndex((line) => line.text === LEGACY_MODEL_FENCE_START)
  if (startIndex < 0) return text
  const head = text.slice(0, lines[startIndex]!.start)
  // 围栏整段丢弃（缺结束标记时延伸到文末）；结束标记之后的内容照旧不进职责正文。
  return head
}

/** 读角色文件字节。fileBase 是文件名主干（新格式是 id，旧格式是角色名）。 */
export function parseRoleDocument(fileBase: string, text: string): ParsedRoleDocument {
  const lines = linesOf(text)
  let body = text
  let id: string | undefined
  let name: string | undefined
  const roleStart = lines.findIndex((line) => line.text === ROLE_FENCE_START)
  if (roleStart >= 0) {
    const roleEnd = lines.findIndex((line, index) => index > roleStart && line.text === ROLE_FENCE_END)
    if (roleEnd < 0) throw invalid(fileBase, '缺少角色围栏的结束标记')
    const payload = lines.slice(roleStart + 1, roleEnd).map((line) => line.text).join('\n').trim()
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch (error) {
      throw invalid(fileBase, `角色围栏不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw invalid(fileBase, '角色围栏必须是对象')
    }
    const record = parsed as { id?: unknown; name?: unknown }
    if (typeof record.id !== 'string' || record.id.trim() === '') throw invalid(fileBase, '角色围栏缺 id')
    if (typeof record.name !== 'string' || record.name.trim() === '') throw invalid(fileBase, '角色围栏缺 name')
    id = record.id.trim()
    name = record.name.trim()
    // 正文从角色围栏结束行之后开始（围栏本身不进入职责）。
    body = roleEnd + 1 < lines.length ? text.slice(lines[roleEnd + 1]!.start) : ''
  }
  const description = stripLegacyModelsFence(body)
  if (id === undefined) return { description }
  return { id, name, description }
}

/**
 * 写回文件字节。角色围栏在最前面（id + name），之后是职责正文。
 * 读出来的 description 再写回是稳定的。
 */
export function serializeRoleFile(input: {
  id: string
  name: string
  description: string
}): string {
  const head = roleFenceBlock(input.id, input.name)
  return `${head}${input.description}`
}

/**
 * 一次派发的候选：按 provider+NUL+model 去重（先出现者保留），再用**均匀洗牌**（Fisher–Yates）
 * 排成回退链顺序。洗牌后的顺序就是回退链顺序，派发时定死（之后的标签编辑不影响）。
 *
 * 随机源可注入（deps.random），缺席用 Math.random——只为让测试能钉死排列。
 */
export function shuffleCandidates(
  models: readonly RoleModelCandidate[] | undefined,
  random: () => number = Math.random,
): RoleModelCandidate[] {
  const deduped: RoleModelCandidate[] = []
  const seen = new Set<string>()
  const push = (candidate: RoleModelCandidate): void => {
    const key = `${candidate.provider}\0${candidate.model}`
    if (seen.has(key)) return
    seen.add(key)
    deduped.push({ provider: candidate.provider, model: candidate.model })
  }
  if (models !== undefined) {
    for (const candidate of models) push(candidate)
  }
  for (let i = deduped.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    if (!Number.isInteger(j) || j < 0 || j > i) continue // 坏随机源跳过该次交换
    const tmp = deduped[i]!
    deduped[i] = deduped[j]!
    deduped[j] = tmp
  }
  return deduped
}

/**
 * 按权重排出的候选顺序（权重 0 的候选被剔除）。
 *
 * 用途：取代原来的均匀洗牌——第一个元素就是本次派发用的模型，其余按加权次序留作回退链。
 * 权重键：`${provider}\0${modelLower}`（按家），回落到 `\0${modelLower}`（所有家共用）。
 * 概率口径：第一个元素被选中的概率 = 它的权重 / 全部候选权重之和。
 * random 注入便于测试（取 [0,1)）。
 */
export function weightedOrder(
  models: readonly RoleModelCandidate[] | undefined,
  weights: ReadonlyMap<string, number>,
  random: () => number = Math.random,
): RoleModelCandidate[] {
  const pool: Array<{ candidate: RoleModelCandidate; weight: number }> = []
  const seen = new Set<string>()
  for (const candidate of models ?? []) {
    const pairKey = `${candidate.provider}\0${candidate.model}`
    if (seen.has(pairKey)) continue
    seen.add(pairKey)
    const modelId = candidate.model.trim().toLowerCase()
    const weight = weights.get(`${candidate.provider}\0${modelId}`) ?? weights.get(`\0${modelId}`) ?? 5
    if (weight <= 0) continue
    pool.push({ candidate: { provider: candidate.provider, model: candidate.model }, weight })
  }
  const ordered: RoleModelCandidate[] = []
  while (pool.length > 0) {
    const total = pool.reduce((sum, item) => sum + item.weight, 0)
    let ticket = random() * total
    let index = pool.length - 1
    for (let i = 0; i < pool.length; i++) {
      ticket -= pool[i]!.weight
      if (ticket < 0) { index = i; break }
    }
    ordered.push(pool.splice(index, 1)[0]!.candidate)
  }
  return ordered
}
