# dsh-router 仓库纪律

DSH Router：**由模型主导的团队协作插件**（两级模型：Router 主会话直接担任主管——接任务、拷问式
对齐、组队、派发、汇审；成员执行；模型决策、DSH 通信、插件保存资料）。归属映射：**会话任务编排
（拆分、派发、追踪、汇总）→ 本仓 `dsh-router`**。
当前架构的唯一权威是两级模型设计
[`docs/superpowers/specs/2026-11-24-router-two-level-supervisor-design.md`](docs/superpowers/specs/2026-11-24-router-two-level-supervisor-design.md)
（取代 11-16 轻量设计的角色/模板/工具三节）与 [`docs/requirements.md`](docs/requirements.md)。

## 门禁

本仓库的门禁是三条，全部绿才算过，缺一不可：

```sh
npm run typecheck   # tsc --noEmit（src 一遍、src+tests 一遍）
npm test            # vitest run（装载接线测试 + collaboration 单元测试 + sanity）
npm run build       # tsc -p tsconfig.json && tsdown
```

## 产物必须重建

`dist/entry.js`、`dist/tools.js`、`dist/context.js`（宿主入口产物）与 `lib/client.js`（浏览器产物）
**入库**，tsc 中间产物（`dist/client/`、`*.d.ts*`）不入库。改了 `src/` 之后光提交源码不够——宿主加载
的是 `dist/*.js`、页面加载的是 `lib/client.js`，**必须 `npm run build` 重建并把产物一起提交**，
否则本地看着改好了、装上去的还是旧产物，表现与「功能消失」一模一样。

构建要可复现：同一份源码必须得到同一份字节（tsdown 的 banner/footer/intro 固定、minify 确定序）。

## 模型切换口径（子会话失败回退）

子会话某一轮报「这个模型用不了」就换下一个候选，**不让任务停止**：鉴权失败
（`AUTH` / `INVALID_CREDENTIAL` / `MISSING_CREDENTIAL`）、上下文超限、空回复、`HTTP_*`
等等一律进换候选的链路，不再有「丢弃错误、任务就此停住」的分支。唯一例外是
`INVALID_REQUEST`：当场读该 provider 的模型清单，**模型还在目录里**就留在原模型让它自己
重试（不换、不停），**不在目录里**才换下一个。候选全部走完 → 任务标 `受阻` + 写报告
（逐候选记下错误码与信息），交用户决定；不退回主会话模型。

## 模型熔断（候选模型的冷却）

某个模型出错后在熔断期内从候选轮转与回退链里剔掉，按「提供方 + 模型」逐个记
（同一通道里某个模型坏了不影响同通道其它模型）。时长表集中一处，便于以后调：

| 错误类别 | 码 | 熔断时长 |
| --- | --- | --- |
| 鉴权 | `AUTH` / `INVALID_CREDENTIAL` / `MISSING_CREDENTIAL` | 30 分钟（凭据不会自己好） |
| 配额 / 限流 | `QUOTA` / `ACCOUNT_QUOTA` / `RATE_LIMIT` / HTTP 429 | 默认 5 小时（按真实额度窗口计算；5 小时 / 周限额等以明确重置时间为准） |
| 传输 / 连接 / 超时 | `TRANSPORT` / `TIMEOUT` / `SERVER` / HTTP 5xx | 60 秒 |
| 其余 | `UNKNOWN` / `EMPTY_RESPONSE` / `PI_AI_ERROR` / `STREAM_CLOSED` / `MALFORMED_RESPONSE` / `IMAGE_OFFLOAD_REQUIRED` / `CONTEXT_WINDOW_EXCEEDED` / 其它 `HTTP_*` 等 | 2 分钟 |

`INVALID_REQUEST` 且模型仍在目录里 → **不熔断**（模型是好的，留在原模型重试）。
时长表落在 `src/collaboration/circuit-breaker.ts` 的 `BREAKER_DURATIONS`。

