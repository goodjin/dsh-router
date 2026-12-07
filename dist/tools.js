import Schema from "@deepseek-ai/schemastery";
import { randomUUID } from "node:crypto";
import { CompactionId, toolPairingBalancedBefore } from "@deepseek-ai/dsh-compaction";
import { compactCheckpointSource, isCompactCheckpointSource } from "@deepseek-ai/dsh-compaction/checkpoint";
import { createUserMessage } from "@deepseek-ai/dsh-llm";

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
//#region src/collaboration/reasoning-effort.ts
/** 派发/回退想要的那一档强度（用户口径：中等）。只有候选支持它时才真的传。 */
const CHILD_REASONING_EFFORT = "medium";
/** 查目录的超时（毫秒）：目录是辅助信息，不值得为它拖住派发。 */
const LOOKUP_TIMEOUT_MS = 2e3;
/**
* 查一次确切路由元数据，带超时。超时/失败都算「读不到」（不抛给调用方）。
* 竞速用的 promise 一律不 reject（错误先被吃掉再判），避免留下没人接的 rejection。
*/
async function lookupModelInfo(llm, provider, model, signal) {
	const settled = llm.resolveModelInfo(provider, model, signal).then((value) => ({
		ok: true,
		value
	}), (error) => ({
		ok: false,
		error
	}));
	let timer;
	const expired = new Promise((resolve) => {
		timer = setTimeout(() => resolve({
			ok: false,
			error: /* @__PURE__ */ new Error("model catalog lookup timed out")
		}), LOOKUP_TIMEOUT_MS);
		if (typeof timer.unref === "function") timer.unref();
	});
	try {
		const result = await Promise.race([settled, expired]);
		if (result.ok) return result.value;
		throw result.error;
	} finally {
		if (timer !== void 0) clearTimeout(timer);
	}
}
/**
* 判定某个候选是否支持某一档推理强度。
*
* - `supported`：确切路由元数据里列出了这一档 id → 可以传。
* - `unsupported`：元数据读到了、但没有这一档 → 不能传（传了会被宿主拒绝）。
* - `unknown`：目录缺失/读不到/超时 → 判不了 → 按不支持处理（不传）。
*/
async function resolveEffortSupport(llm, provider, model, effort, signal) {
	if (llm === void 0 || typeof llm.resolveModelInfo !== "function") return "unknown";
	let info;
	try {
		info = await lookupModelInfo(llm, provider, model, signal);
	} catch {
		return "unknown";
	}
	if (typeof info !== "object" || info === null) return "unknown";
	const reasoning = info.reasoning;
	if (typeof reasoning !== "object" || reasoning === null) return "unknown";
	const efforts = reasoning.efforts;
	if (!Array.isArray(efforts)) return "unknown";
	const ids = efforts.map((entry) => typeof entry === "object" && entry !== null ? entry.id : void 0).filter((id) => typeof id === "string");
	if (ids.length === 0) return "unsupported";
	return ids.includes(effort) ? "supported" : "unsupported";
}
/**
* 派发/回退要用的强度选项：支持 → `'medium'`；不支持或判不了 → `undefined`
* （调用方据此**不出现** `reasoningEffort` 键，按该模型/通道自己的默认走）。
*/
async function childReasoningEffortOption(llm, candidate, signal) {
	return await resolveEffortSupport(llm, candidate.provider, candidate.model, CHILD_REASONING_EFFORT, signal) === "supported" ? CHILD_REASONING_EFFORT : void 0;
}

//#endregion
//#region src/collaboration/model-catalog.ts
/** provider 是否在目录名单里（判定的第一步；带缓存的取数方也用它决定要不要继续查该 provider 的清单）。 */
function providerListed(providers, provider) {
	return providers !== void 0 && providers.some((item) => item?.id === provider);
}
/**
* 判定核心（唯一口径）：拿**预取到的** providers / models 判 present / missing / unreadable。
* modelListed 取完数据走它；dispatch.ts 的 filterByCatalog 带缓存逐候选调它——两处共用同一份
* 判定，不各写一份。undefined = 那份数据没取到（抛错 / 非数组 / 挂起超时）→ 判不了 → unreadable。
*/
function judgeListed(providers, models, provider, model) {
	if (!providerListed(providers, provider)) return "unreadable";
	if (models === void 0) return "unreadable";
	return models.some((item) => item?.id === model) ? "present" : "missing";
}

//#endregion
//#region src/collaboration/model-tiers.ts
/** 重模型族表：族名 → 该族的模型 id（大小写不敏感精确匹配，不做前缀/包含匹配）。 */
const HEAVY_MODEL_FAMILIES = {
	"glm-5.3": ["glm-5.3", "GLM-5.3"],
	"glm-5.4": ["glm-5.4"],
	"astra-6": ["gpt-6-astra"],
	"minimax-4": ["minimax-m4", "MiniMax-M4"],
	"kimi-3.1-pro": ["kimi-k3.1-pro"],
	"grok-4.7": ["grok-4.7"]
};
/**
* 行内别名 → 族（qoder 系上游定义；2026-12-07 对照 ~/.dsh/qodercn daily-catalog 核对）。
* 显式排除项（同前缀但不是重模型）不在表内，见 NON_HEAVY_EXCLUSIONS。
*/
const HEAVY_ALIASES = {
	gmodel: "glm-5.3",
	gmodel_latest: "glm-5.4",
	kmodel_latest: "kimi-3.1-pro",
	mmodel_latest: "minimax-4"
};
/**
* 同前缀但**不是**重模型的 id，必须显式排除，免得被误认成重候选：
* mmodel = MiniMax-M3.1-Flash、qmodel_latest = Qwen4-Max、jmodel = Step-5、
* gfmodel = GLM-5.3-Flash、kmodel = Kimi-K2.8-preview（全部轻档）。
*/
const NON_HEAVY_EXCLUSIONS = new Set([
	"mmodel",
	"qmodel_latest",
	"jmodel",
	"gfmodel",
	"kmodel"
]);
/**
* 已知轻模型 id（用于区分「混配告警」与「全未知告警」）：内置降级池 + 设计里四个
* 轻档组的候选 id，外加 workbuddy 的 hy4free（免费档 Hy4，不在设计轻档组、但同为
* 已知轻模型，出现时不应触发「全未知」告警）。命中与否只影响要不要告警，
* 不影响档位（不进重族一律按轻处理）。
*/
const KNOWN_LIGHT_IDS = new Set([
	"step-5",
	"step-5-preview",
	"iquest-q1",
	"qwen4-max",
	"mimo-v2.6-pro",
	"hy4std",
	"hy4free",
	"hy4",
	"gemini-4-argon",
	...NON_HEAVY_EXCLUSIONS
]);
/** 模型 id 是否属于重模型池（别名优先 → 族表精确匹配，大小写不敏感；都不中 → 非重）。 */
function isHeavyModel(modelId) {
	const key = modelId.trim().toLowerCase();
	if (key === "") return false;
	if (NON_HEAVY_EXCLUSIONS.has(key)) return false;
	if (HEAVY_ALIASES[key] !== void 0) return true;
	return Object.values(HEAVY_MODEL_FAMILIES).some((ids) => ids.some((id) => id.toLowerCase() === key));
}
/** 已告警过的角色名（进程内记忆；同一角色只喊一次，避免每次派发刷屏）。 */
const warnedRoles = /* @__PURE__ */ new Set();
/**
* 从候选列表推导角色档位。空候选 → 轻（不告警）；全重 → 重；重轻混配 → 轻 + 告警一次；
* 全部未知 id → 轻 + 告警一次。提供方是否隐藏不参与判定。
*/
function roleTier(models, roleName) {
	const candidates = models ?? [];
	if (candidates.length === 0) return "light";
	const heavyCount = candidates.filter((c) => isHeavyModel(c.model)).length;
	if (heavyCount === candidates.length) return "heavy";
	const unknownCount = candidates.filter((c) => !isKnownModelId(c.model)).length;
	if (heavyCount > 0 || unknownCount === candidates.length) {
		if (!warnedRoles.has(roleName)) {
			warnedRoles.add(roleName);
			const mixed = candidates.filter((c) => !isHeavyModel(c.model)).map((c) => `${c.provider}/${c.model}`).join("、");
			console.warn(`[dsh-router] 角色候选档位异常（按轻档处理，派发不受影响）：角色=${roleName}` + (heavyCount > 0 ? ` 重轻混配，非重候选：${mixed}；重候选应只出现在重档角色` : ` 全部候选都不在档位表里（按轻档）：${mixed}；若确属重模型请补 model-tiers.ts 族表`));
		}
	}
	return "light";
}
/** 模型 id 是否在档位表里能认出来（重族、别名或已知轻表）。 */
function isKnownModelId(modelId) {
	const key = modelId.trim().toLowerCase();
	if (key === "") return false;
	if (KNOWN_LIGHT_IDS.has(key) || NON_HEAVY_EXCLUSIONS.has(key)) return true;
	if (HEAVY_ALIASES[key] !== void 0) return true;
	return Object.values(HEAVY_MODEL_FAMILIES).some((ids) => ids.some((id) => id.toLowerCase() === key));
}
/**
* 内置轻模型降级池（重档角色三道过滤后一个候选都不剩时的应急方案）：
* 5 项、跨 4 家，opencode-global 恰 1 个（本机无法确认它的调用密钥是否已配，只给一个名额）。
* 与角色模板候选的关系：模板候选永远优先，降级池只在全灭时启用；两者不共享列表、互不覆盖。
* 池里每一项同样要过熔断 → 目录 → 额度三道过滤（dispatch.ts 统一走）。
*/
const DEGRADE_POOL = [
	{
		provider: "acp:opencode-global",
		model: "step-5"
	},
	{
		provider: "iquest",
		model: "IQuest-Q1"
	},
	{
		provider: "acp:acp-qwen-office",
		model: "qwen4-max"
	},
	{
		provider: "acp:acp-trae-cn",
		model: "mimo-v2.6-pro"
	},
	{
		provider: "acp:acp-workbuddy",
		model: "hy4std"
	}
];

