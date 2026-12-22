# 上下文稳定性（方案 B）最小实施方案

日期：2026-12-22。状态：设计 v2，已按两块实施（第一块 8004721，第二块 b003319，评审修复见第三提交）。v1 同日初稿，本版按代码评审 `39396dd8` 与找茬复核 `ce21cc45` 落定口径。依据仍是主任务 `9724c016`、调研 `dd50290f` 与 `1d9588c7`，并按已安装宿主 0.3.0-rc.2 源码复核（副本 `/tmp/dsh-nm/@deepseek-ai/`）。官方文档镜像仍是 0.2.2，冲突处以 0.3 源码为准。

## v2 修订

相对 v1 正文，下面这些口径已改过。后文是修订后的全文，不再保留与本节冲突的旧说法。

| 编号 | v2 决定 |
| --- | --- |
| 1 | `router-rules` 是唯一的 `complete: true` 段。去掉 persona 的 `complete: true`。安全文本拼进这一段，不单独注册 section。 |
| 2 | `compaction/start` 与 `compaction/end` 的事件体必须带同一个 `compactionId`。仍不写 `compaction/summary`。 |
| 3 | 宿主返回的子会话 ID 与预留 ID 不一致时，撤销这次派发，不补绑定。 |
| 4 | 刷新是工作台的人操作。与懒生成分锁。失败不能报成功。 |
| 5 | 角色目录在插件启动时同步读进内存。组装回调不 `await`。 |
| 6 | 缩减比例优先用已注入的 `tokenMeter`；没有就用「汉字 1、其余 4 字 1」并标明算法。 |
| 7 | 安全变化看内容哈希，不看 mtime。临时文件带随机后缀。没有安全内容就不增加系统消息。 |
| 8 | `llm/stream` 已确认带 `messages` 与 `tools`。`inputTokens` 就是未缓存量，不再相减。 |
| 9 | 内置手册与已经落在磁盘上的手册都要改掉「每步注入活跃任务」；删除点与文档清单补全。 |
| 10 | 178 次「没更短」是宿主摘要器的统计。失败率低于 5% 是观测目标，不是机制保证。 |
| 11 | 改成两块串行，避免同时改同一批文件。 |
| 12 | 四类工具名单只写在本文，不落成未使用的代码常量。本次不 `restrict`、不删工具。 |

## 目标与不做

目标：Router 会话相邻两次模型请求，只有尾部新增内容不同。规则在会话创建时定死并落盘；工作记录只按工具查；工具结果进历史时就短；压缩少做、做一次就明显变短，做完重新保持稳定。

不做（已排除，本设计不留接口，也不预写死代码）：

- 常驻任务摘要、动态任务目录、按写入刷新任务状态、持续改写旧工具结果。
- 按会话类型删工具或运行中切换工具。四类名单见第 7 节，只作以后的备忘。
- 让 `router_compact` 接管宿主自动压缩。
- 思考文本回放的实现（只给验证方法，不进本次改动）。

## 需求到决策

| 验收 | 决策 | 怎么验证 |
| --- | --- | --- |
| 活跃任务自动注入 0 | 删掉任务段、刷新链、默认手册里的对应句子 | 上下文测试不再出现「活跃任务」；写记录后无 refresh |
| 运行时快照新增 0 | 注销 `systemPrompt.context` | 组装结果没有 `router-collaboration` 这条 context |
| 系统提示词正常会话内变化 0 | 唯一 complete 段的 text 只返回「快照 + 已采纳安全文本」 | 连续两次组装逐字相同 |
| 手册改了旧会话不变 | 快照文件只在创建、懒补、显式刷新时写 | 改 `router.md` 后旧快照文本不变 |
| 安全收紧立即生效 | 安全文本拼进同一 complete 段，只在收紧集合变大时变一次 | 加一条收紧后下一次文本变；放松不变；重启后仍不放松 |
| 记录变化不重建上下文 | 写记录不再触发任何提示词刷新 | 写记录前后 section 文本相同 |
| 非压缩不改历史中间 | 不在成功路径改旧消息；预设里去掉结果剪枝行 | 前缀哈希除最后一条外不变 |
| 前缀一致率可检查 | 只记哈希与用量，不把请求正文写回上下文 | 单测：第二次请求稳定前缀为 1 |
| 压缩失败率与缩减 | 提高宿主压力阈值；自交接先估算，不足 50% 不落地 | 配置断言；估算单测。失败率是观测目标 |
| 工具定义顺序变化 0 | 本阶段不增删工具、不 restrict | 连续请求 tools 哈希相同 |

## 模块边界

新增一个模块：会话规则快照。其余只改现有装配。

