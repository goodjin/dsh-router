/**
 * 同一根任务树活跃下属总并发门（Router 自管，默认 10）单元测试。
 *
 * 覆盖：按可信根树标识分桶与释放幂等、默认/非法配置、宿主硬上限截低后的实际生效值、
 * 宿主在跑数（含 continue 唤醒）与插件占额取较大值、childId 绑定/已活跃判定（continue
 * 不重复占用）、拒绝说明与诊断字段（配置 10 / 宿主 8 / 实际生效 8 时明确写出，不静默）。
 */

import { describe, expect, it } from 'vitest'

import {
  DEFAULT_MAX_ACTIVE_DESCENDANTS,
  activeDescendantDiagnostic,
  activeDescendantLimitMessage,
  createActiveDescendantGate,
  effectiveActiveDescendantsLimit,
  normalizeMaxActiveDescendants,
} from '../../src/collaboration/active-descendants.ts'

describe('active-descendants — 配置与实际生效上限', () => {
  it('默认 10；合法非负整数原样返回；非法值报 INVALID_INPUT', () => {
    expect(DEFAULT_MAX_ACTIVE_DESCENDANTS).toBe(10)
    expect(normalizeMaxActiveDescendants(undefined)).toBe(10)
    expect(normalizeMaxActiveDescendants(1)).toBe(1)
    expect(normalizeMaxActiveDescendants(10)).toBe(10)
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '10', null]) {
      expect(() => normalizeMaxActiveDescendants(bad), String(bad)).toThrowError(/maxActiveDescendants/)
    }
  })

  it('实际生效 = min(Router 配置, 宿主单树容量上限)；宿主上限缺失/非法时按配置', () => {
    expect(effectiveActiveDescendantsLimit({ configured: 10 })).toBe(10)
    expect(effectiveActiveDescendantsLimit({ configured: 10, hostLimit: 8 })).toBe(8)
    expect(effectiveActiveDescendantsLimit({ configured: 10, hostLimit: 20 })).toBe(10)
    expect(effectiveActiveDescendantsLimit({ configured: 10, hostLimit: 0 })).toBe(10)
    expect(effectiveActiveDescendantsLimit({ configured: 10, hostLimit: Number.NaN })).toBe(10)
  })

  it('诊断只在宿主硬上限低于配置时出现，带 configured/hostLimit/effective', () => {
    expect(activeDescendantDiagnostic({ configured: 10, hostLimit: 8 })).toEqual({ configured: 10, hostLimit: 8, effective: 8 })
    expect(activeDescendantDiagnostic({ configured: 10, hostLimit: 10 })).toBeUndefined()
    expect(activeDescendantDiagnostic({ configured: 10, hostLimit: 20 })).toBeUndefined()
    expect(activeDescendantDiagnostic({ configured: 10 })).toBeUndefined()
  })

  it('拒绝说明：普通上限点明配置；宿主截低时写明宿主硬上限与生效值、未改宿主全局设置', () => {
    const plain = activeDescendantLimitMessage({ rootSessionId: 'root-1', active: 10, limits: { configured: 10 } })
    expect(plain).toContain('同一根任务树（root-1）当前已有 10 个活跃下属')
    expect(plain).toContain('已达并发上限 10')
    expect(plain).toContain('Router 配置上限 10')

    const capped = activeDescendantLimitMessage({ rootSessionId: 'root-1', active: 8, limits: { configured: 10, hostLimit: 8 } })
    expect(capped).toContain('已达并发上限 8')
    expect(capped).toContain('宿主单树容量硬上限为 8')
    expect(capped).toContain('低于 Router 配置的 10')
    expect(capped).toContain('实际生效上限为 8')
    expect(capped).toContain('未改宿主全局设置')
  })
})

