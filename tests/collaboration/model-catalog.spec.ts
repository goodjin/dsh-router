/**
 * 模型目录判定（model-catalog.ts）测试：唯一口径的两层——
 *  - modelListed：取数（listProviders / listModels，抛错 / 非数组 / provider 不在名单都算判不了）+ 判定；
 *  - judgeListed：判定核心（接受**预取**数据）。dispatch.ts 的 filterByCatalog 带缓存逐候选走它，
 *    modelListed 取完数据也走它——一致性测试断言同一批场景里两者结果一致，这是「判定只有一份」的证据。
 */

import { describe, expect, it } from 'vitest'

import { buildCatalogFromLlm, judgeListed, modelListed, providerListed, type ModelListedLlm, type ModelListed } from '../../src/collaboration/model-catalog.ts'

/** 目录查询面的行为设定：providers / models 各自正常返回、抛错或返回非数组。 */
type Listing = {
  providers: Array<{ id: string }> | 'throw' | 'not-array'
  models: Array<{ id: string }> | 'throw' | 'not-array'
}

/** 构造一个目录查询面：modelListed 调用期间把取到的数据记下来，供 judgeListed 用同一份数据复判。 */
function face(listing: Listing, provider: string): {
  llm: ModelListedLlm
  providers: () => ReadonlyArray<{ id: string }> | undefined
  models: () => ReadonlyArray<{ id: string }> | undefined
} {
  let providers: ReadonlyArray<{ id: string }> | undefined
  let models: ReadonlyArray<{ id: string }> | undefined
  const llm: ModelListedLlm = {
    async listProviders() {
      if (listing.providers === 'throw') throw new Error('providers down')
      if (listing.providers === 'not-array') return {} as never
      providers = listing.providers
      return providers
    },
    async listModels(p: string) {
      if (p !== provider) throw new Error(`unexpected provider: ${p}`)
      if (listing.models === 'throw') throw new Error('models down')
      if (listing.models === 'not-array') return {} as never
      models = listing.models
      return models
    },
  }
  return { llm, providers: () => providers, models: () => models }
}

/** 一批场景：modelListed 与 judgeListed 必须给出同一个判定（判定只有一份）。 */
const scenarios: Array<{ name: string; listing: Listing; provider: string; model: string; expected: ModelListed }> = [
  { name: 'provider 与 model 都在 → present', listing: { providers: [{ id: 'p1' }], models: [{ id: 'm1' }] }, provider: 'p1', model: 'm1', expected: 'present' },
  { name: 'provider 在、model 不在清单 → missing', listing: { providers: [{ id: 'p1' }], models: [{ id: 'other' }] }, provider: 'p1', model: 'm1', expected: 'missing' },
  { name: 'listProviders 抛错 → unreadable', listing: { providers: 'throw', models: [{ id: 'm1' }] }, provider: 'p1', model: 'm1', expected: 'unreadable' },
  { name: 'listProviders 非数组 → unreadable', listing: { providers: 'not-array', models: [{ id: 'm1' }] }, provider: 'p1', model: 'm1', expected: 'unreadable' },
  { name: 'provider 不在名单 → unreadable', listing: { providers: [{ id: 'other' }], models: [{ id: 'm1' }] }, provider: 'p1', model: 'm1', expected: 'unreadable' },
  { name: 'listModels 抛错 → unreadable', listing: { providers: [{ id: 'p1' }], models: 'throw' }, provider: 'p1', model: 'm1', expected: 'unreadable' },
  { name: 'listModels 非数组 → unreadable', listing: { providers: [{ id: 'p1' }], models: 'not-array' }, provider: 'p1', model: 'm1', expected: 'unreadable' },
]

