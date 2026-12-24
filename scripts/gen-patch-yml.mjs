#!/usr/bin/env node
// 生成 cordis.patch.yml（轻量协作版，计划 Task 2B）。
//
// 单一静态预设 dsh-router/Router：persona 的 prefix 只是一句中性兜底身份（来自
// personaPrompt 的**实际导出**，Node TS stripping 直接 import src/collaboration/prompt.ts，
// 纯静态字符串，无类型/无副作用），complete:true 保留以压制宿主默认人设。
// **Router 手册不再进 persona**：它是固定名文件 collaboration/prompts/router.md 的内容，
// 由协作上下文行按会话注入（无职责段的会话拿手册，有职责段的子会话只拿职责段）。
// 其余为小型固定定义：八条协作工具行
// （@goodjin2/dsh-router/tools，含派发工具 router_dispatch）+ DSH 原生执行/用户提问/
// 项目指令/默认压缩/子代理控制。delegation 组只挂 tool-subagent-control（控制与发现）；
// 派发统一走 router_dispatch（经 subagents 服务按 mode 选 spawn），不挂原生 spawn
// 工具——防绕过职责注入。
//
// 改过任何行之后必须跑双核查（两个宿主都要绿）：
//   node /Users/good/github/dsh-plugins/scripts/check-host-rows.mjs dsh-router
//   node scripts/check-subrows.mjs

import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = new URL('..', import.meta.url)

// 实际导出的 persona 兜底人设（单一来源；Node 24 原生 TS stripping）。
const { personaPrompt } = await import(new URL('src/collaboration/prompt.ts', root))
if (typeof personaPrompt !== 'string' || personaPrompt.length === 0) {
  throw new Error('personaPrompt 未从 src/collaboration/prompt.ts 导出')
}
if (personaPrompt.includes('{{') || personaPrompt.includes('${')) {
  throw new Error('personaPrompt 不得含宿主插值语法（{{ 或 ${）')
}

// persona prefix 以 |- 块标量承载：按 16 空格缩进；|- 自带末尾换行语义，剥掉源串末尾换行。
const normalized = personaPrompt.endsWith('\n') ? personaPrompt.slice(0, -1) : personaPrompt
const indented = normalized.split('\n').map((line) => (line === '' ? '' : ' '.repeat(16) + line)).join('\n')
const personaBlock = indented

