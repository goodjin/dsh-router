# Router 两级模型设计：主会话直接担任主管

> 状态：**已实现**（2026-11-24）。本文件取代
> [`2026-11-16-router-lightweight-design.md`](./2026-11-16-router-lightweight-design.md)
> 的「角色与通信」「角色模板」「工具与调用顺序」三节；该文的存储、展示、异常与恢复、
> 明确排除等章节继续有效。`docs/requirements.md` 已同步为同一设计。

## 1. 动机

三级模型（用户↔Router↔主管↔成员）里 Router 只做「理解需求 + 派给主管」，而「理解意图、搞清
细节、思考周到、然后分派」本来就是 Router 的定位——再套一层主管是多余的中转：多一次派发、多一份
上下文传递、多一处失真。2026-11-24 起把主管的职责并回 Router 主会话：**Router 自己组队、派发、
跟进、汇审**，子会话一律是执行型 worker，报告链变成两级：**用户↔Router↔worker**。

同时解决三个用户诉求：

1. 每次派任务给子会话都能**新建任务并把子会话关联到任务**——派新任务时建新子会话，追加或修改
   需求时知道该发给哪些子会话；
2. 主会话能**压缩**历史（原诉求是「任务完成时自动压缩」；实现后用户改为「模型主动调工具、只压上次压缩以来、用任务列表表示」，见 §4）；
3. **任务描述驱动上下文**：每次派发都要求主会话更新任务描述，插件据此更新主会话的上下文。

## 2. 决策（用户已拍板）

| 决策 | 选择 | 落点 |
|---|---|---|
| 「主管」角色去留 | **退役**，不再可派发；组织纪律并进 Router 提示词 | `prompt.ts`「按任务类型组队（八类）」「复杂度分级参考」；`RETIRED_PRESET_ROLES` |
| 派发建任务的形式 | `taskId` **可选**：给了在该任务下派发；省略则自动建任务（`taskTitle` 必填，`parentTaskId` 可选→挂父任务下） | `dispatch.ts` |
| 压缩怎么做 | **不自动压**：给主会话一个 `router_compact` 工具，行为规则引导何时压；只压**上一次压缩以来**的已闭合回合，检查点是**任务列表** | `compact.ts`（住在 tools 行） |
| 任务描述驱动上下文 | **注入活跃任务的完整描述**（不是摘要）+ 子会话；每步重渲染、原地替换；配合自动压缩 | `active-tasks.ts`、`context.ts` |

## 3. 派发契约（`router_dispatch`）

> **实现状态（2026-12-08 收口）**：本节「按能力级别选模型」「推理强度取中间档」等小节描述的能力级别实现
> （A–F）已修完独立评审阻断项并合入本地 main（HEAD 4b53ff4），全量 752 passed / 2 skipped、typecheck / build 绿。
> 共享 UI 包 dsh-model-settings-ui 0.2.1 已重建内联进 12 个消费仓。下方描述与最终实现一致；差异处以源码为准。

参数：`rootSessionId`、`role`、`task`、`mode` 必填；`taskId` / `taskTitle` / `parentTaskId` /
`expectedChildId` 按模式可选。

- **spawn（新建；fork 已于 2026-12-17 撤掉，见 §9.8）**：先读角色（无副作用，角色不存在什么都不写）；再解析归属任务——给了
  `taskId` 用它（任务必须存在），省略则 `records.create(kind=task, parentRecordId=parentTaskId)`
  自动建一条；然后经 subagents 服务创建子会话（初始指令含任务、**本任务 taskId**、根会话、
  两级报告链——**不含角色名与职责正文**：职责由上下文行按会话注入子会话的系统提示词，
  归属从分工记录 `sessions[].label` 反查，见 `src/collaboration/role-duty.ts`），最后登记分工记录
  （`assignment.sessions=[childId]`，待处理）。返回
  `{childId, taskId, createdTask, record}`；登记失败返回 `childId + recordError`（子会话已存在不丢）。
  spawn 失败时自动建的任务会留下——这是**准确的**（任务存在、尚未派发），模型可带 `taskId` 重派。
