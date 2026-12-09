import { describe, expect, it } from 'vitest'

import { createSlotKeeper, SLOT_IDLE_RELEASE_MS } from '../../src/collaboration/slot-keeper.ts'

function setup(options: { agents?: Map<string, { status: 'idle' | 'running' }>; clock?: { now: number } } = {}) {
  const agents = options.agents ?? new Map()
  const clock = options.clock ?? { now: 1_000_000 }
  const released: string[] = []
  const keeper = createSlotKeeper({
    agentOf: (childId) => agents.get(childId),
    now: () => clock.now,
    warn: () => undefined,
  })
  return { keeper, agents, clock, released }
}

describe('名额看护（每 30 分钟扫一次 / 空闲 5 分钟即回收）', () => {
  it('还在跑的会话不被回收，并刷新活动时间', () => {
    const { keeper, agents, clock } = setup()
    agents.set('c1', { status: 'running' })
    keeper.track({ childId: 'c1', provider: 'p1', model: 'm1', release: () => undefined })
    clock.now += SLOT_IDLE_RELEASE_MS * 10
    expect(keeper.sweep()).toEqual([])
    expect(keeper.size()).toBe(1)
  })

  it('空闲超过 5 分钟 → 回收', () => {
    const { keeper, agents, clock } = setup()
    agents.set('c1', { status: 'idle' })
    let released = 0
    keeper.track({ childId: 'c1', provider: 'p1', model: 'm1', release: () => { released += 1 } })
    clock.now += SLOT_IDLE_RELEASE_MS - 1
    expect(keeper.sweep()).toEqual([])
    clock.now += 2
    expect(keeper.sweep()).toEqual(['c1'])
    expect(released).toBe(1)
    expect(keeper.size()).toBe(0)
  })

  it('宿主注册表里已经没有这个会话 → 立刻回收（不管空闲多久）', () => {
    const { keeper, clock } = setup()
    let released = 0
    keeper.track({ childId: 'gone', provider: 'p1', model: 'm1', release: () => { released += 1 } })
    clock.now += 1
    expect(keeper.sweep()).toEqual(['gone'])
    expect(released).toBe(1)
  })

  it('markActive（投递/观察到 running）会把空闲计时清零', () => {
    const { keeper, agents, clock } = setup()
    agents.set('c1', { status: 'idle' })
    keeper.track({ childId: 'c1', provider: 'p1', model: 'm1', release: () => undefined })
    clock.now += SLOT_IDLE_RELEASE_MS - 1
    keeper.markActive('c1')
    clock.now += SLOT_IDLE_RELEASE_MS - 1
    expect(keeper.sweep()).toEqual([])
    clock.now += 2
    expect(keeper.sweep()).toEqual(['c1'])
  })

  it('释放是幂等的：正常路径已 forget 后，扫描不会再释放一次', () => {
    const { keeper, agents, clock } = setup()
    agents.set('c1', { status: 'idle' })
    let released = 0
    keeper.track({ childId: 'c1', provider: 'p1', model: 'm1', release: () => { released += 1 } })
    keeper.forget('c1')
    clock.now += SLOT_IDLE_RELEASE_MS * 2
    expect(keeper.sweep()).toEqual([])
    expect(released).toBe(1)
  })
})