时长来源优先级对**所有错误类别**都适用：① 错误自带 `providerRetryAfterMs` / `retryAfterMs`（毫秒）、
`retryAfter`（秒）；② 消息里的相对时长（如 `resets in 5h12m`，单位 s/m/h/d，可组合）；
③ 消息里的绝对重置时刻（带时区的 ISO 时间戳或 epoch 秒，已过则回落类别默认）；
④ 消息里的窗口词（5-hour/five-hour → 5 小时，weekly/week limit/7-day → 7 天，daily/day limit/per day → 24 小时）；
⑤ 都算不出 → 类别默认。只在能明确匹配时才采用消息解析，不猜；所有来源统一受 **7 天**上限约束。
熔断状态、日志与报告写明「来源（提供方给的 / 消息解析 / 类别默认）+ 时长 + 到期时刻」。

熔断状态在宿主进程内存里（挂在共享 runtime 面上，派发与回退共用同一份），不落盘——
宿主重启即清空（有意简化）。到期自动恢复（按 now 比较，不做半开探测、不起后台定时器）。
**熔断只是优化，不堵死任务**：全部候选都在熔断期时仍照常按轮转派出，并在返回值里注明
「全部候选处于熔断中，仍按轮转派出」。被熔断跳过的候选要写进报告，别让人以为没试过。

## 装载接线（改 cordis.patch.yml / package.json 的 dsh 段前必读）

浏览器半边三条件，少一条就是「装上了却不生效、宿主日志一个字都没有」：

1. `package.json` 声明 `dsh.bundle.patch` 指向 `./cordis.patch.yml`；
2. `package.json` 声明 `dsh.client.platform = "web"`；
3. patch 里装载行的 **name 是裸包名** `@goodjin2/dsh-router`（不许带子路径）。

形状规矩：`exports["./client"]` 只能写字符串或 `{ "default": 字符串 }`；`lib/client.js` 是单文件 CJS
工厂（`window.__ModuleLoader__.load({ id, factory })`，顶层无 import/export）；`.` 入口指向宿主侧
入口 `dist/entry.js`，浏览器代码不进宿主进程。以上每条都有 `tests/bundle.spec.ts` 断言。

**预设 / 声明行改动后**（加行、换包、换名字），必须跑核查脚本，两个宿主都要绿。**候选核查必须用
候选工作区的绝对路径**——容器脚本按插件名在容器目录下找，会验到 main checkout 而不是本候选：

```sh
node scripts/check-subrows.mjs                         # 本仓子行 config 校验（双宿主，按候选 patch）
node scripts/check-collaboration-host.mjs "$(pwd)"    # 候选绝对路径宿主声明核查（双宿主）
node scripts/check-collaboration-client.mjs "$(pwd)"  # 候选浏览器半边激活预检
node /Users/good/github/dsh-plugins/scripts/check-host-rows.mjs dsh-router   # 容器：声明行 × 宿主版本
```

**桌面 profile 重述了本预设的，改动 persona / complete 段 / 规则行后必须加跑**（2026-12-23 事故固化）：

```sh
node scripts/check-collaboration-host.mjs --profile-patch ~/.dsh/profiles/desktop/cordis.patch.yml
```

桌面 profile 补丁里同 id 的预设行会**整行替换**插件自带定义。方案 B 起 `router-rules` 是唯一
`complete: true` 段（context 行代码行为，不随配置走）——重述若残留 persona `complete: true`，
宿主装配抛 `multiple complete prompt sections are active: "deployment:persona-prefix", "router-rules"`，
该预设下所有会话每轮失败（2026-12-23 桌面重启后四个会话同时复现，即此因）。校验器对「会炸的」报
error 挡门禁（挂规则行的预设内出现第二条 complete 段、重述缺规则行、重复预设行），对漂移
（缺 persona / 文本与仓库不一致 / 残留已删的 tool-result-pruner）只报 warning。
**2026-12-23 起 profile 已不再重述本预设**（预设定义单源在本仓，bundle 层直接生效；
模型切换护栏行随定义走，见下），该预检现在也用来确认「未重述」状态；若有人把重述加回来，
先跑它再合。

