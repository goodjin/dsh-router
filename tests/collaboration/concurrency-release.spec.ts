import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildDispatchTool } from '../../src/collaboration/dispatch.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'
import { createRoleStore } from '../../src/collaboration/roles.ts'
import { createProviderConcurrencyGate } from '../../src/collaboration/provider-concurrency.ts'

const roots: string[] = []
afterEach(async () => { for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true }) })

async function deps(): Promise<{ records: ReturnType<typeof createRecordStore>; roles: ReturnType<typeof createRoleStore> }> {
  const dir = await mkdtemp(join(tmpdir(), 'router-conc-'))
  roots.push(dir)
  return { records: createRecordStore(dir), roles: createRoleStore(dir) }
}

const catalog = () => ({
  modelCatalog: async () => ({
    routableProviders: ['p1'],
    groups: [{ id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }] }],
    failures: [],
  }),
})

describe('并发名额的占用与释放', () => {
  it('派发成功即占一个名额；子会话落定（result 兑现）后释放', async () => {
    const { records, roles } = await deps()
    await roles.save({ name: '执行者', description: '做事。' })
    const gate = createProviderConcurrencyGate({ default: 1 })
    let settle: (() => void) | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      modelCatalog: catalog,
      concurrency: gate,
      subagents: {
        async startActivation() {
          return { childId: 'c1', result: new Promise<void>((resolve) => { settle = () => resolve() }) }
        },
      },
    })
    await tool.execute({ rootSessionId: 'r', role: '执行者', task: '任务', mode: 'spawn', taskTitle: 't' }, { agent: { id: 'parent', session: 'p' } })
    expect(gate.activeOf('p1')).toBe(1)
    expect(gate.hasRoom('p1')).toBe(false)
    settle!()
    await Promise.resolve()
    await Promise.resolve()
    expect(gate.activeOf('p1')).toBe(0)
  })

  it('子会话失败（result 拒绝）同样释放名额', async () => {
    const { records, roles } = await deps()
    await roles.save({ name: '执行者', description: '做事。' })
    const gate = createProviderConcurrencyGate({ default: 1 })
    let fail: ((error: Error) => void) | undefined
    const tool = buildDispatchTool({
      records,
      roles,
      modelCatalog: catalog,
      concurrency: gate,
      subagents: {
        async startActivation() {
          return { childId: 'c2', result: new Promise<void>((_resolve, reject) => { fail = (error) => reject(error) }) }
        },
      },
    })
    await tool.execute({ rootSessionId: 'r', role: '执行者', task: '任务', mode: 'spawn', taskTitle: 't' }, { agent: { id: 'parent', session: 'p' } })
    expect(gate.activeOf('p1')).toBe(1)
    fail!(new Error('boom'))
    await Promise.resolve()
    await Promise.resolve()
    expect(gate.activeOf('p1')).toBe(0)
  })

  it('宿主不返回结果承诺（老宿主）→ 启动即释放，名额不会漏不回来', async () => {
    const { records, roles } = await deps()
    await roles.save({ name: '执行者', description: '做事。' })
    const gate = createProviderConcurrencyGate({ default: 1 })
    const tool = buildDispatchTool({
      records,
      roles,
      modelCatalog: catalog,
      concurrency: gate,
      subagents: { async startActivation() { return { childId: 'c3' } } },
    })
    await tool.execute({ rootSessionId: 'r', role: '执行者', task: '任务', mode: 'spawn', taskTitle: 't' }, { agent: { id: 'parent', session: 'p' } })
    expect(gate.activeOf('p1')).toBe(0)
  })

  it('该家跑满 → 跳过它换别家；全满才拒绝并点名', async () => {
    const { records, roles } = await deps()
    await roles.save({ name: '执行者', description: '做事。' })
    const gate = createProviderConcurrencyGate({ default: 1 })
    gate.acquire('p1') // p1 占满
    const tool = buildDispatchTool({
      records,
      roles,
      concurrency: gate,
      modelCatalog: () => ({
        modelCatalog: async () => ({
          routableProviders: ['p1', 'p2'],
          groups: [
            { id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }] },
            { id: 'p2', name: 'P2', models: [{ id: 'm2', name: 'M2' }] },
          ],
          failures: [],
        }),
      }),
      subagents: { async startActivation() { return { childId: 'c4', result: Promise.resolve() } } },
    })
    const result = await tool.execute({ rootSessionId: 'r', role: '执行者', task: '任务', mode: 'spawn', taskTitle: 't' }, { agent: { id: 'parent', session: 'p' } }) as { model?: { provider: string } }
    expect(result.model?.provider).toBe('p2')
  })
})
