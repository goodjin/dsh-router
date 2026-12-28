/**
 * Router 手册默认文本 routerPrompt 与 persona 兜底人设 personaPrompt 测试。
 *
 * 2026-11-30 起提示词分家：Router 手册独立成固定名文件（collaboration/prompts/router.md），
 * 预设级 persona 只剩一句中性兜底身份。本文件盯住：
 *  - routerPrompt 是 Router 视角（不再是「两个角色共用」的底稿、不再有 worker 向导句）；
 *  - 派发只有 spawn / continue 两种（无 fork 机制），并写明背景靠任务说明、交接单与记录传递；
 *  - 手册含「分工衔接参考（谁接谁的活）」小节：哪些角色适合承接上游上下文 / 哪些需要独立视角 / 其余由 Router 判断；
 *  - 记录协议、报告链、拷问式对齐、组队、压缩等 Router 纪律一条不少；
 *  - personaPrompt 是一句中性身份，不承载协作规则；
 *  - 两者都不含宿主插值语法（{{ 或 ${）。
 */

import { describe, expect, it } from 'vitest'

import { personaPrompt, routerPrompt } from '../../src/collaboration/prompt.ts'

describe('routerPrompt — Router 视角的手册文本', () => {
  it('是非空静态字符串', () => {
    expect(typeof routerPrompt).toBe('string')
    expect(routerPrompt.length).toBeGreaterThan(100)
  })

  it('以 Router 主会话的身份开场（不再是两个角色共用的底稿）', () => {
    expect(routerPrompt).toContain('Router 主会话')
    expect(routerPrompt).toContain('本会话直接担任主管')
    // 旧的「两个角色共用 / 公共底稿」框架已删
    expect(routerPrompt).not.toContain('两个角色共用')
    expect(routerPrompt).not.toContain('公共底稿')
    // worker 向导句（「你的具体角色由…段给定」）已删
    expect(routerPrompt).not.toContain('你的具体角色由')
  })

  it('派发只有 spawn / continue 两种（无 fork 机制、无 fromChildId），背景靠任务说明、交接单与记录传递', () => {
    expect(routerPrompt).toContain('spawn')
    expect(routerPrompt).toContain('continue')
    expect(routerPrompt).not.toContain('fork')
    expect(routerPrompt).not.toContain('fromChildId')
    expect(routerPrompt).toMatch(/派发方式只有两种/)
    expect(routerPrompt).toContain('子会话的背景由任务说明、交接单与工作记录传递')
    expect(routerPrompt).not.toContain('新建模式（spawn / fork）')
    expect(routerPrompt).toContain('只在 spawn 生效')
    // 共享任务背景写进子会话的系统提示词规则快照（共享头之后、当前会话 ID 之前），不再放在初始指令里。
    expect(routerPrompt).toContain('系统提示词规则快照会自动带一段')
    expect(routerPrompt).toContain('当前会话 ID 之前')
    expect(routerPrompt).not.toContain('初始指令最前面会自动带一段')
  })

  it('分工衔接参考小节：角色分类（适合承接上游上下文 / 需要独立视角 / 其余由 Router 判断）齐全', () => {
    const start = routerPrompt.indexOf('## 分工衔接参考（谁接谁的活）')
    const end = routerPrompt.indexOf('## 协作纪律')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const section = routerPrompt.slice(start, end)
    // 当前上下文传递方式：靠报告记录、交接单与任务描述（不指向任何 fork 机制/参数）
    expect(section).toContain('工作报告记录、交接单与任务描述')
    expect(section).not.toContain('fork')
    expect(section).not.toContain('fromChildId')
    // 适合承接上游上下文：各类上游 → 下游
    expect(section).toMatch(/实现类[\s\S]*调研员 \/ 架构设计工程师 \/ 缺陷定位员/)
    expect(section).toMatch(/设计类（架构设计工程师）← 调研员/)
    expect(section).toMatch(/测试类（测试工程师等）← 执行者 \/ 实现者/)
    expect(section).toMatch(/评审挑错类[\s\S]*判断仍要独立/)
    expect(section).toMatch(/修复类[\s\S]*缺陷定位员/)
    // 需要独立视角：需求/PRD、独立验收/审核、事实调查/定位、用户视角设计、归档/巡检/发布
    for (const name of [
      '需求与PRD工程师', '需求分诊员', '规格草案撰写员', 'PRD审核员',
      '评审员', 'MR审核员', '发布就绪检查员',
      '调研员', '缺陷定位员', 'CI失败分诊员',
      '交互设计师', '可视设计系统设计师',
      '文档资料归档工程师', '文档巡检员', '未审工作巡检员', '工作区清理员',
      '发布说明撰写员', '部署运维工程师', '部署变更播报员', '依赖升级专员',
    ]) {
      expect(section).toContain(name)
    }
    // 其余由 Router 按当前任务判断；不是硬规则；与共享背景块的关系写明。
    expect(section).toMatch(/其余 \/ 拿不准的由你按当前任务判断/)
    expect(section).toMatch(/不是硬规则/)
    expect(section).toMatch(/共享任务背景块/)
  })

  it('报告链：worker 报给 Router、Router 交给用户、不越级', () => {
    expect(routerPrompt).toMatch(/worker[\s\S]*报给 Router/)
    expect(routerPrompt).toMatch(/不要越级直接找用户/)
    expect(routerPrompt).toMatch(/跨成员沟通由 Router 转达/)
    expect(routerPrompt).toMatch(/跨团队协调由 Router 协调/)
  })

  it('材料自足：rootSessionId、上级、记录种类齐全', () => {
    expect(routerPrompt).toContain('rootSessionId')
    expect(routerPrompt).toContain('上级')
    for (const kind of ['task', 'assignment', 'report', 'summary']) {
      expect(routerPrompt).toContain(kind)
    }
    expect(routerPrompt).toContain('router_record_create')
    expect(routerPrompt).toContain('router_record_list(taskId=归属任务, kind=assignment)')
    expect(routerPrompt).toContain('mode=continue, expectedChildId=')
  })

  it('事实来源分开：工作资料以记录为准、运行事实以 DSH 为准', () => {
    expect(routerPrompt).toMatch(/工作资料以记录为准/)
    expect(routerPrompt).toMatch(/运行事实以 DSH 为准/)
    expect(routerPrompt).toMatch(/模型报告非系统认证/)
    expect(routerPrompt).not.toMatch(/记录是唯一事实源/)
  })

  it('决策归模型、验收归用户；会话结束不自动判任务成功', () => {
    expect(routerPrompt).toContain('用户')
    expect(routerPrompt).toContain('验收')
    expect(routerPrompt).toMatch(/会话结束不自动判任务成功/)
    expect(routerPrompt).toMatch(/没有额外系统完成协议/)
    expect(routerPrompt).not.toMatch(/完成必须走完成协议/)
  })

  it('Router 自己组队：拷问式对齐 + 八类任务 + 复杂度分级', () => {
    expect(routerPrompt).toContain('拷问式对齐')
    expect(routerPrompt).toContain('决策树')
    expect(routerPrompt).toContain('前沿问题')
    expect(routerPrompt).toContain('推荐')
    expect(routerPrompt).toContain('被动')
    expect(routerPrompt).toContain('你自己组队')
    expect(routerPrompt).toContain('## 按任务类型组队（八类）')
    expect(routerPrompt).toContain('## 复杂度分级参考')
    expect(routerPrompt).toContain('## 按任务复杂度选模型级别（router_dispatch 的 level）')
    for (const marker of ['需求理解与PRD', '技术设计', '功能开发', 'bugfix', '测试', 'MR审核', '调研', '归档与发布']) {
      expect(routerPrompt).toContain(marker)
    }
  })

  it('手册含找茬员规则：中等及以上复杂度任务在关键节点加派，简单任务不必', () => {
    expect(routerPrompt).toContain('## 找茬员')
    // 加派条件：中等及以上复杂度（多步骤、涉及共享模块、跨模块/跨栈）
    expect(routerPrompt).toMatch(/中等及以上复杂度[\s\S]*加派一名「找茬员」/)
    expect(routerPrompt).toContain('简单任务不必')
    expect(routerPrompt).toMatch(/方案定稿、实现完成/)
    // 与代码评审员/评审员的区别：专门从反方找漏洞和不足、覆盖方案设计与实现
    expect(routerPrompt).toMatch(/专门从反方找漏洞和不足/)
    expect(routerPrompt).toContain('覆盖方案设计与实现')
    // 只读不改、问题清单区分阻断与非阻断、指出应返回哪个环节
    expect(routerPrompt).toContain('只读不改')
    expect(routerPrompt).toContain('阻断与非阻断')
    expect(routerPrompt).toContain('应返回哪个环节')
  })

  it('上下文与自交接：规则固定、记录按需查询、阶段结束再交接', () => {
    expect(routerPrompt).toContain('## 上下文与自交接')
    // 方案 B：不再教模型「每步注入活跃任务」。
    expect(routerPrompt).not.toMatch(/活跃任务[\s\S]*完整描述/)
    expect(routerPrompt).toContain('不再每步重渲染')
    expect(routerPrompt).toContain('不自动注入上下文')
    expect(routerPrompt).toContain('router_record_list')
    expect(routerPrompt).toContain('阶段结束')
    expect(routerPrompt).not.toContain('自动压缩')
    expect(routerPrompt).toContain('router_compact')
    expect(routerPrompt).toContain('交接单')
    expect(routerPrompt).toMatch(/含更早的交接单/)
    expect(routerPrompt).toMatch(/交接之前先把关键决策写进任务描述/)
    expect(routerPrompt).toContain('compacted:false')
    expect(routerPrompt).toContain('不需要重新组队')
    // 需求背景四点（brief）由工具 schema 说明格式，手册只点名参数
    expect(routerPrompt).toContain('brief')
    expect(routerPrompt).toContain('需求背景四点')
    expect(routerPrompt).not.toContain('任务列表检查点')
    expect(routerPrompt).not.toContain('上一次压缩以来')
  })

  it('一次只服务一个任务（聚焦）：无关需求调 router_open_session 弹窗、同意才建新会话', () => {
    expect(routerPrompt).toContain('## 一次只服务一个任务')
    expect(routerPrompt).toMatch(/router_open_session/)
    expect(routerPrompt).toMatch(/新开一个会话/)
    expect(routerPrompt).toMatch(/不要为它建任务或派子会话/)
    expect(routerPrompt).toMatch(/opened 为 true/)
    expect(routerPrompt).toMatch(/promptAccepted/)
  })

  it('工具名准确：派发只走 router_dispatch，控制与发现用宿主原生工具', () => {
    expect(routerPrompt).toContain('router_dispatch')
    expect(routerPrompt).toContain('send_message')
    expect(routerPrompt).toContain('list_agents')
    expect(routerPrompt).toContain('interrupt_agent')
    expect(routerPrompt).not.toContain('subagent 工具')
    expect(routerPrompt).not.toMatch(/notify 工具|名为 notify/)
  })

  it('角色模板是纯文本，不注册运行时预设', () => {
    expect(routerPrompt).toContain('角色模板')
    expect(routerPrompt).toMatch(/文本/)
    expect(routerPrompt).toContain('router_role_read')
  })

  it('父子邻接与 maxdepth 由宿主 DSH 配置', () => {
    expect(routerPrompt).toContain('DSH')
    expect(routerPrompt).toContain('maxdepth')
    expect(routerPrompt).toMatch(/宿主/)
  })

  it('不含宿主插值语法（{{ 或 ${）', () => {
    expect(routerPrompt).not.toContain('{{')
    expect(routerPrompt).not.toContain('${')
  })
})