- 快照存储：新文件 `src/collaboration/session-rules.ts`。负责路径、原子写、同步读、损坏判定、刷新、安全文本的采纳。不读任务、不按周期刷新角色。
- 角色目录同步缓存：放在 `src/collaboration/roles.ts` 旁的一个同步函数（或同文件导出）。启动时读一遍，`role_save` 成功后再读一遍。只服务「还没写快照」的那一次生成。
- 提示词装配：改 `src/context.ts`。注销 context，只注册一条 `router-rules` section，且 `complete: true`。
- 正文拼装：改 `src/collaboration/context.ts`。删掉活跃任务。根会话与子会话各一个纯函数。
- 派发：改 `src/collaboration/dispatch.ts`。子会话启动前写快照；启动后核对 ID；初始指令不再附职责正文。
- 装配面：`src/entry.ts` 增加 `sessionRules`，删除 `activeTasks`（字段约第 104 行，创建约第 203 行，交给工具行约第 373 行）。
- 工具返回：改 `src/collaboration/tools.ts`、`dispatch.ts` 的成功返回形状，以及 `compact.ts` 的返回形状。查询工具不动。
- 观测：新文件 `src/collaboration/prefix-stats.ts`。监听注册在预设作用域的 `context.ts`，不挂在根服务上。
- 压缩参数与 persona：只改 `cordis.patch.yml`。
- 刷新入口：工作台路由 `src/collaboration/routes.ts`。不新增工具。
- 手册正文：改 `src/collaboration/prompt.ts`。磁盘上已有的 `router.md` 用与 `replaceLegacyFocusSection` 相同的一次性替换（`router-prompt.ts` 第 179 行起）。

不碰：记录存储的查询语义、角色文件格式、浏览器任务画布的 HTTP 读法、宿主自动摘要器的指令文本。

## 1. 删除活跃任务自动注入

删除范围：

- `src/collaboration/context.ts` 里对 `renderTasks` 的展开，以及 `renderTasks` 本身。`CollaborationContextInput.tasks` 一并删除。
- `src/context.ts` 里读取 `activeTasks` 的分支，以及文件头关于活跃任务的说明。
- `src/collaboration/active-tasks.ts` 整文件。
- `src/entry.ts`：协作面上的 `activeTasks` 字段（约第 104 行）、`createActiveTaskCache`（约第 203 行）、把该缓存交给工具行（约第 373 行）。
- 写后刷新链只为这个缓存服务，一并去掉：`src/collaboration/tools.ts` 的 `afterWrite`，`src/tools.ts` 里把 `activeTasks.refresh` 包成 `afterWrite` 的两处（约第 46、131、167 行），`src/collaboration/dispatch.ts` 里调用 `afterWrite` 的位置，`src/collaboration/open-session.ts` 的 `afterWriteSafe`，`src/collaboration/model-switch.ts` 里对 `activeTasks.refresh` 的调用。`open-session` 自己用 `records.list` 判断任务，不依赖这份缓存，那条查询留着。

保留：`router_record_list` 的过滤、返回数组与正文。模型要看任务，自己调用它。

残留清理：配置里没有活跃任务开关。客户端任务画布走 HTTP `records`，不读这段提示词，不用改界面。

默认文案必须一起改，否则新快照会把过期规则冻进去。见第 9 节。

## 2. 固定内容进系统提示词，并按会话落盘

### 为什么用一条 complete 的 section

现在协作内容走 `systemPrompt.context`（`src/context.ts` 注册名为 `router-collaboration`）。那是用户消息快照。方案 B 要求它成为真正的系统提示词，所以改注册 `systemPrompt.section`。

已安装 0.3 里有一条比「文本变了就追加」更靠前的规则：若存在 `complete: true` 的段，组装结果只保留这一段，其它段全部丢掉（`dsh-system-prompt/src/index.ts` 第 811–813 行）。两个 complete 段会直接抛错（同文件第 781–782 行）。

当前 Router 预设的 persona 就是 `complete: true`（`cordis.patch.yml` 第 38–43 行）。persona 插件把它标在 `deployment:persona-prefix` 上（`dsh-persona/src/index.ts` 第 55–59 行）。因此 v1 另注册的 `router-rules` / `router-safety` 会被整段丢掉。这是 v2 必须改掉的点。

v2 注册：

- 只注册一条 section，名字 `router-rules`，`complete: true`，`interpolate: false`，order 沿用现在的 100。
- text 返回「该会话快照正文 + 已采纳的安全文本」。没有安全内容时，返回值就等于快照正文，不多一个空段。
- 预设里 persona 去掉 `complete: true`。prefix 那句中性身份可以留在 persona 行上，但 complete 段会把它从组装结果里拿掉，模型看不到。所以同一句身份必须写进快照正文。不要再注册第二条 complete 段。
- 不注册 `router-safety`。安全文本不是独立段。

这样做之后，根会话和子会话都只剩这一段系统提示词（同一条预设，`index.ts` 第 811–813 行对所有使用该预设的会话生效）。宿主身份段、persona 后缀、其它插件注册的普通 section 都不会进模型。报时、项目指令若走的是 context 或单独的用户消息，不受 complete 段删除 section 的影响，仍可能出现。报时仍按第 3 节处理，本次不关。

complete 段的文本一旦变化，宿主走的是「整段替换」而不是「只追加这一段的差异」：`admission.ts` 在 `complete` 为真且内容有更新时调用 `replaceSystemPrompt`，新的系统消息带 `reset: true`，并写明整份提示词取代此前的提示词（`admission.ts` 第 117–119 行与第 153–176 行）。旧的系统消息留在历史里，但下一次压缩重建头节点时以新的为准。所以刷新或安全收紧都会让该会话的前缀失效一次，然后重新稳定。正常步骤文本不变，就不会多写这条消息。

