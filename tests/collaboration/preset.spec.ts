/**
 * 单静态预设 preset_one_entry 测试（计划 Task 2B，Layer 3）。
 *
 * brief 命名断言：preset_one_entry。cordis.patch.yml 只有一条用户可选预设
 * id/name=dsh-router/Router，complete=true，persona 只剩一句中性兜底身份（personaPrompt
 * 单一来源；Router 手册改为固定名文件，由协作上下文行按会话注入）；
 * 十条协作工具 + DSH 原生执行/用户提问/项目指令/默认压缩/子代理控制；
 * 无旧 executor/supervisor/worker 别名或 perrole 插件；Router 自管委托边界在
 * tools 行 config：maxDepth 3、maxActiveDescendants 10。
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { personaPrompt } from '../../src/collaboration/prompt.ts'

const PATCH_PATH = fileURLToPath(new URL('../../cordis.patch.yml', import.meta.url))
const PATCH_TEXT = readFileSync(PATCH_PATH, 'utf8')

interface PatchRow {
  id?: string
  name?: string
  config?: unknown
}

function collectRows(node: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(node)) {
    for (const item of node) collectRows(item, out)
    return out
  }
  if (node === null || typeof node !== 'object') return out
  const row = node as Record<string, unknown>
  if (typeof row.id === 'string' && typeof row.name === 'string') out.push(row)
  for (const key of ['insert', 'config', 'plugins'] as const) {
    const value = row[key]
    if (Array.isArray(value)) collectRows(value, out)
  }
  if (row.config !== null && typeof row.config === 'object' && !Array.isArray(row.config)) {
    const plugins = (row.config as Record<string, unknown>).plugins
    if (Array.isArray(plugins)) collectRows(plugins, out)
  }
  return out
}

function patchRows(): PatchRow[] {
  const doc = parse(PATCH_TEXT, { logLevel: 'silent' }) as unknown
  return collectRows(doc) as PatchRow[]
}

/** 取 dsh-agent-preset 预设行的 config（id/name/description/order/plugins）。 */
function presetConfigs(): Array<{ id?: string; name?: string; plugins?: unknown[] }> {
  return patchRows()
    .filter((row) => row.name === '@deepseek-ai/dsh-agent-preset')
    .map((row) => row.config as { id?: string; name?: string; plugins?: unknown[] })
}

describe('preset_one_entry — exactly one user-selectable Router preset', () => {
  it('only one preset row, id/name = dsh-router/Router', () => {
    const presets = presetConfigs()
    expect(presets).toHaveLength(1)
    expect(presets[0]?.id).toBe('dsh-router')
    expect(presets[0]?.name).toBe('Router')
  })

  it('preset persona 不再 complete:true，prefix 即 personaPrompt 单一来源', () => {
    const plugins = presetConfigs()[0]?.plugins ?? []
    const persona = plugins
      .map((p) => p as { name?: string; config?: { prefix?: string; complete?: boolean } })
      .find((p) => p.name === '@deepseek-ai/dsh-persona')
    expect(persona, 'Router 预设必须有 persona 行').toBeTruthy()
    // 唯一 complete 段是 router-rules；persona 不得再声明 complete。
    expect(persona?.config?.complete).not.toBe(true)
    const prefix = persona?.config?.prefix ?? ''
    expect(prefix.trim()).toBe(personaPrompt.trim())
    expect(prefix).not.toContain('拷问式对齐')
    expect(PATCH_TEXT).not.toMatch(/id:\s*router-prompt-section\b/)
  })

  it('no old executor/supervisor/worker alias or perrole plugin rows', () => {
    expect(PATCH_TEXT).not.toMatch(/id:\s*dsh-router-executor\b/)
    expect(PATCH_TEXT).not.toMatch(/id:\s*dsh-router-supervisor\b/)
    expect(PATCH_TEXT).not.toMatch(/id:\s*dsh-router-worker\b/)
    // 旧动态预设兼容别名整块退役
    expect(PATCH_TEXT).not.toMatch(/dsh-router-supervisor|dsh-router-worker/)
  })

  it('tools row registers the collaboration tools (no role config / role guard) and carries Router-managed limits', () => {
    const toolsRow = patchRows().find((row) => row.id === 'tools')
    expect(toolsRow, 'Router 预设必须有 tools 行').toBeTruthy()
    // 新 tools 行无 role 配置（不再 superset 角色闸）
    const config = toolsRow?.config
    expect(config).toBeTruthy()
    if (config !== null && typeof config === 'object' && !Array.isArray(config)) {
      expect(config, 'tools 行不得再带 role 配置').not.toHaveProperty('role')
      // Router 插件自管：深度 3、同一根任务树活跃下属总并发 10（写在本仓自带 patch 的 tools 行 config）。
      expect(config).toMatchObject({ maxDepth: 3, maxActiveDescendants: 10 })
    }
  })

  it('delegation 组只挂控制工具；原生 spawn 工具行已删（派发走 router_dispatch）', () => {
    expect(PATCH_TEXT).toMatch(/- id:\s*tool-subagent-control\n\s*name:\s*'@deepseek-ai\/dsh-tool-subagent-control'\n/)
    expect(PATCH_TEXT, '原生 spawn 派发行必须删除（防绕过职责注入）').not.toMatch(/- id:\s*tool-subagent\n/)
    expect(PATCH_TEXT).not.toMatch(/tool-subagent-control\/list-agents/)
  })

  it('native execution + user question + project instructions + default compaction present', () => {
    const names = new Set(patchRows().map((row) => row.name))
    // 原生执行工具
    for (const tool of [
      '@deepseek-ai/dsh-tool-bash',
      '@deepseek-ai/dsh-tool-fs',
      '@deepseek-ai/dsh-tool-fs-search',
      '@deepseek-ai/dsh-tool-web',
      '@deepseek-ai/dsh-tool-todo',
      '@deepseek-ai/dsh-tool-jobs',
    ]) {
      expect(names, `缺少原生执行工具 ${tool}`).toContain(tool)
    }
    // 用户提问
    expect(names).toContain('@deepseek-ai/dsh-tool-ask-user')
    // 项目指令（agent-instructions）
    expect(names).toContain('@deepseek-ai/dsh-agent-instructions')
    // 默认压缩（原生 compaction 组，非旧 @goodjin2/dsh-router/compaction）
    expect(names).toContain('@deepseek-ai/dsh-compaction-basic')
    expect(names).toContain('@deepseek-ai/dsh-command-compact')
    // 方案 B：preset 去掉 tool-result-pruner 行
    expect(names).not.toContain('@deepseek-ai/dsh-compaction-tool-result-pruner')
    expect(names).not.toContain('@goodjin2/dsh-router/compaction')
  })
})
