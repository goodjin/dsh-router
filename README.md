# dsh-router

DSH Router：**由模型主导的团队协作插件**——一个 Router 入口接任务，Router 主会话**直接担任主管**
（两级模型，2026-11-24 起）：先拷问式对齐把模糊想法逼清，再用宿主原生子会话组建成员、分工、跟进、
汇审；模型决定拆分、派发、补做、汇总，用户决定最终交付是否满足要求。
DSH 管会话、通信、执行工具、持久化与宿主权限，插件只保存工作记录、提供协作规则、展示资料。

> **设计与需求权威**：两级模型设计见
> [`docs/superpowers/specs/2026-11-24-router-two-level-supervisor-design.md`](docs/superpowers/specs/2026-11-24-router-two-level-supervisor-design.md)
> （取代 11-16 轻量设计中的角色/模板/工具三节，其余章节仍有效）。
> 本 README 描述的是**当前两级设计**；`docs/requirements.md` 已同步为同一设计。
> 历史上的 executor/dynamic/aliases/三层记忆/状态机/收编等旧方案见 `docs/superpowers/specs/`
> 与 `docs/superpowers/plans/` 的历史决策记录，**旧用户数据与历史分支不删、不兼容、不迁移**。

> **开发与排障请先查官方文档**：本插件的宿主契约（子会话、模型、持久化、提示词组装）以
> DeepSeek Harness 官方文档为准。本地镜像见
> [`../docs/official/README.md`](../docs/official/README.md)，线上版本见
> <https://deepseek-harness.github.io/deepseek-harness/>。

## 设计思路

这一节讲 Router 为什么这样设计——不是罗列功能，而是说明每一处设计的用意。

### Router 主管：理解用户、组织团队

Router 是一个「超级 agent」：它的价值不在亲自写代码、改文档，而在于把用户模糊的想法逼成一个想得透、说得清、可以直接分派的需求。所以 Router 主会话直接担任主管，不另设「主管」角色——它只做四件事：与用户对齐、组队派发、跟进进度、汇审汇报。真正的执行全部分给子会话（worker）。分工链是「用户 ↔ Router ↔ worker」，Router 居中转达、协调，不越级。一个会话只服务一个任务：同一任务内的追加、修正、迭代照常处理，与当前任务无关的需求分流到独立的 Router 会话去做（`router_open_session` 弹窗确认后新开会话并把用户原话转过去）——聚焦把一件事做好，不在一个会话里承担无限任务。

Router 接到任务的第一动作不是建任务、派发，而是**拷问式对齐**：把每个模糊点当成决策树的分叉，按「轮」推进，每轮只问当前能直接问的前沿问题，每个问题都带推荐答案、让用户一句「同意」就能往下走。对齐到位的标准很严格——没有东西再留在心照不宣的假设里，每个分支都走过、每个决策用户都明确表态。这样组队时才有清晰的需求、约束、验收条件可写进分工，下游据此自读、不用转述。

### 角色列表：预置 + 动态创建

角色模板是「职责文本」，帮助 Router 选对人，本身不注册成运行时预设、不含插件树。插件首次启用幂等种入一批预置角色（专业类型：需求与 PRD 工程师、架构设计工程师、前端/后端/各语言程序员、测试工程师、代码评审员、调研员、MR 审核员、找茬员等）。预置角色分两层：上下文清单只注入首行摘要（控制体积），全文则在派发时注入被派子会话的系统提示词。

**中等以上复杂度的任务加派「找茬员」**：多步骤、涉及共享模块、跨模块/跨栈的任务，在关键节点（方案定稿、实现完成等）加派一名找茬员专门从反方挑漏洞与不足——方案设计、实现、测试/验收覆盖、文档与边界条件都找；它与代码评审员/评审员的区别是专门从反方找漏洞和不足、覆盖方案设计与实现，只读不改、产出带证据/位置的问题清单（区分阻断与非阻断、指出应返回哪个环节）。简单任务不必加派。

预置不是限制。找不到对口的角色时，可以用 `router_role_save` 当场创建一个——按名 upsert、名称全局唯一。一个角色一个 md 文件（文件名 = 角色 ID，稳定不随名称变），可以直接手工编辑。派发子会话时职责由代码注入子会话的系统提示词，Router 不在派发指令里重复角色名与职责。

### 任务分派：spawn / continue，共享前缀省 token

派发只走 `router_dispatch` 一条工具，方式有两种：

- **spawn**：轻装新建子会话，任务说明材料自足，子会话不继承 Router 的对话历史。这是常规默认；子会话的背景由任务说明、交接单与工作记录传递（子会话自己读记录）。
- **continue**：向既有子会话追加要求（把追加内容拼进任务描述），不新建。