describe('routerPrompt — 协作纪律（2026-11-30 用户并入，一个字不许丢）', () => {
  it('「协作纪律」整节在 Router 手册里', () => {
    expect(routerPrompt).toContain('## 协作纪律')
  })

  it('七条纪律逐条在（来自 main 的 bb82231 / 4d37411）', () => {
    const lines = [
      '多步任务先用记录建清单；完成一条立即标完成，不攒批；同一时刻尽量只保留一条进行中。',
      '能并行的独立分工一次派发多个子会话，不串行等待；无关查询拆开并行。',
      '任务与角色对口时就派专门角色，不自己代做；拿不准代码结构或符号时，先读文件与调用链，不凭名字猜。',
      '用户已给出明确指令时立即执行，不等二次确认；只有存在多个可选方案或缺少必要信息时才交用户决定。',
      '子会话失败时记录原因并换下一个候选，不让任务停住；全部候选失败才受阻上报。',
      '只有需要用户拍板或工具拿不到的信息时才停下来问；能自己查到的不问用户。',
      '做完显著代码改动后，主动派「代码评审员」复核。',
    ]
    for (const line of lines) expect(routerPrompt).toContain(line)
  })

  it('纪律落在拷问式对齐之后、「对齐之后：判断、记录与组队」之前（与原公共底稿同位置）', () => {
    const discipline = routerPrompt.indexOf('## 协作纪律')
    const grilling = routerPrompt.indexOf('## 拷问式对齐')
    const align = routerPrompt.indexOf('## 对齐之后：判断、记录与组队')
    expect(grilling).toBeGreaterThan(-1)
    expect(discipline).toBeGreaterThan(grilling)
    expect(discipline).toBeLessThan(align)
  })
})

describe('personaPrompt — 预设级中性兜底身份', () => {
  it('是一句短文本，不承载协作规则', () => {
    expect(typeof personaPrompt).toBe('string')
    expect(personaPrompt.trim().length).toBeGreaterThan(0)
    expect(personaPrompt.split('\n').filter((line) => line.trim() !== '')).toHaveLength(1)
    // 只说身份与「规则固定注入系统提示词」，不含具体纪律
    expect(personaPrompt).toContain('Router')
    expect(personaPrompt).toContain('系统提示词')
    expect(personaPrompt).not.toContain('拷问式对齐')
    expect(personaPrompt).not.toContain('router_dispatch')
    expect(personaPrompt).not.toContain('fork')
  })

  it('不含宿主插值语法（{{ 或 ${）', () => {
    expect(personaPrompt).not.toContain('{{')
    expect(personaPrompt).not.toContain('${')
  })
})
