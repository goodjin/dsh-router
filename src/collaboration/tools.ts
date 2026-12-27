/**
 * 轻量团队协作模型工具 buildCollaborationTools（派发工具版，2026-11-18 起）。
 *
 * 面向模型的工具：七条存储薄壳（RecordStore/RoleStore）+ 派发工具 router_dispatch
 * + 压缩工具 router_compact + 无关新任务分流工具 router_open_session（机会式依赖宿主
 * 会话服务，见 open-session.ts），共十条。参数经
 * 原生 JSON Schema 描述，execute 在边界守卫后转交存储/服务，CollaborationError 原样
 * 上抛（宿主据 code 收敛为 isError），render 输出与返回值一致的 JSON 文本。
 *
 * 依赖 ./types.ts 与 ./dispatch.ts：不 import 旧 ToolDefinition/RouterCore。
 * 存储薄壳不读 exec；router_dispatch 读 exec.agent（宿主传入的调用方）。
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { CollaborationError, type RecordDraft, type RecordPatch, type RecordQuery, type RecordStore, type RoleStore } from './types.ts'
import { buildDispatchTool, type DispatchDeps, type RoleDutyBinder, type SubagentsFace } from './dispatch.ts'
import type { ChildIdReserver } from './child-id.ts'
import type { ChildModelRun } from './model-switch.ts'
import type { BreakerTable } from './circuit-breaker.ts'
import { buildCompactTool } from './compact.ts'
import { buildOpenSessionTool, type OpenSessionDeps } from './open-session.ts'
import type { ModelCatalogLookup } from './reasoning-effort.ts'
import type { SessionRulesService } from './session-rules.ts'
import { roleDutySummary } from './roles.ts'

import type { QuotaService } from './quota.ts'

/** 面向模型的一个内容块（与宿主工具输出内容块同形）。 */
export interface ToolContentBlock {
  type: 'text'
  text: string
}

/**
 * 最小结构化工具定义：宿主 ctx.tools.register 接受的裸定义形状。本地自定义，不复用
 * 旧 core 的 ToolDefinition（那条路径会拖入遗留依赖）。
 */
export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render(args: unknown, value: unknown): ToolContentBlock[]
  }
  execute(args: unknown, exec: unknown): Promise<unknown>
}

/* ───────────────────────── 边界守卫（在访问属性 / 调存储前拦坏值） ───────────────────────── */

/** 参数包装必须是非空、非数组的对象，否则 INVALID_INPUT。 */
function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CollaborationError('INVALID_INPUT', `${what} 必须是对象`)
  }
  return value as Record<string, unknown>
}

/** 可选对象字段：省略合法；存在则必须是非空、非数组的对象。 */
function optionalObject(value: unknown, what: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  return asObject(value, what)
}

/** 必需原始字符串：非空字符串，否则 INVALID_INPUT。 */
function asNonEmptyString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CollaborationError('INVALID_INPUT', `${what} 必须是非空字符串`)
  }
  return value
}

/* ───────────────────────── 复用的 JSON Schema 片段 ───────────────────────── */

const RECORD_KINDS = ['task', 'assignment', 'report', 'summary'] as const
const WORK_LABELS = ['待处理', '进行中', '受阻', '已报告'] as const

/**
 * 关联会话条目（sessions 元素）。parentSessionId 是只增不改的可选字段（与 records.ts
 * 的会话关联口径一致）：旧记录缺省照常通过；出现时须为非空字符串，省略合法。
 */
const SESSION_LINK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', description: '关联会话 ID' },
    label: { type: 'string', description: '展示标签' },
    parentSessionId: { type: 'string', description: '父会话 ID（可选，缺省表示无父会话）' },
  },
  required: ['sessionId', 'label'],
}

/** 成果引用条目（artifacts 元素）。 */
const ARTIFACT_REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    location: { type: 'string', description: '成果位置' },
    label: { type: 'string', description: '展示标签' },
  },
  required: ['location', 'label'],
}