- **推理强度**：**2026-12-08 起改为「取模型声明档位的中间档」**（2026-12-01 版「候选支持才传 medium」、
  更早的「一律中等」均已被取代）：先查宿主模型目录该模型的声明档位
  （`resolveModelInfo(...).reasoning.efforts`），按档名去空白、小写后排序
  （none/off < minimal < low/light < medium < high < xhigh/extra_high < max，未知档排末尾），取排序后中间一档
  （偶数档取靠下那档）作为 `reasoningEffort`，传出模型自己声明的原档名；目录读不到 / 空档位就**不出现该键**
  （按该模型/通道自己的默认）。理由：硬传一档模型不认的强度会让子会话第一轮就死
  （`UNSUPPORTED_REASONING_EFFORT`，2026-11-30 起多次现场）。判定与降级口径集中在
  `src/collaboration/reasoning-effort.ts` 的 `pickMidReasoningEffort`，派发与失败回退两处共用；没配候选时不出现
  `agentOptions`，也不单独补强度。失败回退换下一个候选时按**换过去的那个候选**自己的档位取中间档。
- **按能力级别选模型（2026-12-08 起，与高/中/低标签）**：`router_dispatch` 可选 `level`
  （`high|medium|low`，缺省中，只对 spawn 生效）。生效级别 = 显式标签 > 内置预填 > 默认 medium（身份按「提供方 + 模型」
  逐字精确，允许正斜杠 id）。派发链：按级别取候选（显式 ∪ 预填 ∪ 默认）→ 与宿主可路由目录求交（未安装 / 被隐藏 / failures / 组内缺失的剔除并按 `provider-empty` / `missing` 归因）→ 熔断 → 额度 → 均匀洗牌（Fisher–Yates，`shuffleCandidates`）取首位。退让链 `[L, 中]`：高级别无可路由候选（或全被额度跳过）退到中档继续派，中档无候选才拒绝（建任务之前，不留孤儿任务）；中档是退让终点，中档额度不足时忽略额度照常派（不堵死任务），
  返回 `level` 是嵌套对象 `{requested, used, source, fallback{from, reason, skipped[], note}, note}`，`source` 按实际派出模型的洗牌后首位生效级别取。级别过滤叠加熔断与额度口径（跳过熔断期 / 额度不足候选，全跳过仍照派并说明），
  被跳过候选与不可路由归因落在 `breaker` / `catalog` / `quota` 块。依赖宿主 `sessionController`（模型目录服务，由 `@deepseek-ai/dsh-web-app` 提供、dsh-base 不含；入口用 `ctx.inject(['sessionController'])` 取用器，调用时读 live 值、卸载置 undefined 不留旧引用）：没装 web-app 类宿主或目录读不到时在建任务前拒绝，并区分「目录为空 / 服务未就绪」与「全部不可路由」。
- **continue（追加）**：`expectedChildId` 必填。在所有分工记录里找 `sessions` 含该子会话的，
  **必须唯一**（零个→拒绝「没有登记」；多个→拒绝「归属不唯一」，不猜）。找到后把追加要求
  **自动拼进归属任务的描述**（`[追加要求]` 分隔），再向该子会话投递；回执为空/投递抛错都报错，
  不换队、不新建。
- 旧的「continue 仅限主管」「已登记主管不能新建」「首次派主管必填 teamAdvice」全部删除。

语义上「一个子会话一条任务」就省略 `taskId`；「一个需求多条分工共用一条任务」就给 `taskId`。
追加需求时先用 `router_record_list(taskId, kind=assignment)` 查出子会话，再 `continue`。

## 4. 压缩：模型主动调 `router_compact`（不自动）

> 2026-12-17 更新：从「增量压缩（只压上一次压缩以来）」改为**自交接（自己交给自己）**——全量替换，
> 此前全部工作对话（含旧交接单）一次性替换成一份**交接单**，可反复调；交接后同一会话继续
> （会话 ID / rootSessionId / 子会话树 / 工作记录不变，不需要重新组队）。下文已按新口径修订。

第一版做成「子会话 settle → 自动压缩」触发器行，用户改为主意：**不自动压**，给主会话一个工具、
在行为规则里引导，而且对压缩内容有两个硬要求——**同一会话内全量交接（含旧交接单一并被取代）**、**用任务列表的形式表示**。
查宿主事实后，这两个要求决定了不能走宿主自带的摘要器：