`systemPrompt.context` 的 `router-collaboration` 完全注销。角色清单的定时后台刷新不再为提示词服务。

### 快照文件

路径：`<dataDir>/collaboration/sessions/<sha256(sessionId)>.rules.json`，与绑定文件同目录、不同后缀（绑定文件规则见 `role-duty.ts` 第 102–105 行）。不要塞进绑定文件。

写入前用现有 `PathGuard.assertDirectory` 校验 `collaboration/sessions` 这一链，不把符号链接目录当成可写位置（`path-guard.ts` 第 18 行起，角色目录已这样用）。`sessionId` 只允许非空、且不含路径分隔符；文件名只用它的 sha256 十六进制，不拼接用户给的路径。

```json
{
  "version": 1,
  "sessionId": "session-…",
  "kind": "root",
  "frozenAt": 0,
  "contentHash": "快照正文的 sha256，不含安全文本",
  "sources": {
    "protocol": "hex",
    "handbook": "hex 或 null",
    "roleCatalog": "hex 或 null",
    "duty": "hex 或 null",
    "toolNotes": "hex"
  },
  "text": "快照正文，不含安全文本"
}
```

`version` 只接受 1。多出来的字段读取时忽略。`sources` 只供人排查，不参与组装比较。

安全文本另存 `<同 hash>.safety.json`：`{ "adoptedIds": string[], "text": string }`。与规则快照分开，刷新手册不会把已采纳的收紧冲掉。没有收紧时不写这个文件。

原子写：临时文件名是 `目标路径.tmp-进程号-随机后缀`，写完再 rename。随机后缀避免同进程两份写入打到同一个临时文件。rename 前若发现目标已存在，懒生成改为改读，不覆盖；刷新路径允许覆盖，并以覆盖后读回的哈希为准。

谁创建：

- 子会话：`dispatch` 在绑定写成功之后、`startActivation` 之前写入。材料用这次派发已经拿到的职责。
- 分流新建的根会话：拿到新 sessionId 后写入。写失败不取消已创建的会话，留给首次组装懒补，并记告警。
- 本功能上线前已存在的会话，以及插件自己的根会话：没有文件就在首次组装时懒补。生成只用当时同步缓存里的手册和角色目录。写盘包在 try/catch 里，失败只记日志，不把异常抛出组装。进程内记住这份字符串，后面继续返回它。升级后第一次请求会多一条系统消息，从第二次起不变。

启动就绪门槛（2026-12-22 评审修复）：角色迁移/种入与手册种入/旧段替换/读盘都在启动后的异步链里；完成前（`rolesSettled && promptSettled` 之前）`session-rules` **不懒生成、不冻结、不落盘**，`textFor` 返回固定常量（与子会话缺快照同款），`freezeRoot` / `refresh` 明确返回失败。就绪后下一次组装再生成完整快照并冻结。这样不会把空角色目录或内置默认手册永久冻进 `.rules.json`。升级首轮边界：极少数在启动链完成前首次组装的旧会话，第一步系统提示词是固定常量，下一步变成完整快照（一次刷新型失效）；此后稳定。子会话冻结只含本次职责/绑定，不依赖目录与手册，启动初始化期间也可安全写入。

谁读：组装只读快照的 `text` 与安全文件的 `text`，拼成最终字符串。禁止再读 `router.md`，禁止 `await roles.list()`。

损坏或缺失：解析失败、`version !== 1`、正文为空、哈希对不上，都当成没有文件。进程内若已有一份用过的最终字符串，继续用它。没有则懒生成一次。再失败就返回固定常量（协作目录 + 「规则快照不可用，用工具查记录」）。同一会话后续返回同一常量，不改去读最新手册。

同一会话的写共用一条串行队列（2026-12-22 评审修复；不是「正在写就返回」）：

- 懒生成：同一 sessionId 只开一份在途写；后来的组装直接返回已决定的内存文本。
- 刷新：入同一队列排在已入队的懒写之后，覆盖文件并读回校验；刷新之后才触发的懒写看到目标已存在就跳过，保证刷新最后落盘。刷新不会因为「有人正在写」就跳过；读回哈希与打算写入的不一致，接口返回错误，不能报成功。
- 冻结 / 删除同样走这条队列。
- 内存状态 Map 有 256 会话上限（访问移到末尾、超限淘汰最久未用）；磁盘快照仍是事实源，淘汰后从盘读回，文本不变。

不删除：归档和卸载都不删这些文件。旧会话恢复时按 sessionId 还能找到。

### 角色目录怎么在同步回调里拿到

`section.text` 是同步函数（`dsh-system-prompt/src/index.ts` 第 787 行直接调用）。`RoleStore.list()` 是异步的（`roles.ts` 第 259 行）。所以懒生成不能在 text 回调里 `await` 角色列表。

v2 做法：插件启动、角色服务建好之后，用 `readdirSync` / `readFileSync` 把 `collaboration/roles/*.md` 读进一块内存缓存（名称、职责首行、职责全文的哈希）。解析规则与现有 `readAll` 相同：单个坏文件跳过，目录本身读失败则缓存标记为失败。`router_role_save` 成功后同步再读一遍，更新这块缓存。这块缓存只影响「之后才生成的快照」，不改已经写好的快照。

