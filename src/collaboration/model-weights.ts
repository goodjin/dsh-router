/**
 * 模型选择权重（0–10 整数，默认 5，0 = 永不选）。
 *
 * 与能力级别的分工：级别决定「这次能从哪些模型里选」，权重决定「在同等可用的模型里谁更常被选中」。
 * 概率口径：某模型被选中的概率 = 它的权重 / 同批次可用模型的权重之和。
 *
 * 口径（2026-12-09 用户修正）：权重**按 provider + model**，同一模型在不同家可以不同；
 * 能力级别仍按模型（改一处、所有相同模型跟着变）。
 *
 * 存储：<dataDir>/collaboration/model-weights.json
 *   v2（当前）：{ version: 2, weights: { provider: { model: 0-10 } }, modelWide?: { model: 0-10 } }
 *   v1（旧）：{ version: 1, weights: { model: 0-10 } } —— 读成「所有家共用」的 modelWide，继续生效。
 * 原子写、串行队列，坏文件按空表继续。
 */
import { join } from 'node:path'

import { CollaborationError } from './types.ts'
import { modelKey } from './model-levels.ts'

export const DEFAULT_MODEL_WEIGHT = 5
export const MIN_MODEL_WEIGHT = 0
export const MAX_MODEL_WEIGHT = 10
export const MAX_WEIGHT_TOTAL = 10

const FILE_VERSION = 2
const FILE_RELATIVE = join('collaboration', 'model-weights.json')

export interface ModelWeightEntry {
  /** 空串 = 模型级（旧 v1 数据或「所有家共用」的默认）。 */
  provider: string
  model: string
  weight: number
}

export interface ModelWeightsRead {
  path: string
  entries: ModelWeightEntry[]
  problem?: string
}

type ModelWeightsFile = { version: 2; weights: Record<string, Record<string, number>>; modelWide: Record<string, number> }

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 权重是否合法：0–10 的整数。 */
export function isModelWeight(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_MODEL_WEIGHT && value <= MAX_MODEL_WEIGHT
}

function parseFile(text: string): ModelWeightsFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new CollaborationError('CORRUPT_RECORD', '权重文件不是合法 JSON')
  }
  if (!isPlainRecord(parsed)) throw new CollaborationError('CORRUPT_RECORD', '权重文件不是对象')
  const version = parsed['version']
  const weightsRaw = parsed['weights']
  if (!isPlainRecord(weightsRaw)) throw new CollaborationError('CORRUPT_RECORD', '权重文件的 weights 不是对象')
  const pairs: Record<string, Record<string, number>> = Object.create(null)
  const modelWide: Record<string, number> = Object.create(null)
  if (version === 1) {
    // 旧格式：一条记录代表「这个模型」，对所有家生效。
    for (const [rawModel, value] of Object.entries(weightsRaw)) {
      const model = rawModel.trim()
      if (model === '' || model.length > 200) throw new CollaborationError('CORRUPT_RECORD', `权重文件模型名非法: ${rawModel}`)
      if (!isModelWeight(value)) throw new CollaborationError('CORRUPT_RECORD', `权重文件权重不在 0–10: ${rawModel}`)
      modelWide[modelKey(model)] = value
    }
    return { version: 2, weights: pairs, modelWide }
  }
  if (version !== 2) throw new CollaborationError('CORRUPT_RECORD', `权重文件版本不认识: ${String(version)}`)
  for (const [provider, table] of Object.entries(weightsRaw)) {
    const providerId = provider.trim()
    if (providerId === '') continue
    if (!isPlainRecord(table)) throw new CollaborationError('CORRUPT_RECORD', `权重文件 ${providerId} 下的表不是对象`)
    const models: Record<string, number> = Object.create(null)
    for (const [rawModel, value] of Object.entries(table)) {
      const model = rawModel.trim()
      if (model === '' || model.length > 200) throw new CollaborationError('CORRUPT_RECORD', `权重文件模型名非法: ${providerId}/${rawModel}`)
      if (!isModelWeight(value)) throw new CollaborationError('CORRUPT_RECORD', `权重文件权重不在 0–10: ${providerId}/${rawModel}`)
      models[modelKey(model)] = value
    }
    if (Object.keys(models).length > 0) pairs[providerId] = models
  }
  const wideRaw = parsed['modelWide']
  if (isPlainRecord(wideRaw)) {
    for (const [rawModel, value] of Object.entries(wideRaw)) {
      const model = rawModel.trim()
      if (model === '' || !isModelWeight(value)) continue
      modelWide[modelKey(model)] = value
    }
  }
  return { version: 2, weights: pairs, modelWide }
}