新建子会话时可传可选参数 `title`。标题去首尾空白后不能为空，最多 80 个 UTF-8 字节；只在 `spawn` 生效，`continue` 不接受。设置成功后标题被固定，不会被自动生成覆盖。标题服务不可用、取不到活会话或设置失败都不拦派发，原因写在 `diagnostics.titleStatus`（正常派发不带 `diagnostics`）。不传 `title` 时自动起一个默认标题「任务摘要（角色名）」（摘要取任务文本开头 40 字、空白折叠；角色或任务为空时退到另一方 /「子会话」），续派时若子会话还没有标题也会补写一个（已有标题不覆盖）。

`fork` 派发已撤掉（2026-12-17）：背景应由任务说明、交接单与记录承载，继承父对话历史会每轮重发、多烧 token、放大视角噪声；历史与原因见设计文档 §9.8。

**prompt cache 与省 token 的关键（方案 B，2026-12-22 起）**：每个会话的规则在创建时固定进系统提示词（唯一一条 `complete: true` 的 `router-rules` 段，落盘为 `collaboration/sessions/<sha256(sessionId)>.rules.json`）：根会话拿中性身份 + Router 手册全文 + 角色目录 + 工具用法，子会话拿中性身份 + 任务树共享任务背景（可选）+ 角色职责全文 + 子会话工作协议（不含手册与角色目录）。历史只追加，规则不再每步重渲染；工作记录也不自动注入，由工具按需查询。改手册 / 角色只影响之后新开的会话，已有会话要人在工作台显式刷新（`POST /router/collaboration/session-rules/refresh`），安全收紧（`collaboration/security.json`）按内容哈希只增采纳、拼进同一段。相邻请求只有尾部新增内容变化，前缀缓存才能持续命中。

**工具首次返回收短（2026-12-22 起）**：进历史的是 `output.render`，所以创建/更新/角色工具只回执关键字段，不回显正文或职责全文：`router_record_create` 回 `{ok, id, taskId, kind, title, workLabel?, path}`；`router_record_update` 回 `{ok, id, taskId, title, workLabel?, updatedAt, path}`；`router_role_list` 回 `[{id, name, summary}]`（summary = 职责首个非空行），`router_role_save` 回 `{id, name, summary}`；`router_dispatch` 正常回 `{ok, childId, taskId, createdTask, recordId, model?, level:{requested, used, source}}`，异常明细（记录没写上、级别退让的 `levelFallback` 与人话 `levelNote`、熔断/目录/额度跳过、标题没改成、绑定回退）只放 `diagnostics`；`router_compact` 成功回 `{compacted:true, shadowedCount, taskCount, checkpointSeq, estimate}`，不回交接单正文。`router_record_read` / `router_record_list` / `router_role_read` 保持完整正文与过滤。失败仍走工具错误（`code` + `message`）。存储层与工作台 HTTP 路由不变。

**前缀与缓存统计（2026-12-22 起，评审后修订）**：`src/collaboration/prefix-stats.ts` 在预设作用域的 `context.ts` 里监听 `llm/stream`（主对话请求，忽略带 `purpose` 的辅助调用）与 `session/event`（助手消息 usage、`compaction/start|end`）。宿主事件钩子表是全局的，预设作用域监听也会收到其它会话的 `llm/stream`；统计按 `sessionId` 分桶，验收一律按本会话 `sessionId` 读，不把全应用请求数当 Router 请求数。请求按稳定顺序（`system` 槽最前、tools 其次、messages 在后）拼字节算 sha256 与相邻请求公共前缀字节，`stablePrefixRatio = 公共前缀字节 / 上一次总字节`（只差 `system` 槽也算前缀变化，不误报 1）；变化点只允许 `rules / safety / tools / time-context / compaction / tail / unknown`，刷新、安全收紧、压缩那一步不计入正常一致率（`prefix.normal` 单独统计）。`time-context` 因 `llm/stream` 的 user 输入不带 `source`，按宿主报时文本特征 `Time sampled while preparing turn N, step M:` 识别（有 `source.kind==='time-context'` 也认），识别不了归 `tail`/`unknown`。用量只记助手消息的三个字段 `inputTokens`（未缓存量，不再减 `cacheReadTokens`）、`cacheReadTokens`、`cacheWriteTokens`，无 usage 记空不估算；压缩只把宿主摘要器计入 `compaction.started/succeeded/failed/notSmaller/failureRate`，`router_compact` 在 append start 前登记自己的 `compactionId`（self ids），单独计入 `compaction.self` 与 `selfHandoffRejected`（不足 50% 被拒，不算失败）。每个会话第一次见到 tools 时记工具表字节长度与 sha256。进程内按会话累计，可选追加 `collaboration/prefix-stats/<sha256(sessionId)>.jsonl`（只追加，不含消息正文 / 工具 schema 原文）；工作台 `GET /router/collaboration/prefix-stats?sessionId=` 返回累计数字、变化点计数与工具表哈希/字节，不返回原文。验收读法：相邻请求前缀一致率 = `prefix.stablePrefixRatio`（ratio===1 次数 / 有比值次数），未缓存输入 = `usage.inputTokens`，宿主摘要器压缩失败率 = `compaction.failureRate`（宿主 `compaction/end` 带 error 次数 / 宿主 `compaction/start` 次数，不含自交接），自交接看 `compaction.self`，主动压缩缩减比例按 `estimate`（`meter` / `cjk-4`）分开统计。