首次组装生成根会话快照时，只读这块缓存：

- 缓存已有列表：写入快照，之后不再变。
- 缓存是「目录读取失败」：快照里角色目录那一段写成固定句「角色目录读取失败，用 router_role_list 查询」。这句话随快照冻住，不在下一拍自动改写。人要更新就走刷新。
- 缓存是空列表（目录确实没有角色）：快照写「暂无角色模板」。这也是完整结果，不是待补状态。

不采用「第一拍先写空目录、第二拍再改快照」。那会让同一会话的系统提示词变两次。

### 两类正文

根会话快照包含，且只包含：那句中性身份（现在 persona prefix 的意思：按注入的规则行事）、协作目录与「文件是事实源」、十条工具的名字与记录种类、会话 ID 与「rootSessionId 就是本会话」、Router 手册全文、角色目录（名称 + 职责首行）、一句工具用法（查记录用 list/read，派发用 dispatch，交接用 compact，改规则要人在工作台刷新）。不含任务、报告、额度、熔断、子会话状态。

子会话快照包含：同一句中性身份、协作目录与工具名、本会话 ID、根会话 ID、父会话 ID（派发时已知才写）、角色名与职责全文、子会话工作协议（任务 id、报告链、不要猜根会话）。不含手册、角色目录、任务总览。

因为 complete 段会吃掉其它 section，子会话也不会再看到宿主那句 “You are an AI agent powered by DeepSeek Harness.”。若要保留，就把它抄进两类快照的身份句里。v2 不抄，只保留 Router 自己的那句中性身份。这是同一预设带来的结果，根会话和子会话一样。

`composeDispatchInstruction` 删掉现在把职责再贴进用户消息的尾巴。公共任务背景与这次任务说明仍留在初始指令里。

### 子会话 ID 必须对上

启动前：预分配 ID，写绑定，写 `.rules.json`，再 `startActivation`。预分配抛错，或绑定、快照写失败：不调用 `startActivation`，并按现在的 `discardCreatedTask` 清掉这次自动新建的任务。

启动后立刻比较 `startedActivation.childId` 与预留 ID。不一致时（现有代码在 `dispatch.ts` 第 1066–1076 行会改去绑定实际 ID，v2 取消这条）：

1. 释放这次占的并发名额。
2. 对预留 ID 调用现有 `revokeReservedChild`（`dispatch.ts` 第 1659 行）：解开绑定。并删掉为预留 ID 写下的 `.rules.json`。
3. 不对实际返回的那个 ID 写绑定、不写规则、不写入 `childModelRuns`。
4. 若这次 `startActivation` 的返回值或子代理服务上已有停止/作废方法，对实际 ID 调用它。没有这种方法就不新造接口；在错误信息里带上实际 ID，说明这个会话已启动但本次派发作废，不要把它当成员用。
5. 清掉本次自动新建的任务记录。
6. 工具返回失败（`ok: false`），不返回可继续使用的 `childId`。

测试点：宿主桩返回另一个 ID 时，预留 ID 与实际 ID 都没有绑定文件，没有规则文件，自动新建的任务被删，`childModelRuns` 里没有实际 ID，调用方得到失败而不是「启动后绑定」。预分配抛错时同样不出现子会话。

### 刷新

只有工作台这条人用的路由，模型没有对应工具。不提供跨会话的程序化通道：路由除了现有登录准入，还要校验 `sessionId` 是一条合法的会话标识（非空、无路径分隔符），并且目标文件落在 `PathGuard` 守住的 `collaboration/sessions` 里。不接受调用方传入的任意路径。工作台只刷新操作者点名的那一个会话；服务端不提供「刷新全部」。谁有资格点工作台，沿用现在协作路由的登录准入，不在本设计里另做一套账号。

`POST /router/collaboration/session-rules/refresh`，体 `{ sessionId }`。服务端重读当前手册与角色缓存（根会话）或该会话绑定上的角色职责（子会话），覆盖 `.rules.json`。安全文件不动。响应 `{ ok, contentHash, previousHash }`，其中 `contentHash` 是落盘后再读回来算出的。对不上就 `{ ok: false, code, message }`，HTTP 不用 200 装成功。

效果：下一次组装时 complete 段文本不同，宿主追加一条带「整份提示词取代此前」通知的系统消息（`admission.ts` 的 `replaceSystemPrompt`）。该会话前缀失效一次，其它会话不动。

### 安全层

文件：`<dataDir>/collaboration/security.json`。形状：`{ "revokedToolNames": string[], "notices": [{ "id": string, "text": string }] }`。缺文件等于没有收紧。本阶段只读这个文件，不接新的权限产品。

比较用规范化内容的 sha256，不用 mtime。规范化是：工具名去重后按字典序，通知按 id 字典序，再做稳定 JSON。每次组装可以同步读这个小文件；哈希与该会话已采纳的哈希相同，就返回内存里同一份最终字符串。

