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

patch 现含：裸包名根服务行（`@goodjin2/dsh-router`）+ 独立工作台行（`@goodjin2/dsh-router/workbench`，
模块级必需 inject ['webServer','connection','routerCollaboration'] 挂协作 HTTP 路由
（/router/collaboration/{records,record,roles,models}，以及能力级别读写与角色坏文件清单
/router/collaboration/{model-levels,role-problems}，以及左侧会话树数据源
/router/collaboration/dispatched-sessions），与工具行共享同一 RecordStore/RoleStore 单实例，
工作台行捕获宿主 sessionController（可选能力），/router/collaboration/models 取 sessionController.modelCatalog() 的可路由分组（与界面模型选择器同源），failures 不进清单；拿不到目录时 models 路由返回 unavailable:true，绝不退回全量枚举）+ 一条静态「Router」预设行（`dsh-router`/`Router`，
persona `complete:true`，prefix 只是**一句中性兜底身份**（`personaPrompt` 单一来源）——**Router 手册不在 persona 里**，它是固定名文件 `collaboration/prompts/router.md` 的内容，由协作上下文行按会话注入）+ 十条协作工具行（含派发工具
`router_open_session`：无关新任务确认后分流到独立 Router 根会话的工具——工具自己弹窗，用户同意后新建同预设、同位置的 Router 根会话，投入用户原话并留痕（仍在工具行里，不新增插件行）；
`router_dispatch`：职责注入由代码完成（注入被派发子会话的**系统提示词**，初始指令里不再带角色名与职责正文），内部经 subagents 服务按 mode 选 spawn/continue（两种：spawn 新建、continue 追加；fork 已撤掉——背景靠任务说明、交接单与记录传递，不继承对话历史），自动登记分工记录；
**派发按「能力级别」选模型（高/中/低，缺省中；2026-12-08 起）**：`level` 参数可选（`high|medium|low`，只对 spawn 生效，
continue 忽略不报错）；生效级别 = 显式标签 > 内置预填 > 默认 medium，身份按「提供方 + 模型」逐字精确（去空白、拒空节
点/反斜杠/>200 字符，允许正斜杠以容纳 OpenRouter 路由 id；标签表用 `Object.create(null)` 防原型键污染）。派发链：按级别
取候选（显式 ∪ 预填 ∪ 默认）→ **与宿主可路由目录求交**（未安装 / 被隐藏 / failures / 组内缺失的剔除，并按
`provider-empty` / `missing` 归因）→ **熔断**（`filterTripped`）→ **额度**（`filterByQuota`）→ **均匀洗牌**（Fisher–Yates，
`shuffleCandidates`），洗牌后的顺序即回退链、派发时定死。级别退让链为 `[L, 中]`（请求中档时只有一级）：请求级别没有可路由
候选（或全被额度跳过）就退到「中」继续派；「中」档若也没有可路由候选则拒绝派发（建任务之前，不留孤儿任务）；「中」是退让
终点，中档额度不足时**忽略额度预判照常派**（不堵死任务）。返回值的 `level` 是嵌套对象 `{requested, used, source,
fallback{from, reason, skipped[], note}, note}`：`source` 按实际派出模型的洗牌后首位生效级别取，`fallback` 写被放弃级的归因
（cause ∈ quota/missing/provider-empty），分工记录正文首行带「【级别退让】」说明。派发依赖宿主 `sessionController`（模型目录
服务，由 `@deepseek-ai/dsh-web-app` 提供、dsh-base 不含）：入口用 `ctx.inject(['sessionController'])` 的**取用器**（调用时读 live
值，晚注入/重启后也能取到，卸载置 undefined 不留旧引用），目录读不到时在建任务前拒绝并区分「目录为空 / 服务未就绪」与「全部不可
路由」；装了 router 的 profile 目前都同时装 web-app，所以这是装载约束。
**推理强度取中间档（2026-12-08 起取代旧的「一律 medium / 只认 medium」口径）**：查宿主模型目录该模型的声明档位
（`resolveModelInfo(...).reasoning.efforts`），按档名去空白、小写后排序（none/off < minimal < low/light < medium < high <
xhigh/extra_high < max，未知档排末尾），取排序后中间一档（偶数档取靠下那档）作为 `reasoningEffort`；查不到目录 / 空档位就
不带该键（按该模型/通道自己的默认），派发与运行中失败回退两处共用；判定集中在 `src/collaboration/reasoning-effort.ts` 的
`pickMidReasoningEffort`，传出的用模型自己声明的原档名（不改大小写）；没配候选时不传 `agentOptions`、不单独补强度）；
`taskId` 可选，省略即自动建任务；含压缩工具 `router_compact`：自交接——把此前的全部工作对话（含旧交接单）一次性原位替换成一份交接单，走 `session.append(surfaceOp:replace)` 公开 API，**不自动压**）+ 协作上下文行（协作目录 / 工具清单；**活跃任务完整描述 + 角色清单只注入 `root` 与还没查清种类的 `unknown`，`child` 子会话不渲染这两节**）+ DSH 原生
执行/用户提问/项目指令/默认压缩/子代理控制（仅 `tool-subagent-control`；原生 spawn 工具行已删，
防绕过职责注入；spawn 后端由 base 全局提供）。
**压缩不走宿主摘要器**：宿主 `compactNow` 是累积的（每次从 surface 头重选、合并 PRIOR checkpoint），摘要器
指令写死无注入口——做不出「全量交接」「任务列表」。`router_compact` 自己选范围、从记录生成交接单、
按压缩事务协议写 `compaction/start → user/message(replace) → compaction/end`；它 import
`@deepseek-ai/dsh-compaction`、`/checkpoint`、`@deepseek-ai/dsh-llm`（宿主侧，build 外置、devDeps 只为类型）。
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