**共享任务背景（2026-12-17 起；2026-12-28 移入子会话规则快照）**：子会话不继承 Router 的对话历史，但同一任务树的成员仍要共享同一段背景。派发时插件从工作记录沿 `parentRecordId` 上溯到任务树的顶层任务（没有父任务的那条），取它的标题与完整说明，生成一段「## 任务背景（所有团队成员共享）」，写进子会话的规则快照（系统提示词）：放在共享头（身份、协作目录、工具清单、记录种类）**之后**、`当前会话 ID` **之前**；初始任务说明不再带它（避免同一段内容出现两次）：

- 同一任务树派出的子会话，这段文字**逐字节一致**且落在系统提示词的共同前缀里——任务树一样且模型一样时，兄弟会话的前缀缓存能共用这段背景；从「当前会话 ID」起才是各自的个体内容（会话 ID、根会话、角色职责、本任务 taskId），放在后面不提前打断前缀；
- 读不到顶层任务记录时整段省略，派发照常，不挡路；刷新子会话规则快照时也从同一来源重读背景；
- Router 不用在派发内容里重复抄背景，背景以任务记录为准；快照里冻住的是派发那一刻的顶层任务说明；
- 为什么要挪：2026-12-22 方案 B 起系统提示词是每个会话一份的规则快照（含当前会话 ID 与角色职责），共享背景若仍放在初始任务说明里，就落在系统提示词分叉点之后，吃不到跨会话前缀缓存；2026-12-28 因此把它移进快照的共享前缀部分。

**会话级固定规则快照（方案 B）**：根会话与子会话各一份固定正文，写入 `collaboration/sessions/<sha256(sessionId)>.rules.json`（version 1 / contentHash / sources / text）。根会话快照含中性身份、协作目录与「文件是唯一事实源」、十条工具与记录种类、当前会话 ID 与「rootSessionId = 本会话 ID」、Router 手册全文、角色目录（名称 + 职责首行）和工具用法；子会话快照含同一身份、目录与工具名、任务树共享任务背景（可选，共享头之后、当前会话 ID 之前）、本会话 / 根 / 父会话 ID、角色名与职责全文、子会话工作协议（taskId、报告链、不要猜根会话），**不含手册、角色目录与任务总览**（共享任务背景是派发时定死的任务树级固定文本，只给子会话，不是活跃任务注入）。**活跃任务不再注入上下文**（原活跃任务段 / 刷新链 / 缓存已删）；工作记录只在工具调用时按需查询。装配行只注册这一条 `router-rules` section（`complete:true`、`interpolate:false`、order 100），不再注册 `systemPrompt.context`；缺 `agent.id` 或快照不可用时返回固定常量。 启动就绪门槛：角色迁移/种入与手册种入/旧段替换/读盘完成前不懒生成、不冻结根快照，`textFor` 返回固定常量；就绪后下一次组装生成完整快照（升级首轮极少数旧会话会经历「常量→完整快照」一次刷新型失效，此后稳定）。同一会话的懒写/刷新/冻结/删除共用一条串行队列（刷新排在已入队懒写之后，懒写不覆盖已存在快照）；内存状态上限 256 会话，淘汰后从磁盘快照读回。

### 模型选择：能力级别、权重、并发、自动熔断

派发用哪个模型不由 Router 随手挑，而是一条确定的链路：

- **能力级别（高/中/低，缺省中）**：生效级别 = 用户显式标签 > 内置预填表 > 默认中。能力级别官方原生没有，由本插件兜底（预填表 + 用户可在设置页逐行配）。级别是「模型」的属性，同一个模型在不同 provider 下都按同一档走。
- **权重**：同等可用的候选里，按「provider + model」的权重抽起点，权重 0 表示「永不选」。
- **并发限制**：每家 provider 可设并发上限，跑满的跳过、换别家。
- **自动熔断**：某个模型出错后在熔断期内从候选里剔掉，按「提供方 + 模型」逐个记（同通道别的模型不受影响），时长按错误类别分级（鉴权类较长、传输类较短）。全在熔断期时仍照常按轮转派出并注明，熔断只是优化、不堵死任务。

