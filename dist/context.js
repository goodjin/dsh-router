import Schema from "@deepseek-ai/schemastery";
import { join } from "node:path";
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
/** 固定八个工具名（注册与上下文共用的基准顺序）。 */
const COLLABORATION_TOOL_NAMES = [
	"router_dispatch",
	"router_record_create",
	"router_record_read",
	"router_record_list",
	"router_record_update",
	"router_role_list",
	"router_role_read",
	"router_role_save",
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
*/
function buildCollaborationContext(input) {
	if (typeof input !== "object" || input === null || Array.isArray(input)) throw new CollaborationError("INVALID_INPUT", "input 必须是对象");
	const sessionId = requireNonEmptyString(input.sessionId, "sessionId");
	const collaborationDir = join(requireNonEmptyString(input.dataDir, "dataDir"), COLLABORATION_DIR);
	const toolList = COLLABORATION_TOOL_NAMES.join(", ");
	return [
		"当前会话 ID：" + sessionId,
		"注意：这是当前会话的 ID，不是根会话（root）ID，不要把它当作 rootSessionId 使用。",
		"",
		"协作记录目录：" + collaborationDir,
		"所有工作记录与角色模板都存在该目录下的 JSON 文件里，文件是唯一事实源。",
		"",
		"根会话（rootSessionId）必须由父级会话随每次操作显式传入；",
		"如果你拿不到 rootSessionId，请向上级会话询问，不要自行推断或猜测。",
		"",
		...renderDuty(input.duty),
		"可用的协作工具（共 " + String(COLLABORATION_TOOL_NAMES.length) + " 个）：" + toolList,
		"记录种类：task（任务说明）、assignment（分工记录）、report（工作报告）、summary（汇总报告）。",
		"",
		...renderTasks(input.tasks),
		...renderRoles(input.roles)
	].join("\n");
}
/**
* 角色职责段：被派发的子会话才有的「你的角色与职责」。职责由角色模板设定，在系统提示词
* 里注入——初始指令里不再重复角色名与职责正文。非派发会话（根会话等）没有这一段。
*/
function renderDuty(duty) {
	if (duty === void 0) return [];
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
/** 缺 agent 面时的诊断文本：不臆造会话身份，仍给出工具与协作目录。 */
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
			const sessionId = currentSessionId(assembly);
			if (sessionId === void 0) return diagnosticText(dataDir);
			let tasks;
			try {
				tasks = ctx.routerCollaboration.activeTasks?.get(sessionId);
				if (tasks === void 0 && ctx.routerCollaboration.activeTasks !== void 0) ctx.routerCollaboration.activeTasks.refresh(sessionId).catch(() => {});
			} catch {
				tasks = void 0;
			}
			let duty;
			try {
				duty = ctx.routerCollaboration.roleDuties?.get(sessionId);
				if (duty === void 0 && ctx.routerCollaboration.roleDuties !== void 0) ctx.routerCollaboration.roleDuties.refresh(sessionId).catch(() => {});
			} catch {
				duty = void 0;
			}
			return buildCollaborationContext({
				sessionId,
				dataDir,
				roles: cache.value,
				tasks,
				duty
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