describe('model-catalog 目录判定（唯一口径）', () => {
  it('judgeListed：present / missing / unreadable 各分支（预取数据 undefined = 判不了）', () => {
    const providers = [{ id: 'p1' }, { id: 'p2' }]
    const models = [{ id: 'm1' }, { id: 'm2' }]
    expect(judgeListed(providers, models, 'p1', 'm1')).toBe('present')
    expect(judgeListed(providers, models, 'p1', 'gone')).toBe('missing')
    expect(judgeListed(providers, undefined, 'p1', 'm1')).toBe('unreadable')
    expect(judgeListed(undefined, models, 'p1', 'm1')).toBe('unreadable')
    expect(judgeListed(providers, models, 'nope', 'm1')).toBe('unreadable')
  })

  it('modelListed 与 judgeListed 在同一批场景结果一致（判定只有一份）', async () => {
    for (const s of scenarios) {
      const f = face(s.listing, s.provider)
      const viaModelListed = await modelListed(f.llm, s.provider, s.model)
      const viaJudge = judgeListed(f.providers(), f.models(), s.provider, s.model)
      expect(viaModelListed, s.name).toBe(s.expected)
      expect(viaJudge, `${s.name}（judgeListed）`).toBe(s.expected)
    }
  })

  it('modelListed：llm 缺席或方法缺失 → unreadable，不发任何查询', async () => {
    expect(await modelListed(undefined, 'p1', 'm1')).toBe('unreadable')
    expect(await modelListed({} as ModelListedLlm, 'p1', 'm1')).toBe('unreadable')
  })

  it('provider 不在名单 → 不查该 provider 的清单（取数短路，filterByCatalog 同用 providerListed）', async () => {
    let modelQueries = 0
    const llm: ModelListedLlm = {
      async listProviders() {
        return [{ id: 'p1' }]
      },
      async listModels() {
        modelQueries += 1
        return [{ id: 'm1' }]
      },
    }
    expect(await modelListed(llm, 'nope', 'm1')).toBe('unreadable')
    expect(modelQueries).toBe(0)
  })

  it('providerListed：名单缺失 / provider 缺席都算不在，同 provider 在则真', () => {
    expect(providerListed(undefined, 'p1')).toBe(false)
    expect(providerListed([{ id: 'p1' }], 'p1')).toBe(true)
    expect(providerListed([{ id: 'p1' }], 'p2')).toBe(false)
    expect(providerListed([{ id: 'p1' }, { id: 'p2' }], 'p2')).toBe(true)
  })
})

describe('buildCatalogFromLlm — 目录面缺席时用 llm 现拼目录', () => {
  it('把 listProviders + listModels 拼成与 modelCatalog() 同形状的结果', async () => {
    const llm = {
      listProviders: async () => [{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }],
      listModels: async (provider: string) => (provider === 'p1' ? [{ id: 'm1' }, { id: 'm2' }] : []),
    }
    const built = await buildCatalogFromLlm(llm)
    expect(built.routableProviders).toEqual(['p1', 'p2'])
    // 没有模型的 provider 不进 groups（与宿主 modelCatalog() 的口径一致）
    expect(built.groups).toEqual([{ id: 'p1', name: 'p1', models: [{ id: 'm1', name: 'm1' }, { id: 'm2', name: 'm2' }] }])
    expect(built.failures).toEqual([])
  })

  it('单个 provider 的清单读失败只跳过它，不让整份目录失败', async () => {
    const llm = {
      listProviders: async () => [{ id: 'p1' }, { id: 'p2' }],
      listModels: async (provider: string) => {
        if (provider === 'p2') throw new Error('boom')
        return [{ id: 'm1' }]
      },
    }
    const built = await buildCatalogFromLlm(llm)
    expect(built.groups.map((group) => group.id)).toEqual(['p1'])
  })

  it('listProviders 抛错 → 整体抛出（派发据此报「目录读不到」而不是「没有模型」）', async () => {
    await expect(buildCatalogFromLlm({ listProviders: async () => { throw new Error('down') }, listModels: async () => [] })).rejects.toThrow()
  })
})