派发链依次：按级别取候选 → 与宿主可路由目录求交 → 熔断过滤 → 额度过滤 → 均匀/按权洗牌定回退链。级别退让链为 `[请求级, 中]`：请求高级别没候选就退到中档继续派；中档是退让终点，中档没候选才拒绝（建任务前拒绝，不留孤儿任务）。

### 任务管理：相信模型，不设机械规则

工作用四类记录承载——task（任务说明）、assignment（分工）、report（报告）、summary（汇总），各存一份独立 JSON，文件是唯一事实源。任务描述是「现在要做什么」的权威来源；工作记录不自动注入上下文，要用 `router_record_list` / `router_record_read` 按需查询——任务描述写清楚就是给未来的自己留状态。

这里有意**不设机械规则**：不从会话结束或退出码推断「业务完成」，工作标签（待处理/进行中/受阻/已报告）由模型和用户填；异常（卡住、反复失败、方向跑偏）也由 Router 判断、上报，不靠死阈值自动触发。模型能自我纠偏、协作自适应的地方，就交给模型，规则只兜住真正需要兜底的地方。唯一的例外是上下文自交接（`router_compact`），也由 Router 自己判断时机，不自动触发。

## 设计要点

- **单一入口、两级模型**：用户只需一个 Router preset（`dsh-router` / 显示名 `Router`）。Router 主会话
  直接担任主管（「主管」角色已退役，不可派发）；成员不出现在 preset 列表，继承同一基础组合，靠每次
  派发消息里的初始任务说明明确角色。报告链：用户↔Router↔成员。
- **先对齐再分派**：Router 收到任务先做拷问式对齐（决策树 + 按轮前沿问题 + 推荐答案 + 事实自己查、
  决策留给用户），对齐到位才建主任务、才派发。
- **模型决策，DSH 通信**：创建/查询/发送消息/继续/停止直接用 DSH 原生子会话能力（`spawn`，
  Router 自管 `maxDepth=3`）。插件不建第二套通信系统、不做投递队列、不做业务授权矩阵。
- **Router 自管委托边界（2026-12-24）**：写在本仓 `cordis.patch.yml` 的 `tools` 行 config
  （`maxDepth: 3`、`maxActiveDescendants: 10`，代码默认值相同；桌面 profile 不重述本预设，改这里即生效）：
  - **深度 3（插件显式）**：派发时把 `maxDepth: 3` 交给宿主 `resolveMaxDepth(3)` 并随 `startActivation`
    显式传入。当前宿主（桌面 0.3.0-rc.5 / CLI 0.2.1-rc.2）对显式传入值原样返回，不读全局 `maxDepth`
    设置；宿主全局 `dsh-subagent.maxDepth` 默认 1 只是「没有显式上限的委派工具」的默认值，**不是硬限制**，
    Router 不改它，深度 3 因此生效（子会话深度 1..3，第 4 层由宿主按传入的 `maxDepth` 拒绝）。
    防御校验：宿主解析器返回 `undefined`/非安全数值则拒绝派发，绝不透传 `undefined`；若其他/未来宿主
    返回不同的合法值，按返回的实际值传并在 `diagnostics.limits.maxDepth` 报实际值。
  - **同一根任务树活跃下属总并发 10**：根服务挂共享计数门，按**可信根树标识**计数（优先宿主
    `rootOf(parent)` 返回的根会话 id，其次会话绑定表，最后才退回调用方传入的 `rootSessionId`；不按每层相乘）。
    `spawn` 占一个名额并在启动成功后绑定 childId；`continue` 给已活跃成员发消息不重复占额，唤醒非活跃成员
    同样检查上限并占额。名额在宿主 `activation.result` 结算、`agent/status` 转 idle（entry 经 slotKeeper
    释放）或名额看护回收时释放。活跃数取插件占额与宿主 `capacityOf(caller).running` 的较大值（不重复相加，
    覆盖 continue 唤醒的既有子会话）。宿主 `dsh-subagent` 的全局 `maxActiveSubagents`（桌面 0.3.0-rc.5 默认 8）
    是单树共享池硬上限，插件不改全局设置，实际按 `min(10, 宿主 capacityOf(caller).limit)` 生效；被宿主截低时
    在 `diagnostics.limits` 与拒绝信息里写明配置值、宿主上限与实际生效值（当前桌面宿主实际生效为 8）。
  - **旧宿主降级**：无 `capacityOf` → 插件只按配置上限与本插件占额计数，诊断没有宿主截低值，实际并发由宿主
    自身硬上限兜底；无 `activation.result` → 派发成功即释放名额（与 provider 并发门同口径，宁可少限流也不漏回），
    在途期间插件树上限无法约束，仍由宿主硬上限兜底；无 `rootOf` → 桶键退回会话绑定表，再缺席才用传入的
    `rootSessionId`。