采纳规则：新文件里的工具名集合与通知 id 集合是已采纳集合的真超集，才更新该会话的 `.safety.json` 和最终文本。变少或改写旧通知的正文都不算收紧，保持已采纳文本。这样重启后再把文件改松，也不会把已经收紧的会话放回去。

最终 text = 快照正文，若已采纳安全文本非空再加一个空行和安全文本。安全文本只列工具名和通知原文，没有时间戳。为空时最终字符串与快照相同，不额外产生系统消息。

检测不到宿主自己把沙箱收紧这种外部事件。以后若要接，只允许往这个文件里加条目。

## 3. 去掉 Router 自己的运行时贡献

做完第 2 节，`apply()` 不再调用 `systemPrompt.context`。组装期不再读 `activeTasks`。`roleDuties` 仍留给派发。根会话懒生成只读启动时的同步缓存，不在组装期刷新。

仍会打破前缀、但本次不改的宿主行为：报时（`cordis.patch.yml` 里一小时追加一条用户消息）。关不关报时是产品取舍，不塞进本次必须项。统计里把变化点落在报时的次数单独计数。

## 4. 工具首次返回收短

进历史的是 `output.render`。现在的 `jsonRender` 会把整个返回值 stringify（`tools.ts` 第 147–149 行）。客户端 HTTP 读的是存储，不读工具返回值，界面不用改。

| 工具 | 成功时返回 | 失败时返回 |
| --- | --- | --- |
| `router_record_create` | `{ ok:true, id, taskId, kind, title, workLabel, path }` | `{ ok:false, code, message }` |
| `router_record_update` | `{ ok:true, id, taskId, title, workLabel, updatedAt, path }` | 同上 |
| `router_record_read` | 保持整条记录，含正文 | 保持现在的错误 |
| `router_record_list` | 保持现在的数组，含正文与过滤 | 保持 |
| `router_role_list` | `[{ id, name, summary }]`，summary 为职责第一个非空行 | `{ ok:false, code, message }` |
| `router_role_read` | 保持 `{ id, name, description }` 全文 | 保持 |
| `router_role_save` | `{ id, name, summary }` | `{ ok:false, code, message }` |
| `router_dispatch` | `{ ok:true, childId, taskId, createdTask, recordId, model:{provider,model}, level:{requested,used,source} }` | 见下 |
| `router_compact` | `{ compacted:true, shadowedCount, taskCount, checkpointSeq, estimate }` 或 `{ compacted:false, reason, estimatedReduction, estimate }` | `{ ok:false, code, message }` |
| `router_open_session` | 保持现在的字段 | 保持 |

`dispatch` 只有异常才附加 `diagnostics`（记录没写上、级别退让、熔断、目录、额度、标题失败）。ID 不一致不属于「带 diagnostics 的成功」，按上一节返回失败。正常派发不带候选列表。

`estimate` 的取值是 `meter` 或 `cjk-4`，见第 6 节。交接单正文不返回。

兼容：仓内测试里断言完整正文或完整 `level` 对象的要改。存储层仍可返回全文，由工具层剥掉。本次没有全机检索仓外进程；若有人把这些工具返回值当接口，会缺 `body`。工作台不依赖。实现时在仓库内再搜一次调用方即可，不为此加兼容层。

## 5. 前缀与缓存统计

`llm/stream` 的参数就是这次生成请求，里面有 `messages` 和 `tools`（`dsh-llm` 的 `GenerateOptions`）。监听挂在预设作用域的 `context.ts` `apply()` 里（不挂根服务 `entry.ts`）。注意：宿主的事件钩子表是全局的，预设作用域注册的监听仍会收到其它会话的 `llm/stream` 请求；统计按 `sessionId` 分桶，验收一律按本会话 `sessionId` 读，不把全应用请求数当 Router 请求数。

每次请求只做：

- 将 `system` 槽（one-shot 调用方可能使用；loop-built 请求恒 undefined，系统提示词在 messages[0]）、messages 的文本与 tools 的名字、参数 schema 按稳定顺序拼成字节（system 在 header 最前、tools 其次、messages 在后），算 sha256，并算与上一次的公共前缀字节数。只差 system 槽也计为前缀变化，不误报 ratio=1。
- `stablePrefixRatio` = 公共前缀字节 / 上一次总字节。第一次没有比值。
- 用量直接记助手消息上的三个字段：`inputTokens`（已经是未缓存输入，不要再减 `cacheReadTokens`）、`cacheReadTokens`、`cacheWriteTokens`。三者互不重叠（`dsh-llm/src/types.ts` 第 177–183 行）。总提交量 = 这三项相加（缺的按 0）。没有 usage 就记空，不用估算冒充账单。
- 从 `compaction/start`、`compaction/end` 记下宿主摘要器压缩的发起、成功、失败原因是否含 `not smaller`。`router_compact` 在 append `compaction/start` 前登记自己的 `compactionId`（self ids），这些事件单独计入 `compaction.self`，不算宿主失败率；自交接因不足 50% 拒绝的也单独计数，不算失败。
- 变化点 `time-context` 的识别：`llm/stream` 的 `RequestUserInput` 不带 `source` 字段，因此按宿主 dsh-time-context 的注入文本特征识别（`Time sampled while preparing turn N, step M:`，通常包在 `<system-reminder>` 里）；若运行时保留了 `source.kind === 'time-context'` 也认。识别不了的追加归 `tail` / `unknown`，不影响比值与用量。

