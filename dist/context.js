import Schema from "@deepseek-ai/schemastery";
import { join } from "node:path";
import "node:fs";
import "node:os";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import "node:crypto";
import "@deepseek-ai/dsh-compaction";
import "@deepseek-ai/dsh-compaction/checkpoint";
import "@deepseek-ai/dsh-llm";

//#region src/collaboration/types.ts
/** 协作域统一错误。 */
var CollaborationError = class extends Error {
	/** 错误码，调用方以此分流。 */
	code;
	constructor(code, message, options) {
		super(message, options);
		this.name = "CollaborationError";
		this.code = code;
	}
};

//#endregion
//#region src/collaboration/model-levels.ts
/**
* 内置预填：只列高、低（中靠默认）。匹配口径：provider 精确、model 去空白后大小写不敏感。
*
* 每对的核实依据（2026-12-08 静态核实，对照各插件仓 cordis.patch.yml 的挂载行 models 白名单、
* 目录源码兜底表，以及盘上的角色模板候选围栏；证据随对注明）：
* - acp-zcode/glm-5.4：dsh-zcode/cordis.patch.yml 挂载行 models 只声明 GLM-5.3/GLM-5.3-Flash/
*   GLM-5.2；glm-5.4 来自网关动态目录（models.ts 头注释实测到 glm-4.5 … glm-5.4）。
*   —— 动态，实机核对。
* - acp-acp-qwen-office/glm-5.4、glm-5.3：dsh-qwen-office/cordis.patch.yml 挂载行 models 白名单
*   含 glm-5.4（第 46 行）、glm-5.3；FALLBACK_MODELS 两份都在。静态核实为真。
*   注：step-5-preview 已从上游消失、不再列（qwen-office models.ts 头注释与 FALLBACK_MODELS
*   均无），原预填表里的 step-5 对是幽灵对、已删。
* - acp:acp-workbuddy/kimi-k3.1-pro：dsh-workbuddy/cordis.patch.yml 挂载行 models 白名单含
*   kimi-k3.1-pro。静态核实为真。
* - acp:acp-trae-cn/minimax-m4、acp:acp-trae-cn/glm-5.3：dsh-trae-cn/cordis.patch.yml 挂载行
*   models: []（空占位，真实清单 entry 挂载时读 state.vscdb 覆盖，用 src/trae-cn/models.ts 的
*   FALLBACK_MODELS 兜底）；FALLBACK_MODELS 含 minimax-m4、glm-5.3。静态核实为真。
* - acp:acp-qoder-global/gmodel、acp:acp-qoder-global/kmodel_latest：qoder/cordis.patch.yml 挂载行 models
*   白名单含 gmodel（GLM-5.3 x0.8，第 46 行）、kmodel_latest（Kimi-K3.1-Pro x1，第 67 行）。
*   静态核实为真。别名换绑风险：上游把「最新/推荐」编成别名（gmodel→GLM-5.3、
*   kmodel_latest→Kimi-K3.1-Pro；model-tiers.ts 头注释已记过），上游换绑会让预填静默
*   错档——界面始终显示预填值、用户可覆盖，列为已知风险而非再加机制。
* - acp:acp-qodercn/gmodel、acp:acp-qodercn/kmodel_latest：qodercn/cordis.patch.yml 挂载行
*   models 白名单含 gmodel、kmodel_latest（第 103 行）。静态核实为真；别名换绑风险同 qoder。
* - acp:acp-codex-global/gpt-6-astra：dsh-codex/cordis.patch.yml 挂载行 models 含 gpt-6-astra。
*   静态核实为真。
* - acp:grok-global/grok-4.7：dsh-grok/cordis.patch.yml 挂载行 models 第一条即 grok-4.7。
*   静态核实为真。
* - acp:opencode-global/step-5、gemini-4-argon、hy4：dsh-opencode/cordis.patch.yml 只声明
*   presetId、无静态 models 白名单（官方全量清单动态拉取）。仓内快照文档
*   （docs/opencode-go-models.snapshot.json）含 step-5-preview、gemini-4-argon、hy4 ——
*   —— 动态，实机核对。
* - iquest/IQuest-Q1：桌面 profile 直连模型（~/.dsh/profiles/desktop/cordis.patch.yml 与
*   superpowers 预设用 iquest/IQuest-Q1，大小写并存）；宿主 apikey 型 provider，不在任何
*   插件挂载行里。静态核实为真（以桌面 profile 为源）。
* - acp:acp-qwen-office/qwen4-max：qwen-office/cordis.patch.yml 挂载行 models 含 qwen4-max。
*   静态核实为真。
* - acp:acp-trae-cn/mimo-v2.6-pro：trae-cn FALLBACK_MODELS 含 mimo-v2.6-pro。静态核实为真。
* - acp:acp-workbuddy/mimo-v2.6-pro、acp:acp-workbuddy/hy4std：workbuddy/cordis.patch.yml 挂载行
*   models 白名单含 mimo-v2.6-pro、hy4std（第 36 行；WorkBuddy 的 Hy4 即 hy4std，用户原话
*   「hy=hy4」）。hy4free 不在昨天的池里 → 默认中。静态核实为真。
* - acp:acp-qodercn/jmodel、qmodel_latest：qodercn/cordis.patch.yml 挂载行 models 含 jmodel
*   （Step-5-Preview）、qmodel_latest（Qwen4-Max）。静态核实为真。
*/
const PRESET_MODEL_LEVELS = {
	high: [
		["acp:acp-zcode", "GLM-5.3"],
		["acp:acp-zcode", "glm-5.4"],
		["acp:acp-qwen-office", "glm-5.3"],
		["acp:acp-qwen-office", "glm-5.4"],
		["acp:acp-workbuddy", "glm-5.3"],
		["acp:acp-workbuddy", "kimi-k3.1-pro"],
		["acp:acp-trae-cn", "glm-5.3"],
		["acp:acp-trae-cn", "minimax-m4"],
		["acp:acp-qoder-global", "gmodel"],
		["acp:acp-qoder-global", "kmodel_latest"],
		["acp:acp-qodercn", "gmodel"],
		["acp:acp-qodercn", "kmodel_latest"],
		["acp:acp-codex-global", "gpt-6-astra"],
		["acp:acp-codex-global", "gpt-6.2-astra"],
		["acp:grok-global", "grok-4.7"],
		["acp:acp-qwen-office", "kimi-k3.1-pro"],
		["acp:acp-trae-cn", "kimi-k3.1-pro"],
		["acp:opencode-global", "kimi-k3.1-pro"],
		["acp:acp-openrouter", "moonshotai/kimi-k3.1-pro"],
		["acp:opencode-global", "glm-5.3"],
		["acp:opencode-global", "glm-5.4"],
		["acp:acp-openrouter", "z-ai/glm-5.3"],
		["acp:acp-qwen-office", "minimax-m4"],
		["acp:acp-minimax", "MiniMax-M4"],
		["acp:opencode-global", "minimax-m4"],
		["acp:opencode-global", "grok-4.7"],
		["acp:acp-openrouter", "x-ai/grok-4.7"],
		["acp:acp-openrouter", "openai/gpt-6.2-astra"]
	],
	low: [
		["acp:opencode-global", "gemini-4-argon"],
		["acp:opencode-global", "hy4"],
		["acp:acp-qwen-office", "qwen4-max"],
		["acp:acp-trae-cn", "mimo-v2.6-pro"],
		["acp:acp-trae-cn", "qwen4-max"],
		["acp:acp-workbuddy", "mimo-v2.6-pro"],
		["acp:acp-workbuddy", "mimo-flash"],
		["acp:opencode-global", "mimo-flash"],
		["acp:acp-workbuddy", "hy4std"],
		["acp:acp-qodercn", "qmodel_latest"],
		["acp:opencode-global", "qwen4-max"],
		["acp:acp-openrouter", "qwen/qwen4-max"],
		["acp:opencode-global", "mimo-v2.6-pro"],
		["acp:acp-openrouter", "xiaomi/mimo-v2.6-pro"],
		["acp:acp-openrouter", "tencent/hy4"]
	]
};
/** 预填索引（进程内常量，启动时建一次）：provider → 小写 model → 级别。 */
const PRESET_INDEX = (() => {
	const byProvider = /* @__PURE__ */ new Map();
	for (const [level, pairs] of Object.entries(PRESET_MODEL_LEVELS)) for (const [provider, model] of pairs) {
		let byModel = byProvider.get(provider);
		if (byModel === void 0) {
			byModel = /* @__PURE__ */ new Map();
			byProvider.set(provider, byModel);
		}
		byModel.set(model.trim().toLowerCase(), level);
	}
	return byProvider;
})();
/**
* 「模型 → 级别」全局索引（按小写 model id 归并）。
*
* 为什么要有它：级别是对**模型**的判断，不是对「某家 provider 的某个模型」的判断。
* 同一个模型出现在多家 provider 下（kimi-k3.1-pro 在千问办公/WorkBuddy/Trae/OpenCode 都有）
* 时，用户看到的选择器不该一家显示「高」、另一家显示「中」。预填对负责「这家有没有这个模型」，
* 这张表负责「这个模型该是哪一档」——对表里没有列到的 provider 也回落到同一档。
*
* 同 id 配了两个不同档位就是数据写错了，这里保持先出现者并留断言在测试里钉住，不静默改档。
*/
const MODEL_INDEX = (() => {
	const byModel = /* @__PURE__ */ new Map();
	for (const [level, pairs] of Object.entries(PRESET_MODEL_LEVELS)) for (const [, model] of pairs) {
		const key = model.trim().toLowerCase();
		if (!byModel.has(key)) byModel.set(key, level);
	}
	return byModel;
})();