//#endregion
//#region src/collaboration/role-models.ts
/**
* 随机起点：返回 [0, length-1] 的下标。
*
* 随机源缺席用 Math.random；随机源给出坏值（NaN、Infinity、越界、抛错）时退回 0，
* 也就是「从第一个候选开始」——派发不能因为随机源坏了就不派。
*/
function pickRotationStart(length, random = Math.random) {
	if (length <= 1) return 0;
	let value;
	try {
		value = random();
	} catch {
		return 0;
	}
	if (typeof value !== "number" || !Number.isFinite(value)) return 0;
	const scaled = Math.floor(value * length);
	if (scaled < 0) return 0;
	if (scaled >= length) return length - 1;
	return scaled;
}
/**
* 一次派发的候选：角色自己的候选，按 provider+NUL+model 去重（先出现的保留），
* 再按随机起点旋转成轮转顺序（k, k+1, …, 末尾, 1, …, k-1）。
*
* 旋转后的第一项就是子会话的初始模型；失败回退沿这条序列往后走，于是
* 「到头就从头」天然成立——排在末尾的正是起点之前的那些候选。
* 候选只有一个时序列不变（没有可轮转的余地）。
*/
function resolveDispatchSequence(models, random = Math.random) {
	const deduped = [];
	const seen = /* @__PURE__ */ new Set();
	const push = (candidate) => {
		const key = `${candidate.provider}\0${candidate.model}`;
		if (seen.has(key)) return;
		seen.add(key);
		deduped.push({
			provider: candidate.provider,
			model: candidate.model
		});
	};
	if (models !== void 0) for (const candidate of models) push(candidate);
	const start = pickRotationStart(deduped.length, random);
	if (start === 0) return deduped;
	return [...deduped.slice(start), ...deduped.slice(0, start)];
}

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
/** 熔断表键：提供方 + 模型（用 \0 分隔，避免拼接歧义）。 */
function breakerKey(provider, model) {
	return `${provider}\0${model}`;
}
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
/** 这个模型此刻是否仍在熔断期（到期即自动恢复）。 */
function isTripped(table, provider, model, now = Date.now()) {
	if (table === void 0) return false;
	const state = table.get(breakerKey(provider, model));
	if (state === void 0) return false;
	return state.until > now;
}