**Router 自管委托边界（2026-12-24）**：委托深度与同根树活跃下属并发写在 `cordis.patch.yml` 的
`tools` 行 `config`（`maxDepth: 3`、`maxActiveDescendants: 10`，`src/tools.ts` 的 `Config` 默认值同）。
深度随每次派发显式传给宿主 `resolveMaxDepth(3)` / `startActivation.maxDepth`：当前宿主（0.3.0-rc.5 /
0.2.1-rc.2）对显式值原样返回，全局 `dsh-subagent.maxDepth` 默认 1 只是未显式指定上限时的默认值、不是硬限制，
所以显式深度 3 生效；解析器返回 `undefined`/非安全值仍拒绝，绝不透传 `undefined`，诊断 `limits.maxDepth`
报实际解析值。同根树活跃下属由根服务 `activeDescendants` 共享计数门按**可信根树标识**计数（宿主
`rootOf(parent)` 根会话 id → 会话绑定表 → 传入 `rootSessionId`）；spawn 占额并绑定 childId，continue 给已活跃成员
发消息不重复占额、唤醒非活跃成员同样检查并占额；`activation.result` 结算、`agent/status` idle（entry 经
slotKeeper 释放）或名额看护回收时释放；活跃数取插件占额与 `capacityOf(caller).running` 较大值。宿主
`dsh-subagent` 全局 `maxActiveSubagents`（桌面 0.3.0-rc.5 默认 8）是单树共享池硬上限：插件不改全局设置，
实际按 `min(配置, capacityOf(caller).limit)` 生效，被截低时在 `diagnostics.limits` 与拒绝信息写明两者与生效值。
旧宿主降级：无 `capacityOf` 只按配置上限与本插件占额计数、实际由宿主硬上限兜底；无 `activation.result` 启动即释放
（在途期间插件树上限不约束，靠宿主硬上限）；无 `rootOf` 退回会话绑定表/传入 `rootSessionId`。改 `tools` 行 config
后照常跑 `check-subrows.mjs` 双宿主校验。

**模型切换护栏行（2026-12-23 收编）**：压缩组内的 `model-switch-guard` 行
（`@goodjin2/dsh-router/model-switch-guard`）把「切换模型时压缩失败」从拒绝整个切换降级为
「告警 + 会话内通知 + 继续切换」（修 2026-11-11 MiniMax 429 卡死现场）。实现单源自
`@goodjin2/dsh-superpowers/model-switch-guard`（`file:` 构建期依赖，tsdown 内联进
`dist/model-switch-guard.js`，运行时零依赖；superpowers 仓不发布类型，类型窄声明在
`src/dsh-superpowers.d.ts`）。这行必须住在压缩组 config 列表内 + `inject: ['compaction']`
（与压缩引擎同隔离域、钩子先装好）——所以只能由预设定义者挂，profile 手抄正是它当初
进重述的原因。事故史与排序原理详见容器 `docs/EXPERIENCE.md` 与模块头注释。

**worktree 里 `file:` 依赖的坑（2026-12-23 现场）**：worktree 下 `npm install` 会把
`file:../<pkg>` 的软链建成 `../../../<pkg>`，从 worktree 的 node_modules 出发指向
`.worktrees/<pkg>`（不存在）——rolldown 解析失败会把依赖原样外置，产物退回转发桩
（本该自包含）。症状：构建时 `UNRESOLVED_IMPORT` 警告、产物只有几百字节。
处理：装完手动把 `node_modules/@goodjin2/*` 的软链改成容器绝对路径
（`ln -sfn /Users/good/github/dsh-plugins/<pkg> <软链名>`）再构建；主干不受影响
（`../` 从仓根出发正好是容器）。