- 宿主 `compactNow` 每次 `selectCompactableRange` 都从 surface 第一个非系统节点重新选范围，摘要器
  指令还要求「把 PRIOR checkpoint 合并成一份累积摘要」——它是**模型做的累积合并**，每次从头合并、
  花一次模型调用。
- 摘要器指令是写死的八段英文结构（`COMPACTION_INSTRUCTION` 常量），没有任何注入口——做不出
  「任务列表」。

所以工具自己做，三步，全部走公开 API，**不再需要 compaction isolate 组里的独立行**（删掉了触发器行）：

- **选范围**（`findCompactRange`）：全量交接——起点 = head 的 `system/message`（保留）与第一个非系统
  消息节点（原始任务消息，保留）之后；旧交接单（`isCompactCheckpointSource` 认得的 user/message）
  一并进范围、被新交接单取代（第一个非系统节点本身就是旧交接单时没有可保留的消息，一并进范围）；
  终点 = 当前回合（最后一个 `turn/start`）之前的最后一个 surface 节点——**当前这轮（含本次调用）
  一个字不动**；终点再按工具调用/结果配对回退（`toolPairingBalancedBefore`），宁可不压也不切开
  任何一对。没有可压的新内容（第一轮 / 范围里只有旧交接单——别原样自我替换）返回 `compacted:false`
  （不是错误）。
- **生成交接单**（`renderTaskListCheckpoint`）：**任务列表**直接从工作记录生成（全部任务含已报告：
  状态、一句目标、子会话、最近报告；子任务缩进挂在父任务下）——确定性、不花一次模型调用；另有可选的
  `brief` 需求背景四点（用户的原始需求 / 为什么要做 / 任务形成过程 / 任务的规范化说明，能写就写、
  不掌握留空，缺的分点省略、全缺整节省略）；模型用 `notes` 附上几条「关键决策/发现/用户纠正/未决
  事项」，补记录里没有的对话结论。外层套
  `<compacted-summary>`：宿主摘要器之后若因压力再压，会按它的规则把它当 PRIOR checkpoint 合并。
- **落地**：按宿主压缩事务协议写三条事件——`compaction/start`（`turn:null`，独立手动尝试）→ 一条带
  `surfaceOp: {op:'replace', startSeq, endSeq}` 与 `sourceEventSeqs`（全部被遮蔽节点）的 user/message
  （`createUserMessage` 构造，source 用 `compactCheckpointSource(CompactionId(uuid))`，UI/日志据此
  认成检查点）→ `compaction/end`。中途失败也写 `end(error)`，不留悬空锁。

行为规则（`prompt.ts`「上下文与自交接」）引导：什么时候调（历史很长 / 要开新阶段 / 上下文快满时，
可反复调、不会越积越多）、**交接之前先把关键决策写进任务描述**（交接单来源是记录，对话里没进记录
的只有 notes 能带走）、交接后同一会话继续不需重新组队、`compacted:false` 别重试。

宿主自己的压力压缩仍然存在（上下文溢出时的安全网），它走自己的累积摘要；本工具是模型主导的、
结构化的那一层。

## 5. 任务描述驱动的上下文（`active-tasks.ts` + `context.ts`）

协作上下文段（`systemPrompt.context`）**每步重渲染、原地替换、不进历史**。往里注入**活跃任务**：
只收 `workLabel` 不是「已报告」的任务（无标签视为未报告=活跃），按创建序，上限 `maxTasks`（默认 5），
每条带**完整描述正文**（用户选择）和它下面登记的子会话（`assignment.sessions`），并提示
`router_dispatch(mode=continue, expectedChildId=…)` 的追加方式。

`text()` 是同步回调，不能 `await` 记录读取；TTL 会有一拍滞后。做法：共享服务
（`routerCollaboration`）里放一份按 `rootSessionId` 键的视图缓存，**tools/dispatch 行每次成功写
记录后 `await` 刷新**（几份小 JSON，代价可忽略），context 行同步读——写完立刻新鲜，零滞后。
缓存没有（刚启动/首次装配）就后台刷一次并渲染「加载中」。