不把请求正文写入统计文件或上下文。

存放：进程内按 sessionId 记上一次指纹和累计次数。可选追加 `collaboration/prefix-stats/<sha256>.jsonl`，只含时间、比值、用量和变化点名字。`GET /router/collaboration/prefix-stats?sessionId=` 返回累计。变化点只允许：`rules`、`safety`、`tools`、`time-context`、`compaction`、`tail`、`unknown`。

实现口径（2026-12-22 第二块，第三提交按评审修订）：`llm/stream` 只统计主对话请求（带 `purpose` 的压缩摘要/标题等辅助调用忽略）；system 槽、tools、messages 按稳定 JSON 字节拼接（system 最前、tools 其次、messages 在后），追加消息时旧字节是新字节前缀。`GET` 返回 `{sessionId, requests, prefix:{compared, exact, stablePrefixRatio, average, last, normal:{compared, exact, stablePrefixRatio, average}}, usage:{inputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, samples}, compaction:{started, succeeded, failed, notSmaller, failureRate, selfHandoffRejected, self:{started, succeeded, failed, notSmaller, rejectedBelowThreshold}}, tools:{bytes, sha256}|null, changes:{...}, lastChange}`，不含消息正文或工具 schema 原文。验收读法：相邻请求前缀一致率 = `prefix.stablePrefixRatio`（ratio===1 次数 / 有比值次数；压缩/刷新/安全收紧不计入 `prefix.normal`）；未缓存输入 = `usage.inputTokens`；宿主摘要器压缩失败率 = `compaction.failureRate`（宿主 `compaction/end` 带 error 次数 / 宿主 `compaction/start` 次数；不含 router_compact 自交接）；自交接看 `compaction.self` 与 `selfHandoffRejected`；主动压缩缩减比例按 `estimate`（`meter` / `cjk-4`）分开统计。

验收读法：

- 正常步骤的前缀一致率 = 比值等于 1 的次数 / 有比值的次数。刷新、安全收紧、压缩那一步排除在「正常」之外，单独计数。
- 未缓存输入就是 `inputTokens` 的累计。同时看总提交量（三项之和）和未缓存量。
- 宿主压缩失败率 = `compaction/end` 带 error 的次数 / `compaction/start` 次数。这是观测目标，不是本设计能保证降到 5% 以下的机制。见第 6 节。
- 主动压缩缩减比例用第 6 节的同一种估算。

工具表的测量也记在这里：每个会话第一次见到 tools 时，记 schema 字节长度和 sha256，可选再记 `tokenMeter` 若拿得到。每个会话只记一次。不把 schema 本身写入文件。

## 6. 压缩

### 两套数字不要混

178 次「summary is not smaller」来自宿主 `compaction-basic` 的摘要器（`region.ts` 第 424–427 行，帧价大于等于被遮住段就丢弃，没有百分比余量）。那不是 `router_compact`。`router_compact` 不调用摘要器；它返回 `compacted: false` 只表示「这次不值得压」，不算失败。

把压力阈值抬高，减少的是宿主摘要器贴着 0.8 反复重试的次数。`router_compact` 的 50% 门槛是它自己的，与 0.92 无关。

「失败率低于 5%」只作为上线后的观测目标：看宿主 `compaction/end` 的 error 占比是否下降。本设计没有改摘要器的「差 1 个 token 也拒绝」，所以不能把 5% 写成实现必须达成的保证。若观测仍高，再单独立项改摘要余量或触发条件，不在本次假装已经解决。

### 宿主参数

`cordis.patch.yml` 的 `compaction-basic` 增加 `thresholdRatio: 0.92`、`retainRatio: 0.16`，`auto` 保持 true。0.16 小于 0.92，符合 `config.ts` 第 235–238 行。

不要把 `auto` 设为 false。溢出恢复注册在 `_registerAutomaticCompaction` 里，只有 `auto` 为真才会挂上（`index.ts` 第 167 行与第 240–255 行）。溢出路径本身不看 0.92（同文件第 332–337 行）。

预期：日常对话更少触发「先剪再摘要」，贴线失败重试会少。真到窗口上限，宿主仍会尝试摘要恢复。回滚：把这两个比例从 patch 里删掉即回到默认 0.8 / 0.16，不必改代码。

### 去掉预设里的工具结果剪枝

从 Router 预设的 compaction 组删掉 `tool-result-pruner` 那一行，并去掉该组 `isolate` 里的 `toolResultPruner`（若该键只为这一行存在）。溢出路径上的 `get('toolResultPruner')?.pruneSession` 是可选调用（`index.ts` 第 333 行），插件不在就跳过，摘要仍会做。

预期：正常压力下不再从历史中间改写一条工具结果，前缀少一次被截断。超大工具结果会留到真正溢出才被摘要盖住，峰值上下文变高。回滚面就是把这一行加回 patch。

要改的测试（评审已点名）：`tests/preset-rows.spec.ts`、`tests/bundle.spec.ts`、`tests/validate-row.spec.ts`、`tests/collaboration/preset.spec.ts` 里对 pruner 行的断言。改完跑声明行核查。

