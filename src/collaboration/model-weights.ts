/**
 * 模型选择权重（0–10 整数，默认 5，0 = 永不选）。
 *
 * 与能力级别的分工：级别决定「这次能从哪些模型里选」，权重决定「在同等可用的模型里谁更常被选中」。
 * 概率口径：某模型被选中的概率 = 它的权重 / 同批次可用模型的权重之和。
 *
 * 存储：<dataDir>/collaboration/model-weights.json，形状 { version: 1, weights: { [modelLower]: number } }。
 * 键按模型（不与 provider 绑定），与能力级别同一口径；原子写、串行队列，坏文件按空表继续。
 */
import { join } from 'node:path'

import { CollaborationError } from './types.ts'
import { modelKey } from './model-levels.ts'

export const DEFAULT_MODEL_WEIGHT = 5
export const MIN_MODEL_WEIGHT = 0
export const MAX_MODEL_WEIGHT = 10
export const MAX_WEIGHT_TOTAL = 10

const FILE_VERSION = 1
const FILE_RELATIVE = join('collaboration', 'model-weights.json')

export interface ModelWeightEntry {
  model: string
  weight: number
}

export interface ModelWeightsRead {
  path: string
  entries: ModelWeightEntry[]
  problem?: string
}

type ModelWeightsFile = { version: 1; weights: Record<string, number> }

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
  if (parsed['version'] !== FILE_VERSION) throw new CollaborationError('CORRUPT_RECORD', `权重文件版本不是 ${FILE_VERSION}`)
  const weights = parsed['weights']
  if (!isPlainRecord(weights)) throw new CollaborationError('CORRUPT_RECORD', '权重文件的 weights 不是对象')
  const out: Record<string, number> = Object.create(null)
  for (const [rawModel, value] of Object.entries(weights)) {
    const model = rawModel.trim()
    if (model === '' || model.length > 200) throw new CollaborationError('CORRUPT_RECORD', `权重文件模型名非法: ${rawModel}`)
    if (!isModelWeight(value)) throw new CollaborationError('CORRUPT_RECORD', `权重文件权重不在 0–10: ${rawModel}`)
    out[modelKey(model)] = value
  }
  return { version: FILE_VERSION, weights: out }
}

function serializeFile(file: ModelWeightsFile): string {
  const weights: Record<string, number> = Object.create(null)
  for (const model of Object.keys(file.weights).sort()) weights[model] = file.weights[model]!
  return `${JSON.stringify({ version: FILE_VERSION, weights }, null, 2)}\n`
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
      if (code === 'ENOENT') return { file: { version: FILE_VERSION, weights: Object.create(null) } }
      return { file: { version: FILE_VERSION, weights: Object.create(null) }, problem: `读取失败: ${String((error as Error)?.message ?? error)}` }
    }
    try {
      return { file: parseFile(text) }
    } catch (error) {
      return { file: { version: FILE_VERSION, weights: Object.create(null) }, problem: error instanceof Error ? error.message : String(error) }
    }
  }

  return {
    path,
    async read(): Promise<ModelWeightsRead> {
      const { file, problem } = await readFile()
      const entries = Object.keys(file.weights).sort().map((model) => ({ model, weight: file.weights[model]! }))
      return { path, entries, ...(problem === undefined ? {} : { problem }) }
    },
    /** 写一条权重；weight 为 null = 删除（回到默认 5）。 */
    async set(input: { model: string; weight: number | null }): Promise<ModelWeightEntry> {
      const model = input.model.trim()
      if (model === '') throw new CollaborationError('INVALID_INPUT', 'model 必填')
      if (input.weight !== null && !isModelWeight(input.weight)) {
        throw new CollaborationError('INVALID_INPUT', `权重须为 ${MIN_MODEL_WEIGHT}–${MAX_MODEL_WEIGHT} 的整数或 null`)
      }
      return enqueue(async () => {
        const { file } = await readFile()
        const key = modelKey(model)
        if (input.weight === null) delete file.weights[key]
        else file.weights[key] = input.weight
        const { writeFile, rename, mkdir } = await import('node:fs/promises')
        const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
        await mkdir(join(path, '..'), { recursive: true })
        await writeFile(tmp, serializeFile(file), 'utf8')
        await rename(tmp, path)
        return { model, weight: input.weight ?? DEFAULT_MODEL_WEIGHT }
      })
    },
  }
}

/** 权重表（模型 → 权重）：缺省一律 DEFAULT_MODEL_WEIGHT。 */
export function weightOf(model: string, weights: ReadonlyMap<string, number>): number {
  const explicit = weights.get(modelKey(model))
  return explicit === undefined ? DEFAULT_MODEL_WEIGHT : explicit
}
