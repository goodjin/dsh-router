/**
 * profile 重述校验（2026-12-23 事故固化）。
 *
 * 桌面 profile 的 cordis.patch.yml 若重述了 dsh-router 预设，该重述会**整行替换**
 * 插件自带的预设定义（补丁同 id 条目后者覆盖前者）。方案 B（2026-12-22）把唯一
 * `complete: true` 段挪到了 context 行注册的 `router-rules`（代码行为，不随配置走）；
 * 重述若还按旧版带着 persona `complete: true`，两条 complete 段在宿主装配时直接抛
 * `multiple complete prompt sections are active: "deployment:persona-prefix", "router-rules"`，
 * 该预设下所有会话每一轮都失败——2026-12-23 桌面重启后四个会话同时复现，即此因。
 *
 * 本模块只做纯结构断言（输入是已解析的 YAML 文档对象），不解析 YAML、不读盘；
 * CLI 入口在 scripts/check-collaboration-host.mjs 的 --profile-patch 模式。
 *
 * 断言口径（只盯会炸的与明显漂移的，不重抄整份预设清单——那是 bundle 层的事）：
 * - 致命：任何**挂了 router 规则行**（@goodjin2/dsh-router/context）的预设内出现
 *   `complete: true` 的行（router-rules 已是唯一 complete 段，第二条必被宿主拒绝）；
 * - 致命：重述存在 dsh-router 预设但**缺 router 规则行**（重述整行替换 bundle 定义，
 *   漏掉即静默丢规则快照段）；
 * - 致命：同一份文件里出现两条 dsh-router 预设（后条覆盖前条，几乎必是手误）；
 * - 提醒（不挡门禁）：dsh-router 预设缺 persona 行、persona 文本与仓库当前定义不一致、
 *   预设内残留仓库已移除的 tool-result-pruner 行。
 *
 * profile 未重述 dsh-router 预设不算问题（bundle 自带定义生效，天然同步）。
 */

/** 一条校验结论：error 挡门禁，warning 只提示。 */
export interface RestatementFinding {
  severity: 'error' | 'warning'
  message: string
}

/** 仓库侧 persona 兜底身份文本（从仓库 cordis.patch.yml 取，供文本漂移比对）。 */
export interface RestatementOptions {
  repoPersonaPrefix?: string
}

/** 预设子行（收集器认的三种字段里长成「行」的对象）。 */
interface PatchRow {
  id?: unknown
  name?: unknown
  config?: unknown
}

/** 收集器与 check-collaboration-host.mjs 同口径：顶层 insert、预设 config.plugins、group config 数组。 */
function collectRows(node: unknown, out: PatchRow[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectRows(item, out)
    return
  }
  if (!node || typeof node !== 'object') return
  const row = node as PatchRow
  if (typeof row.name === 'string' && typeof row.id === 'string') out.push(row)
  for (const key of ['insert', 'config', 'plugins'] as const) {
    const value = (node as Record<string, unknown>)[key]
    if (Array.isArray(value)) collectRows(value, out)
  }
  if (
    row.config !== null &&
    typeof row.config === 'object' &&
    !Array.isArray(row.config)
  ) {
    collectRows((row.config as Record<string, unknown>).plugins, out)
  }
}

/** 递归收集一棵插件子树里带 complete:true 的行 id。 */
function completeRowIds(rows: PatchRow[]): string[] {
  return rows
    .filter((r) => r.config !== null && typeof r.config === 'object' && (r.config as Record<string, unknown>).complete === true)
    .map((r) => String(r.id ?? '?'))
}

/** 判断一行是不是宿主预设行。 */
function isPresetRow(row: PatchRow): boolean {
  return (
    row.name === '@deepseek-ai/dsh-agent-preset' &&
    row.config !== null &&
    typeof row.config === 'object' &&
    !Array.isArray(row.config)
  )
}

/** 读预设的 plugins 子行列表。 */
function presetPlugins(row: PatchRow): PatchRow[] {
  const plugins = (row.config as Record<string, unknown>).plugins
  return Array.isArray(plugins) ? (plugins as PatchRow[]) : []
}