/** 工作记录本体的 schema（存储返回值里 record 的形状）。 */
const RECORD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: '记录编号' },
    taskId: { type: 'string', description: '归属任务 ID' },
    rootSessionId: { type: 'string', description: '根会话 ID' },
    kind: { type: 'string', enum: [...RECORD_KINDS], description: '记录种类' },
    title: { type: 'string', description: '标题' },
    body: { type: 'string', description: '正文' },
    workLabel: { type: 'string', enum: [...WORK_LABELS], description: '工作标签' },
    parentRecordId: { type: 'string', description: '父记录编号' },
    sessions: { type: 'array', description: '关联会话', items: SESSION_LINK_SCHEMA },
    artifacts: { type: 'array', description: '成果引用', items: ARTIFACT_REF_SCHEMA },
    createdAt: { type: 'number', description: '创建时间戳' },
    updatedAt: { type: 'number', description: '更新时间戳' },
  },
  required: ['id', 'taskId', 'rootSessionId', 'kind', 'title', 'body', 'createdAt', 'updatedAt'],
}

/** 保存结果：记录与实际落盘路径。 */
const SAVED_RECORD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    record: RECORD_SCHEMA,
    path: { type: 'string', description: '落盘路径' },
  },
  required: ['record', 'path'],
}

/** 工具层保存结果（首次返回收短：不回显正文；读/列仍用完整记录）。 */
const RECORD_CREATE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    id: { type: 'string' },
    taskId: { type: 'string' },
    kind: { type: 'string', enum: [...RECORD_KINDS] },
    title: { type: 'string' },
    workLabel: { type: 'string', enum: [...WORK_LABELS] },
    path: { type: 'string' },
  },
  required: ['ok', 'id', 'taskId', 'kind', 'title', 'path'],
}

const RECORD_UPDATE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    id: { type: 'string' },
    taskId: { type: 'string' },
    title: { type: 'string' },
    workLabel: { type: 'string', enum: [...WORK_LABELS] },
    updatedAt: { type: 'number' },
    path: { type: 'string' },
  },
  required: ['ok', 'id', 'taskId', 'title', 'updatedAt', 'path'],
}

/** 角色工具层返回（role_list / role_save）：名称 + 职责首行摘要，不回显全文。 */
const ROLE_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    summary: { type: 'string' },
  },
  required: ['id', 'name', 'summary'],
}

/** 角色模板 schema。 */
const ROLE_TEMPLATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: '角色 ID（=md 文件名；稳定，不随名称变）' },
    name: { type: 'string', description: '角色名（可改；全局唯一）' },
    description: { type: 'string', description: '职责说明' },
  },
  required: ['id', 'name', 'description'],
}

/* ───────────────────────── 工具定义构建 ───────────────────────── */

/** render：输出与存储返回值一致的 JSON 文本（单文本块）。 */
function jsonRender(_args: unknown, value: unknown): ToolContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

/**
 * 给 router_dispatch 包一层「异常留痕」：任何上抛的错误都先把 stack 追加到
 * `$DSH_HOME/router/dispatch-error.log`，再把原错误原样抛回去。
 *
 * 为什么需要它：宿主侧抛出的 TypeError 只有一行 message 回到工具调用方，没有调用栈，
 * 光靠 message 无法判断是路由、目录、还是子会话创建那一步。留痕不改变行为，只补证据。
 * 写日志本身失败一律吞掉——诊断不能影响派发。
 */
function withDispatchErrorLog(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    async execute(args: unknown, exec: unknown): Promise<unknown> {
      try {
        return await tool.execute(args, exec)
      } catch (error) {
        try {
          const home = process.env['DSH_HOME'] !== undefined && process.env['DSH_HOME'] !== ''
            ? process.env['DSH_HOME'] : join(homedir(), '.dsh')
          mkdirSync(join(home, 'router'), { recursive: true })
          const stack = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error)
          appendFileSync(join(home, 'router', 'dispatch-error.log'), `${new Date().toISOString()}\n${stack}\n\n`, 'utf8')
        } catch { /* 诊断失败不影响原错误 */ }
        throw error
      }
    },
  }
}