function serializeFile(file: ModelWeightsFile): string {
  const weights: Record<string, Record<string, number>> = Object.create(null)
  for (const provider of Object.keys(file.weights).sort()) {
    const table = file.weights[provider]!
    const sorted: Record<string, number> = Object.create(null)
    for (const model of Object.keys(table).sort()) sorted[model] = table[model]!
    if (Object.keys(sorted).length > 0) weights[provider] = sorted
  }
  const modelWide: Record<string, number> = Object.create(null)
  for (const model of Object.keys(file.modelWide).sort()) modelWide[model] = file.modelWide[model]!
  return `${JSON.stringify({ version: 2, weights, ...(Object.keys(modelWide).length === 0 ? {} : { modelWide }) }, null, 2)}\n`
}

function emptyFile(): ModelWeightsFile {
  return { version: FILE_VERSION, weights: Object.create(null), modelWide: Object.create(null) }
}

export function createModelWeightsStore(dataDir: string) {
  const path = join(dataDir, FILE_RELATIVE)
  let writeChain: Promise<unknown> = Promise.resolve()
  const enqueue = <T,>(task: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(task, task)
    writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  const readFile = async (): Promise<{ file: ModelWeightsFile; problem?: string }> => {
    const { readFile: read } = await import('node:fs/promises')
    let text: string
    try {
      text = await read(path, 'utf8')
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'ENOENT') return { file: emptyFile() }
      return { file: emptyFile(), problem: `读取失败: ${String((error as Error)?.message ?? error)}` }
    }
    try {
      return { file: parseFile(text) }
    } catch (error) {
      return { file: emptyFile(), problem: error instanceof Error ? error.message : String(error) }
    }
  }

  return {
    path,
    async read(): Promise<ModelWeightsRead> {
      const { file, problem } = await readFile()
      const entries: ModelWeightEntry[] = []
      for (const provider of Object.keys(file.weights).sort()) {
        const table = file.weights[provider]!
        for (const model of Object.keys(table).sort()) entries.push({ provider, model, weight: table[model]! })
      }
      for (const model of Object.keys(file.modelWide).sort()) entries.push({ provider: '', model, weight: file.modelWide[model]! })
      return { path, entries, ...(problem === undefined ? {} : { problem }) }
    },
    /**
     * 写一条权重。provider 给了 → 只改这家；provider 省略/空串 → 改「所有家共用」的模型级默认
     * （旧 v1 数据走这条）。weight 为 null = 删除该条（回到默认 5）。
     */
    async set(input: { provider?: string | null; model: string; weight: number | null }): Promise<ModelWeightEntry> {
      const model = input.model.trim()
      const provider = (input.provider ?? '').trim()
      if (model === '') throw new CollaborationError('INVALID_INPUT', 'model 必填')
      if (input.weight !== null && !isModelWeight(input.weight)) {
        throw new CollaborationError('INVALID_INPUT', `权重须为 ${MIN_MODEL_WEIGHT}–${MAX_MODEL_WEIGHT} 的整数或 null`)
      }
      return enqueue(async () => {
        const { file } = await readFile()
        const key = modelKey(model)
        const table: Record<string, number> = provider === ''
          ? file.modelWide
          : (file.weights[provider] ??= Object.create(null))
        if (input.weight === null) {
          delete table[key]
          if (provider !== '' && Object.keys(table).length === 0) delete file.weights[provider]
        } else {
          table[key] = input.weight
        }
        const { writeFile, rename, mkdir } = await import('node:fs/promises')
        const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
        await mkdir(join(path, '..'), { recursive: true })
        await writeFile(tmp, serializeFile(file), 'utf8')
        await rename(tmp, path)
        return { provider, model, weight: input.weight ?? DEFAULT_MODEL_WEIGHT }
      })
    },
  }
}

/**
 * 取某个 (provider, model) 的权重：先认这家的显式值，再认「所有家共用」的模型级值，最后默认 5。
 * 键口径：`${provider}\0${modelLower}`（模型级用空 provider）。
 */
export function weightOf(provider: string, model: string, weights: ReadonlyMap<string, number>): number {
  const key = modelKey(model)
  const exact = weights.get(`${provider}\0${key}`)
  if (exact !== undefined) return exact
  const wide = weights.get(`\0${key}`)
  return wide === undefined ? DEFAULT_MODEL_WEIGHT : wide
}

/** 把 read() 的条目拍成查找表（键同 weightOf）。 */
export function weightIndex(entries: ReadonlyArray<ModelWeightEntry>): Map<string, number> {
  return new Map(entries.map((entry) => [`${entry.provider}\0${modelKey(entry.model)}`, entry.weight]))
}