patch 现含：裸包名根服务行（`@goodjin2/dsh-router`）+ 独立工作台行（`@goodjin2/dsh-router/workbench`，
模块级必需 inject ['webServer','connection','routerCollaboration'] 挂协作 HTTP 路由
（/router/collaboration/{records,record,roles,models}，以及能力级别读写与角色坏文件清单
/router/collaboration/{model-levels,role-problems}，以及左侧会话树数据源
/router/collaboration/dispatched-sessions，以及人手动刷新会话规则的
POST /router/collaboration/session-rules/refresh，以及前缀与缓存统计 GET /router/collaboration/prefix-stats?sessionId=），与工具行共享同一 RecordStore/RoleStore 单实例，
工作台行捕获宿主 sessionController（可选能力），/router/collaboration/models 取 sessionController.modelCatalog() 的可路由分组（与界面模型选择器同源），failures 不进清单；拿不到目录时 models 路由返回 unavailable:true，绝不退回全量枚举）+ 一条静态「Router」预设行（`dsh-router`/`Router`，
persona 不再 `complete:true`（唯一 complete 段是 context 行注册的 `router-rules`），prefix 只是**一句中性兜底身份**（`personaPrompt` 单一来源）——**Router 手册不在 persona 里**，它是固定名文件 `collaboration/prompts/router.md` 的内容，写进会话级固定规则快照）+ 十条协作工具行（含派发工具
`router_open_session`：无关新任务确认后分流到独立 Router 根会话的工具——工具自己弹窗，用户同意后新建同预设、同位置的 Router 根会话，投入用户原话并留痕（仍在工具行里，不新增插件行）；
`router_dispatch`：职责注入由代码完成（注入被派发子会话的**系统提示词**，初始指令里不再带角色名与职责正文），内部经 subagents 服务按 mode 选 spawn/continue（两种：spawn 新建、continue 追加；fork 已撤掉——背景靠任务说明、交接单与记录传递，不继承对话历史），自动登记分工记录；
**派发按「能力级别」选模型（高/中/低，缺省中；2026-12-08 起）**：`level` 参数可选（`high|medium|low`，只对 spawn 生效，
continue 忽略不报错）；生效级别 = 显式标签 > 内置预填 > 默认 medium，身份按「提供方 + 模型」逐字精确（去空白、拒空节
点/反斜杠/>200 字符，允许正斜杠以容纳 OpenRouter 路由 id；标签表用 `Object.create(null)` 防原型键污染）。派发链：按级别
取候选（显式 ∪ 预填 ∪ 默认）→ **与宿主可路由目录求交**（未安装 / 被隐藏 / failures / 组内缺失的剔除，并按
`provider-empty` / `missing` 归因）→ **熔断**（`filterTripped`）→ **额度**（`filterByQuota`）→ **均匀洗牌**（Fisher–Yates，
`shuffleCandidates`），洗牌后的顺序即回退链、派发时定死。级别退让链为 `[L, 中]`（请求中档时只有一级）：请求级别没有可路由
候选（或全被额度跳过）就退到「中」继续派；「中」档若也没有可路由候选则拒绝派发（建任务之前，不留孤儿任务）；「中」是退让
终点，中档额度不足时**忽略额度预判照常派**（不堵死任务）。返回值顶层 `level` 只有 `{requested, used, source}`；`source` 按实际派出模型的洗牌后首位生效级别取，
级别退让的归因（`fallback{from, reason, skipped[], note}`，cause ∈ quota/missing/provider-empty）放 `diagnostics.levelFallback`，分工记录正文首行带「【级别退让】」说明。派发依赖宿主 `sessionController`（模型目录
服务，由 `@deepseek-ai/dsh-web-app` 提供、dsh-base 不含）：入口用 `ctx.inject(['sessionController'])` 的**取用器**（调用时读 live
值，晚注入/重启后也能取到，卸载置 undefined 不留旧引用），目录读不到时在建任务前拒绝并区分「目录为空 / 服务未就绪」与「全部不可
路由」；装了 router 的 profile 目前都同时装 web-app，所以这是装载约束。
**推理强度取中间档（2026-12-08 起取代旧的「一律 medium / 只认 medium」口径）**：查宿主模型目录该模型的声明档位
（`resolveModelInfo(...).reasoning.efforts`），按档名去空白、小写后排序（none/off < minimal < low/light < medium < high <
xhigh/extra_high < max，未知档排末尾），取排序后中间一档（偶数档取靠下那档）作为 `reasoningEffort`；查不到目录 / 空档位就
不带该键（按该模型/通道自己的默认），派发与运行中失败回退两处共用；判定集中在 `src/collaboration/reasoning-effort.ts` 的
`pickMidReasoningEffort`，传出的用模型自己声明的原档名（不改大小写）；没配候选时不传 `agentOptions`、不单独补强度）；
`taskId` 可选，省略即自动建任务；含压缩工具 `router_compact`：自交接——把此前的全部工作对话（含旧交接单）一次性原位替换成一份交接单，走 `session.append(surfaceOp:replace)` 公开 API，**不自动压**；缩减估算优先宿主 `tokenMeter`、否则汉字 1 / 其余 4 字 1，不足 50% 返回 `compacted:false`（`reason` / `estimatedReduction` / `estimate`）不写 surface（被遮段按 `deriveEventMessage` 投影后的渲染消息文本估，不把事件 JSON 元数据算进分母）；成功返回 `{compacted:true, shadowedCount, taskCount, checkpointSeq, estimate}`，不回交接单正文）+ 规则快照行（唯一 `complete:true` section `router-rules`：按会话返回落盘的固定规则快照 + 已采纳安全文本；**活跃任务不再注入**；`child` 子会话快照只含职责全文与工作协议，不含手册 / 角色目录 / 任务总览）+ DSH 原生
执行/用户提问/项目指令/默认压缩/子代理控制（仅 `tool-subagent-control`；原生 spawn 工具行已删，
防绕过职责注入；spawn 后端由 base 全局提供）。
**压缩不走宿主摘要器**：宿主 `compactNow` 是累积的（每次从 surface 头重选、合并 PRIOR checkpoint），摘要器
指令写死无注入口——做不出「全量交接」「任务列表」。`router_compact` 自己选范围、从记录生成交接单（任务行不复制
正文，只一行状态/标题/taskId/子会话/最近报告）、按压缩事务协议写 `compaction/start → user/message(replace) →
compaction/end`（0.3 起 start/end 都必带同一个 `compactionId`，不写 `compaction/summary`）；它 import
`@deepseek-ai/dsh-compaction`、`/checkpoint`、`@deepseek-ai/dsh-llm`（宿主侧，build 外置、devDeps 只为类型）。
预设 compaction 组用宿主 `compaction-basic` 配置 `thresholdRatio: 0.92` / `retainRatio: 0.16` / `auto: true`，
不再挂 `tool-result-pruner` 行（正常压力下不改写历史中间；回滚把该行加回即可）。
Router 预设为静态行（id `dsh-router`），不再运行时动态注册；旧 supervisor/worker/executor
预设与旧动态服务已退役，不恢复。角色模板是一个角色一个 md 文件（**文件名=角色 ID**（稳定，不随名称变），
内容三段：角色围栏 `<!-- dsh-router:role -->`（存 id 与 name）+ 职责正文 + 可选候选围栏；名称可变，
改名只改文件内容、文件路径不动，因此不会多出同名角色），
首次启用幂等种入 15 个预置角色（v3：「主管」退役，其余专业角色职责为「首行摘要 + 详细正文」
两层结构——上下文清单只注入首行摘要，全文注入被派发子会话的系统提示词）、历史预置文本精确升级（内容与某版
历史文本一致才覆盖，用户改过的永不动）、**退役预置角色精确删除**（`RETIRED_PRESET_ROLES`：内容
等于任一版历史文本才删，用户改过的保留）、旧 JSON 自动迁移。**旧格式角色文件（文件名=角色名、无角色围栏）
在启动时一次性迁成 ID 命名**（按名称派生确定性 ID、先写新文件并校验正文逐字保留再删旧文件、迁移残留直接清掉、
迁移前把整个 roles 目录备份到 `collaboration/roles.bak-<时间戳>/` 只备一次）。预置角色种入按**名称**找已有角色
（不论 ID），「用户是否改过」只比较职责正文（忽略围栏）。改行先跑核查再提交。

