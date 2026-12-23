/**
 * profile 重述校验测试（2026-12-23 事故固化）。
 *
 * 现场：桌面 profile 的 cordis.patch.yml 重述了 dsh-router 预设，但还按方案 A 带着 persona
 * `complete: true`；方案 B 的 context 行（新构建产物）在同一预设里注册唯一 complete 段
 * `router-rules`。宿主装配时两条 complete 段直接抛
 * `multiple complete prompt sections are active: "deployment:persona-prefix", "router-rules"`，
 * 该预设下所有会话每一轮都失败（当日四个会话同时复现）。
 *
 * 本文件钉住校验器的判定口径：只揪「会炸的」（挂 router 规则行的预设里出现第二条
 * complete 段、重述缺规则行、重复预设行），milestone/minimal 等无关预设的 complete:true
 * 人设不受牵连；缺 persona / 文本漂移 / 残留 pruner 只提醒不挡门禁。
 */

import { describe, expect, it } from 'vitest'

import { checkProfileRestatement } from '../src/host/presets/profile-restatement.ts'

/* ────────────────────────── 造行小工具 ────────────────────────── */

const REPO_PERSONA =
  '你是 DSH Router 协作环境中的一个会话：协作规则在本会话开始时已固定注入系统提示词（根会话得到 Router 手册与角色目录，子会话得到自己的角色与职责），按注入的规则行事。'

function personaRow(complete?: boolean, prefix = REPO_PERSONA): Record<string, unknown> {
  const config: Record<string, unknown> = { prefix }
  if (complete !== undefined) config.complete = complete
  return { id: 'persona', name: '@deepseek-ai/dsh-persona', config }
}

function routerContextRow(): Record<string, unknown> {
  return { id: 'router-context', name: '@goodjin2/dsh-router/context', config: { order: 100 } }
}

function routerPreset(plugins: Record<string, unknown>[]): Record<string, unknown> {
  return {
    id: 'dsh-router-preset',
    name: '@deepseek-ai/dsh-agent-preset',
    config: { id: 'dsh-router', name: 'Router', order: 30, plugins },
  }
}

function otherPreset(id: string, plugins: Record<string, unknown>[]): Record<string, unknown> {
  return { id: `${id}-preset`, name: '@deepseek-ai/dsh-agent-preset', config: { id, name: id, plugins } }
}

function doc(...entries: Record<string, unknown>[]): { insert: Record<string, unknown>[] } {
  return { insert: entries }
}

/* ────────────────────────── 判定口径 ────────────────────────── */

describe('checkProfileRestatement', () => {
  it('干净重述（新 persona 无 complete + 规则行 + 仓库已删的 pruner 不在）→ 无任何结论', () => {
    const findings = checkProfileRestatement(
      doc(routerPreset([personaRow(), routerContextRow(), { id: 'tools', name: '@goodjin2/dsh-router/tools' }])),
      { repoPersonaPrefix: REPO_PERSONA },
    )
    expect(findings).toEqual([])
  })

  it('事故现场：重述残留 persona complete:true → error 点名 complete 段撞车', () => {
    const findings = checkProfileRestatement(
      doc(routerPreset([personaRow(true), routerContextRow()])),
      { repoPersonaPrefix: REPO_PERSONA },
    )
    expect(findings.filter((f) => f.severity === 'error')).toHaveLength(1)
    expect(findings[0]!.message).toContain('complete:true')
    expect(findings[0]!.message).toContain('persona')
  })

  it('complete:true 在不挂规则行的其它预设里 → 不受牵连（milestone/minimal 同款）', () => {
    const findings = checkProfileRestatement(
      doc(
        routerPreset([personaRow(), routerContextRow()]),
        otherPreset('milestone-dev', [personaRow(true, '你是「缺陷修复」。')]),
        otherPreset('minimal', [personaRow(true, '轻量会话。')]),
      ),
      { repoPersonaPrefix: REPO_PERSONA },
    )
    expect(findings).toEqual([])
  })

  it('其它预设也挂了规则行且带 complete:true → 照样 error（规则行是唯一 complete 段的载体）', () => {
    const findings = checkProfileRestatement(
      doc(
        routerPreset([personaRow(), routerContextRow()]),
        otherPreset('custom', [personaRow(true, '自定义。'), routerContextRow()]),
      ),
      { repoPersonaPrefix: REPO_PERSONA },
    )
    expect(findings.filter((f) => f.severity === 'error')).toHaveLength(1)
    expect(findings[0]!.message).toContain('custom')
  })

  it('重述存在 dsh-router 预设但漏了规则行 → error（整行替换会静默丢 router-rules 段）', () => {
    const findings = checkProfileRestatement(
      doc(routerPreset([personaRow(), { id: 'tools', name: '@goodjin2/dsh-router/tools' }])),
      { repoPersonaPrefix: REPO_PERSONA },
    )
    expect(findings.filter((f) => f.severity === 'error')).toHaveLength(1)
    expect(findings[0]!.message).toContain('router-context')
  })

  it('同一份文件两条 dsh-router 预设 → error', () => {
    const findings = checkProfileRestatement(
      doc(routerPreset([personaRow(), routerContextRow()]), routerPreset([personaRow(), routerContextRow()])),
      { repoPersonaPrefix: REPO_PERSONA },
    )
    expect(findings.filter((f) => f.severity === 'error')).toHaveLength(1)
    expect(findings[0]!.message).toContain('2 条 dsh-router 预设')
  })

  it('profile 未重述 dsh-router 预设 → 通过（bundle 自带定义生效，天然同步）', () => {
    const findings = checkProfileRestatement(
      doc(otherPreset('milestone-dev', [personaRow(true, '你是「缺陷修复」。')])),
      { repoPersonaPrefix: REPO_PERSONA },
    )
    expect(findings).toEqual([])
  })

  it('残留仓库已删的 tool-result-pruner → warning 不挡门禁', () => {
    const findings = checkProfileRestatement(
      doc(
        routerPreset([
          personaRow(),
          routerContextRow(),
          { id: 'compaction', name: 'cordis:group', config: [{ id: 'pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner' }] },
        ]),
      ),
    )
    expect(findings).toHaveLength(1)
    expect(findings[0]!.severity).toBe('warning')
    expect(findings[0]!.message).toContain('tool-result-pruner')
  })

  it('persona 文本与仓库当前定义漂移 → warning；文本一致 → 无结论', () => {
    const drifted = checkProfileRestatement(
      doc(routerPreset([personaRow(false, '你是轻量团队协作中的某个角色。旧版全文……'), routerContextRow()])),
      { repoPersonaPrefix: REPO_PERSONA },
    )
    expect(drifted).toHaveLength(1)
    expect(drifted[0]!.severity).toBe('warning')
    expect(checkProfileRestatement(doc(routerPreset([personaRow(), routerContextRow()])), { repoPersonaPrefix: REPO_PERSONA })).toEqual([])
  })

  it('重述缺 persona 行 → warning；未提供仓库文本时不做漂移比对', () => {
    const missing = checkProfileRestatement(doc(routerPreset([routerContextRow()])), { repoPersonaPrefix: REPO_PERSONA })
    expect(missing).toHaveLength(1)
    expect(missing[0]!.severity).toBe('warning')
    expect(missing[0]!.message).toContain('persona')

    const withoutRepo = checkProfileRestatement(doc(routerPreset([personaRow(), routerContextRow()])))
    expect(withoutRepo).toEqual([])
  })
})