//#endregion
//#region src/collaboration/dispatch.ts
/** 派发方式：spawn 轻装自足新建 / continue 向既有子会话追加（fork 已删除：2026-11-30）。 */
const DISPATCH_MODES = ["spawn", "continue"];
/** 宿主 dsh-subagent.startActivation 内部第一行就 spec.signal.throwIfAborted()（非可选，
*  0.2.1 与 0.2.2 皆然），缺 signal 直接 TypeError。优先用调用方 turn 的 exec.signal；
*  缺席时兜底插件级 controller（同 agent-kernel D2），保证任何宿主下都传真实 AbortSignal。 */
const dispatchLifetime = new AbortController();
/** continue 追加要求时拼进任务描述的分隔标记（便于人读、也便于测试断言）。 */
const APPEND_MARKER = "[追加要求]";
/** 降级派发写进分工记录正文的首行说明（记录是用户真正读的地方，不能只靠返回值转述）。 */
const DEGRADED_DISPATCH_MARKER = "【降级派发】重模型全部不可用，本次降级（轻模型）派发。";
/** 拼装给子会话的初始指令：任务 + 任务/根会话 + 报告链要点（纯函数）。
*
*  职责与角色名**不在这里**：职责由上下文行按会话注入子会话的系统提示词（见 role-duty.ts），
*  初始指令只说「去系统提示词里看自己的角色与职责」，不带角色名与职责正文。
*/
function composeDispatchInstruction(input) {
	return [
		"本次任务：",
		input.task,
		"",
		`本任务 taskId：${input.taskId}——你的分工记录与工作报告都挂在这个任务下。`,
		`根会话（rootSessionId）：${input.rootSessionId}——之后每次保存工作记录都必须显式带上它，不要用你自己的会话 ID 充当。`,
		"你的角色与职责在系统提示词的「你的角色与职责」段里，按它行事。",
		"工作资料用记录工具保存（task/assignment/report/summary）；进度、问题与结果按报告链报给上级（worker→Router→用户）。",
		"完成后保存报告记录（标注工作标签），并把结果与产物位置写清楚；不要等待额外系统确认。"
	].join("\n");
}
/** 构造 router_dispatch 工具定义。 */
function buildDispatchTool(deps) {
	return {
		name: "router_dispatch",
		description: "按角色派发子会话（职责由代码注入子会话的系统提示词，不在初始指令里）。传入角色名（须已存在于角色库）、任务内容与派发方式；创建成功自动登记一条分工记录（关联子会话、待处理标签）。归属任务两种给法：给 taskId → 在该任务下派发；省略 taskId → 自动新建一条任务（taskTitle 必填；parentTaskId 可选，新任务作为它的子任务，通常传主任务）。spawn=轻装新建（默认，材料自足，子会话不继承你的对话历史）；continue=向既有子会话追加要求（expectedChildId 必填，从该任务的分工记录取；追加要求会自动拼进它归属的任务描述）。子会话用哪个模型由角色自己决定：取该角色模板的候选模型（角色 md 候选围栏），随机挑一个起点排成轮转顺序（从这一位开始逐个试，到头回到开头，第一个真正跑通的就是它），没配候选则按宿主默认；熔断中的模型会被跳过（按提供方+模型逐个记，出错后一段时间内不参与轮转与回退）；全部候选都在熔断中时仍按轮转派出，不堵死任务；派发时把不在模型目录里、以及额度不足的候选自动跳过（都不作为起点、不进回退链）；读不到额度的候选照常参与，不误杀；额度不足的候选不进本次序列，quota.skipped 写明跳过了谁、为什么；轻档角色候选全部没额度时回退为不过滤、照常派（quota.allSkipped 注明）；重模型全部不可用时自动降级到内置轻模型池，并在 quota.degraded 与分工记录正文首行注明；提供方当前无可用模型（可能已被隐藏）的候选按 provider-empty 归因：角色模板里照写不动，本次派发序列中跳过，隐藏取消后自动恢复可用；派发时不能指定模型（本工具不接受 provider/model）；推理强度按候选能力给：候选支持中等强度（medium）时才带 reasoningEffort，不支持或查不到就不带这一项（按该模型/通道自己的默认），避免子会话第一轮就被强度拒绝。rootSessionId 必须显式传入。",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				rootSessionId: {
					type: "string",
					description: "根会话 ID（显式传入，不可推断）"
				},
				role: {
					type: "string",
					description: "角色名（角色库中的名称，如 执行者/调研员/评审员）"
				},
				task: {
					type: "string",
					description: "给该角色的任务内容（目标、约束、验收条件、材料位置）"
				},
				mode: {
					type: "string",
					enum: [...DISPATCH_MODES],
					description: "spawn 新建子会话；continue 向 expectedChildId 指定的既有子会话追加要求，失败不换模式"
				},
				taskId: {
					type: "string",
					description: "归属任务的记录 ID（给了就在该任务下派发；省略则自动新建任务）"
				},
				taskTitle: {
					type: "string",
					description: "省略 taskId 时必填：自动新建的任务标题"
				},
				parentTaskId: {
					type: "string",
					description: "省略 taskId 时可选：新任务挂在这个父任务下（通常传主任务）"
				},
				expectedChildId: {
					type: "string",
					description: "仅 continue 必填：从归属任务的分工记录（assignment.sessions）取得的确切子会话 ID"
				}
			},
			required: [
				"rootSessionId",
				"role",
				"task",
				"mode"
			]
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					childId: { type: "string" },
					taskId: {
						type: "string",
						description: "本次派发归属（或自动新建）的任务 ID"
					},
					createdTask: {
						type: "boolean",
						description: "本次是否自动新建了任务"
					},
					record: {
						type: "object",
						additionalProperties: false,
						properties: {
							taskId: { type: "string" },
							recordId: { type: "string" },
							path: { type: "string" }
						}
					},
					messageId: {
						type: "string",
						description: "continue：追加要求已投递到既有子会话的宿主回执"
					},
					recordError: { type: "string" },
					model: {
						type: "object",
						additionalProperties: false,
						description: "实际传给子会话的第一个候选（本次随机起点轮转后的第一项）；没配候选时不出现",
						properties: {
							provider: { type: "string" },
							model: { type: "string" }
						},
						required: ["provider", "model"]
					},
					breaker: {
						type: "object",
						additionalProperties: false,
						description: "本次派发的熔断情况（没有候选被跳过时不出现）：被跳过的候选、是否全部候选都在熔断中",
						properties: {
							skipped: {
								type: "array",
								description: "因熔断被跳过的候选",
								items: {
									type: "object",
									additionalProperties: false,
									properties: {
										provider: { type: "string" },
										model: { type: "string" }
									},
									required: ["provider", "model"]
								}
							},
							allTripped: {
								type: "boolean",
								description: "全部候选都在熔断中（仍按轮转派出）"
							},
							note: {
								type: "string",
								description: "人可读的一句话说明"
							}
						}
					},
					catalog: {
						type: "object",
						additionalProperties: false,
						description: "本次派发的目录过滤情况（没有候选被跳过时不出现）：被跳过的「不在模型目录里」的候选",
						properties: {
							skipped: {
								type: "array",
								description: "因不在宿主模型目录里被跳过的候选（不作为起点、不进回退链）；provider-empty=该提供方当前无可用模型（可能已被隐藏），missing=模型不在清单",
								items: {
									type: "object",
									additionalProperties: false,
									properties: {
										provider: { type: "string" },
										model: { type: "string" },
										reason: {
											type: "string",
											enum: ["missing", "provider-empty"]
										}
									},
									required: [
										"provider",
										"model",
										"reason"
									]
								}
							},
							allHidden: {
								type: "boolean",
								description: "全部被跳过的候选都因提供方无可用模型（可能已被隐藏）"
							},
							note: {
								type: "string",
								description: "人可读的一句话说明"
							}
						}
					},
					quota: {
						type: "object",
						additionalProperties: false,
						description: "本次派发的额度预判情况（没有候选被额度跳过、也未降级时不出现）",
						properties: {
							skipped: {
								type: "array",
								description: "因额度不足被跳过的候选（不作为起点、不进回退链）；reason 是哪一项不够，observed 是读到的观测值",
								items: {
									type: "object",
									additionalProperties: false,
									properties: {
										provider: { type: "string" },
										model: { type: "string" },
										reason: {
											type: "string",
											enum: [
												"ratio",
												"balance",
												"uses"
											]
										},
										observed: {
											type: "number",
											description: "观测值：ratio=剩余比例 0..1，balance=credit 余额，uses=剩余次数"
										}
									},
									required: [
										"provider",
										"model",
										"reason",
										"observed"
									]
								}
							},
							allSkipped: {
								type: "boolean",
								description: "轻档角色候选全部额度不足：已回退为不过滤、照常按轮转派"
							},
							degraded: {
								type: "object",
								additionalProperties: false,
								description: "重档角色的重模型全部不可用，已降级到内置轻模型池（分工记录正文首行有同样说明）",
								properties: {
									reason: {
										type: "string",
										description: "all-heavy-unavailable"
									},
									from: {
										type: "string",
										description: "heavy"
									}
								},
								required: ["reason", "from"]
							},
							note: {
								type: "string",
								description: "人可读的一句话说明"
							}
						}
					}
				},
				required: ["childId"]
			},
			render: (_args, value) => [{
				type: "text",
				text: JSON.stringify(value)
			}]
		},
		async execute(args, exec) {
			if (typeof args !== "object" || args === null || Array.isArray(args)) throw new CollaborationError("INVALID_INPUT", "参数必须是对象");
			const a = args;
			const rootSessionId = nonEmpty(a.rootSessionId, "rootSessionId");
			const roleName = nonEmpty(a.role, "role").trim();
			const task = nonEmpty(a.task, "task");
			const mode = a.mode;
			if (mode !== "spawn" && mode !== "continue") throw new CollaborationError("INVALID_INPUT", `mode 必须是 ${DISPATCH_MODES.join(" 或 ")}`);
			if (mode !== "continue" && a.expectedChildId !== void 0) throw new CollaborationError("INVALID_INPUT", "expectedChildId 只能配合 continue 使用，新建不需要");
			rejectDispatchModelOverride(a);
			if (deps.subagents === void 0) throw new CollaborationError("IO_ERROR", "subagents 服务不可用：无法创建子会话（检查宿主装载）");
			const parent = exec?.agent;
			if (parent === void 0) throw new CollaborationError("INVALID_INPUT", "router_dispatch 需要调用方 agent（exec.agent 缺失）");
			const execSignal = exec?.signal;
			const signal = execSignal instanceof AbortSignal ? execSignal : dispatchLifetime.signal;
			const afterWrite = async () => {
				if (deps.afterWrite === void 0) return;
				try {
					await deps.afterWrite(rootSessionId);
				} catch (error) {
					console.warn("[dsh-router] active-task view refresh failed after dispatch:", error instanceof Error ? error.message : String(error));
				}
			};
			if (mode === "continue") {
				const childId$1 = nonEmpty(a.expectedChildId, "expectedChildId");
				const owners = (await deps.records.list(rootSessionId, { kind: "assignment" })).filter((row) => (row.sessions ?? []).some((link) => link.sessionId === childId$1));
				if (owners.length === 0) throw new CollaborationError("INVALID_INPUT", `没有登记子会话 ${childId$1} 的分工记录，已停止；用 router_record_list(kind=assignment) 核对 expectedChildId，不得臆造。`);
				if (owners.length > 1) throw new CollaborationError("INVALID_INPUT", `子会话 ${childId$1} 登记在多个分工下（${owners.map((r) => r.taskId).join("、")}），归属不唯一，已停止；请先核对并消除冲突。`);
				const taskId$1 = owners[0].taskId;
				const appended = `${(await deps.records.read(rootSessionId, taskId$1, taskId$1)).record.body}\n\n${APPEND_MARKER}\n${task}`;
				await deps.records.update(rootSessionId, taskId$1, taskId$1, { body: appended });
				await afterWrite();
				const text = [
					"同一任务追加要求（已同步进该任务描述），优先续用你已有的上下文；需要补人由 Router 决定。",
					`任务 taskId：${taskId$1}`,
					task
				].join("\n\n");
				try {
					if (!deps.subagents.sendMessage) throw new Error("宿主缺少向子会话投递的能力");
					const messageId = await deps.subagents.sendMessage(parent, childId$1, [{
						type: "text",
						text
					}], { signal });
					if (typeof messageId !== "string" || !messageId.trim()) throw new Error("宿主未返回消息编号");
					return {
						childId: childId$1,
						taskId: taskId$1,
						messageId
					};
				} catch (error) {
					throw new CollaborationError("IO_ERROR", `向子会话 ${childId$1} 投递未获回执：${String(error)}。核对状态，确实无法继续时请用户确认交接。`);
				}
			}
			const role = await deps.roles.read(roleName);
			const breakerView = filterTripped(resolveDispatchSequence(role.models, deps.random), deps.breakers);
			const catalogLlm = deps.catalogLlm?.();
			const catalogView = await filterByCatalog(breakerView.sequence, catalogLlm, signal);
			const tier = roleTier(role.models, role.name);
			if (catalogView.allMissing && tier === "light") {
				const listed = catalogView.skipped.map((row) => `${row.provider}/${row.model}`).join("、");
				throw new CollaborationError("INVALID_INPUT", `派发已拒绝：角色 ${role.name} 的候选${catalogView.allHidden ? "所属提供方当前均无可用模型（可能已被隐藏）" : "模型全部不在宿主模型目录里"}（${listed}），已无法创建子会话。请在角色设置里删掉这些候选，或换一个仍在目录里的模型后重试。`);
			}
			let sequence;
			let quotaSkipped = [];
			let quotaAllSkipped = false;
			let degraded = false;
			if (catalogView.allMissing) {
				sequence = (await dispatchViaDegradePool(deps, catalogLlm, signal)).sequence;
				degraded = true;
			} else {
				const quotaView = await filterByQuota(catalogView.sequence, deps.modelQuotas, signal);
				quotaSkipped = quotaView.skipped;
				if (quotaView.allSkipped && tier === "heavy") {
					sequence = (await dispatchViaDegradePool(deps, catalogLlm, signal)).sequence;
					degraded = true;
				} else {
					sequence = quotaView.allSkipped ? [...catalogView.sequence] : [...quotaView.sequence];
					quotaAllSkipped = quotaView.allSkipped;
				}
			}
			let taskId;
			let createdTask = false;
			if (a.taskId !== void 0) {
				taskId = nonEmpty(a.taskId, "taskId");
				await deps.records.read(rootSessionId, taskId, taskId);
			} else {
				const title = nonEmpty(a.taskTitle, "taskTitle（省略 taskId 时必填）");
				const parentTaskId = a.parentTaskId === void 0 ? void 0 : nonEmpty(a.parentTaskId, "parentTaskId");
				taskId = (await deps.records.create(rootSessionId, {
					kind: "task",
					parentRecordId: parentTaskId,
					title,
					body: task,
					workLabel: "待处理"
				})).record.taskId;
				createdTask = true;
			}
			const instruction = composeDispatchInstruction({
				task,
				taskId,
				rootSessionId
			});
			const request = {
				prompt: [{
					type: "text",
					text: instruction
				}],
				parent,
				maxDepth: 2
			};
			const first = sequence[0];
			if (first !== void 0) {
				const effort = await childReasoningEffortOption(deps.llm?.(), first, signal);
				request.agentOptions = {
					provider: first.provider,
					model: first.model,
					...effort === void 0 ? {} : { reasoningEffort: effort }
				};
			}
			const { childId } = await deps.subagents.startActivation({
				provider: "spawn",
				label: `${role.name}·${taskId}`,
				request,
				signal,
				delivery: "parent"
			});
			if (first !== void 0 && deps.childModelRuns !== void 0) {
				const parentSessionId = agentId(parent);
				deps.childModelRuns.set(childId, {
					sequence,
					index: 0,
					phase: "armed",
					rootSessionId,
					taskId,
					roleName: role.name,
					parentSessionId,
					failures: []
				});
			}
			deps.roleDuties?.prime(childId, {
				roleName: role.name,
				description: role.description.trim()
			});
			await bindRoleDuty(deps, childId, rootSessionId, taskId);
			const sentModel = first === void 0 ? {} : { model: {
				provider: first.provider,
				model: first.model
			} };
			const breakerInfo = breakerView.skipped.length === 0 ? {} : { breaker: {
				skipped: breakerView.skipped.map((row) => ({
					provider: row.provider,
					model: row.model
				})),
				allTripped: breakerView.allTripped,
				note: breakerView.allTripped ? "全部候选处于熔断中，仍按轮转派出" : `跳过了 ${breakerView.skipped.length} 个熔断中的候选`
			} };
			const catalogInfo = catalogView.skipped.length === 0 ? {} : { catalog: {
				skipped: catalogView.skipped,
				...catalogView.allHidden ? { allHidden: true } : {},
				note: catalogFilterNote(catalogView)
			} };
			const quotaInfo = quotaSkipped.length === 0 && !quotaAllSkipped && !degraded ? {} : { quota: {
				...quotaSkipped.length > 0 ? { skipped: quotaSkipped } : {},
				...quotaAllSkipped ? { allSkipped: true } : {},
				...degraded ? { degraded: {
					reason: "all-heavy-unavailable",
					from: "heavy"
				} } : {},
				note: degraded ? `重模型全部不可用，本次降级（轻模型）派发${quotaSkipped.length > 0 ? `；额度预判跳过了 ${quotaSkipped.length} 个候选` : ""}` : quotaAllSkipped ? "全部候选额度不足，已回退为不过滤、照常按轮转派" : `额度预判跳过了 ${quotaSkipped.length} 个额度不足的候选`
			} };
			try {
				const saved = await deps.records.create(rootSessionId, {
					kind: "assignment",
					taskId,
					title: `${role.name}：${task.slice(0, 40)}`,
					body: degraded ? `${DEGRADED_DISPATCH_MARKER}\n\n${instruction}` : instruction,
					workLabel: "待处理",
					sessions: [{
						sessionId: childId,
						label: role.name
					}]
				});
				await afterWrite();
				return {
					childId,
					taskId,
					createdTask,
					record: {
						taskId: saved.record.taskId,
						recordId: saved.record.id,
						path: saved.path
					},
					...sentModel,
					...breakerInfo,
					...catalogInfo,
					...quotaInfo
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					childId,
					taskId,
					createdTask,
					recordError: `子会话已创建（${childId}），但分工记录登记失败：${message}——请用 router_record_create 补记并关联该子会话`,
					...sentModel,
					...breakerInfo,
					...catalogInfo,
					...quotaInfo
				};
			}
		}
	};
}
function nonEmpty(value, what) {
	if (typeof value !== "string" || value.trim() === "") throw new CollaborationError("INVALID_INPUT", `${what} 必须是非空字符串`);
	return value;
}
/**
* 熔断过滤：仍在熔断期的候选从本次序列里剔掉（不作为起点，也不进本次回退链）。
*
* 全部候选都在熔断期时**不过滤**：照常按轮转派出一个，并在返回值里注明
* 「全部候选处于熔断中，仍按轮转派出」——熔断只是优化，不能把任务堵死。
*/
function filterTripped(sequence, breakers) {
	if (breakers === void 0 || breakers.size === 0) return {
		sequence,
		skipped: [],
		allTripped: false
	};
	const kept = [];
	const skipped = [];
	for (const candidate of sequence) {
		if (isTripped(breakers, candidate.provider, candidate.model)) {
			skipped.push({
				provider: candidate.provider,
				model: candidate.model
			});
			continue;
		}
		kept.push(candidate);
	}
	if (skipped.length === 0) return {
		sequence,
		skipped,
		allTripped: false
	};
	if (kept.length === 0) return {
		sequence,
		skipped,
		allTripped: true
	};
	return {
		sequence: kept,
		skipped,
		allTripped: false
	};
}
/** 目录查询的超时（毫秒）：目录是辅助信息，不值得为它拖住派发。与 reasoning-effort.ts 的 LOOKUP_TIMEOUT_MS 同档。 */
const CATALOG_TIMEOUT_MS = 2e3;
/**
* 给一次目录查询包超时：挂起超过 CATALOG_TIMEOUT_MS → 按「没取到」处理（undefined），
* 判不了 → 候选保留，派发不被拖住。宿主的 listProviders / listModels 不收 AbortSignal
* （宿主契约 llm-streaming.md），目录查询本身无法原生取消，超时是唯一的「不再等」手段
* （写法与 reasoning-effort.ts 的 lookupModelInfo 同款：过期 promise 只 resolve 不 reject，
* 查询 promise 的错误也先被吃掉再判，不留没人接的 rejection；timer 带 unref，结算即清）。
*/
function withTimeout(query) {
	let timer;
	const expired = new Promise((resolve) => {
		timer = setTimeout(() => resolve(void 0), CATALOG_TIMEOUT_MS);
		if (typeof timer.unref === "function") timer.unref();
	});
	return Promise.race([query.then((value) => value, () => void 0), expired]).finally(() => {
		if (timer !== void 0) clearTimeout(timer);
	});
}
/**
* 目录过滤：把宿主模型目录里**已经不存在**的候选剔掉（不作为起点、不进回退链）。
*
* 判定只有一份：逐候选走 model-catalog.ts 的 judgeListed（modelListed 取完数据也走它）——
* `missing`（provider 在名单、model 不在）才算「不在目录里」被剔除；`present` 保留；
* `unreadable`（llm 缺席 / listProviders 抛错或非数组 / provider 不在名单 / listModels 抛错
* 或非数组 / 查询挂起超时）→ **判不了 → 保留**，绝不因目录查询失败把候选剔光。
*
* 全部候选都 `missing` 时：这是「用户明确不要用这些模型」（目录里已不存在），不是熔断那种
* 临时冷却（熔断全中仍照常派，见 filterTripped）。一个候选都不剩就没法派发，**拒绝派发**、逼
* 使用者去改角色配置（删掉这些候选或换一个还在目录里的模型）。这里只如实标记 allMissing；
* 真正的拒绝（抛 CollaborationError、不建子会话、不落记录）由 execute 在**建任务之前**做，
* 免得留下孤儿任务。
*
* 性能：listProviders 一次派发只查一次；各 provider 的 listModels 也只查一次（按 provider 缓存；
* provider 不在名单则不再查清单，与 modelListed 的取数短路同一判定 providerListed）。
* 每次目录查询带 CATALOG_TIMEOUT_MS 超时（见 withTimeout），挂起按「没取到」处理；循环里每候选
* 先看 signal.aborted，取消即停（已判完的保留，剩余原样保留）。
*/
async function filterByCatalog(sequence, catalog, signal) {
	if (sequence.length === 0) return {
		sequence: [],
		skipped: [],
		allMissing: false,
		allHidden: false
	};
	if (catalog === void 0 || typeof catalog.listProviders !== "function" || typeof catalog.listModels !== "function") return {
		sequence: [...sequence],
		skipped: [],
		allMissing: false,
		allHidden: false
	};
	const providers = await withTimeout(Promise.resolve(catalog.listProviders())).then((listed) => Array.isArray(listed) ? listed : void 0);
	const modelCache = /* @__PURE__ */ new Map();
	const ensureModels = (provider) => {
		const cached = modelCache.get(provider);
		if (cached !== void 0) return cached;
		const pending = providerListed(providers, provider) ? withTimeout(Promise.resolve(catalog.listModels(provider))).then((listed) => Array.isArray(listed) ? listed : void 0) : Promise.resolve(void 0);
		modelCache.set(provider, pending);
		return pending;
	};
	const kept = [];
	const skipped = [];
	const allMissingOf = () => kept.length === 0 && skipped.length === sequence.length;
	const allHiddenOf = () => allMissingOf() && skipped.every((row) => row.reason === "provider-empty");
	for (const candidate of sequence) {
		if (signal.aborted) return {
			sequence: kept.length > 0 ? kept : [...sequence],
			skipped,
			allMissing: allMissingOf(),
			allHidden: allHiddenOf()
		};
		const models = await ensureModels(candidate.provider);
		if (judgeListed(providers, models, candidate.provider, candidate.model) === "missing") {
			const reason = models !== void 0 && models.length === 0 ? "provider-empty" : "missing";
			skipped.push({
				provider: candidate.provider,
				model: candidate.model,
				reason
			});
			console.log(`[dsh-router] 派发跳过：provider=${candidate.provider} model=${candidate.model} reason=${reason}`);
		} else kept.push(candidate);
	}
	const allMissing = allMissingOf();
	if (skipped.length === 0) return {
		sequence: [...sequence],
		skipped,
		allMissing: false,
		allHidden: false
	};
	if (kept.length === 0) return {
		sequence: [...sequence],
		skipped,
		allMissing,
		allHidden: allHiddenOf()
	};
	return {
		sequence: kept,
		skipped,
		allMissing: false,
		allHidden: false
	};
}
/**
* 额度过滤：额度不足的候选从本次序列里剔掉（不作为起点，也不进本次回退链）。
*
* 判定只有一份：走 quota.ts 的 judgeQuota（service.judge 先 ensure 再判）。
* **读不到额度 ≠ 没额度**：无快照 / 快照过期 / state 非 ok / 组不命中 → unknown →
* 照常参与，不误杀（默认放行是刻意的：额度是事前预判，可能过期或误判，误杀比放行更糟；
* 删掉 model-quota 目录即整体回滚）。每个被跳过的候选写一行稳定字段日志。
*
* 额度过滤**不写熔断**：熔断只由真实调用错误触发（事后事实），额度只是事前预判，
* 两本账互不影响。全部候选都被额度过滤时 sequence 仍原样返回（allSkipped 标记），
* 由调用方按角色档位决定降级（重档）或回退为不过滤照常派（轻档）——不在这里堵死任务。
*/
async function filterByQuota(sequence, quotas, signal) {
	if (sequence.length === 0) return {
		sequence: [],
		skipped: [],
		allSkipped: false
	};
	if (quotas === void 0) return {
		sequence: [...sequence],
		skipped: [],
		allSkipped: false
	};
	const kept = [];
	const skipped = [];
	for (const candidate of sequence) {
		if (signal.aborted) return {
			sequence: kept.length > 0 ? kept : [...sequence],
			skipped,
			allSkipped: kept.length === 0 && skipped.length === sequence.length
		};
		let verdict;
		try {
			verdict = await quotas.judge(candidate.provider, candidate.model);
		} catch {
			verdict = "unknown";
		}
		if (verdict !== "sufficient" && verdict !== "unknown") {
			skipped.push({
				provider: candidate.provider,
				model: candidate.model,
				reason: verdict.insufficient,
				observed: verdict.observed
			});
			console.log(`[dsh-router] 派发跳过：provider=${candidate.provider} model=${candidate.model} reason=quota-${verdict.insufficient} observed=${verdict.observed}`);
			continue;
		}
		kept.push(candidate);
	}
	const allSkipped = kept.length === 0 && skipped.length === sequence.length;
	if (skipped.length === 0) return {
		sequence: [...sequence],
		skipped: [],
		allSkipped: false
	};
	if (kept.length === 0) return {
		sequence: [...sequence],
		skipped,
		allSkipped
	};
	return {
		sequence: kept,
		skipped,
		allSkipped: false
	};
}
/** 目录过滤的 note：分两段写「提供方无可用模型（可能已被隐藏）」与「模型不在目录」，不混成一句。 */
function catalogFilterNote(view) {
	const hidden = view.skipped.filter((row) => row.reason === "provider-empty");
	const missingCount = view.skipped.length - hidden.length;
	const families = [...new Set(hidden.map((row) => row.provider))].join("、");
	if (hidden.length === 0) return `跳过了 ${view.skipped.length} 个不在模型目录里的候选`;
	if (missingCount === 0) return `跳过了 ${view.skipped.length} 个候选：所属提供方当前无可用模型（可能已被隐藏），已自动忽略：${families}`;
	return `跳过了 ${view.skipped.length} 个候选：其中 ${hidden.length} 个所属提供方当前无可用模型（可能已被隐藏），已自动忽略：${families}；另有 ${missingCount} 个模型不在目录里`;
}
/**
* 重档角色降级池：候选全灭（熔断→目录→额度三道过滤后一个不剩，含目录全 missing）时，
* 用内置轻模型池兜底。池里每一项同样过三道过滤，顺序与主链一致；池的目录也全灭才拒绝
* 派发，池全被额度过滤则回退为不过滤照常派（降级池本身是轻模型，与轻档全灭同一口径：
* 不堵死任务）。模板里的角色候选永远优先，降级池只在全灭时启用。
*/
async function dispatchViaDegradePool(deps, catalogLlm, signal) {
	const poolCatalog = await filterByCatalog(filterTripped(DEGRADE_POOL, deps.breakers).sequence, catalogLlm, signal);
	if (poolCatalog.allMissing) throw new CollaborationError("INVALID_INPUT", `派发已拒绝：重模型候选全部不可用，内置降级池也全部不在宿主模型目录里（${poolCatalog.skipped.map((row) => `${row.provider}/${row.model}`).join("、")}），已无法创建子会话。请检查模型启用设置或恢复被隐藏的提供方后重试。`);
	const poolQuota = await filterByQuota(poolCatalog.sequence, deps.modelQuotas, signal);
	return { sequence: poolQuota.sequence.length > 0 ? [...poolQuota.sequence] : [...poolCatalog.sequence] };
}
function agentId(agent) {
	if (typeof agent === "object" && agent !== null && typeof agent.id === "string") return agent.id;
	return "";
}
/** 落盘会话绑定（跨重启仍能反查角色，也是「是不是子会话」的判据）。失败只告警：派发已经成功，不能因绑定失败翻脸。 */
async function bindRoleDuty(deps, childId, rootSessionId, taskId) {
	if (deps.roleDuties === void 0) return;
	try {
		await deps.roleDuties.bind({
			sessionId: childId,
			rootSessionId,
			taskId
		});
	} catch (error) {
		console.warn("[dsh-router] role duty binding failed:", error instanceof Error ? error.message : String(error));
	}
}
/** 派发不能指定模型：出现 provider/model 一律拒绝（模型由角色自己的候选决定）。 */
function rejectDispatchModelOverride(args) {
	if (args.provider !== void 0 || args.model !== void 0) throw new CollaborationError("INVALID_INPUT", "派发不能指定模型：子会话模型由角色自己的候选模型决定（工具不接受 provider/model）");
}