## Router 提示词在固定名文件里 + 会话级固定规则快照（2026-11-30 / 2026-12-22 方案 B）

Router 的行事规则**不在预设 persona 里**，而是独立成**角色库之外的固定名文件**：
`<DSH_HOME>/router/collaboration/prompts/router.md`（`dataDir` 缺省 `DSH_HOME/router`）。
内置默认文本是 `src/collaboration/prompt.ts` 的 `routerPrompt`（唯一内置来源）；`personaPrompt` 只剩一句
中性兜底身份。三条纪律不变：缺失才种、已存在永不覆盖、渲染期读失败不改盘（渲染用内置默认）。
启动时对旧手册做一次性整段替换（`replaceLegacyFocusSection` 与 `replaceLegacyActiveTaskSection`）：
只有整段逐字命中才替换该段、其余字节不动；段落被改过只告警不写盘；已经没有该段则不动。

**会话级固定规则快照（方案 B）**：`src/collaboration/session-rules.ts` 把每个会话的规则正文写盘为
`collaboration/sessions/<sha256(sessionId)>.rules.json`（version 1 / sessionId / kind(root|child) /
frozenAt / contentHash / sources / text）。`context.ts` 行只注册唯一一条 `complete: true`、
`interpolate: false`、order 100 的 `router-rules` section，组装回调只按 `assembly.agent.id` 调
`sessionRules.textFor(sessionId)`；**不再注册 `systemPrompt.context`**，不再每步读手册 / 角色 / 任务 / 绑定。
- **根会话快照**：中性身份、协作目录与事实源、十条工具与记录种类、当前会话 ID 与「rootSessionId = 本会话 ID」、
  Router 手册全文、角色目录（同步缓存里的名称 + 职责首行）、工具用法与规则更新说明。**不含任务、报告、额度、熔断、
  子会话状态**。
