/**
 * 模型切换护栏行（宿主预设子行，2026-12-23 从 profile 重述收编进本仓预设定义）。
 *
 * 做什么：宿主 compaction-basic 在「切换模型」时会先压缩历史再切；压缩失败
 * （典型：压缩请求打到的模型配额耗尽，2026-11-11 MiniMax 429 现场）会抛
 * `MODEL_SWITCH_COMPACTION_FAILED` 并**拒绝整个切换**，换个模型重试还是同一结局。
 * 本行在 `agent/request` 上加一层前置监听：只接这一种失败——降级为「告警 +
 * 会话内可见通知 + 按目标模型继续切换」，与步骤压力 / 上下文溢出两类压缩触发器
 * 的降级行为拉齐。其余错误原样上抛，不吞。
 *
 * 为什么住在本仓：这行必须挂在**预设压缩组的 config 列表内部**（与压缩引擎同
 * 一个隔离域、同一个 `compaction` 服务实例），且 `inject: ['compaction']` 保证
 * 压缩服务的钩子先装好。压缩组只能由预设的定义者改——router 预设的定义者就是
 * 本仓，profile 不再重述本预设（2026-12-23 起），所以护栏随定义走，不再借道
 * profile 手抄。superpowers 预设自己的同款护栏行不受影响，两处各管各的预设。
 *
 * 实现单一来源：本文件只做再出口，正文在
 * `@goodjin2/dsh-superpowers/model-switch-guard`（`file:` 构建期依赖，tsdown
 * 内联进 dist/model-switch-guard.js；运行时零依赖）。类型窄声明见
 * `src/dsh-superpowers.d.ts`（superpowers 仓不发布 .d.ts）。事故史与排序原理
 * （为什么必须 prepend + inject）见该模块头注释与容器 docs/EXPERIENCE.md。
 */

export { apply, inject, name } from '@goodjin2/dsh-superpowers/model-switch-guard'