- **每次派发可建任务并挂子会话**：`router_dispatch` 的 `taskId` 可选——给了在该任务下派发，省略则自动
  建任务（挂主任务下）；分工记录把子会话挂到任务上，追加需求时 `router_record_list` 查得到该发给谁，
  `mode=continue` 只投递并把追加要求拼进任务描述。派发只有两种：`spawn`（轻装新建，子会话不继承
  你的对话历史，背景靠任务说明、交接单与记录传递）与 `continue`（向既有子会话追加要求）。
  `fork` 已撤掉（2026-12-17，见设计文档 §9.8）。
- **按能力级别选模型（高/中/低，缺省中）**：`router_dispatch` 的 `level` 参数可选。生效级别 =
  显式标签 > 内置预填 > 默认 medium（身份按「提供方 + 模型」逐字精确，允许正斜杠 id），派发链为：按级别取候选
  → 与宿主可路由目录求交（未安装/隐藏/failures/组内缺失剔除并按 `provider-empty`/`missing` 归因）→ 熔断 →
  额度 → 均匀洗牌取首位。退让链 `[L, 中]`：高级别无可路由候选（或全被额度跳过）退到中档继续派，中档无
  可路由候选才拒绝；中档是退让终点，中档额度不足时忽略额度照常派。返回顶层 `level` 只有 `{requested, used, source}`；级别退让的归因（`fallback`）放 `diagnostics.levelFallback`。级别依赖宿主 `sessionController`（模型目录服务，由
  `@deepseek-ai/dsh-web-app` 提供、dsh-base 不含），所以按级别派发只在装了 web-app 类宿主的桌面版 / web 版
  可用，没装的宿主里 `router_dispatch` 会被拒绝并点名「需要 web-app 类宿主」。各模型行设置页每行有「能力级别」
  下拉（逐行选择即保存），「模型」页底部有跨提供方的能力级别面板；标签存 `<dataDir>/collaboration/model-levels.json`
  （dataDir 缺省 `$DSH_HOME/router`，旧落点一次性幂等迁移、旧文件保留不删）。
- **推理强度取中间档（已合入）**：派发与运行中失败切换都查宿主模型目录该模型的声明档位（`reasoning.efforts`），
  按档名排序后取中间一档（偶数档取靠下那档）作为 `reasoningEffort`，查不到 / 空档位就不带；判定集中在
  `src/collaboration/reasoning-effort.ts` 的 `pickMidReasoningEffort`。
- **上下文自交接由模型决定**：`router_compact` 做「自己交给自己」的全量交接——把此前的全部工作对话
  （含更早的交接单）一次性替换成一份**交接单**（从工作记录生成任务行：状态 / 标题 / taskId / 子会话 /
  最近报告，不复制任务正文；可选的需求背景四点映射到「原始目标 / 后续仍然有效的要求」；模型附的
  notes 进「关键结论 / 已确认的决定 / 未决问题」；另列必要引用与下一步），不花一次模型调用。
  落地前先估算缩减比例（优先宿主 `tokenMeter`，否则汉字 1 / 其余 4 字 1；被遮段按 `session.deriveEventMessage` 投影后的渲染消息文本估，不把事件 JSON 元数据算进分母），不足 50% 返回 `compacted:false`（`reason` / `estimatedReduction` / `estimate`）
  且不写 surface；成功返回 `{compacted:true, shadowedCount, taskCount, checkpointSeq, estimate}`，不回交接单正文；`compaction/start|end` 的 `turn` 取当前 open turn（最后一个未配对 `turn/start` 的 turn 号），没有 open turn 才写 null；不自动触发，阶段结束 / 进入新阶段 / 上下文明显变长时再调。交接后同一会话继续
  （会话 ID、子会话树、工作记录不变）。当前轮不动、工具调用/结果不切开。