- **子会话快照**：同一中性身份、协作目录与工具名、本会话 / 根 / 父会话 ID、角色名与职责全文、子会话工作协议
  （taskId、报告链、不要猜根会话）。**不含手册、角色目录、任务总览**。
- 谁创建：派发在绑定写成功后、`startActivation` 之前冻结子会话快照（用本次职责/父会话/根会话）；`router_open_session`
  新建根会话后冻结（失败只告警，留给懒补）；旧会话与插件自己的根会话首次组装时懒生成（只用启动时同步读的
  手册与角色目录缓存，不 await）；损坏 / version 不对 / 正文空 / contentHash 不符都当成没有文件，进程内有内存文本
  就继续用，再失败返回固定常量。原子写（临时文件带随机后缀 + PathGuard 校验目录链）；懒生成不覆盖已存在文件。
- 两把锁：懒生成同会话只开一份写；刷新单独串行队列，先等该会话懒写结束，再覆盖并读回校验，失败明确返回错误。
- 刷新入口：工作台人类管理面 `POST /router/collaboration/session-rules/refresh`（体 `{sessionId}`，PathGuard 校验
  目录、sessionId 拒绝路径分隔符；模型无对应工具，不做跨会话程序化通道）。刷新只影响点名会话；下一次组装整段文本
  不同，宿主追加带「完整系统提示词取代此前」通知的新系统消息，该会话前缀失效一次后重新稳定。
- 安全层：读 `collaboration/security.json`（`revokedToolNames` / `notices`），按规范化内容哈希比较（不看 mtime），
  已采纳集合的真超集才更新该会话 `collaboration/sessions/<hash>.safety.json` 与最终文本（只增不减；改松或改写旧通知
  正文不采纳）。空安全文本不产生额外系统消息。本阶段只读该文件，不接新权限产品。
- 角色目录同步缓存：`src/collaboration/roles.ts` 的 `createRoleCatalogCache` 启动时用 `readdirSync` /
  `readFileSync` 读 `collaboration/roles/*.md`（解析同 `readAll`：坏文件跳过、目录读失败记 failed），`router_role_save`
  与工作台 `POST /roles` 成功后同步重读；只服务「之后才生成的快照」，不改已有快照。
- 子会话 ID 必须对上：预分配失败、绑定失败、规则快照写失败都拒绝派发（不启动、清理自动新建任务）；启动后
  `startActivation` 返回的 `childId` 与预留不一致时撤销这次派发（解绑预留、删规则文件、不补绑定、不写
  `childModelRuns`、清理自动新建任务、返回失败），取消旧的「改绑实际 ID」路径。