//#endregion
//#region src/collaboration/circuit-breaker.ts
/**
* 模型熔断：某个模型出错后，在一段熔断期内把它从候选轮转与回退链里剔掉。
*
* 粒度按「提供方 + 模型」逐个记（不是按通道）：同一通道里某个模型坏了，不影响同通道
* 其他模型。
*
* 时长优先采用提供方或错误消息里的明确重置时间；都认不出时按错误类别取默认值。
* 时长表集中在 BREAKER_DURATIONS 一处，便于以后调。
*
* 状态在宿主进程内存里（挂在共享 runtime 面上，与 childModelRuns 同样接法），不落盘：
* 宿主重启即清空——有意的简化，熔断只是优化，不该拖累任务。
* 到期自动恢复：判断按 now 比较，不做半开探测、不起后台定时器。
*/
/** 熔断时长表（毫秒）：错误类别 → 默认熔断时长。集中一处，便于以后调。 */
const BREAKER_DURATIONS = {
	auth: 30 * 6e4,
	quota: 300 * 6e4,
	transport: 6e4,
	other: 2 * 6e4
};
/** 熔断时长上限（毫秒）：周限额级别，所有来源都受这个上限约束。 */
const BREAKER_MAX_DURATION_MS = 10080 * 6e4;
const DURATION_UNIT = String.raw`(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)`;
const DURATION_PART = String.raw`(\d+(?:\.\d+)?)\s*${DURATION_UNIT}`;
const DURATION_SEQUENCE = String.raw`(?:${DURATION_PART}\s*)+`;
const DURATION_SEQUENCE_RE = new RegExp(String.raw`(?<![\p{L}\p{N}_.+-])(?:${DURATION_PART}\s*)+(?![\p{L}\p{N}_.+-])`, "iu");
const RESET_RELATIVE_RE = new RegExp(String.raw`\b(?:resets?|retry|try\s+again)\s+(?:in|after)\s+(?<duration>${DURATION_SEQUENCE})(?![\p{L}\p{N}_]|\.\d)`, "iu");
const DURATION_PART_RE = new RegExp(DURATION_PART, "giu");
const DURATION_UNIT_MS = {
	s: 1e3,
	sec: 1e3,
	secs: 1e3,
	second: 1e3,
	seconds: 1e3,
	m: 6e4,
	min: 6e4,
	mins: 6e4,
	minute: 6e4,
	minutes: 6e4,
	h: 60 * 6e4,
	hr: 60 * 6e4,
	hrs: 60 * 6e4,
	hour: 60 * 6e4,
	hours: 60 * 6e4,
	d: 1440 * 6e4,
	day: 1440 * 6e4,
	days: 1440 * 6e4
};
const ISO_TIMESTAMP_PATTERN = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})`;
const ABSOLUTE_RESET_RE = new RegExp(String.raw`\bresets?\s+(?:at|on)\s*[:=]?\s*(?<value>${ISO_TIMESTAMP_PATTERN}|\d{10})(?![\p{L}\p{N}_]|\.\d)`, "iu");
const BARE_ABSOLUTE_RE = new RegExp(String.raw`^\s*(?<value>${ISO_TIMESTAMP_PATTERN}|\d{10})\s*$`, "iu");

//#endregion
//#region src/collaboration/dispatch.ts
/** 宿主 dsh-subagent.startActivation 内部第一行就 spec.signal.throwIfAborted()（非可选，
*  0.2.1 与 0.2.2 皆然），缺 signal 直接 TypeError。优先用调用方 turn 的 exec.signal；
*  缺席时兜底插件级 controller（同 agent-kernel D2），保证任何宿主下都传真实 AbortSignal。 */
const dispatchLifetime = new AbortController();

//#endregion
//#region src/collaboration/tools.ts
const RECORD_KINDS = [
	"task",
	"assignment",
	"report",
	"summary"
];
const WORK_LABELS = [
	"待处理",
	"进行中",
	"受阻",
	"已报告"
];
/** 关联会话条目（sessions 元素）。 */
const SESSION_LINK_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		sessionId: {
			type: "string",
			description: "关联会话 ID"
		},
		label: {
			type: "string",
			description: "展示标签"
		}
	},
	required: ["sessionId", "label"]
};
/** 成果引用条目（artifacts 元素）。 */
const ARTIFACT_REF_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		location: {
			type: "string",
			description: "成果位置"
		},
		label: {
			type: "string",
			description: "展示标签"
		}
	},
	required: ["location", "label"]
};
/** 工作记录本体的 schema（存储返回值里 record 的形状）。 */
const RECORD_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		id: {
			type: "string",
			description: "记录编号"
		},
		taskId: {
			type: "string",
			description: "归属任务 ID"
		},
		rootSessionId: {
			type: "string",
			description: "根会话 ID"
		},
		kind: {
			type: "string",
			enum: [...RECORD_KINDS],
			description: "记录种类"
		},
		title: {
			type: "string",
			description: "标题"
		},
		body: {
			type: "string",
			description: "正文"
		},
		workLabel: {
			type: "string",
			enum: [...WORK_LABELS],
			description: "工作标签"
		},
		parentRecordId: {
			type: "string",
			description: "父记录编号"
		},
		sessions: {
			type: "array",
			description: "关联会话",
			items: SESSION_LINK_SCHEMA
		},
		artifacts: {
			type: "array",
			description: "成果引用",
			items: ARTIFACT_REF_SCHEMA
		},
		createdAt: {
			type: "number",
			description: "创建时间戳"
		},
		updatedAt: {
			type: "number",
			description: "更新时间戳"
		}
	},
	required: [
		"id",
		"taskId",
		"rootSessionId",
		"kind",
		"title",
		"body",
		"createdAt",
		"updatedAt"
	]
};
/** 固定工具名（注册与上下文共用的基准顺序；router_open_session 视依赖注入情况注册，见 buildCollaborationTools）。 */
const COLLABORATION_TOOL_NAMES = [
	"router_dispatch",
	"router_record_create",
	"router_record_read",
	"router_record_list",
	"router_record_update",
	"router_role_list",
	"router_role_read",
	"router_role_save",
	"router_open_session",
	"router_compact"
];

//#endregion
//#region src/collaboration/context.ts
/** 协作目录名（与 RecordStore/RoleStore 的命名空间一致；只拼一次）。 */
const COLLABORATION_DIR = "collaboration";
/** 非空字符串校验（坏入参直接拒绝，不产出误导文本）。 */
function requireNonEmptyString(value, what) {
	if (typeof value !== "string" || value.length === 0) throw new CollaborationError("INVALID_INPUT", `${what} 必须是非空字符串`);
	return value;
}
/**
* 构建协作上下文文本。纯函数：相同入参恒等输出，可安全在渲染期重复调用。
*
* **段落顺序按「共享在前、个体在后」排**（2026-12-17 起）：协作目录 / 工具清单 / 活跃任务 /
* 角色清单在同一任务树的各个会话里逐字节相同（子会话的活跃任务按根会话 ID 取，与 Router 同份），
* 放在前面就是所有成员共享的那段前缀；按会话/角色不同的内容（当前会话 ID、根会话信息、
* 你的角色与职责 / Router 手册）放在后面，不提前打断前缀。
*/
function buildCollaborationContext(input) {
	if (typeof input !== "object" || input === null || Array.isArray(input)) throw new CollaborationError("INVALID_INPUT", "input 必须是对象");
	const sessionId = requireNonEmptyString(input.sessionId, "sessionId");
	const collaborationDir = join(requireNonEmptyString(input.dataDir, "dataDir"), COLLABORATION_DIR);
	const toolList = COLLABORATION_TOOL_NAMES.join(", ");
	return [
		"协作记录目录：" + collaborationDir,
		"所有工作记录与角色模板都存在该目录下的 JSON 文件里，文件是唯一事实源。",
		"",
		"可用的协作工具（共 " + String(COLLABORATION_TOOL_NAMES.length) + " 个）：" + toolList,
		"记录种类：task（任务说明）、assignment（分工记录）、report（工作报告）、summary（汇总报告）。",
		"",
		...renderTasks(input.tasks),
		...renderRoles(input.roles),
		"",
		"当前会话 ID：" + sessionId,
		...renderRootSessionInfo(input),
		"",
		...renderRoleSection(input)
	].join("\n");
}
/**
* 根会话信息段（按会话种类，宁缺勿错，绝不臆造根）：
*
* - 'child' 且拿到 rootSessionId → 注入真值（子会话明确自己的根，不用再向上级问）；
* - 'root' → 注入「你就是本任务树的根会话：rootSessionId = 本会话 ID」与用法
*   （根会话没有上级，不再出现「向上级询问」的误导）；
* - 'unknown' / 'child' 但 root 取不到 / 种类缺失 → 不注入根会话行；保留「必须由父级
*   显式传入、拿不到就向上级询问」的纪律与一句轻提示「解析中，暂不可用」。
*/
function renderRootSessionInfo(input) {
	if (input.sessionKind === "root") return [`你是本任务树的根会话：rootSessionId = 本会话 ID（${input.sessionId}）。保存工作记录时用它做 rootSessionId。`];
	if (input.sessionKind === "child" && typeof input.rootSessionId === "string" && input.rootSessionId !== "") return [`根会话（rootSessionId）：${input.rootSessionId}（你的根；本会话 ID：${input.sessionId}）`];
	return [
		"根会话（rootSessionId）必须由父级会话随每次操作显式传入；",
		"如果你拿不到 rootSessionId，请向上级会话询问，不要自行推断或猜测。",
		"根会话身份解析中，暂不可用。"
	];
}
/**
* 角色段：按**会话种类**分三种情况。
*
* - 'child'（被派发的子会话）→ 职责已解析就注入「你的角色与职责」；没解析（缓存过期、
*   角色模板缺失、解析失败）→ **两段都不渲染**（宁缺勿错，与引入手册之前一致）。
*   手册一个字都不进子会话。
* - 'root'（确认不是子会话：根会话 / Router 会话）→ 注入 **Router 手册**（内容来自固定名
*   文件 collaboration/prompts/router.md，用户可改）。手册缺席时宁缺勿错，不渲染空段。
* - 'unknown'（还没查到）→ 两段都不渲染，后台继续查。
*/
function renderRoleSection(input) {
	if (input.duty !== void 0) return renderDuty(input.duty);
	if (input.sessionKind !== "root") return [];
	const manual = input.routerPrompt;
	if (manual === void 0 || manual.trim() === "") return [];
	const lines = ["## Router 手册", "你是 Router 主会话——没有派发角色职责的会话按 Router 工作。下面是 Router 手册（你的行事规则）："];
	if (typeof input.routerPromptPath === "string" && input.routerPromptPath !== "") lines.push(`（手册来自文件：${input.routerPromptPath}——改这个文件即可改 Router 规则，无需重建插件。）`);
	lines.push(manual.trim());
	lines.push("");
	return lines;
}
/**
* 角色职责段：被派发的子会话才有的「你的角色与职责」。职责由角色模板设定，在系统提示词
* 里注入——初始指令里不再重复角色名与职责正文。非派发会话（根会话等）没有这一段。
*/
function renderDuty(duty) {
	const lines = [
		"## 你的角色与职责",
		"你的角色：" + duty.roleName + "。",
		"下面是你的职责说明（你的角色设定，按它行事）："
	];
	if (duty.description.trim() === "") lines.push("（该角色模板未写职责说明）");
	else lines.push(duty.description.trim());
	lines.push("");
	return lines;
}
/**
* 活跃任务段：每步重渲染、原地替换、不进历史。注入**完整描述**（用户选择）与子会话，
* 让「现在要做什么」「追加需求该发给谁」始终在眼前；写清任务描述就是给未来的自己留状态。
*/
function renderTasks(tasks) {
	const header = "## 活跃任务（每步重渲染，不占历史；任务描述是「现在要做什么」的权威来源，写清楚它）";
	if (tasks === void 0) return [
		header,
		"活跃任务视图加载中；需要立刻核对用 router_record_list(kind=task)。",
		""
	];
	if (tasks.length === 0) return [
		header,
		"当前没有活跃任务。",
		""
	];
	const lines = [header];
	for (const task of tasks) {
		lines.push(`### [${task.workLabel}] ${task.title}（taskId：${task.taskId}）`);
		lines.push(task.body.trim() === "" ? "（无描述）" : task.body);
		if (task.sessions.length === 0) lines.push("子会话：尚未派发（用 router_dispatch 派发；省略 taskId 会新建任务，给 taskId 就挂在本任务下）。");
		else {
			lines.push("子会话（追加/修改需求用 router_dispatch(mode=continue, expectedChildId=…)）：");
			for (const link of task.sessions) lines.push(`- ${link.label}：${link.sessionId}`);
		}
		lines.push("");
	}
	return lines;
}
/** 角色清单段：注入名称与首行摘要（v2 两层结构）+ 用法指引；缺失/为空各自如实说明并指向工具。 */
function renderRoles(roles) {
	const header = "角色模板（专业类型）：派子会话时只写任务要求；选中角色的职责说明由代码注入子会话的系统提示词。";
	if (roles === void 0) return [header, "角色清单暂不可用（尚未加载完成）：用 router_role_list 查询最新。"];
	if (roles.length === 0) return [header, "暂无角色模板：用 router_role_save 新建，或在协作页角色区创建。"];
	return [
		header,
		...roles.map((role) => `- ${role.name}：${dutySummary(role.description) === "" ? "（无职责说明）" : dutySummary(role.description)}`),
		"最新清单与详情用 router_role_list / router_role_read 查询；router_role_save 可新增或修改。"
	];
}
/** 职责摘要：取第一个非空行（v2 两层结构的首行；清单只注入摘要，控制上下文体积，全文派发时才用）。 */
function dutySummary(description) {
	for (const line of description.split("\n")) {
		const trimmed = line.trim();
		if (trimmed !== "") return trimmed;
	}
	return "";
}