- **规则固定、记录按需**：规则快照会话级固定，历史只追加；工作记录靠工具查，不再每步重渲染任务。
- **角色是提示规则**：Router 的行事规则在**固定名文件**里
  （`<DSH_HOME>/router/collaboration/prompts/router.md`，用户可改）；预设 persona 只剩一句中性兜底身份
  （不再 `complete:true`）。唯一 `complete:true` 的段是 context 行注册的 `router-rules`（会话级固定
  快照）；根会话快照含手册全文与角色目录，子会话快照只含自己的职责全文与工作协议。改规则后已有
  会话不变，新会话生效；要旧会话生效需在工作台刷新该会话规则。安全收紧（`security.json` 里的撤销
  工具名 / 通知）按内容哈希只增采纳，拼进同一段文本，立即生效。两边都是提示规则，不是安全边界。
- **手册只进根会话快照**：判据仍是盘上的会话绑定文件（有没有被派发过）。子会话快照不含 Router 手册、
  角色目录或任务总览；职责没解析出来时返回固定常量，绝不泄漏手册。
- **工作记录是共享资料**：任务说明、分工记录、工作报告、汇总记录各存一份独立 JSON，落在插件
  数据根的 `collaboration/` 下。模型/用户填写工作标签（待处理/进行中/受阻/已报告），插件**不
  从会话结束或退出码推断业务完成**。
- **保存与通知是独立动作**：保存失败原样返回工具错误，通知失败由模型决定下一步，插件不自动
  补偿、重派、验收、换人或恢复执行。
- **工作台只展示事实**：区分 DSH 运行事实、模型报告的工作描述、用户反馈三类信息；运行结束不
  改写业务标签，子会话状态不可取得显示「未知」。
- **单宿主写记录**：进程内串行、单文件原子替换；不支持多宿主共享目录与多文件事务。
- **旧数据不兼容**：新数据用 `collaboration/` 命名空间，不扫描、导入、接管旧会话或旧账本。

## 模块边界

| 模块 | 职责 |
| --- | --- |
| 入口与规则 | `src/entry.ts` 装配一个 preset、十条协作工具、原生子会话工具与会话级规则快照服务（`session-rules.ts` + 同步角色目录缓存），并种下 / 迁移 Router 手册固定名文件 |
| 工作记录 | `src/collaboration/{records,roles}.ts` 任务/分工/报告/角色模板的读写与会话关联 |
| 工作台 | `src/client/collaboration-{api,store}.ts`、`collaboration-panel.tsx`：列表/详情/报告/成果链接/会话跳转/模板编辑（只读任务资料）；`model-levels-panel.tsx`：跨提供方能力级别面板（settings.models.footer） |
| 模型级别 | `src/collaboration/model-levels.ts`：能力级别标签存储（`<dataDir>/collaboration/model-levels.json`，旧落点一次性幂等迁移、旧文件保留）+ 预填 + 生效级别纯函数（`Object.create(null)` 防原型键污染）；`routes.ts` 的 `/router/collaboration/model-levels` 读写（GET 按 `(provider, model)` 合并「可路由目录 ∪ 显式标签 ∪ 已安装 provider 的预填对」，已安装名单取自宿主 `llm` 面的 `listProviders`，目录不可用时 200 降级 `catalogUnavailable`）与 `/router/collaboration/role-problems` 角色坏文件清单（每次扫描重建） |
| DSH 接入 | `src/collaboration/{tools,context,routes,runtime}.ts` 用现有子会话工具、只读运行事实；`entry.ts` 用 `ctx.inject(['sessionController'])` 取用器（调用时读 live 值、卸载置 undefined）捕获模型目录；`dispatch.ts` 按级别选模型 + 目录求交/熔断/额度/均匀洗牌 + 退让；`reasoning-effort.ts` 取推理强度中间档 |
| 共享 UI 包 | `@goodjin2/dsh-model-settings-ui`（本仓 devDep `file:../dsh-model-settings-ui`，当前 0.2.1）：行组件加「能力级别」下拉、`levelPicker`、controller/hook；12 个消费仓各自内联 0.2.1 |
| Router 手册 | `src/collaboration/{prompt,router-prompt}.ts`：内置默认文本（唯一来源）+ 固定名文件的种入/读取/TTL 缓存/失败兜底 |
| 两级模型新增 | `src/collaboration/dispatch.ts` 可选 taskId 自动建任务 + continue 泛化 + 启动前写会话规则快照 / 比对 childId；`src/collaboration/session-rules.ts` 会话级固定规则快照与安全收紧；`src/collaboration/compact.ts` 模型主动调的 `router_compact` 自交接工具（compactionId 事件、50% 缩减门槛、交接单原位取代此前对话，住 tools 行） |
| 会话树数据源 | `src/collaboration/dispatched-sessions.ts` + `routes.ts` 的 `GET /router/collaboration/dispatched-sessions`（全部根会话的派发子会话汇总，ETag/304，按文件 mtime/size 缓存）；`src/client/sidebar-tree-source.ts` 往 `threadharbor.sessionTree.sources` 槽位注册数据源条目（契约见下节） |