//#endregion
//#region src/collaboration/compact.ts
/** 检查点正文外层标签（与宿主摘要器识别 PRIOR checkpoint 的标签一致）。 */
const SUMMARY_OPEN_TAG = "<compacted-summary>";
const SUMMARY_CLOSE_TAG = "</compacted-summary>";
function eventAt(session, seq) {
	const events = session.events;
	let lo = 0;
	let hi = events.length - 1;
	while (lo <= hi) {
		const mid = lo + hi >> 1;
		const ev = events[mid];
		if (ev.seq === seq) return ev;
		if (ev.seq < seq) lo = mid + 1;
		else hi = mid - 1;
	}
}
function isCheckpointEvent(event) {
	if (event === void 0 || event.type !== "user/message") return false;
	const data = event.data;
	if (typeof data !== "object" || data === null) return false;
	return isCompactCheckpointSource(data.source);
}
function isSystemMessageEvent(event) {
	return event !== void 0 && event.type === "system/message";
}
/**
* 选范围：上一份检查点之后 → 当前回合开始之前，只含已闭合回合；终点按配对回退。
* 没有可压内容返回 null。
*/
function findCompactRange(session, balancedBefore) {
	const nodes = session.surface.nodes;
	if (nodes.length === 0) return null;
	let startIndex = 0;
	let sinceCheckpointSeq = null;
	for (let index = 0; index < nodes.length; index++) if (isCheckpointEvent(eventAt(session, nodes[index]))) {
		startIndex = index + 1;
		sinceCheckpointSeq = nodes[index];
	}
	if (sinceCheckpointSeq === null && isSystemMessageEvent(eventAt(session, nodes[0]))) startIndex = 1;
	if (startIndex >= nodes.length) return null;
	let currentTurnStart = -1;
	for (const event of session.events) if (event.type === "turn/start" && event.seq > currentTurnStart) currentTurnStart = event.seq;
	if (currentTurnStart < 0) return null;
	let endIndex = -1;
	for (let index = nodes.length - 1; index >= startIndex; index--) if (nodes[index] < currentTurnStart) {
		endIndex = index;
		break;
	}
	if (endIndex < startIndex) return null;
	while (endIndex >= startIndex) {
		const next = nodes[endIndex + 1];
		if (next === void 0 || balancedBefore(session, next)) break;
		endIndex -= 1;
	}
	if (endIndex < startIndex) return null;
	return {
		startSeq: nodes[startIndex],
		endSeq: nodes[endIndex],
		shadowedSeqs: nodes.slice(startIndex, endIndex + 1),
		sinceCheckpointSeq
	};
}
/** 一句话目标：正文第一个非空行，过长截断。 */
function gist(body, max = 120) {
	for (const line of body.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
	}
	return "（无描述）";
}
/**
* 渲染任务列表检查点。确定性纯函数：相同记录 → 逐字相同。
* 子任务挂在父任务下缩进；根任务按创建序。
*/
function renderTaskListCheckpoint(input) {
	const tasks = [...input.tasks].sort((left, right) => left.createdAt - right.createdAt);
	const byParent = /* @__PURE__ */ new Map();
	for (const task of tasks) {
		const key = task.parentTaskId;
		const list = byParent.get(key) ?? [];
		list.push(task);
		byParent.set(key, list);
	}
	const roots = byParent.get(void 0) ?? [];
	const renderTask = (task, depth) => {
		const indent = "  ".repeat(depth);
		const lines = [`${indent}- [${task.workLabel}] ${task.title}（taskId：${task.taskId}）—— ${gist(task.body)}`];
		if (task.sessions.length > 0) lines.push(`${indent}  - 子会话：${task.sessions.map((s) => `${s.label}=${s.sessionId}`).join("、")}`);
		if (task.latestReportTitle !== void 0 && task.latestReportTitle !== "") lines.push(`${indent}  - 最近报告：${task.latestReportTitle}`);
		for (const child of byParent.get(task.taskId) ?? []) lines.push(...renderTask(child, depth + 1));
		return lines;
	};
	const taskLines = roots.flatMap((task) => renderTask(task, 0));
	const notes = input.notes.map((note) => note.trim()).filter((note) => note !== "");
	return [
		SUMMARY_OPEN_TAG,
		"# 任务列表检查点（自上次压缩以来）",
		input.sinceCheckpointSeq === null ? "这是本会话第一次压缩：下面的任务列表取代了之前的对话。" : `下面的任务列表取代了上一份检查点（seq ${input.sinceCheckpointSeq}）之后的对话。`,
		"把它当作已确立的背景，不要复述、不要确认；直接从后面的消息继续。",
		"",
		`## 任务（共 ${String(tasks.length)} 条）`,
		...taskLines.length === 0 ? ["（没有任务记录）"] : taskLines,
		"",
		"## 自上次压缩以来的关键决策 / 发现",
		...notes.length === 0 ? ["（模型未附注）"] : notes.map((note) => `- ${note}`),
		"",
		"## 继续工作要知道的",
		"- 活跃任务（未「已报告」）的完整描述每步都在协作上下文里，这里不重复；已报告的任务用 router_record_list 查。",
		"- 追加需求：router_record_list(taskId, kind=assignment) 查子会话 → router_dispatch(mode=continue, expectedChildId=…)。",
		SUMMARY_CLOSE_TAG
	].join("\n");
}
function sessionOf(exec) {
	const agent = exec?.agent;
	const session = typeof agent === "object" && agent !== null ? agent.session : void 0;
	if (typeof session !== "object" || session === null) throw new CollaborationError("INVALID_INPUT", "router_compact 需要调用方会话（exec.agent.session 缺失）");
	const face = session;
	if (!Array.isArray(face.events) || !face.surface || !Array.isArray(face.surface.nodes) || typeof face.append !== "function") throw new CollaborationError("INVALID_INPUT", "router_compact 需要的会话面不完整（events / surface.nodes / append）");
	return face;
}
/** 构造 router_compact 工具定义。 */
function buildCompactTool(deps) {
	const uuid = deps.uuid ?? randomUUID;
	const balancedBefore = deps.balancedBefore ?? ((session, seq) => toolPairingBalancedBefore(session, seq));
	return {
		name: "router_compact",
		description: "把本会话「上一次压缩以来」的多轮对话压缩成一份**任务列表检查点**（主会话用；由你决定何时压）。范围：上一份检查点之后、当前这轮开始之前的全部已闭合回合——当前轮（含本次调用）一个字不动；工具调用/结果不会被切开。内容：从工作记录生成的任务列表（每条任务的状态、一句目标、子会话、最近报告；子任务挂在父任务下）+ 你用 notes 附上的关键决策。它不花一次模型调用、不调宿主摘要器；被压掉的对话被这条检查点原位取代，之后每步都能看到。什么时候压：一个任务收到报告并处理完之后；连续几轮拷问/讨论尘埃落定之后；感觉历史已经很长、但还不想结束时。压之前先把关键决策写进任务描述（router_record_update）——记录是检查点的来源，对话里没进记录的东西只有 notes 能带走。返回 compacted:false 表示没有可压的内容（刚压过 / 当前是第一轮），不是错误。",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				rootSessionId: {
					type: "string",
					description: "根会话 ID（显式传入；任务列表从这里的工作记录生成）"
				},
				notes: {
					type: "array",
					items: { type: "string" },
					description: "可选：自上次压缩以来的关键决策 / 发现 / 用户纠正，每条一句。记录里没有的对话结论靠它带走。"
				}
			},
			required: ["rootSessionId"]
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					compacted: { type: "boolean" },
					reason: {
						type: "string",
						description: "compacted=false 时：为什么没有可压的内容"
					},
					compactionId: { type: "string" },
					checkpointSeq: {
						type: "number",
						description: "落地的那条检查点消息的 seq"
					},
					startSeq: { type: "number" },
					endSeq: { type: "number" },
					shadowedCount: {
						type: "number",
						description: "被遮蔽的 surface 节点数"
					},
					sinceCheckpointSeq: {
						type: "number",
						description: "上一份检查点的 seq；缺席 = 本会话第一次压缩"
					},
					taskCount: { type: "number" },
					checkpoint: {
						type: "string",
						description: "写进去的检查点正文（原样）"
					}
				},
				required: ["compacted"]
			},
			render: (_args, value) => {
				const v = value;
				if (v.compacted !== true) return [{
					type: "text",
					text: `未压缩：${v.reason ?? "没有可压的内容"}`
				}];
				return [{
					type: "text",
					text: `已压缩 ${String(v.shadowedCount)} 个节点（任务 ${String(v.taskCount)} 条）。检查点正文：\n${v.checkpoint ?? ""}`
				}];
			}
		},
		async execute(args, exec) {
			if (typeof args !== "object" || args === null || Array.isArray(args)) throw new CollaborationError("INVALID_INPUT", "参数必须是对象");
			const a = args;
			const rootSessionId = a.rootSessionId;
			if (typeof rootSessionId !== "string" || rootSessionId.trim() === "") throw new CollaborationError("INVALID_INPUT", "rootSessionId 必须是非空字符串");
			const notes = a.notes === void 0 ? [] : a.notes;
			if (!Array.isArray(notes) || notes.some((note) => typeof note !== "string")) throw new CollaborationError("INVALID_INPUT", "notes 必须是字符串数组");
			const session = sessionOf(exec);
			const range = findCompactRange(session, balancedBefore);
			if (range === null) return {
				compacted: false,
				reason: "上一份检查点之后、当前回合之前没有可压的已闭合内容（刚压过，或当前是第一轮）"
			};
			const tasks = await deps.records.list(rootSessionId, { kind: "task" });
			const lines = [];
			for (const task of tasks) {
				const [assignments, reports] = await Promise.all([deps.records.list(rootSessionId, {
					taskId: task.taskId,
					kind: "assignment"
				}), deps.records.list(rootSessionId, {
					taskId: task.taskId,
					kind: "report"
				})]);
				const sessions = [];
				for (const row of assignments) for (const link of row.sessions ?? []) sessions.push({
					label: link.label,
					sessionId: link.sessionId
				});
				const latest = reports.sort((left, right) => right.createdAt - left.createdAt)[0];
				lines.push({
					taskId: task.taskId,
					title: task.title,
					body: task.body,
					workLabel: task.workLabel ?? "未标注",
					parentTaskId: task.parentRecordId,
					createdAt: task.createdAt,
					sessions,
					latestReportTitle: latest?.title
				});
			}
			const text = renderTaskListCheckpoint({
				tasks: lines,
				notes,
				sinceCheckpointSeq: range.sinceCheckpointSeq
			});
			const compactionId = CompactionId(uuid());
			session.append("compaction/start", { turn: null }, { surfaceOp: "append" });
			try {
				const message = createUserMessage({
					content: [{
						type: "text",
						text
					}],
					source: compactCheckpointSource(compactionId)
				});
				const landed = session.append("user/message", message, {
					surfaceOp: {
						op: "replace",
						startSeq: range.startSeq,
						endSeq: range.endSeq
					},
					sourceEventSeqs: range.shadowedSeqs
				});
				session.append("compaction/end", { turn: null }, { surfaceOp: "append" });
				return {
					compacted: true,
					compactionId,
					checkpointSeq: landed.seq,
					startSeq: range.startSeq,
					endSeq: range.endSeq,
					shadowedCount: range.shadowedSeqs.length,
					sinceCheckpointSeq: range.sinceCheckpointSeq ?? void 0,
					taskCount: lines.length,
					checkpoint: text
				};
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				try {
					session.append("compaction/end", {
						turn: null,
						error: detail
					}, { surfaceOp: "append" });
				} catch {}
				throw new CollaborationError("IO_ERROR", `压缩落地失败（锁已闭合）：${detail}`, { cause: error });
			}
		}
	};
}