/** 读预设身份（config.id），取不到用行 id 兜底。 */
function presetIdentity(row: PatchRow): string {
  const id = (row.config as Record<string, unknown>).id
  return typeof id === 'string' && id !== '' ? id : String(row.id ?? '?')
}

/** 校验一份已解析的 profile 补丁文档；返回全部结论（error + warning）。 */
export function checkProfileRestatement(doc: unknown, options: RestatementOptions = {}): RestatementFinding[] {
  const findings: RestatementFinding[] = []
  const rows: PatchRow[] = []
  collectRows(doc, rows)

  const presetRows = rows.filter(isPresetRow)

  // 口径一：凡挂了 router 规则行的预设，其子树内不得出现第二条 complete 段。
  for (const preset of presetRows) {
    const plugins = presetPlugins(preset)
    const hasRouterContext = plugins.some(
      (p) => p.name === '@goodjin2/dsh-router/context' || p.id === 'router-context',
    )
    if (!hasRouterContext) continue
    const completeRows = completeRowIds(collectSubtree(preset))
    if (completeRows.length > 0) {
      findings.push({
        severity: 'error',
        message:
          `预设 ${presetIdentity(preset)} 挂了 router 规则行（router-rules 是唯一 complete 段），` +
          `但预设内仍有 complete:true 行：${completeRows.join('、')}（宿主会抛 multiple complete prompt sections，该预设全部会话每轮失败）`,
      })
    }
  }

  // 口径二～四：针对重述的 dsh-router 预设本身。
  const routerPresets = presetRows.filter((r) => presetIdentity(r) === 'dsh-router')
  if (routerPresets.length === 0) {
    // 未重述 → bundle 自带定义生效，天然与仓库同步；不算问题。
    return findings
  }
  if (routerPresets.length > 1) {
    findings.push({
      severity: 'error',
      message: `同一份 profile 补丁里出现 ${routerPresets.length} 条 dsh-router 预设行（后条整行覆盖前条，若非刻意请合并成一条）`,
    })
  }
  const routerPreset = routerPresets[0]!
  const plugins = presetPlugins(routerPreset)
  const hasRouterContext = plugins.some(
    (p) => p.name === '@goodjin2/dsh-router/context' || p.id === 'router-context',
  )
  if (!hasRouterContext) {
    findings.push({
      severity: 'error',
      message:
        '重述的 dsh-router 预设缺规则快照行（id=router-context, name=@goodjin2/dsh-router/context）——' +
        '重述会整行替换插件自带定义，漏掉即静默丢失 router-rules 段',
    })
  }

  const persona = plugins.find((p) => p.id === 'persona' && p.name === '@deepseek-ai/dsh-persona')
  if (persona === undefined) {
    findings.push({
      severity: 'warning',
      message: '重述的 dsh-router 预设没有 persona 行（中性兜底身份不会注入；如非刻意请对照仓库 cordis.patch.yml 补上）',
    })
  } else {
    const prefix = (persona.config as Record<string, unknown> | undefined)?.prefix
    if (typeof options.repoPersonaPrefix === 'string' && options.repoPersonaPrefix !== '' && prefix !== options.repoPersonaPrefix) {
      findings.push({
        severity: 'warning',
        message: '重述的 persona prefix 与仓库 cordis.patch.yml 当前定义不一致（方案 B 起该行只承载一句中性兜底身份；文本漂移多半是旧版残留）',
      })
    }
  }

  const prunerRows = collectSubtree(routerPreset).filter(
    (p) => p.name === '@deepseek-ai/dsh-compaction-tool-result-pruner',
  )
  if (prunerRows.length > 0) {
    findings.push({
      severity: 'warning',
      message: '重述的 dsh-router 预设仍挂着 tool-result-pruner（仓库 2026-12-22 起已移除：正常压力下不改写历史中间）',
    })
  }

  return findings
}

/** 收集一棵预设子树的全部行（含 group 行 config 数组）。 */
function collectSubtree(preset: PatchRow): PatchRow[] {
  const out: PatchRow[] = []
  collectRows(presetPlugins(preset), out)
  return out
}