### router_compact 与 0.3

最小修复就两处事件体，不改事务顺序，不写 `compaction/summary`：

- `session.append('compaction/start', { turn: null, compactionId }, …)`
- `session.append('compaction/end', { turn: null, compactionId }, …)` 失败分支同样带上这个 id

`compactionId` 用现在已经生成的那一个（`compact.ts` 里 `CompactionId(uuid())`）。类型以 `dsh-compaction/src/types.ts` 第 24 行与第 72 行为准：start 和 end 都必带 `compactionId`。`turn` 按宿主 v3→v4 格式校验（`relationships.ts` 的 `assertCompactionTurn`）：`compaction/start` 的 owner 必须等于当前 open turn（owner=null 需 openTurn=null）。`router_compact` 在工具调用中执行，此时会话有 open turn；因此从 `session.events` 取最后一个未配对 `turn/start` 的 turn 号，start/end（含 error 分支）写同一个 turn；确实没有 open turn 才写 null。

不写 `compaction/summary`。那是唯一会把系统段投影标成 `needsRebuild` 的压缩事件（`projection.ts` 第 41–42 行）。自交接写的是 `user/message`，不会改这份投影，下一次尝试也不会因此重建系统头（`index.ts` 第 841 行：重试且不需要重建时不写系统更新）。这一点已由源码判定，不再标成「等实机才知道」。

实现时加一条测试：三步追加能被 0.3 的事件类型接受，回放里被遮住的范围不再出现，且不出现 `compaction/summary`。

不接管自动压缩。触发仍是模型调用该工具。快照正文写明：阶段结束或上下文明显变长时再交接。

### 50% 怎么算

优先使用宿主已经提供的 `tokenMeter.estimateMessage`。拿法：在预设作用域的 `apply` 里可选读取 `ctx.tokenMeter`（或 `ctx.get('tokenMeter')`，以实现时该对象的真实挂法为准）。有就把它的估算函数传给压缩工具。不为它新增预设行，也不把 token meter 加进工具列表。

读不到时用本地估算，并在返回值里写 `estimate: "cjk-4"`：每个汉字（以及其它 CJK 统一表意字符）计 1，其余字符每 4 个计 1，不足 4 个进 1。读到 meter 时写 `estimate: "meter"`。

缩减比例 = 1 - 交接单估算 / 被遮住段估算。两种算法都用同一次调用里的同一种，不混用。被遮住段按**被遮 surface 节点的渲染消息文本**估算（`session.deriveEventMessage(event)` 投影后消息内容块的文本；没有该方法时退回事件 data 里的 message / data 自身的消息形状），不把事件 JSON 元数据（id、时间戳、source、stream 等）算进分母——否则分母偏大、门槛偏松且验收自证失真。比例小于 0.5 就不写 surface。验收「主动压缩缩减至少一半」时，只累加 `estimate` 相同的样本，并在统计里分开报；README/AGENTS 写明该口径。

### 交接单模板

生成时写一次，写入那条 user 消息后不再更新。只留这些节，空节省略：原始目标、后续仍然有效的要求、已确认的决定、禁止事项、未决问题、关键结论、必要引用（路径、任务 id、会话 id）、下一步。

不留：命令完整输出、长参数、已结束的排查、废弃方案、提示词或角色清单副本、工作记录全文。任务若要出现，每个任务一行：状态、标题、任务 id、子会话 id、最近报告标题。不复制任务正文。现在生成交接单时把任务 `body` 送进去的路径要改掉。

## 7. 工具集合（本次只测量）

`tools.restrict` 只能在有作用域的上下文上限制继承来的工具（`dsh-tools/src/index.ts` 第 273–276 行）。子会话创建时宿主可以按 `toolFilter` 调用它。预设上的工具默认所有 Router 会话都能看见。

本次不调用 `restrict`，不删除任何工具注册，也不把四类名单写成代码常量。名单只记在这里，供以后测量完再决定：

- 管理型主会话：协作十工具，加上只读查看所需要的宿主工具。具体删哪些执行工具，等测量后再定。
- 执行型子会话：保持现在的全套。
- 只读调查：协作查询工具加只读文件与检索。
- 评审：协作查询与记录工具，不加会改仓库的执行工具。

测量方法：第 5 节里每个会话第一次请求的 tools 字节长度与哈希。对比四类会话的这一个数字，再决定以后谁常驻。验证「正常会话内工具定义变化 0」：相邻请求的 tools 哈希相同。

## 8. 思考文本（不进本次）

挑两个会回放思考的模型、一个不会的，各跑一轮。比较上一条助手消息里的 reasoning 块是否出现在下一次请求里。结果记在统计备注即可。不纳入本次实现。

## 9. 手册、文档与落地顺序

### 默认手册与已经落盘的手册

`src/collaboration/prompt.ts` 的内置默认文本里仍有「每步把活跃任务注入给你、每步重渲染」一类句子（评审指向约第 167 行）。不改的话，新种下的手册以及之后的新会话快照会继续教模型去看一段已经不存在的提示词。实现时改成：任务以记录为准，用 `router_record_list` / `router_record_read` 查看，没有每步自动注入。

