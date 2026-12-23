/**
 * 类型窄声明：`@goodjin2/dsh-superpowers` 不发布 .d.ts（lib/ 是无类型的构建产物），
 * 这里只描述本仓消费的护栏行契约——完整实现与注释在
 * dsh-superpowers/lib/model-switch-guard.js（本仓 tsdown 构建期内联）。
 */
declare module '@goodjin2/dsh-superpowers/model-switch-guard' {
  /** Cordis 行名（登记标识）。 */
  export const name: string
  /** 依赖声明：等 `compaction` 服务（压缩引擎与其钩子）装好再初始化本行。 */
  export const inject: string[]
  /** 注册 `agent/request` 前置监听：切换模型时压缩失败则降级放行（只接该类失败）。 */
  export function apply(ctx: unknown): void
  /** 宿主压缩引擎在切换模型路径上抛的错误码（本行只接这一种失败）。 */
  export const MODEL_SWITCH_COMPACTION_FAILED: string
}