//#endregion
//#region src/collaboration/tools.ts
/** 参数包装必须是非空、非数组的对象，否则 INVALID_INPUT。 */
function asObject(value, what) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CollaborationError("INVALID_INPUT", `${what} 必须是对象`);
	return value;
}
/** 可选对象字段：省略合法；存在则必须是非空、非数组的对象。 */
function optionalObject(value, what) {
	if (value === void 0) return void 0;
	return asObject(value, what);
}
/** 必需原始字符串：非空字符串，否则 INVALID_INPUT。 */
function asNonEmptyString(value, what) {
	if (typeof value !== "string" || value.length === 0) throw new CollaborationError("INVALID_INPUT", `${what} 必须是非空字符串`);
	return value;
}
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
/** 保存结果：记录与实际落盘路径。 */
const SAVED_RECORD_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		record: RECORD_SCHEMA,
		path: {
			type: "string",
			description: "落盘路径"
		}
	},
	required: ["record", "path"]
};
/** 角色候选模型。 */
const ROLE_MODEL_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		provider: {
			type: "string",
			description: "提供方 id"
		},
		model: {
			type: "string",
			description: "模型 id"
		}
	},
	required: ["provider", "model"]
};
/** 角色模板 schema。models 可选：缺省表示没有候选围栏。 */
const ROLE_TEMPLATE_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		id: {
			type: "string",
			description: "角色 ID（=md 文件名；稳定，不随名称变）"
		},
		name: {
			type: "string",
			description: "角色名（可改；全局唯一）"
		},
		description: {
			type: "string",
			description: "职责说明（不含候选围栏）"
		},
		models: {
			type: "array",
			description: "有序候选模型。省略表示文件里没有围栏。",
			items: ROLE_MODEL_SCHEMA
		}
	},
	required: [
		"id",
		"name",
		"description"
	]
};
/** render：输出与存储返回值一致的 JSON 文本（单文本块）。 */
function jsonRender(_args, value) {
	return [{
		type: "text",
		text: JSON.stringify(value)
	}];
}
function buildCollaborationTools(deps) {
	const { records, roles } = deps;
	const afterWrite = async (rootSessionId) => {
		if (deps.afterWrite === void 0) return;
		try {
			await deps.afterWrite(rootSessionId);
		} catch (error) {
			console.warn("[dsh-router] active-task view refresh failed:", error instanceof Error ? error.message : String(error));
		}
	};
	return [
		buildDispatchTool({
			records,
			roles,
			subagents: deps.subagents,
			afterWrite,
			childModelRuns: deps.childModelRuns,
			roleDuties: deps.roleDuties,
			random: deps.random,
			breakers: deps.modelBreakers,
			llm: deps.llm,
			catalogLlm: deps.catalogLlm,
			modelQuotas: deps.modelQuotas
		}),
		{
			name: "router_record_create",
			description: "新建一条工作记录（任务说明 task / 分工 assignment / 工作报告 report / 汇总 summary）。rootSessionId 是整棵任务树的根会话，必须显式传入，不要拿当前会话 ID 充当根会话。空 body 合法，空 title 不合法。",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: {
					rootSessionId: {
						type: "string",
						description: "根会话 ID（显式传入，不可推断）"
					},
					input: {
						type: "object",
						additionalProperties: false,
						description: "新建记录入参",
						properties: {
							kind: {
								type: "string",
								enum: [...RECORD_KINDS],
								description: "记录种类"
							},
							taskId: {
								type: "string",
								description: "归属任务 ID（非任务记录必填；任务记录会忽略并等于本次记录 ID）"
							},
							parentRecordId: {
								type: "string",
								description: "父记录编号（同任务内，可选）"
							},
							title: {
								type: "string",
								description: "标题（非空）"
							},
							body: {
								type: "string",
								description: "正文（可为空）"
							},
							workLabel: {
								type: "string",
								enum: [...WORK_LABELS],
								description: "工作标签（可选）"
							},
							sessions: {
								type: "array",
								description: "关联会话（可选）",
								items: SESSION_LINK_SCHEMA
							},
							artifacts: {
								type: "array",
								description: "成果引用（可选）",
								items: ARTIFACT_REF_SCHEMA
							}
						},
						required: [
							"kind",
							"title",
							"body"
						]
					}
				},
				required: ["rootSessionId", "input"]
			},
			output: {
				schema: SAVED_RECORD_SCHEMA,
				render: jsonRender
			},
			async execute(args) {
				const a = asObject(args, "参数");
				const rootSessionId = asNonEmptyString(a.rootSessionId, "rootSessionId");
				const input = asObject(a.input, "input");
				const saved = await records.create(rootSessionId, input);
				await afterWrite(rootSessionId);
				return saved;
			}
		},
		{
			name: "router_record_read",
			description: "按 rootSessionId + taskId + recordId 读取一条工作记录。",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: {
					rootSessionId: {
						type: "string",
						description: "根会话 ID"
					},
					taskId: {
						type: "string",
						description: "任务 ID"
					},
					recordId: {
						type: "string",
						description: "记录 ID"
					}
				},
				required: [
					"rootSessionId",
					"taskId",
					"recordId"
				]
			},
			output: {
				schema: SAVED_RECORD_SCHEMA,
				render: jsonRender
			},
			async execute(args) {
				const a = asObject(args, "参数");
				const rootSessionId = asNonEmptyString(a.rootSessionId, "rootSessionId");
				const taskId = asNonEmptyString(a.taskId, "taskId");
				const recordId = asNonEmptyString(a.recordId, "recordId");
				return records.read(rootSessionId, taskId, recordId);
			}
		},
		{
			name: "router_record_list",
			description: "列举某根会话下的工作记录，可按 taskId 或 kind 过滤。无匹配返回空列表。rootSessionId 必须显式传入。",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: {
					rootSessionId: {
						type: "string",
						description: "根会话 ID"
					},
					query: {
						type: "object",
						additionalProperties: false,
						description: "可选过滤条件",
						properties: {
							taskId: {
								type: "string",
								description: "只列该任务"
							},
							kind: {
								type: "string",
								enum: [...RECORD_KINDS],
								description: "只列该种类"
							}
						}
					}
				},
				required: ["rootSessionId"]
			},
			output: {
				schema: {
					type: "array",
					items: RECORD_SCHEMA
				},
				render: jsonRender
			},
			async execute(args) {
				const a = asObject(args, "参数");
				const rootSessionId = asNonEmptyString(a.rootSessionId, "rootSessionId");
				const query = optionalObject(a.query, "query");
				return records.list(rootSessionId, query);
			}
		},
		{
			name: "router_record_update",
			description: "更新一条记录的标题/正文/工作标签/关联会话/成果引用。种类、归属（taskId/rootSessionId）与创建时间不可更新。",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: {
					rootSessionId: {
						type: "string",
						description: "根会话 ID"
					},
					taskId: {
						type: "string",
						description: "任务 ID"
					},
					recordId: {
						type: "string",
						description: "记录 ID"
					},
					patch: {
						type: "object",
						additionalProperties: false,
						description: "更新补丁（只含可改字段）",
						properties: {
							title: {
								type: "string",
								description: "新标题（非空）"
							},
							body: {
								type: "string",
								description: "新正文"
							},
							workLabel: {
								type: "string",
								enum: [...WORK_LABELS],
								description: "新工作标签"
							},
							sessions: {
								type: "array",
								description: "新关联会话",
								items: SESSION_LINK_SCHEMA
							},
							artifacts: {
								type: "array",
								description: "新成果引用",
								items: ARTIFACT_REF_SCHEMA
							}
						}
					}
				},
				required: [
					"rootSessionId",
					"taskId",
					"recordId",
					"patch"
				]
			},
			output: {
				schema: SAVED_RECORD_SCHEMA,
				render: jsonRender
			},
			async execute(args) {
				const a = asObject(args, "参数");
				const rootSessionId = asNonEmptyString(a.rootSessionId, "rootSessionId");
				const taskId = asNonEmptyString(a.taskId, "taskId");
				const recordId = asNonEmptyString(a.recordId, "recordId");
				const patch = asObject(a.patch, "patch");
				const saved = await records.update(rootSessionId, taskId, recordId, patch);
				await afterWrite(rootSessionId);
				return saved;
			}
		},
		{
			name: "router_role_list",
			description: "列出全部角色模板（专业类型）。dispatch/派发专业类型时只从这里选，不要凭记忆或猜测。",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: {}
			},
			output: {
				schema: {
					type: "array",
					items: ROLE_TEMPLATE_SCHEMA
				},
				render: jsonRender
			},
			async execute(args) {
				if (args !== void 0) asObject(args, "参数");
				return roles.list();
			}
		},
		{
			name: "router_role_read",
			description: "按角色名或角色 ID 读取一个角色模板。",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: { name: {
					type: "string",
					description: "角色名（也可传角色 ID）"
				} },
				required: ["name"]
			},
			output: {
				schema: ROLE_TEMPLATE_SCHEMA,
				render: jsonRender
			},
			async execute(args) {
				const name$1 = asNonEmptyString(asObject(args, "参数").name, "name");
				return roles.read(name$1);
			}
		},
		{
			name: "router_role_save",
			description: "创建或修改角色模板（按名 upsert：同名覆盖职责说明，角色 ID 与文件路径不变）。角色模板是职责文本，一个角色一个 md 文件（文件名 = 角色 ID），可直接手工编辑。带 id 时按该 ID 更新（改名只改内容）；名称全局唯一，与别的角色重名会报错。models 可选：省略则保留盘上已有候选；空数组清空候选。",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: { input: {
					type: "object",
					additionalProperties: false,
					description: "模板入参",
					properties: {
						id: {
							type: "string",
							description: "角色 ID（可选；给了就按该 ID 更新，ID 与文件路径不变）"
						},
						name: {
							type: "string",
							description: "角色名（非空；与别的角色重名会报错）"
						},
						description: {
							type: "string",
							description: "职责说明"
						},
						models: {
							type: "array",
							description: "有序候选。省略保留已有候选；空数组清空。形状不合法整次拒绝。",
							items: ROLE_MODEL_SCHEMA
						}
					},
					required: ["name", "description"]
				} },
				required: ["input"]
			},
			output: {
				schema: ROLE_TEMPLATE_SCHEMA,
				render: jsonRender
			},
			async execute(args) {
				const input = asObject(asObject(args, "参数").input, "input");
				const name$1 = asNonEmptyString(input.name, "name");
				const description = typeof input.description === "string" ? input.description : "";
				const models = Object.prototype.hasOwnProperty.call(input, "models") ? input.models : void 0;
				const id = typeof input.id === "string" && input.id.trim() !== "" ? input.id.trim() : void 0;
				if (id !== void 0) return roles.save({
					id,
					name: name$1,
					description,
					...models !== void 0 ? { models } : {}
				});
				const existing = (await roles.list()).find((role) => role.name === name$1);
				if (existing !== void 0) return roles.save({
					id: existing.id,
					name: name$1,
					description,
					...models !== void 0 ? { models } : {}
				});
				return roles.save({
					name: name$1,
					description,
					...models !== void 0 ? { models } : {}
				});
			}
		},
		buildCompactTool({ records })
	];
}