与 `router_compact` 配合：检查点是任务列表、活跃任务的完整描述又每步注入——**把关键决策写进
任务描述而不是只留在对话里**，这是模型给「压缩后的自己」留状态的方式。

只对根会话生效：context 行把当前会话当作 root 去 `records.list`；worker 的任务正文已在它的
派发初始指令里，不重复注入。

### 明确不做：用模型写的文本直接替换历史

公开压缩 seam 的摘要由后端（LLM）生成，不接受调用方提供摘要；要自己写 `surfaceOp: replace`
得走低层会话改写，风险高，而且「注入 + 压缩」两招已经达成目的。

## 6. 角色库 v3

预置角色 16 → **15**：「主管」退役。退役逻辑（`RETIRED_PRESET_ROLES`）：种入时若磁盘上的
`主管.md` 内容等于它任一版历史文本（v1 摘要 / v2 / v3 含「一律用 fork」）→ 删除；用户改过的
**永远不动**（宁可留一个孤立角色）。`RoleStore` 为此新增 `remove(name)`。

## 7. 记录存储的一处语义澄清

`parentRecordId` 按种类分：**任务的父只能是另一个任务**（跨任务层级，派发时自动建的子任务挂在
主任务下）→ 核父任务存在；非任务记录的父是同任务内记录（报告挂在分工下）→ 核同任务记录存在。
此前任务从未用过 `parentRecordId`（旧校验下不可能通过），故向后兼容。

## 8. 验收与边界

- 门禁：`npm run typecheck` + `npm test`（含 `compact.spec`、`active-tasks.spec`、dispatch 两级契约、
  roles 退役与 `remove`、context 任务注入与行接线、records 父子语义）+ `npm run build`；
  `check-subrows` / `check-collaboration-host` / `check-collaboration-client` / 容器 `check-host-rows`
  双宿主全绿。`check-collaboration-host` 会在两个宿主里真实 import `dist/tools.js`，证明
  `@deepseek-ai/dsh-compaction`、`/checkpoint`、`dsh-llm` 三个宿主侧导入在运行时解析得到。
- 真实宿主上 `session.append(..., {surfaceOp: replace})` 的落地效果（UI 折叠、后续宿主压力压缩
  认出 PRIOR checkpoint）只有桌面版实机能证；范围与配对规则有单元测试覆盖。
- `maxDepth` 仍为 2：worker 仍可为自己的子任务派发一层 helper。
- 明确排除：任意成员互通网络、任务图调度、自动验收、用模型文本替换历史。

## 9. 增补：Router 提示词独立文件化 + 删除 fork 派发模式（2026-11-30）

本节是对上文架构的**增补**，不推翻上文：上文 §3 的派发契约、§5 的上下文注入继续有效，
被本节修改的部分以本节为准。

### 9.1 为什么改

上文把 Router 的行事规则与 worker 的公共底稿合成一份文本，放进**预设级 persona**
（`complete:true`）。persona 是预设级的——根会话与被派发的子会话跑同一个预设组合，
同一份文本两边都收，于是 Router 的规则对 worker 是噪声，worker 的向导句对 Router 是噪声；
两份职责混在一处，谁都读不全。

另外 `fork` 派发模式（子会话继承父级已完成轮次）在实际使用中代价高、收益小：分工材料本
来就要求自足，带父级历史只是多烧令牌并放大噪声。

### 9.2 新布局：提示词分家

| 承载物 | 内容 | 收它的会话 |
| --- | --- | --- |
| 预设 persona prefix | **一句中性兜底身份**（`personaPrompt`，`complete:true` 保留以压制宿主默认人设） | 根会话与子会话都收到这一句 |
| 固定名文件 `collaboration/prompts/router.md` | **Router 手册**（Router 视角的行事规则；内置默认见 `src/collaboration/prompt.ts` 的 `routerPrompt`） | 由协作上下文注入**没有职责段的会话**（根会话 / Router 会话） |
| 协作上下文的「你的角色与职责」段 | 角色名 + 职责正文 | **有职责段的会话**（被派发的子会话），照旧只拿这一段 |

