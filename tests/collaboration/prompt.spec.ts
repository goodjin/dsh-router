/**
 * Router 手册默认文本 routerPrompt 与 persona 兜底人设 personaPrompt 测试。
 *
 * 2026-11-30 起提示词分家：Router 手册独立成固定名文件（collaboration/prompts/router.md），
 * 预设级 persona 只剩一句中性兜底身份。本文件盯住：
 *  - routerPrompt 是 Router 视角（不再是「两个角色共用」的底稿、不再有 worker 向导句）；
 *  - 全部 fork 描述已删（派发只有 spawn / continue）；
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

  it('派发只有 spawn / continue，全部 fork 描述已删', () => {
    expect(routerPrompt).toContain('spawn')
    expect(routerPrompt).toContain('continue')
    expect(routerPrompt).not.toContain('fork')
    expect(routerPrompt).toMatch(/派发方式只有两种/)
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
    for (const marker of ['需求理解与PRD', '技术设计', '功能开发', 'bugfix', '测试', 'MR审核', '调研', '归档与发布']) {
      expect(routerPrompt).toContain(marker)
    }
  })

  it('上下文与压缩：活跃任务完整描述 + router_compact 主动压', () => {
    expect(routerPrompt).toContain('## 上下文与压缩')
    expect(routerPrompt).toMatch(/活跃任务[\s\S]*完整描述/)
    expect(routerPrompt).not.toContain('自动压缩')
    expect(routerPrompt).toContain('router_compact')
    expect(routerPrompt).toContain('任务列表检查点')
    expect(routerPrompt).toMatch(/上一次压缩以来/)
    expect(routerPrompt).toMatch(/什么时候压/)
    expect(routerPrompt).toMatch(/压之前先把关键决策写进任务描述/)
    expect(routerPrompt).toContain('compacted:false')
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

describe('personaPrompt — 预设级中性兜底身份', () => {
  it('是一句短文本，不承载协作规则', () => {
    expect(typeof personaPrompt).toBe('string')
    expect(personaPrompt.trim().length).toBeGreaterThan(0)
    expect(personaPrompt.split('\n').filter((line) => line.trim() !== '')).toHaveLength(1)
    // 只说身份与「规则由上下文注入」，不含具体纪律
    expect(personaPrompt).toContain('Router')
    expect(personaPrompt).toContain('协作上下文')
    expect(personaPrompt).not.toContain('拷问式对齐')
    expect(personaPrompt).not.toContain('router_dispatch')
    expect(personaPrompt).not.toContain('fork')
  })

  it('不含宿主插值语法（{{ 或 ${）', () => {
    expect(personaPrompt).not.toContain('{{')
    expect(personaPrompt).not.toContain('${')
  })
})