## Router 提示词在固定名文件里（2026-11-30 起）

Router 的行事规则**不在预设 persona 里**（persona 是预设级的，根会话与子会话都会收到同一句），
而是独立成**角色库之外的固定名文件**：`<DSH_HOME>/router/collaboration/prompts/router.md`
（`dataDir` 缺省 `DSH_HOME/router`）。内置默认文本是 `src/collaboration/prompt.ts` 的
`routerPrompt`（唯一内置来源）；`personaPrompt` 只剩一句中性兜底身份。

三条纪律（与预置角色种入同款精神）：

1. **缺失才种**：插件启动时（`entry.ts`）文件不存在 → 写入内置默认；
2. **已存在永不覆盖**：文件在（哪怕用户改过）→ 一个字都不动；
3. **渲染期读失败不改盘**：读不到 → 用内存里的内置默认渲染。

协作上下文行按会话注入，**判据是「会话绑定」而不是「职责缓存」**：盘上的会话绑定文件
（`collaboration/sessions/<sha256(sessionId)>.json`）在＝被派发的子会话（`child`），
确认不在＝根会话（`root`），查不到＝`unknown`。
- `child`：职责已解析 → 渲染「## 你的角色与职责」；没解析（缓存过期 / 角色模板缺失 /
  解析失败）→ **两段都不渲染**；**手册一个字都不进子会话**；**不渲染活跃任务段与角色清单段**
  （子会话不看这两节对账总览，也不为它查活跃任务视图缓存）。
- `root`：渲染「## Router 手册」（手册全文 + 文件路径）。
- `unknown`：两段都不渲染，后台继续查。

**不要用「职责缓存有没有命中」当判据**——未命中既可能是根会话、也可能是子会话缓存过期
（默认 30 秒 TTL），用错判据会把约 8KB 的手册注进执行型子会话。判据由 `role-duty` 的
`kind()` / `refreshKind()` 提供（渲染期同步判绑定文件是否存在，`text()` 是同步回调）。
派发时绑定**在启动前落盘**（2026-12-16 起：预分配子会话 ID → `prime` → `bind` 确认写盘 → 才
`startActivation`；宿主忽略预分配 ID 或发号失败时退回「启动后再绑定」），`prime`/`bind` 同时把会话
记进进程内的「已派发子会话」集合。读取手册本身带 10 秒 TTL 缓存（过期后台刷新、渲染用上一份），
所以用户改完 `router.md` **不用重建插件**，TTL 内或重启后即生效。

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