- Router 手册**不在角色库里**：它不是角色、不注册运行时预设、不出现在派发菜单；
  它是角色库之外的一个固定名文件，用户可直接改。
- **worker 侧不新增任何底线守则**：不加文件、不加注入行。worker 靠职责段 + 派发初始指令 +
  上下文段既有公共要点（记录种类 / rootSessionId 纪律 / 工具清单）。

### 9.3 文件纪律（三条，与预置角色种入同款精神）

1. **缺失才种**：插件启动时（`entry.ts`）文件不存在 → 写入内置默认；
2. **已存在永不覆盖**：文件在（哪怕用户改过）→ 一个字都不动（写文件用独占创建 `wx`）；
3. **渲染期读失败不改盘**：读不到（权限、盘坏、并发写坏）或内容为空 → 用内存里的内置
   默认渲染，不写盘、不覆盖用户改过的内容。

读取带 **10 秒 TTL 缓存**（过期后台刷新、渲染仍用上一份；模式参考角色清单缓存与 role-duty
缓存），所以用户改完 `router.md` **不用重建插件**，TTL 内或重启后即生效。

路径：`<DSH_HOME>/router/collaboration/prompts/router.md`（`dataDir` 缺省 `DSH_HOME/router`，
协作命名空间内部，与记录/角色模板同一个 `collaboration/` 根）。该文件不走 `PathGuard`
（守卫只覆盖记录与角色模板两个 JSON 存储的命名空间），与 `collaboration/sessions/` 的会话
绑定文件同一档次。

### 9.4 注入分支：判据是「会话绑定」，不是「职责缓存」

**判据**：盘上的会话绑定文件 `collaboration/sessions/<sha256(sessionId)>.json`——

| 会话种类 | 依据 | 上下文段渲染 |
| --- | --- | --- |
| `child` 被派发的子会话 | 绑定文件在（或本进程派发过它） | 职责已解析 → 渲染「## 你的角色与职责」；**没解析**（缓存过期 / 角色模板缺失 / 解析失败）→ **两段都不渲染**（宁缺勿错，与引入手册之前一致）。**手册一个字都不进子会话** |
| `root` 确认不是子会话（根会话 / Router 会话） | 绑定文件确认不在 | 渲染「## Router 手册」（手册全文 + 文件路径） |
| `unknown` 还没查到 / 查不到 | 读盘失败等 | 两段都不渲染，后台继续查 |

**不能用「职责缓存有没有命中」当判据**：缓存未命中既可能是根会话（本来就没职责），
也可能是子会话的缓存过期（默认 30 秒 TTL）或解析失败——用错判据会把根会话专属的
约 8KB 手册注进执行型子会话，违反「worker 侧零新增守则」。评审（2026-11-30）把这条
判为阻断项并已修复：`role-duty` 服务新增 `kind(sessionId)` / `refreshKind(sessionId)`，
渲染期同步判绑定文件是否存在（`text()` 是同步回调），后台异步复核。

配套收紧两处：

- 派发时**绑定尽早落盘**（`prime` 之后立刻 `bind`，不再等分工记录登记完）——绑定文件
  同时是「这个会话是子会话」的判据，写晚了子会话会被当成根会话；
- `prime` / `bind` 把会话记进进程内的「已派发子会话」集合，绑定写盘失败等异常路径下
  也不会把子会话误判成根会话。

缺 agent 面（宿主没给会话 id）的那一拍**不注入手册**：不知道当前会话是谁，就无法确认
它是根会话——按宁缺勿错处理。

### 9.5 派发模式收敛为 spawn / continue

`fork` 删除：模式枚举、参数校验、错误信息、工具描述与提示词文本里的 fork 描述全部清掉；
新建子会话时 `startActivation` 的 `provider` 固定传 `spawn`。`mode=fork` 现在被
`INVALID_INPUT` 拒绝（不创建子会话、不落记录）。

### 9.6 验收

- 门禁三条（`npm run typecheck` / `npm test` / `npm run build`）全绿；
- 候选绝对路径双宿主声明核查与客户端激活预检全绿；
- 新增用例覆盖：种文件（缺失→补、已存在→不动）、读失败兜底、根会话注入 Router 手册 /
  子会话只注入职责段、`mode=fork` 被拒；