已经存在的 `~/.dsh/router/collaboration/prompts/router.md` 不会因为内置默认改了就更新（现有纪律是已存在不覆盖）。按 `replaceLegacyFocusSection`（`router-prompt.ts` 第 179–207 行）的办法增加一次替换：

- 内置默认里的旧「活跃任务」整段逐字还在文件里：只替换这一段，其余字节不动。
- 能认出旧标题或旧段的开头，但正文已被改过：不改文件，打一条警告，请人对照新默认手工改。
- 文件里已经没有这段：不动。

新会话在替换完成之后才生成快照，避免把旧句子冻进去。替换本身不刷新已有会话的快照。

### 文档与测试清单

文档：`AGENTS.md` 里「活跃任务只注入 root / 子会话不渲染」那段；`docs/requirements.md` 里每步重渲染任务的描述；`README.md` 里活跃任务与每步重渲染的几处（评审点过约第 57、72、109、132、136、139、215、219 行，以实现时全文搜索为准）。本文就是行为说明，不要再写第二份设计。

测试：`context.spec.ts`、`router-manual-injection.spec.ts`、`dual-track-assembly.spec.ts`、`active-tasks.spec.ts`（删除或改成快照行为）、新增 `session-rules.spec.ts`。剪枝行见第 6 节点名的四个预设测试。工具返回见块二。

### 落地顺序（两块串行，不并行改同一文件）

v1 写成四块并行，但块与块会同时改 `entry.ts`、`routes.ts`、`dispatch.ts`、`cordis.patch.yml`、`compact.ts`。v2 改成两块，后一块等前一块合并后再动。

块一，规则与压缩：

- 独占：`session-rules.ts`（新）、`context.ts`、`collaboration/context.ts`、`entry.ts`、`active-tasks.ts`（删）、`prompt.ts`、`router-prompt.ts`、`cordis.patch.yml`、`open-session.ts`、`model-switch.ts`、`routes.ts` 的刷新路由。
- 同时改：`dispatch.ts` 的快照写入、ID 核对、删掉职责尾巴和 `afterWrite`；`compact.ts` 的事件体、模板和 50% 门槛。
- 验收：子会话启动前已有规则文件；ID 不一致则失败且没有补绑定；连续组装文本相同；改手册不改变旧快照；刷新失败不会报成功；安全只在集合变大时改变最终文本；patch 中阈值为 0.92、`auto` 仍为 true、没有 pruner 行；persona 不再 `complete: true`；全库搜不到 `renderTasks` 与 `activeTasks.refresh`；不足 50% 不调用 `session.append`。

块二，返回值与统计（在块一的文件上接着改，不另开并行分支去改这些文件）：

- `tools.ts` 的返回形状（块一若已删 `afterWrite`，这里只改返回值）。
- `dispatch.ts` 的成功返回对象（块一已合入后再改）。
- `compact.ts` 的返回值去掉正文（与块一的 50% 字段一起时，以块一为准，块二只核对没有把正文加回去）。
- `prefix-stats.ts`（新），监听写在块一已经改过的 `context.ts` 里。
- `routes.ts` 增加统计 GET，不改块一的刷新 POST。
- 验收：成功样本没有正文和候选列表；read/list 仍有正文；两次相同请求比值为 1；统计响应里没有消息正文。

门禁：`npm run typecheck`、`npm test`、`npm run build`，产物入库。预设行改动后跑声明行核查。不要代重启桌面版。

## 10. 风险与回滚

- 文档 0.2.2 与已安装 0.3 不一致。实现以 0.3 的 complete 段为准。若桌面退回旧宿主，complete 的语义要再对一次源码，不能只靠本文。
- 旧会话没有快照。升级后第一次组装懒生成。历史里的旧 context 用户快照留到某次压缩，不迁移。
- 快照损坏：有内存用内存，没有才懒生成，再不行用常量。不允许改读最新手册。
- 刷新故意让该会话前缀失效一次。保存手册不会刷新全部会话。
- 旧快照加新代码：只认 `version === 1`。以后改形状就升版本，读到 1 仍按 1 用。
- 子会话 ID 不被采纳时，这次派发失败。若当前桌面其实会采纳，正常路径不受影响。若有人依赖「不采纳也照样派发成功」，那是本次故意收紧的行为。
- 去掉 pruner 后，单条超大工具结果会留得更久。若溢出恢复在实机上不触发，先把 pruner 行加回去，不要先关 `auto`。
- 阈值不合适就删掉 patch 里的两个比例。
- 回滚代码时，磁盘上的 `.rules.json` 与 `.safety.json` 可以留着，旧代码不读它们。

## 代表性路径

派发一名成员：预分配 ID → 写绑定 → 写规则文件 → `startActivation` → 比对 ID。一致则子会话首轮只看到这份 complete 段。不一致则解开预留、删规则、不补绑定、返回失败。

人刷新规则：POST refresh → 覆盖该会话规则文件并读回哈希 → 下一次组装整段文本不同 → 宿主追加一条「整份提示词取代此前」的系统消息 → 再下一次前缀恢复为 1。