- 不再有「每步注入活跃任务」：`active-tasks.ts` 与写后刷新链已删除；`router_record_list` 的完整查询保留。
- 启动就绪门槛（评审修复）：entry 的启动链（角色迁移/种入 + 手册种入/旧段替换/读盘 + 刷新角色目录）完成前，`sessionRules.textFor` 对没有盘上快照的会话返回固定常量，不懒生成、不冻结、不落盘；`freezeRoot`/`refresh` 明确返回失败；就绪后下一次组装生成完整快照并冻结（升级首轮极少数旧会话一次刷新型失效）。子会话冻结不依赖目录/手册，可在初始化期间写入。同一会话的懒写/刷新/冻结/删除共用一条串行队列（刷新最后落盘、读回校验与磁盘一致）；内存状态上限 256 会话（访问移到末尾，超限淘汰最久未用，淘汰后从盘读回）。`sessionId` 校验统一在 `path-guard.ts` 的 `isValidSessionId`（session-rules / prefix-stats / routes 共用）。
- 工具首次返回收短（2026-12-22 第二块）：`router_record_create` / `router_record_update` 只回执 `{ok, id, taskId, title, workLabel?, path, updatedAt?}`（不回显 body）；`router_role_list` 回 `[{id, name, summary}]`、`router_role_save` 回 `{id, name, summary}`（summary = 职责首行，`roles.ts` 的 `roleDutySummary` 共用）；`router_dispatch` 正常回 `{ok, childId, taskId, createdTask, recordId, model?, level:{requested, used, source}}`，异常才附 `diagnostics`（recordError / levelFallback / levelNote / breaker / catalog / quota / titleStatus / dutyBinding），recordError 也是 `ok:true + diagnostics.recordError`；`router_compact` 成功回 `{compacted:true, shadowedCount, taskCount, checkpointSeq, estimate}`（不回正文）；`router_record_read` / `router_record_list` / `router_role_read` 保持完整。存储层与 HTTP 路由不变。
- 前缀与缓存统计（2026-12-22 第二块，评审后修订）：`src/collaboration/prefix-stats.ts`，监听只注册在预设作用域 `context.ts` 的 `apply()`（`llm/stream` 观察主对话请求、忽略带 `purpose` 的辅助调用；`session/event` 记助手消息 usage 与 `compaction/start|end`）。宿主事件钩子是全局的，其它会话请求也会进监听；按 `sessionId` 分桶，验收按本会话 `sessionId` 读。请求按稳定字节序（`system` 槽最前、tools 其次、messages 在后）算 sha256 与公共前缀字节；`stablePrefixRatio = 公共前缀字节 / 上一次总字节`；变化点枚举只允许 `rules / safety / tools / time-context / compaction / tail / unknown`，刷新/安全收紧/压缩不计入 `prefix.normal` 正常一致率。`time-context` 因 user 输入无 `source`，按报时文本特征 `Time sampled while preparing turn N, step M:` 识别（有 `source.kind==='time-context'` 也认），识别不了归 tail/unknown。usage 只记 `inputTokens`（未缓存量，不减 cacheRead）/ `cacheReadTokens` / `cacheWriteTokens`，无 usage 记空不估算；压缩只把宿主摘要器计入 `compaction.started/succeeded/failed/notSmaller/failureRate`，`router_compact` 登记 self id 单独计入 `compaction.self` 与 `selfHandoffRejected`（<50% 拒绝，不算失败）；每会话首次 tools 记字节长度与 sha256。进程内累计 + 可选追加 `collaboration/prefix-stats/<sha256(sessionId)>.jsonl`（只追加，不含正文/schema 原文）；`GET /router/collaboration/prefix-stats?sessionId=` 只返回累计数字、变化点计数与工具表哈希/字节。

## 工作方式

- 要改代码就在本仓开 worktree（`git worktree add .worktrees/<分支名> -b <分支名>`）再动手；主干
  （main）只收验证过的合并结果，随时可构建、可安装。
- 合并回 main 前以门禁为准：三项全绿再合；合并后重建产物并提交。
- 本仓不建 GitHub 远程时，验证走桌面版本地 link（改完即生效，但产物要重建）；要验「从 GitHub 安装」
  就先提交推送再走 web 版安装流程。

## 排障提示

- 「装上了却不生效」：先看宿主启动 stderr 的装配审计（`dsh: warning: N entry did not activate`），
  再看下发首页 HTML 的 `window.__DSH_BOOT__` 里有没有本包；浏览器控制台应能看到
  `[ @goodjin2/dsh-router] Router client loaded …` 自报行。
- 浏览器半边激活失败同样安静（fiber 吞异常、web boot 只报一行 `entry did not activate`）：预检见
  `scripts/check-collaboration-client.mjs`，三条纪律是 apply 全体包 try/catch 不穿透、inject 覆盖
  apply 读到的每个服务、降级路径不用 `process.stderr`。详见容器级规范 `../AGENTS.md`。
- 声明行静默失败的机制、升级后的核查规范：见容器级规范 `../AGENTS.md`（DSH 升级后的升级检查规范）
  与官方文档镜像 `../docs/official/`。