- 判据回归用例（2026-11-30 评审阻断项）：子会话职责缓存过期那一拍两段皆无、宿主重启后
  子会话第一拍不拿手册、根会话（无绑定）拿手册、职责解析失败的子会话不拿手册、
  判据以绑定为准（`tests/collaboration/router-manual-injection.spec.ts`）。

### 9.7 增补：fork 恢复为可选派发模式（2026-12-17）

§9.5 在 2026-11-30 以「一刀切删除」为由移除 fork（代价高、收益小）。后续用户不认同这个判断：
Router 收到的是用户原始需求，子会话若能共享这些背景有好处；关键看 Router 自己会话里噪声多不多、
上下文长不长，应由 Router 自行决定要不要复用历史，而不是禁用。

据此 fork 恢复为可选派发模式（§3 派发契约的 mode 从 spawn/continue 扩回 spawn/continue/fork）：
- **spawn**：轻装新建，不继承父级历史（常规默认）。
- **fork**：新建并继承父会话已完成轮次作为背景，由 Router 按自身上下文噪声自定是否用；代价是多烧令牌
  + 放大噪声，只在确实需要原始需求背景时才用。
- **continue**：向既有子会话追加要求（不变）。

宿主 fork 能力（`@deepseek-ai/dsh-subagent-fork-in-process`）始终在，`cordis.patch.yml` 无需新增
声明行。§9.5/§9.6 的历史原文保留（记录当时的删除决策）。

> 2026-12-17 更新：用户改主意，fork 再次撤掉（派发回到 spawn / continue 两种）；本节只作历史记录，
> 以 §9.8 为最新口径。

### 9.8 增补：撤掉 fork 派发模式（2026-12-17）

用户新决定：Router 加入交接单、任务记录与聚焦规范后，fork 已不合适——子会话的背景应由任务说明、
交接单与工作记录传递（子会话自己读记录）；fork 会把父对话每轮重发、多烧 token、放大视角噪声。

据此撤掉 fork（§3 派发契约的 mode 从 spawn/continue/fork 回到 spawn/continue）：
- **spawn**：轻装新建，不继承父级历史（常规默认；背景靠任务说明、交接单与记录传递）。
- **continue**：向既有子会话追加要求（不变）。
- 新建子会话的 `provider` 固定传 `spawn`；`mode=fork` 被 `INVALID_INPUT` 拒绝（不创建子会话、
  不落记录）；工具描述、Router 手册与文档里的现行 fork 措辞一并清掉。
- §9.5（删除 fork）与 §9.7（恢复 fork）的历史原文保留，记录两次决策；以本节为最新口径。

### 9.9 增补：fork 接力（spawn 的可选来源 fromChildId，2026-12-18）

§9.8 撤掉了 `mode=fork`，但「从上游 worker 继承上下文」的诉求换了个落点：`mode` 仍只有
`spawn` / `continue` 两种，`spawn` 增加可选参数 `fromChildId`——从既有子会话 fork 新建。

- **宿主前提（读 0.3.0-rc.2 解包源码核实）**：
  - fork 种子 = `parent.session.seq`：`manager.startLocal` 在 `provider.inheritsParentContext` 为真时取
    `forkAsOf = parent.session.seq`，`materialize` 读 `parent.session.readEvents(0, forkAsOf)` 取最后一个
    `turn/end` 播种给子会话；`fork` 提供方（`dsh-subagent-fork-in-process`，dsh-base 默认注册）即此类。
  - `startActivation` 只校验 `spec.parent` 是 exact live agent（`agents.get(parent.id) === parent`），
    `rootOf(parent)` 对 `origin: subagent` 的委托会话要求它在 `resident` 表里；**没有**「parent 必须是调用方」的校验。
  - `resolveChildDepth`：子深度 = parent 深度 + 1，超过 `maxDepth` 抛 `SubagentDepthError`。
  - **关键限制**：子会话空闲落地时 `finishDisposal` 会 `handle.dispose()`（从 `ctx.agents` 注销）并
    `resident.delete(childId)`；已结束（settled）的子会话既不在 `agents` 也不在 `resident`，
    `rootOf` 直接 `UNAUTHORIZED`。也没有「不带消息的冷恢复」公共入口（`sendMessage`/`deliverPrompt`
    会把消息投进去跑一轮，`selectModel` 的恢复是维护态、返回前即关闭）。→ **只有仍在运行（resident）的
    子会话能当 fork 来源**；已结束的来源无法 fork，只能普通 spawn（上下文靠报告记录/交接单/任务描述传递）。
  - `delivery: 'parent'` 的完成通知送给 `ancestors.at(-1)`（直接 parent）；fork 的 parent 是来源 worker 而
    不是 Router，故 fork 分支用 `delivery: 'caller'`（不通知 parent，也不吵醒来源 worker；结果照旧由
    worker 用 `send_message` + 报告记录报给 Router）。`delivery: 'caller'` 时宿主不追加
    「final answer delivered automatically」指引，`startActivation` 照常落本地子会话。