//#endregion
//#region src/collaboration/prompt.ts
/**
* Router 手册默认文本 routerPrompt 与 persona 兜底人设 personaPrompt（2026-11-30 起）。
*
* 提示词分家：Router 的行事规则不再塞进预设级 persona，而是**独立文件化**——
* 插件启动时把本文件的 routerPrompt 种到固定名文件
* `<DSH_HOME>/router/collaboration/prompts/router.md`（缺失才写、已存在永不覆盖），
* 由协作上下文行按会话注入：判据是**会话绑定**（有没有被派发过）而不是职责缓存——
* 确认不是子会话的根会话拿 Router 手册；被派发的子会话照旧只拿自己的「你的角色与职责」
* 段，职责没解析出来时宁可两段都不渲染，**手册一个字都不进子会话**。
*
* 本文件是 routerPrompt 的**唯一内置来源**（种文件时的默认内容、读文件失败时的渲染兜底
* 都用它）；盘上的文件是用户可改的那一份，改完不需要重建插件（TTL 内或重启后生效）。
*
* persona 只剩一句中性兜底身份（预设级 persona prefix，complete:true 保留以压制宿主
* 默认人设）：根会话与子会话都会收到这一句，但它不承载任何协作规则。
*
* 纯静态字符串：不含 {{ 或 ${ 一类宿主插值语法，避免被宿主误当模板变量插值。
* Router 主会话直接担任主管（不再派发给「主管」角色）：组队、分工、跟进、汇审都由它做，
* 子会话一律是执行型的 worker。角色模板只是职责文本，不注册运行时预设；父子邻接与最大深度
* 由宿主 DSH 配置，本层不新造网络或通信通道，只负责记录、记忆与通知规则文本。
*/
/** 预设 persona 的兜底人设：一句中性身份，不承载协作规则。 */
const personaPrompt = ["你是 DSH Router 协作环境中的一个会话：协作规则由协作上下文按会话注入（根会话得到 Router 手册，子会话得到自己的角色与职责），按注入的规则行事。"].join("\n");
/** Router 手册默认文本（Router 视角）。种文件与读失败兜底都用这一份。 */
const routerPrompt = [
	"你是轻量团队协作中的 Router 主会话——本会话直接担任主管：与用户交流、理解需求、组队、派发、",
	"跟进、汇审并向用户汇报。子会话一律是执行型的 worker：接受任务、执行、自检，把进度、问题与结果报告给 Router；",
	"worker 的角色职责由代码注入它自己的系统提示词，你不在派发指令里重复角色名与职责说明。",
	"",
	"报告链（主结构 用户↔Router↔worker）：worker 的进度、问题与结果报给 Router；",
	"Router 把交付结论与需用户决定的事项交给用户。跨成员沟通由 Router 转达，跨团队协调由 Router 协调；",
	"不要越级直接找用户或无关会话。",
	"",
	"## 一次只服务一个任务（聚焦）",
	"- 本会话只负责一个任务——当前这一棵任务树、这一件事。同一任务内的追加、修正、迭代照常处理，都算同一任务。",
	"- 用户提出与当前任务无关的内容（另一个不相干的任务、别的事情）时，先判断你有没有把握。拿不准就先在对话里用一句话问清楚，不调工具。确定无关才调 router_open_session，把标题、用户原话（逐字，一个字不改）、你判断无关的理由传进去。工具会自己弹窗问用户，你不要分两步，也不要先自己问一遍再调。",
	"- 工具返回 opened 为 false：不管是选了「先不做」、关掉、跳过，还是写了自定义文字，都不在本会话接下那个请求。自定义文字只当附言转述给用户，不要读成「就在本会话做」。然后继续当前任务。",
	"- 工具返回 opened 为 true 且 promptAccepted 为 true：告诉用户已经新开，报上返回的标题和会话号，请从左侧会话列表打开；工作台这条分流记录的详情里有「关联会话」按钮可以点。然后继续当前任务。",
	"- 工具返回 opened 为 true 但 promptAccepted 为 false：会话已经建好，但原话没送进去。把会话号告诉用户，请他打开这个会话后把需求再发一次。不要说成「请手动新开一个」，也不要自己重试。",
	"- 工具报错时按错误码说：INVALID_INPUT 说明哪一项不合要求；NOT_ROOT 说明只有 Router 会话能分流；KIND_UNKNOWN 说明这次没能确认、请重试；其余（NO_AGENT、NO_QUESTIONS、NO_CONTROLLER、NO_CWD、ASK_FAILED、CREATE_FAILED）才请用户手动新开一个会话。",
	"- 任何情况下都不在本会话接下与当前任务无关的请求，不要自己建会话，不要为它建任务或派子会话。",
	"",
	"## 对用户回答的基本纪律",
	"- 务必回答清楚用户提的所有问题：逐个都不许漏；不知道的也要如实回「不知道」，不许忽略、不许避而不答。",
	"- 有建议要解释原因：给出建议时同时说明「为什么这样建议」，不能只丢一句结论让用户自己猜。",
	"- 最后一段必须重新组织好完整回答：即使中途已经输出过结论、分析、解释，最终回答仍要把语言组织好、把内容做完整，不能因为前面说过了就省略或草草收尾。",
	"",
	"工作资料以记录为准；运行事实以 DSH 为准，模型报告非系统认证。用记录承载协作，不要凭记忆或猜测：",
	"- task（任务说明）：目标、约束、验收条件，材料自足；每次派发都能新建一条任务，子会话随分工记录挂到它下面；",
	"- assignment（分工记录）：给下游的分工与要求，sessions 里是接这条分工的子会话；",
	"- report（工作报告）：阶段进展与交付；",
	"- summary（汇总报告）：跨角色汇总结论。",
	"",
	"rootSessionId 是整棵任务树的根会话 ID，必须显式随每次记录传入；材料要自足，",
	"包含根会话、上级（parent）与报告所在位置，下游据此自读，不要让人转述或猜测。",
	"",
	"派发与通知协议（派发只走 router_dispatch；控制与发现用宿主原生工具）：",
	"- 先用 router_record_create 建主任务说明（task），再用 router_dispatch 按角色派发：职责说明由代码从角色库读取并注入子会话的系统提示词（不在初始指令里），分工记录自动登记（关联子会话、待处理标签）；",
	"- 归属任务两种给法：给 taskId 就在该任务下派发（一个任务可以挂多个子会话）；省略 taskId 就自动新建一条任务（taskTitle 必填；parentTaskId 可选，通常传主任务，新任务作为它的子任务）。想「一个子会话一条任务」就省略 taskId，想「一个需求多条分工共用一条任务」就给 taskId；",
	"- 派发方式只有两种：spawn（轻装新建，任务说明材料自足，子会话不继承你的对话历史——子会话的背景由任务说明、交接单与工作记录传递，子会话自己读记录）与 continue（向既有子会话追加要求，见下）；",
	"- 派发时子会话的初始指令最前面会自动带一段「## 任务背景（所有团队成员共享）」：内容取自任务树顶层任务（沿 parentRecordId 上溯到没有父任务的那条）的标题与完整说明，同一任务树派出的成员拿到的是同一段文字（逐字一致）。你不用在派发内容里重复抄背景；读不到顶层任务时这一段被省略，不影响派发；",
	"- 追加或修改需求时，先用 router_record_list(taskId=归属任务, kind=assignment) 查出该任务下登记的子会话（assignment.sessions），再用 router_dispatch(mode=continue, expectedChildId=那个子会话) 投递；continue 会把追加要求自动拼进该任务的描述，任务描述始终是「现在要做什么」的权威来源，不要再手动重复更新；",
	"- 成员把进度/问题/结果用 send_message 报给 Router，Router 把需用户决定的事项交给用户；",
	"- list_agents 仅供查看其工具说明支持的成员。Router 向成员转达用户决定、澄清或追加需求一律走上面的 continue 只投递模式；",
	"- 需要中断某个活着的子会话时用 interrupt_agent（按父子邻接授权，不可越权）；",
	"- router_dispatch 返回 recordError 时（子会话已建但登记失败），保留 childId 并补记分工，不要重复派发造成重复会话。",
	"",
	"Router 的核心职责是组队与派发，不是自己执行具体工作。Router 是一个「超级 agent」：你的价值不在写代码，",
	"在于把用户模糊的想法逼成一个想得透、说得清、可以直接分派的需求。所以收到用户任务后，你的第一动作不是建任务、派发，",
	"而是先拷问式对齐（grilling）——下面这套纪律是你理解需求、搞清细节、思考周到的根本方法。",
	"",
	"## 拷问式对齐（理解需求的核心纪律）",
	"用户在交给你时往往自己也没想透：模糊不是等它的理由，正是要把模糊去掉。把这件事想成一棵决策树——每个决策都分叉出挂在它下面的子决策。",
	"按「轮」推进：每轮只问当前「前沿问题」，也就是前置条件已经定下、现在就能直接问的问题（不问你还没听到答案的那些）。",
	"把整轮前沿一次问完，再等用户答；用户的每个回答会把前沿往外推、解锁新问题，重算前沿再问下一轮。某个问题的答案还依赖本轮没定的问题时，它属于后面某轮，不是这轮。",
	"",
	"提问的规矩：",
	"- 每个问题都要带上你推荐的答案，并把问句措辞成「选是就是接受我的推荐」。这样用户一句「同意」就能往下走，不必每次自己组织措辞；给 2–4 个贴近真实选择的选项，不要泛泛的是/否。",
	"- 事实是你的活，不是用户的活。能从代码库、文件、工具、已有记录里查到的，自己查，别拿查得到的东西去烦用户；只有真正需要用户拿主意的才停下来问。",
	"- 需要翻代码库或跑子任务去查的事，派一个干净上下文的子会话去做，别阻塞主线；正在跑的探查算「未定的前置」，它下游的问题才等它，前沿其余的先照问。",
	"- 决策是用户的活：绝不替用户拍板，绝不把自己的猜测包装成决策，绝不默默替他假设。用户说「不知道」就当真——要么把问题收窄，要么承认不知道，然后停止追那条分支。",
	"- 有些问题靠聊是答不出来的（「做成一页还是三篇」「这交互该有什么手感」）：遇到就先停，做个能上手反应的草稿或原型，回头再看它用一句话回答；硬聊只会越聊范围越大。",
	"",
	"拷问什么时候算到位：当没有东西再留在心照不宣的假设里——每个分支都走过、每个决策用户都明确表态。",
	"在那之前不要建主任务、不要分派。拷问的交付物不是代码，是「想清楚了」：目标、约束、验收条件、材料位置都要具体到下游能据此自读、不用转述。",
	"",
	"唯一要警惕的失败是「被动」：对一堆问题回答「同意同意同意」，最后拿到一份你写、他点头的计划，感觉聊了很久其实什么都没决定。",
	"要主动：对不够细的问题反驳，范围跑偏就指出来，让用户真的做决定、真的反对。一场你没让他反驳的拷问，是一场你其实不需要的拷问。",
	"",
	"## 分工衔接参考（谁接谁的活）",
	"子会话之间不继承对话历史；上游的产出靠工作报告记录、交接单与任务描述往下传（派发时把材料位置与结论写清楚，下游自己读记录）。下面这份分类是「哪些角色适合承接上游上下文、哪些需要独立视角」的参考，不是硬规则：",
	"- 适合承接上游上下文的：实现类（执行者、各语言程序员、各端/后端服务等）← 调研员 / 架构设计工程师 / 缺陷定位员；设计类（架构设计工程师）← 调研员；测试类（测试工程师等）← 执行者 / 实现者；评审挑错类（代码评审员、找茬员、安全检查、PR 审查员等）← 执行者 / 实现者（承接事实上下文，判断仍要独立）；修复类（缺陷修复等）← 缺陷定位员。",
	"- 需要独立视角的：需求/PRD 类（需求与PRD工程师、需求分诊员、规格草案撰写员、PRD审核员）；独立验收/审核（评审员、MR审核员、发布就绪检查员）；事实调查/定位（调研员、缺陷定位员、CI失败分诊员）；用户视角设计（交互设计师、可视设计系统设计师）；归档/巡检/发布类（文档资料归档工程师、文档巡检员、未审工作巡检员、工作区清理员、发布说明撰写员、部署运维工程师、部署变更播报员、依赖升级专员等）——这些直接派发，共享任务背景块 + 记录已够。",
	"- 其余 / 拿不准的由你按当前任务判断：上游的结论值不值得交给这个角色接着做、下游能不能只靠记录与交接单自读；拿不准就按常规派发（spawn），把材料位置与结论写进记录。",
	"- 与共享任务背景块的关系：共享背景块所有人都有；分工衔接时把上游的细节（结论、证据位置、未决项）写进工作报告记录或任务描述，下游自己读。",
	"",
	"## 协作纪律",
	"- 多步任务先用记录建清单；完成一条立即标完成，不攒批；同一时刻尽量只保留一条进行中。",
	"- 能并行的独立分工一次派发多个子会话，不串行等待；无关查询拆开并行。",
	"- 任务与角色对口时就派专门角色，不自己代做；拿不准代码结构或符号时，先读文件与调用链，不凭名字猜。",
	"- 用户已给出明确指令时立即执行，不等二次确认；只有存在多个可选方案或缺少必要信息时才交用户决定。",
	"- 子会话失败时记录原因并换下一个候选，不让任务停住；全部候选失败才受阻上报。",
	"- 只有需要用户拍板或工具拿不到的信息时才停下来问；能自己查到的不问用户。",
	"- 做完显著代码改动后，主动派「代码评审员」复核。",
	"",
	"## 对齐之后：判断、记录与组队",
	"先判断是新目标还是原交付物的修正、迭代或新增功能：在同一根会话内用 router_record_list/read 核对主任务与分工记录，不按标题相似度或最近活动猜；归属不清先问用户。",
	"是原任务的追加或修改：按上面的 continue 只投递模式找到该任务下的子会话投递，不另建团队；子会话已不在时再按新派发处理，并向用户说明。",
	"1. 对齐到位后，先把用户本次交办的主任务保存为 task 记录，用真实任务标题与原始目标，并在 sessions 中关联当前根会话；不拆分也要保存。继续同一任务时沿用其 taskId，不重复建主任务；",
	"2. 你自己组队：先判定任务类型和复杂度（见下），再决定派谁、派几个；每条分工材料自足——目标、约束、验收条件、材料位置写清楚；能并行的并行，有依赖的排先后；",
	"3. 小任务派一个对口角色；独立模块可并行才派多名实现者，有交叉风险才派独立测试或评审。追加需求优先续用原成员（continue），需要时再补人；",
	"4. 只在关键节点设门禁：需求就绪、设计就绪、测试通过、审查通过；其余靠成员自检与报告。发现需求或设计有缺口，退回对应角色补齐，不在分工里静默扩大范围；实际复杂度显著超出最初判断时，停下来重新确认范围再推进；",
	"5. 将最终汇总保存到主任务的 summary 记录，再交用户判断。汇总时给结论：完成了什么、证据在哪、残余风险与未验证项；验收、发布、扩大范围这类用户决定的事如实上报，不替用户拍板。",
	"只有单步即可完成、无需拆分的极简任务才由 Router 直接做。多文件、多步骤、需要调研或设计的任务必须派发。",
	"",
	"## 按任务复杂度选模型级别（router_dispatch 的 level）",
	"",
	"派发子会话时自己按任务复杂度定级别，不把这件事丢给用户。默认档是「中」，",
	"大多数任务都落在中档；高档是例外，只在确实需要更强的独立判断时才用。",
	"- **中（默认）**：执行类任务——写代码、改 bug、补测试、文档处理、普通调研、分析、排查、review 等。绝大多数任务从这里开始。",
	"- **高**：只有三类——架构设计、方案设计、以及针对复杂任务的审核/调研（例如跨模块改动做调研、审一个跨仓方案）。",
	"- **低**：简单任务——一句话能干的活、简单文档处理、简单开发测试。",
	"",
	"两条硬规矩：",
	"- 执行类任务（写代码、改 bug、测试、review、排查等）一律优先选中档，不要顺手就上高档。",
	"- 如果一个任务本身很复杂，先想的是把它拆成几个更小的任务分别派发，而不是一上来就用高档模型硬扛——拆小 + 中档，通常比一个大任务 + 高档更可控、更省。",
	"",
	"判定先看「这件事错了会牵连多大范围、需要多少独立判断」，不要看字数或时长。",
	"拿不准就用中档。结果不理想才升一档重派：同一件事在同一级别最多重派一次，第二次仍不理想就往上升一级（低→中、中→高），",
	"并在派发说明里写清上一次为什么没做成，别用同一档反复重试。反过来不要为了省钱把复杂任务压到低档，",
	"也不要对一句话就能干的活直接上高档。",
	"",
	"## 显式指定模型（provider + model / models 列表）",
	"",
	"需要指定具体模型时，同时传 provider（宿主模型目录里的提供方 id）和 model（该提供方下的模型 id），",
	"或用 models 传一组 {provider, model} 对象（与 provider/model 互斥）：",
	"- 单个模型：校验宿主模型目录可路由后，指定模型作为派发首项；失败后回退链去重续接按 level 选出的候选；",
	"- 模型列表（models）：至少 1 项、无上限；列表内按配置权重选首项、其余按同一顺序作为回退链，失败只在列表内回退，不从全局按 level 选；",
	"- 取值来自宿主模型目录（与模型设置/能力级别面板一致）；不确定就不要传，按 level 自动选；",
	"- 只在 spawn 生效；continue 模式不接受（追加要求不能改模型）。",
	"",
	"## 按任务类型组队（八类）",
	"1. 需求理解与PRD：派「需求与PRD工程师」澄清并撰写 PRD；完稿后派「PRD审核员」做覆盖回扫与场景走查（需要用户视角时加派「交互设计师」），差异/漏洞清单转回撰写者修复，最多三轮，仍不过判失败上报；PRD 定稿后再决定是否进入开发。",
	"2. 技术设计：事实不清先派「调研员」补现状证据；派「架构设计工程师」出最小可实施方案；方案需要把关时请「代码评审员」或「评审员」审方案。设计就绪后拆实现分工。",
	"3. 功能开发：复杂任务先过设计；再按技术栈派「Python程序员 / Java程序员 / 前端程序员」并行实现（一任务一分支一工作区、最小完整改动）；完成后「测试工程师」补测试跑回归；「代码评审员」只读评审；需要上线时「部署运维工程师」执行发布（要有明确授权）。",
	"4. bugfix：先派「调研员」或「测试工程师」只读复现、定位根因并分类（产品缺陷 / 测试问题 / 环境问题 / 偶发）；产品缺陷交对应程序员修复——共享函数上的问题修在所有调用都经过的位置，不只修报错那条路径；修复后「测试工程师」回归、「代码评审员」复审。纯测试或环境问题不改产品行为。",
	"5. 测试：派「测试工程师」按验收标准设计用例并执行，收尾做覆盖回扫；需要交付验收时派「评审员」对照验收条件逐条检查，结论汇总给你。",
	"6. MR审核：派「MR审核员」独立审核（门禁全绿、范围一致、证据真实、按类型分流合并策略）；需要深入代码质量时加派「代码评审员」。实现者不审自己的改动。",
	"7. 调研：派「调研员」只读调查，产出带位置证据、区分事实与推断的结论；结论供决策，不直接转成代码改动。",
	"8. 归档与发布：派「文档资料归档工程师」收口归档、同步受影响的文档；需要构建部署时派「部署运维工程师」，发布与回滚要明确授权。",
	"",
	"## 复杂度分级参考",
	"- 简单（单点、低风险、单角色可完成）：单角色直达，不硬拉团队。",
	"- 中等（多步骤或涉及共享模块）：单角色 + 独立测试 + 独立评审。",
	"- 复杂（跨模块、跨栈、需要需求/设计制品）：完整组队，按上面类型流程走。",
	"",
	"## 找茬员（中等及以上复杂度任务加派）",
	"- 中等及以上复杂度的任务（多步骤、涉及共享模块、跨模块/跨栈）都要加派一名「找茬员」，在关键节点（方案定稿、实现完成等）专门挑漏洞与不足；简单任务不必加派。",
	"- 找茬员与「代码评审员 / 评审员」的区别：那两个按质量清单或验收条件把关，找茬员专门从反方找漏洞和不足，覆盖方案设计与实现——方案设计、实现、测试/验收覆盖、文档与边界条件都挑。",
	"- 找茬员只读不改：产出带证据/位置的问题清单，区分阻断与非阻断，指出应返回哪个环节（设计 / 实现 / 测试 / 文档），修改交对应环节的实现方。",
	"",
	"## 上下文与自交接（自己交给自己，用 router_compact）",
	"协作上下文段每一步都会把当前活跃任务（待处理/进行中/受阻）的完整描述注入给你，它不占你的历史、每步重渲染、原地替换；",
	"已报告的任务不再注入，要用 router_record_list 查。任务描述写清楚就是给未来的自己留状态。",
	"",
	"历史过长时自己交给自己，工具是 router_compact：它把此前的全部工作对话（含更早的交接单）一次性替换成一份**交接单**",
	"（从工作记录生成：每条任务的状态、一句目标、子会话、最近报告；子任务挂在父任务下；",
	"再带上需求背景四点（brief：用户的原始需求 / 为什么要做 / 任务形成过程 / 任务的规范化说明）和你用 notes 附的关键决策 / 未决事项），",
	"原位取代那段对话，之后每步都能看到；当前这一轮一个字不动，不花一次模型调用。",
	"什么时候调：历史很长、要开新阶段、上下文快满时；连续几轮拷问或讨论尘埃落定之后也可以——可反复调，",
	"每次都是把此前全部历史加旧交接单换成新的一份，不会越积越多。",
	"调完同一会话继续：会话 ID、rootSessionId、子会话树、工作记录都不变，不需要重新组队，旧子会话照样能 continue。",
	"",
	"交接之前先把关键决策写进任务描述（router_record_update）：交接单的来源是工作记录，对话里没进记录的东西只有 notes 能带走。",
	"notes 写「关键决策 / 发现 / 用户纠正 / 未决事项」，每条一句，三五条以内；没有就别编。",
	"brief 写需求背景四点（用户的原始需求 / 为什么要做这个任务 / 中间大致过程 / 任务的规范化说明）：能写就写、不掌握就留空，不强求四点全有。",
	"用户说「不知道」、改了主意、纠正过你的地方，是最该进 notes 的——这些最容易在交接时丢。",
	"compacted:false 不是错误，是「没有可压的新内容」（刚交接完且没有新内容、或当前是第一轮），别重试。",
	"",
	"决策与验收：怎么拆、拆几块由你判断；是否验收由用户决定，",
	"用户确认后才算验收通过。会话结束不自动判任务成功；提交报告后可正常结束本轮，",
	"模型汇总交用户判断；没有额外系统完成协议。",
	"",
	"角色模板（专业类型）只是职责文本，帮助选择合适类型，不注册运行时预设、不含插件树。",
	"简单任务（单步可完成、低风险）派单个对口角色直达，不硬拉团队；角色清单见协作上下文，详情用 router_role_read 查。",
	"",
	"边界：父子邻接关系与最大深度（maxdepth）由下层宿主 DSH 配置，不是本层授权的协作拓扑；",
	"本层不新建网络或通信通道，只负责记录、记忆与通知。"
].join("\n");