/** 固定工具名（注册与上下文共用的基准顺序；router_open_session 视依赖注入情况注册，见 buildCollaborationTools）。 */
export const COLLABORATION_TOOL_NAMES = [
  'router_dispatch',
  'router_record_create',
  'router_record_read',
  'router_record_list',
  'router_record_update',
  'router_role_list',
  'router_role_read',
  'router_role_save',
  'router_open_session',
  'router_compact',
] as const

/**
 * 构建团队协作工具集。records/roles 为存储单实例，subagents 为宿主子代理服务
 * （base 全局提供，缺席时派发工具明确报错、其余九条工具照常注册）。rootSessionId
 * 始终显式传入；存储为字段校验的最终权威，本层只拦包装层坏值。
 */
export function buildCollaborationTools(deps: {
  records: RecordStore
  roles: RoleStore
  subagents?: SubagentsFace
  /** 新建子会话后设置固定标题（可选）；失败只说明原因，不拦派发。 */
  renameChildTitle?: DispatchDeps['renameChildTitle']
  /** 子会话当前标题探针（continue 补默认标题前先看它有没有）。 */
  childTitleOf?: DispatchDeps['childTitleOf']
  /** 会话级规则快照服务（可选；派发/分流写快照、角色保存后同步重读角色目录）。 */
  sessionRules?: Pick<SessionRulesService, 'freezeChild' | 'freezeRoot' | 'remove' | 'refreshRoleCatalog'>
  /** 宿主 tokenMeter 取用器（可选；router_compact 缩减估算优先用它）。 */
  tokenMeter?: () => { estimateMessage?: (message: unknown) => number } | undefined
  /** 自交接因缩减 <50% 被拒（前缀统计单独计数，不算失败）。 */
  onBelowThresholdRejected?: (sessionId: string | undefined) => void
  /** 自交接 compactionId 登记（前缀统计用来区分宿主摘要器与 router_compact）。 */
  onSelfCompaction?: (sessionId: string | undefined, compactionId: string) => void
  childModelRuns?: Map<string, ChildModelRun>
  /** 角色职责服务：派发后预热缓存与落盘会话绑定（缺席则不做）。 */
  roleDuties?: RoleDutyBinder
  /** 子会话 ID 发号器（缺席则不预分配，绑定走启动后的旧时序）。 */
  childIds?: ChildIdReserver
  /** 候选模型的随机源（缺席用 Math.random）：决定这次派发从候选序列的哪一项起步。 */
  random?: () => number
  /** 模型熔断表（共享单实例）：派发时跳过熔断中的候选。 */
  modelBreakers?: BreakerTable
  /** 宿主模型目录（可选）：派发时判定候选是否支持中等推理强度；读不到就不传强度。 */
  llm?: ModelCatalogLookup
  /** 宿主模型目录（可选）：派发按级别选模型的候选全集；读不到就拒绝派发并说明。 */
  modelCatalog?: () => { modelCatalog(): Promise<unknown> } | undefined
  /** 模型能力级别标签存储（可选）：显式标签 + 预填；缺席按「无显式标签、无预填」处理。 */
  modelLevels?: { read(): Promise<import('./model-levels.ts').ModelLevelsRead> }
  /** 模型权重（可选）：同等可用候选中按权重抽起点。 */
  modelWeights?: { read(): Promise<{ entries: ReadonlyArray<{ provider: string; model: string; weight: number }> }> }
  /** 每家并发门（可选）：跑满的家跳过。 */
  concurrency?: import('./provider-concurrency.ts').ProviderConcurrencyGate
  /** Router 自管的派发深度上限（工具行 config.maxDepth，缺省 3）。 */
  maxDepth?: number
  /** 同一根任务树活跃下属总并发门（共享单实例，可选）：缺席不做插件侧并发限制。 */
  activeDescendants?: import('./active-descendants.ts').ActiveDescendantGate
  /** 同一根任务树活跃下属总并发上限（工具行 config.maxActiveDescendants，缺省 10）。 */
  maxActiveDescendants?: number
  /** 名额看护（可选）：派发登记、投递记活动、定时回收。 */
  slotKeeper?: { track(slot: { childId: string; provider: string; model: string; release(): void }): void; markActive(childId: string): void; forget(childId: string): void }
  /** 额度快照服务（共享单实例，可选）：派发时把「额度不足」的候选剔掉；缺席就不做额度过滤。 */
  modelQuotas?: QuotaService
  /** 无关新任务分流工具（router_open_session）的机会式依赖：任一缺席时工具以明确错误码拒绝，不留会话。 */
  openSession?: OpenSessionDeps
}): ToolDefinition[] {
  const { records, roles } = deps
  /** 角色保存成功后同步重读角色目录缓存（只影响之后才生成的快照）。 */
  const onRolesChanged = (): void => {
    try {
      deps.sessionRules?.refreshRoleCatalog()
    } catch (error) {
      console.warn('[dsh-router] role catalog refresh failed:', error instanceof Error ? error.message : String(error))
    }
  }
  return [
    withDispatchErrorLog(buildDispatchTool({
      records,
      roles,
      subagents: deps.subagents,
      renameChildTitle: deps.renameChildTitle,
      childTitleOf: deps.childTitleOf,
      sessionRules: deps.sessionRules,
      childModelRuns: deps.childModelRuns,
      roleDuties: deps.roleDuties,
      childIds: deps.childIds,
      random: deps.random,
      breakers: deps.modelBreakers,
      llm: deps.llm,
      modelCatalog: deps.modelCatalog,
      modelLevels: deps.modelLevels,
      modelWeights: deps.modelWeights,
      concurrency: deps.concurrency,
      maxDepth: deps.maxDepth,
      activeDescendants: deps.activeDescendants,
      maxActiveDescendants: deps.maxActiveDescendants,
      slotKeeper: deps.slotKeeper,
      modelQuotas: deps.modelQuotas,
    })),
    {
      name: 'router_record_create',
      description:
        '新建一条工作记录（任务说明 task / 分工 assignment / 工作报告 report / 汇总 summary）。' +
        'rootSessionId 是整棵任务树的根会话，必须显式传入，不要拿当前会话 ID 充当根会话。' +
        '空 body 合法，空 title 不合法。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rootSessionId: { type: 'string', description: '根会话 ID（显式传入，不可推断）' },
          input: {
            type: 'object',
            additionalProperties: false,
            description: '新建记录入参',
            properties: {
              kind: { type: 'string', enum: [...RECORD_KINDS], description: '记录种类' },
              taskId: {
                type: 'string',
                description: '归属任务 ID（非任务记录必填；任务记录会忽略并等于本次记录 ID）',
              },
              parentRecordId: { type: 'string', description: '父记录编号（同任务内，可选）' },
              title: { type: 'string', description: '标题（非空）' },
              body: { type: 'string', description: '正文（可为空）' },
              workLabel: { type: 'string', enum: [...WORK_LABELS], description: '工作标签（可选）' },
              sessions: { type: 'array', description: '关联会话（可选）', items: SESSION_LINK_SCHEMA },
              artifacts: { type: 'array', description: '成果引用（可选）', items: ARTIFACT_REF_SCHEMA },
            },
            required: ['kind', 'title', 'body'],
          },
        },
        required: ['rootSessionId', 'input'],
      },
      output: { schema: RECORD_CREATE_RESULT_SCHEMA, render: jsonRender },
      async execute(args: unknown): Promise<unknown> {
        const a = asObject(args, '参数')
        const rootSessionId = asNonEmptyString(a.rootSessionId, 'rootSessionId')
        const input = asObject(a.input, 'input')
        const saved = await records.create(rootSessionId, input as unknown as RecordDraft)
        const record = saved.record
        return {
          ok: true,
          id: record.id,
          taskId: record.taskId,
          kind: record.kind,
          title: record.title,
          ...(record.workLabel === undefined ? {} : { workLabel: record.workLabel }),
          path: saved.path,
        }
      },
    },
    {
      name: 'router_record_read',
      description: '按 rootSessionId + taskId + recordId 读取一条工作记录。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rootSessionId: { type: 'string', description: '根会话 ID' },
          taskId: { type: 'string', description: '任务 ID' },
          recordId: { type: 'string', description: '记录 ID' },
        },
        required: ['rootSessionId', 'taskId', 'recordId'],
      },
      output: { schema: SAVED_RECORD_SCHEMA, render: jsonRender },
      async execute(args: unknown): Promise<unknown> {
        const a = asObject(args, '参数')
        const rootSessionId = asNonEmptyString(a.rootSessionId, 'rootSessionId')
        const taskId = asNonEmptyString(a.taskId, 'taskId')
        const recordId = asNonEmptyString(a.recordId, 'recordId')
        return records.read(rootSessionId, taskId, recordId)
      },
    },
    {
      name: 'router_record_list',
      description:
        '列举某根会话下的工作记录，可按 taskId 或 kind 过滤。无匹配返回空列表。' +
        'rootSessionId 必须显式传入。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rootSessionId: { type: 'string', description: '根会话 ID' },
          query: {
            type: 'object',
            additionalProperties: false,
            description: '可选过滤条件',
            properties: {
              taskId: { type: 'string', description: '只列该任务' },
              kind: { type: 'string', enum: [...RECORD_KINDS], description: '只列该种类' },
            },
          },
        },
        required: ['rootSessionId'],
      },
      output: { schema: { type: 'array', items: RECORD_SCHEMA }, render: jsonRender },
      async execute(args: unknown): Promise<unknown> {
        const a = asObject(args, '参数')
        const rootSessionId = asNonEmptyString(a.rootSessionId, 'rootSessionId')
        const query = optionalObject(a.query, 'query') as unknown as RecordQuery | undefined
        return records.list(rootSessionId, query)
      },
    },
    {
      name: 'router_record_update',
      description:
        '更新一条记录的标题/正文/工作标签/关联会话/成果引用。' +
        '种类、归属（taskId/rootSessionId）与创建时间不可更新。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rootSessionId: { type: 'string', description: '根会话 ID' },
          taskId: { type: 'string', description: '任务 ID' },
          recordId: { type: 'string', description: '记录 ID' },
          patch: {
            type: 'object',
            additionalProperties: false,
            description: '更新补丁（只含可改字段）',
            properties: {
              title: { type: 'string', description: '新标题（非空）' },
              body: { type: 'string', description: '新正文' },
              workLabel: { type: 'string', enum: [...WORK_LABELS], description: '新工作标签' },
              sessions: { type: 'array', description: '新关联会话', items: SESSION_LINK_SCHEMA },
              artifacts: { type: 'array', description: '新成果引用', items: ARTIFACT_REF_SCHEMA },
            },
          },
        },
        required: ['rootSessionId', 'taskId', 'recordId', 'patch'],
      },
      output: { schema: RECORD_UPDATE_RESULT_SCHEMA, render: jsonRender },
      async execute(args: unknown): Promise<unknown> {
        const a = asObject(args, '参数')
        const rootSessionId = asNonEmptyString(a.rootSessionId, 'rootSessionId')
        const taskId = asNonEmptyString(a.taskId, 'taskId')
        const recordId = asNonEmptyString(a.recordId, 'recordId')
        const patch = asObject(a.patch, 'patch')
        const saved = await records.update(rootSessionId, taskId, recordId, patch as unknown as RecordPatch)
        const record = saved.record
        return {
          ok: true,
          id: record.id,
          taskId: record.taskId,
          title: record.title,
          ...(record.workLabel === undefined ? {} : { workLabel: record.workLabel }),
          updatedAt: record.updatedAt,
          path: saved.path,
        }
      },
    },
    {
      name: 'router_role_list',
      description: '列出全部角色模板（专业类型）。dispatch/派发专业类型时只从这里选，不要凭记忆或猜测。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: { schema: { type: 'array', items: ROLE_SUMMARY_SCHEMA }, render: jsonRender },
      async execute(args: unknown): Promise<unknown> {
        if (args !== undefined) asObject(args, '参数')
        const list = await roles.list()
        return list.map((role) => ({ id: role.id, name: role.name, summary: roleDutySummary(role.description) }))
      },
    },
    {
      name: 'router_role_read',
      description: '按角色名或角色 ID 读取一个角色模板。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: { name: { type: 'string', description: '角色名（也可传角色 ID）' } },
        required: ['name'],
      },
      output: { schema: ROLE_TEMPLATE_SCHEMA, render: jsonRender },
      async execute(args: unknown): Promise<unknown> {
        const a = asObject(args, '参数')
        const name = asNonEmptyString(a.name, 'name')
        return roles.read(name)
      },
    },
    {
      name: 'router_role_save',
      description:
        '创建或修改角色模板（按名 upsert：同名覆盖职责说明，角色 ID 与文件路径不变）。' +
        '角色模板是职责文本，一个角色一个 md 文件（文件名 = 角色 ID），可直接手工编辑。' +
        '带 id 时按该 ID 更新（改名只改内容）；名称全局唯一，与别的角色重名会报错。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          input: {
            type: 'object',
            additionalProperties: false,
            description: '模板入参',
            properties: {
              id: { type: 'string', description: '角色 ID（可选；给了就按该 ID 更新，ID 与文件路径不变）' },
              name: { type: 'string', description: '角色名（非空；与别的角色重名会报错）' },
              description: { type: 'string', description: '职责说明' },
            },
            required: ['name', 'description'],
          },
        },
        required: ['input'],
      },
      output: { schema: ROLE_SUMMARY_SCHEMA, render: jsonRender },
      async execute(args: unknown): Promise<unknown> {
        const a = asObject(args, '参数')
        const input = asObject(a.input, 'input')
        const name = asNonEmptyString(input.name, 'name')
        const description = typeof input.description === 'string' ? input.description : ''
        const id = typeof input.id === 'string' && input.id.trim() !== '' ? input.id.trim() : undefined
        let saved
        if (id !== undefined) {
          saved = await roles.save({ id, name, description })
        } else {
          // 按名 upsert：找到同名角色就原地更新（ID 与文件路径不变），找不到才新建。
          const existing = (await roles.list()).find((role) => role.name === name)
          saved = existing !== undefined
            ? await roles.save({ id: existing.id, name, description })
            : await roles.save({ name, description })
        }
        onRolesChanged()
        return { id: saved.id, name: saved.name, summary: roleDutySummary(saved.description) }
      },
    },
    // 无关新任务分流工具（router_open_session）：排在压缩工具之前，注册顺序与 COLLABORATION_TOOL_NAMES 一致。
    // 始终注册：deps.openSession 缺席时（机会式依赖一个都没注入）用全空的 faces 建工具——工具条数恒为
    // 十条，execute 时才给出明确错误码（身份判定 / NO_QUESTIONS / NO_CONTROLLER）。
    buildOpenSessionTool(deps.openSession ?? {
      records,
      faces: { userQuestions: undefined, sessionController: undefined, workspaceRegistry: undefined },
    }),
    // 压缩工具放最后：与 COLLABORATION_TOOL_NAMES 的顺序一致。
    buildCompactTool({ records, tokenMeter: deps.tokenMeter?.(), onBelowThresholdRejected: deps.onBelowThresholdRejected, onSelfCompaction: deps.onSelfCompaction }),
  ]
}