- **实现落点**：
  - `router_dispatch` 新增可选参数 `fromChildId`（只配合 `spawn`，`continue` 携带被拒）。校验：形状非空 →
    在本根会话 `assignment` 记录的 `sessions` 里能查到 → `deps.liveAgent(fromChildId)` 取得到 live agent
    （`src/tools.ts` 经 `ctx.get('agents').get(id)` 提供）→ 不是调用方自己。未登记 / 不在运行都
    `INVALID_INPUT` 并说明，且在任何副作用之前拒绝（不建任务、不落记录）。
  - 走 fork 时：`provider: 'fork'`、`parent: 来源 live agent`、`maxDepth: 3`（容纳 worker→fork→再 fork 链）、
    `delivery: 'caller'`；其余（角色读取、模型选级、职责预热/绑定、任务归属、分工登记、失败清理）照旧。
  - 初始指令在共享任务背景之后、公共段之前插一段过渡说明：「## fork 接力（从上游子会话继承上下文）——
    这段上下文来自 <来源角色>（childId）的会话；现在你是 <角色>」，并说明直接上级是 Router、完成通知
    不经来源会话（`composeDispatchInstruction` 的 `forkFrom`、`formatForkRelayNote`）。
  - 宿主未注册 `fork` 提供方时把 `NO_PROVIDER` 包成清晰的 `IO_ERROR`（提示改用普通 spawn）。
  - 返回值在 fork 时多一个 `forkFrom: { childId, role? }`。
- **Router 手册**（`src/collaboration/prompt.ts`）新增「## fork 接力（从上游 worker 继承上下文）」：
  适合接力的分工（实现类←调研/架构/缺陷定位；设计类←调研；测试类←执行者/实现者；评审挑错类←实现者；
  修复类←缺陷定位）、不适合接力的清单（需求/PRD、独立验收/审核、事实调查/定位、用户视角设计、
  归档/巡检/发布）、以及「由 Router 最终判断、来源已结束或拿不准就 spawn、共享背景块之上再带细节」。
- 测试：`tests/collaboration/dispatch.spec.ts` 新增 `dispatch_fork_relay` 用例组；`prompt.spec.ts` 增补
  手册断言；`mode=fork` 仍被拒、`mode` 枚举仍只有两种。

> 2026-12-18 更新：`fromChildId` / fork 接力实现已撤掉。宿主限制「已结束的子会话不能当 fork 来源」
> （见上「关键限制」），按现有流程用不上，用户决定先撤掉这个参数与机制：`router_dispatch` 恢复原样
> （只有 `spawn` / `continue`；`spawn` 的 `parent=调用方`、`provider='spawn'`、`maxDepth=2`、`delivery='parent'`），
> 去掉 `fromChildId` 参数与校验、`liveAgent` 装配、`forkFrom` 返回值与初始指令过渡说明；现行口径回到
> 「派发只有 spawn / continue；子会话背景靠任务说明、交接单与工作记录传递」。
> 但 Router 手册里的**角色分类规范保留**：改写成「## 分工衔接参考（谁接谁的活）」——说明子会话之间不继承
> 对话历史、上游产出靠工作报告记录/交接单/任务描述传递；列出哪些角色适合承接上游上下文、哪些需要独立视角，
> 其余由 Router 按当前任务判断（不再指向任何 fork 参数）。本节实现描述只作历史记录。