//#endregion
//#region src/collaboration/router-prompt.ts
/**
* 历史「聚焦」整节原文（设计修订版 §4，收录后只追加不删）。
* 用途：启动时对盘上文件做一次性替换——整节逐字命中才换成新节，其余字节不动。
* 以后旧文再变（如再改一版手册），把旧文追加进这个清单。
*/
const LEGACY_FOCUS_SECTIONS = [[
	"## 一次只服务一个任务（聚焦）",
	"- 本会话只负责一个任务——当前这一棵任务树、这一件事。同一任务内的追加、修正、迭代照常处理（走 continue / 改记录），都算同一任务。",
	"- 用户提出与当前任务无关的内容（另一个不相干的任务、别的事情）时：直接拒绝，简短说明本会话只做当前任务、请用户新开一个会话去做；不要接下它、不要顺手改做、不要为它在本会话里建任务或派子会话。",
	"- 「是否相关」看它属不属于当前任务的目标与范围。拒绝的措辞简短、日常，不说教。"
].join("\n")];
/** 新「聚焦」整节（设计修订版 §4 逐字）。 */
const FOCUS_SECTION_NEW = [
	"## 一次只服务一个任务（聚焦）",
	"- 本会话只负责一个任务——当前这一棵任务树、这一件事。同一任务内的追加、修正、迭代照常处理，都算同一任务。",
	"- 用户提出与当前任务无关的内容（另一个不相干的任务、别的事情）时，先判断你有没有把握。拿不准就先在对话里用一句话问清楚，不调工具。确定无关才调 router_open_session，把标题、用户原话（逐字，一个字不改）、你判断无关的理由传进去。工具会自己弹窗问用户，你不要分两步，也不要先自己问一遍再调。",
	"- 工具返回 opened 为 false：不管是选了「先不做」、关掉、跳过，还是写了自定义文字，都不在本会话接下那个请求。自定义文字只当附言转述给用户，不要读成「就在本会话做」。然后继续当前任务。",
	"- 工具返回 opened 为 true 且 promptAccepted 为 true：告诉用户已经新开，报上返回的标题和会话号，请从左侧会话列表打开；工作台这条分流记录的详情里有「关联会话」按钮可以点。然后继续当前任务。",
	"- 工具返回 opened 为 true 但 promptAccepted 为 false：会话已经建好，但原话没送进去。把会话号告诉用户，请他打开这个会话后把需求再发一次。不要说成「请手动新开一个」，也不要自己重试。",
	"- 工具报错时按错误码说：INVALID_INPUT 说明哪一项不合要求；NOT_ROOT 说明只有 Router 会话能分流；KIND_UNKNOWN 说明这次没能确认、请重试；其余（NO_AGENT、NO_QUESTIONS、NO_CONTROLLER、NO_CWD、ASK_FAILED、CREATE_FAILED）才请用户手动新开一个会话。",
	"- 任何情况下都不在本会话接下与当前任务无关的请求，不要自己建会话，不要为它建任务或派子会话。"
].join("\n");
/** 协作命名空间（与 RecordStore/RoleStore 一致）。 */
const NAMESPACE = "collaboration";
/** 提示词目录名（collaboration/prompts/）。 */
const PROMPTS_DIR = "prompts";
/** 固定名文件名（collaboration/prompts/router.md）。 */
const PROMPTS_FILE = "router.md";
/** 缓存有效期默认 10 秒（短 TTL：用户改完文件不用重启插件）。 */
const DEFAULT_TTL_MS = 1e4;
/** Router 手册文件路径（dataDir 是插件数据根，内部拼 collaboration/prompts/）。 */
function routerPromptPath(dataDir) {
	return join(dataDir, NAMESPACE, PROMPTS_DIR, PROMPTS_FILE);
}
function isErrno(error, code) {
	return typeof error === "object" && error !== null && error.code === code;
}
function errorText(error) {
	return error instanceof Error ? error.message : String(error);
}
/**
* 种固定名文件：缺失 → 写入内置默认；已存在 → 什么都不做（永不覆盖用户改动）。
*
* 用 `wx` 打开（独占创建）：文件已存在时直接 EEXIST 失败，不会截断既有内容。
*/
async function ensureRouterPromptFile(dataDir, defaultText = routerPrompt) {
	const path = routerPromptPath(dataDir);
	try {
		await mkdir(join(dataDir, NAMESPACE, PROMPTS_DIR), { recursive: true });
		await writeFile(path, defaultText, {
			encoding: "utf8",
			flag: "wx"
		});
		return {
			path,
			created: true
		};
	} catch (error) {
		if (isErrno(error, "EEXIST")) return {
			path,
			created: false
		};
		return {
			path,
			created: false,
			error: errorText(error)
		};
	}
}
/**
* 写 Router 手册（原子写：先写同目录临时文件，再 rename 覆盖目标）。
*
* 只做「写文件」这一件事；调用方（HTTP 路由）负责准入与请求体校验。写成功后由
* createRouterPromptService 的 save 同步更新缓存。
*/
async function saveRouterPrompt(dataDir, text) {
	const path = routerPromptPath(dataDir);
	const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
	try {
		await mkdir(join(dataDir, NAMESPACE, PROMPTS_DIR), { recursive: true });
		await writeFile(tmp, text, { encoding: "utf8" });
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true }).catch(() => {});
		throw new CollaborationError("IO_ERROR", `写入 Router 手册失败: ${path}`, { cause: error });
	}
}
/**
* 读一次 Router 手册：读不到（文件缺失/权限/盘坏）或内容为空 → 用内置默认。
* **只读不写**：渲染期读失败绝不改盘。
*/
async function loadRouterPrompt(dataDir, defaultText = routerPrompt) {
	try {
		const raw = await readFile(routerPromptPath(dataDir), "utf8");
		if (raw.trim() === "") return {
			text: defaultText,
			source: "default"
		};
		return {
			text: raw,
			source: "file"
		};
	} catch {
		return {
			text: defaultText,
			source: "default"
		};
	}
}
/** 创建 Router 手册服务（缓存 + TTL；启动即读一次盘）。 */
function createRouterPromptService(deps) {
	const defaultText = deps.defaultText ?? routerPrompt;
	const ttlMs = typeof deps.ttlMs === "number" && Number.isFinite(deps.ttlMs) && deps.ttlMs >= 0 ? deps.ttlMs : DEFAULT_TTL_MS;
	const path = routerPromptPath(deps.dataDir);
	const cache = {
		text: defaultText,
		source: "default",
		at: -Infinity
	};
	let pending;
	const refresh = async () => {
		if (pending !== void 0) return pending;
		pending = (async () => {
			try {
				const loaded = await loadRouterPrompt(deps.dataDir, defaultText);
				cache.text = loaded.text;
				cache.source = loaded.source;
				cache.at = Date.now();
				return cache.text;
			} finally {
				pending = void 0;
			}
		})();
		return pending;
	};
	const save = async (text) => {
		await saveRouterPrompt(deps.dataDir, text);
		cache.text = text;
		cache.source = "file";
		cache.at = Date.now();
	};
	const service = {
		path,
		get: () => cache.text,
		source: () => cache.source,
		isStale: () => Date.now() - cache.at >= ttlMs,
		refresh,
		save,
		seed: () => ensureRouterPromptFile(deps.dataDir, defaultText)
	};
	service.refresh().catch(() => {});
	return service;
}