const yml = `# @goodjin2/dsh-router 的挂载配置（轻量协作版，计划 Task 2B）。
#
# 结构：
#   - dsh-router-client：裸包名行——既把浏览器半边送进启动图（name 必须恰好等于包名），
#     也是宿主根服务行（dist/entry.js 提供 routerCollaboration：一条 RecordStore + 一条
#     RoleStore 单实例）。config 全部可缺省（缺省 DSH_HOME/router）。
#   - dsh-router-workbench：独立工作台行（@goodjin2/dsh-router/workbench）——模块级
#     inject ['webServer','connection','routerCollaboration'] 挂四条协作 HTTP 路由
#     （/router/collaboration/{records,record,roles,models}），与工具行共享同一
#     RecordStore/RoleStore 单实例。必需依赖缺失即 PENDING/失败，可见而非静默。
#   - 一条静态预设行 dsh-router/Router（@deepseek-ai/dsh-agent-preset）：
#     · persona complete:true，prefix 只是中性兜底身份（personaPrompt 单一来源，生成脚本实际导入）；
#       Router 手册在固定名文件 collaboration/prompts/router.md，由协作上下文行按会话注入；
#     · tools 行 @goodjin2/dsh-router/tools 注册八条协作工具（含 router_dispatch；无 role 配置/角色闸）；
#     · agent-instructions 项目指令、time-context 报时上下文、tool-schedule 定时任务四件套、
#       tool-bash/fs/fs-search/web/todo/jobs 原生执行、
#       tool-ask-user 用户提问、compaction 组默认压缩、delegation 组子代理控制
#       （tool-subagent-control 裸行；派发走 router_dispatch，不挂原生 spawn 工具）；
#     · 无旧 executor/supervisor/worker 别名、无 perrole 插件、无动态预设引擎。
#
# 改过任何行之后必须跑双核查（两个宿主都要绿）：
#   node /Users/good/github/dsh-plugins/scripts/check-host-rows.mjs dsh-router
#   node scripts/check-subrows.mjs

- insert:
    - id: dsh-router-client
      name: '@goodjin2/dsh-router'
    - id: dsh-router-workbench
      name: '@goodjin2/dsh-router/workbench'
    - id: dsh-router-preset
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: dsh-router
        name: Router
        description: 模型主导的团队协作入口（Router 接任务、主管组队、成员执行；记录与通知走 DSH 原生能力）
        order: 30
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: |-
${personaBlock}
              complete: true

          # 十条协作工具（派发 router_dispatch + 记录 CRUD + 角色模板 + 无关新任务分流 router_open_session）；
          # 无 role 配置，角色闸已退役。Router 自管委托边界：深度 3、同一根任务树活跃下属总并发 10。
          - id: tools
            name: '@goodjin2/dsh-router/tools'
            config:
              maxDepth: 3
              maxActiveDescendants: 10
          # 协作上下文行（官方 systemPrompt.context：当前会话 ID + 协作目录 + 工具清单）。
          - id: router-context
            name: '@goodjin2/dsh-router/context'
            config:
              order: 100
          # 项目指令（宿主原生 CLAUDE.md/AGENTS.md 注入）。
          - id: agent-instructions
            name: '@deepseek-ai/dsh-agent-instructions'
            config:
              maxBytes: 65536
          # 报时上下文（无歧义时把浏览器时区交给模型，与 standard 预设同款）。
          - id: time-context
            name: '@deepseek-ai/dsh-time-context'
          # 原生执行工具。
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
            disabled: !!js process.platform === 'win32'
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
            config:
              applyPatch: false
          - id: tool-fs-search
            name: '@deepseek-ai/dsh-tool-fs-search'
            config:
              sampleOverCapGlobResults: false
          - id: tool-web
            name: '@deepseek-ai/dsh-tool-web'
            config:
              fetch: true
              searchTimeoutMs: 60000
          - id: tool-todo
            name: '@deepseek-ai/dsh-tool-todo'
            config:
              allowParallelInProgress: true
          - id: tool-jobs
            name: '@deepseek-ai/dsh-tool-jobs'
          # 定时任务四件套（schedule_create/list/update/delete）。
          # Router 会话可自建定时任务；投递目标 new/new_once 开出的会话
          # 复制本会话的组合预设，即 Router。行形状与 standard 预设同款（无 config）。
          - id: tool-schedule
            name: '@deepseek-ai/dsh-tool-schedule'
          # 用户提问（宿主原生浮窗）。
          - id: ask-user
            name: '@deepseek-ai/dsh-tool-ask-user'
          # 子代理（宿主原生服务由 base 全局提供：subagents + spawn 后端）。
          # 控制与发现挂原生工具；派发走 router_dispatch（代码注入职责、内部选
          # spawn），不再挂原生 spawn 工具——防绕过职责注入。
          # 2026-11-18 删 tool-subagent-list-agents 子路径行：桌面 0.2.2-rc.1 已把
          # list_agents 并进主包、./list-agents 导出被删，单挂此行会让预设整树回滚。
          # 2026-11-18 删 tool-subagent（provider spawn）行：派发统一走 router_dispatch。
          - id: delegation
            name: cordis:group
            group: true
            isolate:
              workflowEngine: true
            config:
              - id: tool-subagent-control
                name: '@deepseek-ai/dsh-tool-subagent-control'
          # 默认压缩（宿主原生，非旧 @goodjin2/dsh-router/compaction）。
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
              toolResultPruner: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
              - id: tool-result-pruner
                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
                config:
                  thresholdChars: 8192
                  headChars: 4096
                  tailChars: 1024
`

writeFileSync(new URL('cordis.patch.yml', root), yml)
console.log('written', yml.length, 'bytes')