第一版不新增：执行代理、SQLite 业务库、消息箱、预算熔断、任务图调度、自动修复服务、旧会话迁移、
业务授权引擎、独立投递状态机、自动成功判断、自动补做/换人、跨任务异步排空。

## 左侧会话树形列表的数据源（threadharbor 联调契约）

与 threadharbor 的树形会话列表对齐（设计文档 `threadharbor/docs/design/2026-12-21-sidebar-session-tree.md` §4.5 / §5）。两仓互不 import，只依赖下面这份契约（字符串常量 + props 形状）。

- **宿主汇总路由**：`GET /router/collaboration/dispatched-sessions`（只读，同源，沿用 `routes.ts` 现有鉴权与错误口径）。覆盖全部根会话，一次返回 Router 派出的全部子会话，浏览器不按会话行逐个请求。
  - 200 应答：`{ rows: RouterChildRow[], generatedAt: number }`，响应头带 `ETag`（rows 的稳定哈希）；请求带 `If-None-Match` 命中时返回 `304`（无体，仍带 `ETag`）。
  - 每行：`childSessionId`（子会话 id）、`parentSessionId?`（父会话 id，派发时写入分工记录；旧记录缺省）、`roleName`（分工记录 `sessions[].label`，缺失时回退 title 里「：」前的部分）、`workLabel`（分工记录工作标签，原样透传）、`createdAt` / `updatedAt`（毫秒）。行里另带 `rootSessionId` / `taskId` 只用于排查，不属于树形浏览器依赖的契约字段。
  - 同一子会话出现在多条记录时取 `updatedAt` 最大者；rows 按 `createdAt` 升序、再按 `childSessionId` 排序。
  - 来源实现 `src/collaboration/dispatched-sessions.ts`：扫描 `<dataDir>/collaboration/roots/*/tasks/*/*.json`（只取 `kind === 'assignment'` 记录）；按文件 mtime/size 缓存解析结果、整次扫描 2 秒内复用、并发调用共享同一在途扫描；符号链接与坏文件跳过。
- **派发写父会话 id**：`router_dispatch` 登记分工记录时在 `sessions[]` 项写入可选字段 `parentSessionId`（`src/collaboration/dispatch.ts`）。记录形状只增不改，`records.ts` 的校验放行旧记录缺省。
- **浏览器数据源条目**：`src/client/sidebar-tree-source.ts` 在槽位孔 `threadharbor.sessionTree.sources`（list / root，由 threadharbor 的树形浏览器声明）注册条目 id `dsh-router`，不渲染可见内容。
  - 条目 props：`{ sourceId: string; publish(rows: readonly RouterChildRow[] | null): void }`；`publish(rows)` 推送清单，`publish(null)` 撤回。
  - `RouterChildRow`：`{ childSessionId, parentSessionId?, roleName, workLabel, createdAt, updatedAt }`。
  - 门控与取数：先按官方会话清单快照（`ctx.sessions.list`）判断有没有 `origin === 'subagent'` 的子会话——没有就不拉取、不轮询，只订阅清单；清单里出现 subagent 子会话后去抖 250ms 拉一次；有子会话才拉取并 `publish(rows)`，行非空时照旧每 4 秒轮询（接住只改记录、不改会话清单的工作状态变化）；拉到 0 行时停止轮询、回到等清单变化的待命状态；清单里 subagent 会话都没了时撤回已发布的行（`publish([])`）并停表。其余不变：页面不可见时暂停、恢复可见立即拉一次；会话清单快照变化时去抖 250ms 拉一次；同一时刻只有一个在途请求；失败保留上一次好数据、每次失败序列只 warn 一次、重试间隔退避到最长 30 秒。推送前用会话清单 `byId[childId].parentId` 补旧记录缺省的父会话 id。
  - 槽位未声明（threadharbor 未装 / 旧版 / fork 关闭）时 `slots.inject` 静默等待：不注册、不取数、不报错；卸载时停表、撤回数据。

## 现在装上会发生什么

- 预设选择器出现「Router」一条可选预设；「主管」不再是可派发角色（已种入且未改过的 `主管.md` 会
  被自动删除，改过的保留）。
- Router 会话里提供十条协作工具（记录 CRUD + 角色模板 + 派发 + 无关新任务分流 `router_open_session`）与原生子会话工具；规则快照段
  按会话返回固定规则文本：**根会话**含 Router 手册全文与角色目录，子会话只含自己的角色职责与工作协议。规则在会话创建时固定，
  改手册/角色只影响新会话，旧会话要人在工作台刷新（`POST /router/collaboration/session-rules/refresh`）。