//#endregion
//#region src/tools.ts
/** 本入口的插件名（诊断显示用；装载行的 name 是带子路径说明符）。 */
const name = "router-tools";
const inject = [
	"tools",
	"routerCollaboration",
	"subagents"
];
/**
* 行配置：无。保留 Config（空对象）以与宿主行校验一致（check-host-rows 对无 config 行
* 按「跳过校验」处理，但导出 Config 让形状显式、可测）。
*/
const Config = Schema.object({});
/** 注册八条协作工具；返回联合注销器交给宿主 effect 生命周期。disposal 干净。 */
function apply(ctx) {
	const disposers = buildCollaborationTools({
		records: ctx.routerCollaboration.records,
		roles: ctx.routerCollaboration.roles,
		subagents: ctx.subagents,
		afterWrite: ctx.routerCollaboration.activeTasks === void 0 ? void 0 : async (rootSessionId) => {
			await ctx.routerCollaboration.activeTasks.refresh(rootSessionId);
		},
		childModelRuns: ctx.routerCollaboration.childModelRuns,
		roleDuties: ctx.routerCollaboration.roleDuties,
		modelBreakers: ctx.routerCollaboration.modelBreakers,
		llm: ctx.routerCollaboration.getLlm,
		catalogLlm: ctx.routerCollaboration.catalogLlm,
		modelQuotas: ctx.routerCollaboration.modelQuotas,
		random: ctx.routerCollaboration.nextDispatchRandom
	}).map((definition) => ctx.tools.register(definition));
	return () => {
		for (const dispose of disposers) dispose?.();
	};
}

//#endregion
export { Config, apply, inject, name };
//# sourceMappingURL=tools.js.map