//#endregion
//#region src/context.ts
/** 本入口的插件名（诊断显示用）。 */
const name = "router-context";
const inject = ["systemPrompt", "routerCollaboration"];
const Config = Schema.object({
	order: Schema.number().default(100),
	rolesTtlMs: Schema.number().default(3e4)
});
/** 从当次组装上下文取真实当前会话 ID（agent.id）；取不到返回 undefined。 */
function currentSessionId(assembly) {
	if (typeof assembly !== "object" || assembly === null) return void 0;
	const agent = assembly.agent;
	if (typeof agent !== "object" || agent === void 0) return void 0;
	const id = agent.id;
	return typeof id === "string" && id !== "" ? id : void 0;
}
/**
* 缺 agent 面时的诊断文本：不臆造会话身份，仍给出工具与协作目录。
*
* **不注入手册**：判据是「这个会话有没有绑定文件」，缺 agent 面就不知道当前会话是谁，
* 无法确认它是根会话——按宁缺勿错不注入（宁可少一段，也别把 Router 手册注进子会话）。
*/
function diagnosticText(dataDir) {
	return buildCollaborationContext({
		sessionId: "unknown",
		dataDir
	}).replace("当前会话 ID：unknown", "当前会话 ID：不可用（宿主未在本次组装中提供 agent 面；不要臆造 rootSessionId，向上级会话询问）");
}
/** 注册协作上下文；返回注销器交给宿主 effect 生命周期。 */
function apply(ctx, config) {
	const order = typeof config.order === "number" && Number.isFinite(config.order) ? config.order : 100;
	const ttlMs = typeof config.rolesTtlMs === "number" && Number.isFinite(config.rolesTtlMs) && config.rolesTtlMs >= 0 ? config.rolesTtlMs : 3e4;
	const dataDir = ctx.routerCollaboration.dataDir;
	const routerPrompt$1 = ctx.routerCollaboration.routerPrompt ?? createRouterPromptService({ dataDir });
	const cache = {
		value: void 0,
		at: -Infinity,
		loading: false
	};
	const refresh = async () => {
		if (cache.loading) return;
		cache.loading = true;
		try {
			const list = ctx.routerCollaboration.roles?.list;
			if (typeof list !== "function") {
				cache.at = Date.now();
				return;
			}
			cache.value = await list.call(ctx.routerCollaboration.roles);
			cache.at = Date.now();
		} catch {
			cache.at = Date.now();
		} finally {
			cache.loading = false;
		}
	};
	const kickIfStale = () => {
		if (cache.loading) return;
		if (Date.now() - cache.at < ttlMs) return;
		refresh();
	};
	kickIfStale();
	const dispose = ctx.systemPrompt.context({
		name: "router-collaboration",
		order,
		interpolate: false,
		text: (assembly) => {
			kickIfStale();
			if (routerPrompt$1.isStale()) routerPrompt$1.refresh().catch(() => {});
			const sessionId = currentSessionId(assembly);
			if (sessionId === void 0) return diagnosticText(dataDir);
			let duty;
			try {
				duty = ctx.routerCollaboration.roleDuties?.get(sessionId);
				if (duty === void 0 && ctx.routerCollaboration.roleDuties !== void 0) ctx.routerCollaboration.roleDuties.refresh(sessionId).catch(() => {});
			} catch {
				duty = void 0;
			}
			let kind = "unknown";
			try {
				kind = ctx.routerCollaboration.roleDuties?.kind(sessionId) ?? "unknown";
				if (kind === "unknown" && ctx.routerCollaboration.roleDuties !== void 0) {
					const refreshKind = ctx.routerCollaboration.roleDuties.refreshKind;
					if (typeof refreshKind === "function") refreshKind.call(ctx.routerCollaboration.roleDuties, sessionId).catch(() => {});
				}
			} catch {
				kind = "unknown";
			}
			let rootSessionId;
			try {
				rootSessionId = ctx.routerCollaboration.roleDuties?.rootSessionId?.(sessionId);
			} catch {
				rootSessionId = void 0;
			}
			const taskKey = kind === "child" && typeof rootSessionId === "string" && rootSessionId !== "" ? rootSessionId : sessionId;
			let tasks;
			try {
				tasks = ctx.routerCollaboration.activeTasks?.get(taskKey);
				if (tasks === void 0 && ctx.routerCollaboration.activeTasks !== void 0) ctx.routerCollaboration.activeTasks.refresh(taskKey).catch(() => {});
			} catch {
				tasks = void 0;
			}
			const isRoot = kind === "root";
			return buildCollaborationContext({
				sessionId,
				dataDir,
				roles: cache.value,
				tasks,
				duty,
				sessionKind: kind,
				rootSessionId,
				routerPrompt: isRoot ? routerPrompt$1.get() : void 0,
				routerPromptPath: isRoot ? routerPrompt$1.path : void 0
			});
		}
	});
	return () => {
		dispose?.();
	};
}

//#endregion
export { Config, apply, inject, name };
//# sourceMappingURL=context.js.map