describe('active-descendants — 按根会话计数与释放', () => {
  it('同名根会话占额、释放幂等、清零后删除桶', () => {
    const gate = createActiveDescendantGate()
    const limits = { configured: 2 }
    expect(gate.hasRoom('root-1', limits)).toBe(true)
    const slotA = gate.acquire('root-1', limits)
    const slotB = gate.acquire('root-1', limits)
    expect(gate.activeOf('root-1')).toBe(2)
    expect(gate.hasRoom('root-1', limits)).toBe(false)
    expect(gate.activeOf('root-2')).toBe(0)
    expect(gate.snapshot()).toEqual({ 'root-1': 2 })

    slotA.release()
    slotA.release() // 幂等：重复释放不会多减
    expect(gate.activeOf('root-1')).toBe(1)
    expect(gate.hasRoom('root-1', limits)).toBe(true)

    slotB.release()
    expect(gate.activeOf('root-1')).toBe(0)
    expect(gate.snapshot()).toEqual({})
  })

  it('满时 acquire 抛 INVALID_INPUT；宿主硬上限参与判定', () => {
    const gate = createActiveDescendantGate()
    const slot = gate.acquire('root-1', { configured: 10, hostLimit: 1 })
    expect(gate.hasRoom('root-1', { configured: 10, hostLimit: 1 })).toBe(false)
    expect(() => gate.acquire('root-1', { configured: 10, hostLimit: 1 })).toThrowError(/宿主单树容量硬上限为 1/)
    slot.release()
    expect(gate.hasRoom('root-1', { configured: 10, hostLimit: 1 })).toBe(true)
  })

  it('宿主在跑数（含 continue 唤醒的既有子会话）与插件计数取较大值判定；拒绝后不虚增插件计数', () => {
    const gate = createActiveDescendantGate()
    // 宿主报 2 个在跑（例如 1 个插件派发 + 1 个 continue 唤醒），配置上限 2 → 已满。
    expect(gate.hasRoom('root-1', { configured: 2, hostLimit: 8, hostRunning: 2 })).toBe(false)
    expect(() => gate.acquire('root-1', { configured: 2, hostLimit: 8, hostRunning: 2 })).toThrowError(/当前已有 2 个活跃下属/)
    expect(gate.activeOf('root-1')).toBe(0)
    // 未满时 acquire 只加插件自己的计数；宿主在跑数较高不虚增计数。
    const slot = gate.acquire('root-1', { configured: 5, hostLimit: 8, hostRunning: 2 })
    expect(gate.activeOf('root-1')).toBe(1)
    expect(gate.activeCount('root-1', { configured: 5, hostLimit: 8, hostRunning: 2 })).toBe(2)
    expect(gate.hasRoom('root-1', { configured: 5, hostLimit: 8, hostRunning: 2 })).toBe(true)
    slot.release()
    expect(gate.activeOf('root-1')).toBe(0)
    // 非法 hostRunning 忽略，按插件计数。
    expect(gate.hasRoom('root-1', { configured: 1, hostRunning: -1 })).toBe(true)
  })

  it('不同根会话独立占额；clear 清空全部', () => {
    const gate = createActiveDescendantGate()
    const limits = { configured: 10 }
    const r1 = gate.acquire('root-1', limits)
    const r2 = gate.acquire('root-2', limits)
    expect(gate.snapshot()).toEqual({ 'root-1': 1, 'root-2': 1 })
    r1.release()
    expect(gate.snapshot()).toEqual({ 'root-2': 1 })
    gate.clear()
    expect(gate.snapshot()).toEqual({})
    r2.release() // 清空后迟到的释放不产生负计数
    expect(gate.snapshot()).toEqual({})
  })
})

describe('active-descendants — childId 绑定与已活跃判定（continue 不重复占用）', () => {
  it('acquire 可带 childId；bindChild 后 isActive 仅对该根成立；release 后不再活跃', () => {
    const gate = createActiveDescendantGate()
    const limits = { configured: 2 }
    const byAcquire = gate.acquire('root-1', limits, 'child-a')
    const byBind = gate.acquire('root-1', limits)
    byBind.bindChild('child-b')
    expect(byAcquire.childId).toBe('child-a')
    expect(byBind.childId).toBe('child-b')
    expect(gate.isActive('root-1', 'child-a')).toBe(true)
    expect(gate.isActive('root-1', 'child-b')).toBe(true)
    expect(gate.isActive('root-2', 'child-a')).toBe(false)
    expect(gate.isActive('root-1', 'unknown')).toBe(false)

    byAcquire.release()
    expect(gate.isActive('root-1', 'child-a')).toBe(false)
    expect(gate.isActive('root-1', 'child-b')).toBe(true)
    byBind.release()
    expect(gate.isActive('root-1', 'child-b')).toBe(false)
    expect(gate.snapshot()).toEqual({})
  })

  it('bindChild 幂等、空值忽略、已释放忽略；同一 childId 已有别的活跃名额时不覆盖', () => {
    const gate = createActiveDescendantGate()
    const one = gate.acquire('root-1', { configured: 5 }, 'child-1')
    one.bindChild('child-1')
    expect(gate.activeOf('root-1')).toBe(1)
    one.bindChild('')
    expect(one.childId).toBe('child-1')

    // 另一个名额尝试绑同一个已活跃 childId：不覆盖，原映射仍指向 one。
    const two = gate.acquire('root-1', { configured: 5 })
    two.bindChild('child-1')
    expect(two.childId).toBeUndefined()
    expect(gate.isActive('root-1', 'child-1')).toBe(true)
    one.release()
    expect(gate.isActive('root-1', 'child-1')).toBe(false) // 映射仍属 one，随 one 释放

    // 已释放名额不能再绑定。
    const three = gate.acquire('root-1', { configured: 5 })
    three.release()
    three.bindChild('child-3')
    expect(gate.isActive('root-1', 'child-3')).toBe(false)
    two.release()
  })
})