- 首次启动会在 `<DSH_HOME>/router/collaboration/prompts/router.md` 种一份 Router 手册；
  已存在（哪怕你改过）永不覆盖。
- 启动时自动比对手册「聚焦」与「活跃任务每步注入」两节：若仍是旧版原文就换成新规则，用户改过的内容不动。
- 侧栏出现「协作工作台」入口：浏览任务资料、查看报告、跳转宿主会话、编辑角色模板；显示具体
  错误与重试，不把失败伪装成空列表。
- 浏览器控制台自报一行 `Router client loaded …`，让「装没装上」可查。

装载接线（声明行、产物形状、入口指向）由 `tests/bundle.spec.ts` 盯着，任何一条断掉测试就红。

## 安装挂载

桌面版 profile（`~/.dsh/profiles/desktop`）里两处各加一条：

- `package.json` 的 `dependencies`：`"@goodjin2/dsh-router": "link:<本仓路径>"`（本地验证用
  `link:`，key 必须与包名一致，否则会被 install 归一化改回去）；
- 同文件 `dsh.profile.bundles` 数组：加 `"@goodjin2/dsh-router"`（bundle id = 包名）。

然后 `pnpm install`，重开 DeepSeek Harness 生效。要验证「从 GitHub 安装」的完整流程，先把改动
提交并推送，再走 web 版按正常安装路径拉取。

## 开发命令

| 命令 | 做什么 |
| --- | --- |
| `npm run typecheck` | `tsc --noEmit`：src 一遍、src+tests 一遍 |
| `npm test` | `vitest run`：装载接线测试 + 协作单元测试 + sanity |
| `npm run build` | `tsc -p tsconfig.json && tsdown`：产出 `dist/entry.js`、`dist/tools.js`、`dist/context.js`（宿主入口）与 `lib/client.js`（浏览器产物） |

门禁 = 三项全绿；产物入库，改了源码必须重建再提交（详见 [AGENTS.md](AGENTS.md)）。

## 浏览器半边三条件（改接线前必读）

带界面的插件有一半在浏览器里跑。「装上了不等于跑起来了」，三件事要同时成立，少一条就是
「界面没反应、也没有任何报错」：

1. **package.json 声明 `dsh.bundle.patch`** 指向本包的 `cordis.patch.yml`；
2. **package.json 声明 `dsh.client.platform = "web"`**；
3. **patch 里装载行的 name 是裸包名** `@goodjin2/dsh-router`——带子路径的行会退化成在 node 里
   import 浏览器产物，整块静默失效。

配套形状规矩：`exports["./client"]` 只能写字符串或 `{ "default": 字符串 }`；`lib/client.js`
必须是「单文件 CJS 工厂」（`window.__ModuleLoader__.load({ id, factory })` 包裹，顶层不得有
import/export）；`.` 入口指向宿主侧入口 `dist/entry.js`，浏览器代码不进宿主进程。以上全部有
`tests/bundle.spec.ts` 断言。

## 布局

```
src/entry.ts              宿主侧入口（装配单 preset + 协作记录服务 + 会话规则快照 + 路由 + 上下文/工具行）→ dist/entry.js
src/tools.ts              十条协作工具行（@goodjin2/dsh-router/tools）→ dist/tools.js
src/context.ts            规则快照段行（@goodjin2/dsh-router/context；唯一 complete 段 router-rules）→ dist/context.js
src/client/               浏览器半边（协作工作台面板 + 资料 API + 状态 store + ui-kit 基线）→ lib/client.js
src/collaboration/        两级协作核心：records/roles 存储与同步角色目录缓存、dispatch（可选 taskId / spawn / continue / 启动前写规则快照）、session-rules、prefix-stats、compact、tools/prompt/router-prompt/context/runtime、routes
cordis.patch.yml          装载行（裸包名根服务行 + 一条静态 Router 预设行 + 原生执行/提问/指令/压缩/子会话工具行）
tests/                    collaboration/* 单元测试 + bundle/entry/tracked-install/preset-rows/validate-row 装载接线
scripts/                  check-subrows / check-collaboration-host / check-collaboration-client 候选核查
```

改任何声明行 / 预设行后必须跑核查脚本，两个宿主都要绿：

```sh
node /Users/good/github/dsh-plugins/scripts/check-host-rows.mjs dsh-router   # 容器：声明行 × 宿主版本
node scripts/check-subrows.mjs                                                 # 本仓：子行 config 校验（双宿主）
node scripts/check-collaboration-host.mjs "$(pwd)"                            # 候选绝对路径宿主声明核查（双宿主）
node scripts/check-collaboration-client.mjs "$(pwd)"                          # 候选浏览器半边激活预检
```
