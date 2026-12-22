import Schema from "@deepseek-ai/schemastery";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Buffer } from "node:buffer";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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
/** 已知强度档的排序权重（越小越靠前；未知档归到 MAX_KNOWN 之后保持声明序）。 */
const EFFORT_ORDER = {
	"none": 0,
	"off": 0,
	"关闭": 0,
	"minimal": 1,
	"low": 2,
	"light": 2,
	"medium": 3,
	"high": 4,
	"xhigh": 5,
	"extra_high": 5,
	"max": 6
};
const UNKNOWN_RANK = 7;
/**
* 取强度档名（去空白、小写）的排序权重。未知档返回 UNKNOWN_RANK。
*/
function effortRank(id) {
	return EFFORT_ORDER[id.trim().toLowerCase()] ?? UNKNOWN_RANK;
}
/**
* 从模型声明的推理强度列表里取中间档（设计 §5 纯函数）。
*
* 规则：去空白后按 `none/off < minimal < low/light < medium < high < xhigh/extra_high < max`
* 排序；未知档名在已知之后保持声明顺序（稳定排序）；同 id 去重留首；
* 取 `floor((n-1)/2)`（0 基）；空数组 → undefined。
* 返回的是输入列表里的原始 id（不动大小写）。
*/
function pickMidReasoningEffort(ids) {
	if (ids.length === 0) return void 0;
	const seen = /* @__PURE__ */ new Set();
	const deduped = [];
	for (const id of ids) {
		const key = id.trim().toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		deduped.push(id);
	}
	if (deduped.length === 0) return void 0;
	const sorted = [...deduped].sort((a, b) => {
		return effortRank(a) - effortRank(b);
	});
	return sorted[Math.floor((sorted.length - 1) / 2)];
}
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
* 派发/回退要用的强度选项：查目录取该模型声明的档位列表 → `pickMidReasoningEffort` 取中间档。
* 目录读不到（llm 缺席 / resolveModelInfo 抛错 / 超时 / 无 reasoning 段 / 空档位表）→ `undefined`
* （调用方据此**不出现** `reasoningEffort` 键，按该模型/通道自己的默认走）。
*
* 返回的是模型自己声明的原 id（不动大小写），不是归一后的名字。
*/
async function childReasoningEffortOption(llm, candidate, signal) {
	if (llm === void 0 || typeof llm.resolveModelInfo !== "function") return void 0;
	let info;
	try {
		info = await lookupModelInfo(llm, candidate.provider, candidate.model, signal);
	} catch {
		return;
	}
	if (typeof info !== "object" || info === null) return void 0;
	const reasoning = info.reasoning;
	if (typeof reasoning !== "object" || reasoning === null) return void 0;
	const efforts = reasoning.efforts;
	if (!Array.isArray(efforts)) return void 0;
	return pickMidReasoningEffort(efforts.map((entry) => typeof entry === "object" && entry !== null ? entry.id : void 0).filter((id) => typeof id === "string"));
}

//#endregion
//#region src/collaboration/model-catalog.ts
/**
* 规范化一次 modelCatalog() 结果；形状不对返回 problem='shape'（调用方按「读不到目录」处理）。
* 只读可路由分组（模型数为 0 的提供方不进 groups，宿主已过滤）与 failures，其余字段不关心。
*/
function parseModelCatalog(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return {
		groups: [],
		routableProviders: [],
		failures: [],
		problem: "shape"
	};
	const record = value;
	if (!Array.isArray(record.groups) || !Array.isArray(record.routableProviders)) return {
		groups: [],
		routableProviders: [],
		failures: [],
		problem: "shape"
	};
	const groups = [];
	for (const group of record.groups) {
		if (typeof group !== "object" || group === null || Array.isArray(group)) continue;
		const g = group;
		if (typeof g.id !== "string" || g.id.trim() === "") continue;
		const models = Array.isArray(g.models) ? g.models.filter((m) => typeof m === "object" && m !== null && !Array.isArray(m)) : [];
		groups.push({
			id: g.id,
			name: typeof g.name === "string" ? g.name : void 0,
			models
		});
	}
	return {
		groups,
		routableProviders: record.routableProviders.filter((id) => typeof id === "string"),
		failures: Array.isArray(record.failures) ? record.failures.filter((f) => typeof f === "object" && f !== null && !Array.isArray(f)) : []
	};
}
/** provider 是否在可路由名单里（groups 非空的提供方）。 */
function routable(providers, provider) {
	return providerListed(providers, provider);
}
/**
* 判定核心（唯一口径）：拿预取到的 providers / models 判 present / missing / unlisted。
* 调用方只有拿到 providers 与某 provider 的 models 后才调（派发按级别筛成员时用），
* 判定口径与 judgeListed 一致：provider 不在名单 = unlisted；名单在而模型不在 = missing。
*/
function judgeRoutable(providers, models, provider, model) {
	if (!routable(providers, provider)) return "unlisted";
	if (models === void 0) return "unlisted";
	return models.some((item) => item?.id === model) ? "present" : "missing";
}
/** provider 是否在目录名单里（判定的第一步；带缓存的取数方也用它决定要不要继续查该 provider 的清单）。 */
function providerListed(providers, provider) {
	return providers !== void 0 && providers.some((item) => item?.id === provider);
}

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
/** 预填级别查询（派发与面板用）：某 (provider, model) 的预填级别；provider 精确、model 大小写不敏感。 */
function presetLevel(provider, model) {
	const key = model.trim().toLowerCase();
	const hit = PRESET_INDEX.get(provider)?.get(key);
	if (hit !== void 0) return hit;
	return MODEL_INDEX.get(key);
}
/** 模型级标签的保留 provider 键：一条记录代表「这个模型」，与哪家 provider 提供它无关。 */
const MODEL_WIDE_PROVIDER = "*";
/** 规范化后的模型键（去空白 + 小写）：级别是模型的属性，大小写不该分裂成两条。 */
function modelKey(model) {
	return model.trim().toLowerCase();
}
/**
* 取某个模型的显式档位。先认 (provider, model) 精确项（历史数据、以及按家单独覆盖的场景），
* 再认模型级记录（provider = `*`）——后者正是「同一个模型只设一次、对哪家都生效」的载体。
*/
function explicitLevelFor(provider, model, explicit) {
	const key = modelKey(model);
	const exact = explicit.get(`${provider}\0${key}`) ?? explicit.get(`${provider}\0${model}`);
	if (exact !== void 0) return exact;
	return explicit.get(`${MODEL_WIDE_PROVIDER}\0${key}`) ?? explicit.get(`${MODEL_WIDE_PROVIDER}\0${model}`);
}
/**
* 某级别的预填对，且只返回 provider 在给定名单内的（派发与面板用：没装的提供方不算数）。
* @param level 级别
* @param providers 宿主认识的 provider 名单；省略 = 不限制
*/
function presetPairs(level, providers) {
	const pairs = PRESET_MODEL_LEVELS[level];
	if (providers === void 0) return pairs;
	const allowed = new Set(providers);
	return pairs.filter(([provider]) => allowed.has(provider));
}
/** 生效级别纯函数：显式标签 > 预填 > 默认 medium。 */
function effectiveLevelOf(provider, model, explicit) {
	if (explicit !== null && explicit !== void 0) return {
		provider,
		model,
		level: explicit,
		source: "explicit"
	};
	const preset = presetLevel(provider, model);
	if (preset !== void 0) return {
		provider,
		model,
		level: preset,
		source: "preset"
	};
	return {
		provider,
		model,
		level: "medium",
		source: "default"
	};
}

//#endregion
//#region src/collaboration/role-models.ts
/**
* 一次派发的候选：按 provider+NUL+model 去重（先出现者保留），再用**均匀洗牌**（Fisher–Yates）
* 排成回退链顺序。洗牌后的顺序就是回退链顺序，派发时定死（之后的标签编辑不影响）。
*
* 随机源可注入（deps.random），缺席用 Math.random——只为让测试能钉死排列。
*/
function shuffleCandidates(models, random = Math.random) {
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
	for (let i = deduped.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		if (!Number.isInteger(j) || j < 0 || j > i) continue;
		const tmp = deduped[i];
		deduped[i] = deduped[j];
		deduped[j] = tmp;
	}
	return deduped;
}
/**
* 按权重排出的候选顺序（权重 0 的候选被剔除）。
*
* 用途：取代原来的均匀洗牌——第一个元素就是本次派发用的模型，其余按加权次序留作回退链。
* 权重键：`${provider}\0${modelLower}`（按家），回落到 `\0${modelLower}`（所有家共用）。
* 概率口径：第一个元素被选中的概率 = 它的权重 / 全部候选权重之和。
* random 注入便于测试（取 [0,1)）。
*/
function weightedOrder(models, weights, random = Math.random) {
	const pool = [];
	const seen = /* @__PURE__ */ new Set();
	for (const candidate of models ?? []) {
		const pairKey = `${candidate.provider}\0${candidate.model}`;
		if (seen.has(pairKey)) continue;
		seen.add(pairKey);
		const modelId = candidate.model.trim().toLowerCase();
		const weight = weights.get(`${candidate.provider}\0${modelId}`) ?? weights.get(`\0${modelId}`) ?? 5;
		if (weight <= 0) continue;
		pool.push({
			candidate: {
				provider: candidate.provider,
				model: candidate.model
			},
			weight
		});
	}
	const ordered = [];
	while (pool.length > 0) {
		const total = pool.reduce((sum, item) => sum + item.weight, 0);
		let ticket = random() * total;
		let index = pool.length - 1;
		for (let i = 0; i < pool.length; i++) {
			ticket -= pool[i].weight;
			if (ticket < 0) {
				index = i;
				break;
			}
		}
		ordered.push(pool.splice(index, 1)[0].candidate);
	}
	return ordered;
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
/** 派发方式：spawn 轻装自足新建 / continue 向既有子会话追加。
*  子会话的背景由任务说明、交接单与工作记录传递（子会话自己读记录），不靠继承对话历史。 */
const DISPATCH_MODES = ["spawn", "continue"];
/** 能力级别（英文 id；界面显示高/中/低）。medium 是缺省与退让终点。 */
const DISPATCH_LEVELS = [
	"high",
	"medium",
	"low"
];
/** 宿主 dsh-subagent.startActivation 内部第一行就 spec.signal.throwIfAborted()（非可选，
*  0.2.1 与 0.2.2 皆然），缺 signal 直接 TypeError。优先用调用方 turn 的 exec.signal；
*  缺席时兜底插件级 controller（同 agent-kernel D2），保证任何宿主下都传真实 AbortSignal。 */
const dispatchLifetime = new AbortController();
/** continue 追加要求时拼进任务描述的分隔标记（便于人读、也便于测试断言）。 */
const APPEND_MARKER = "[追加要求]";
/** 级别退让写进分工记录正文的首行说明（记录是用户真正读的地方，不能只靠返回值转述）。 */
const LEVEL_FALLBACK_MARKER = "【级别退让】";
/** 共享任务背景块的标题（所有团队成员共享的那一段）。 */
const TASK_BACKGROUND_HEADING = "## 任务背景（所有团队成员共享）";
/**
* 拼装共享任务背景块（纯函数）：任务树顶层任务的标题 + 完整说明。
*
* 同一任务树的成员拿到的是同一段文字（逐字一致）——它放在初始指令最前面，就是所有成员
* 共享的那块前缀。背景来自顶层任务记录（见 resolveTaskBackground），不是调用方临场拼的。
*/
function formatTaskBackground(input) {
	const body = input.body.trim();
	return [
		TASK_BACKGROUND_HEADING,
		"这是本任务树共享的任务背景：同一任务树的成员拿到的是同一段文字（逐字一致）。先看它，再看你要做的这一件。",
		`顶层任务：${input.title}（taskId：${input.taskId}）`,
		"顶层任务说明（完整）：",
		body === "" ? "（无描述）" : body
	].join("\n");
}
/**
* 沿 parentRecordId 上溯到任务树的顶层任务（parentRecordId 为空的那条），读它的标题与完整说明。
*
* 读不到（记录缺失、坏盘、层级成环）→ 返回 undefined（省略该块，不阻断派发）。
* 任务的父只能是另一个任务（records.ts 的 create 校验），所以上溯路径上的每一跳都是任务记录。
*/
async function resolveTaskBackground(records, rootSessionId, taskId) {
	const seen = /* @__PURE__ */ new Set();
	let current = taskId;
	for (;;) {
		if (seen.has(current)) return void 0;
		seen.add(current);
		let record;
		try {
			record = (await records.read(rootSessionId, current, current)).record;
		} catch {
			return;
		}
		if (record.kind !== "task") return void 0;
		const parent = record.parentRecordId;
		if (parent === void 0) return formatTaskBackground({
			taskId: current,
			title: record.title,
			body: record.body
		});
		current = parent;
	}
}
/**
* 拼装给子会话的初始指令：共享任务背景（可选，最前）+ 公共段（纯函数）。
*
* 方案 B 起职责只进子会话的规则快照（系统提示词唯一 complete 段），初始指令不再附职责正文
* 尾巴；公共段仍包含任务、任务/根会话与报告链要点，同一任务派出的子会话逐字节一致。
*/
function composeDispatchInstruction(input) {
	const lines = [
		"本次任务：",
		input.task,
		"",
		`本任务 taskId：${input.taskId}——你的分工记录与工作报告都挂在这个任务下。`,
		`根会话（rootSessionId）：${input.rootSessionId}——之后每次保存工作记录都必须显式带上它，不要用你自己的会话 ID 充当。`,
		"你的角色与职责在系统提示词的「你的角色与职责」段里，按它行事。",
		"工作资料用记录工具保存（task/assignment/report/summary）；进度、问题与结果按报告链报给上级（worker→Router→用户）。",
		"完成后保存报告记录（标注工作标签），并把结果与产物位置写清楚；不要等待额外系统确认。"
	];
	const head = [];
	const background = input.sharedBackground?.trim() ?? "";
	if (background !== "") head.push(background, "");
	return [...head, ...lines].join("\n");
}
/** 职责要点：职责正文第一段压成一行，超长截断（Agent Society roleDutySummary 同款口径）。 */
function roleDutyGist(description, max = 160) {
	const first = description.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).find((paragraph) => paragraph !== "");
	if (first === void 0) return "";
	const flat = first.replace(/\s+/g, " ").trim();
	const points = Array.from(flat);
	return points.length <= max ? flat : `${points.slice(0, max).join("")}…`;
}
/** continue 追加消息：原文之后附一行「任务 + 职责要点」（单行；Agent Society composeFollowUp 同款）。
*
*  子会话被压缩后可能忘了自己负什么责，职责要点行随每条追加消息重附。任务标题与角色名也压成
*  单行，保证这一行只有一行。不给 duty（反查不到角色）时输出与 B1 之前逐字节相同。
*/
function composeContinueMessage(input) {
	const lines = [
		"同一任务追加要求（已同步进该任务描述），优先续用你已有的上下文；需要补人由 Router 决定。",
		`任务 taskId：${input.taskId}`,
		input.task
	];
	if (input.duty !== void 0) {
		const oneLine = (text) => text.replace(/\s+/g, " ").trim();
		const gist = roleDutyGist(input.duty.description);
		lines.push(`[上下文] 任务：${oneLine(input.taskTitle)}（${input.taskId}）；你的职责：${oneLine(input.duty.roleName)}${gist === "" ? "" : `——${gist}`}`);
	}
	return lines.join("\n\n");
}
/** 构造 router_dispatch 工具定义。 */
function buildDispatchTool(deps) {
	return {
		name: "router_dispatch",
		description: "按角色派发子会话（职责由代码注入子会话的系统提示词；初始指令最前面还有一段所有成员共享的「任务背景」）。传入角色名（须已存在于角色库）、任务内容与派发方式；创建成功自动登记一条分工记录（关联子会话、待处理标签）。归属任务两种给法：给 taskId → 在该任务下派发；省略 taskId → 自动新建一条任务（taskTitle 必填；parentTaskId 可选，新任务作为它的子任务，通常传主任务）。spawn=轻装新建（默认，材料自足，子会话不继承你的对话历史；子会话的背景由任务说明、交接单与工作记录传递，子会话自己读记录）；continue=向既有子会话追加要求（expectedChildId 必填，从该任务的分工记录取；追加要求会自动拼进它归属的任务描述，消息末尾附一行职责要点）。子会话模型可按能力级别自动选（level 参数，高/中/低，不传默认中），或显式指定 provider + model（必须成对提供），或用 models 传入显式模型列表（provider+model 对象数组）；自动选：从宿主可路由目录里该级别的模型（显式标签 > 内置预填 > 默认中）均匀随机选一个，排成回退链；熔断中的模型会被跳过（按提供方+模型逐个记，出错后一段时间内不参与回退），全部熔断时仍照常派；目录里已不存在的模型与额度不足的模型自动跳过（都不作为起点、不进回退链，目录/额度说明块写明）；所选级别没有可路由模型时退到「中」再派（level.fallback 写明原因）；「中」也没有可路由模型时拒绝派发并说明（建任务前拒绝，不留孤儿任务）。显式指定：传 provider + model（提供方 id + 模型 id，取值来自宿主模型目录），校验目录可路由后作为派发首项；失败后回退链去重续接既有按 level 得到的候选；不传则完全按 level 自动选。显式模型列表（models）：provider+model 对象数组，至少 1 项、无上限；与 provider/model 互斥，只在 spawn 生效；列表内按配置权重选首项，其余按同一顺序作为回退链；失败只在列表内回退，不从全局按 level 选候选。推理强度按换过去那个模型自己的中间档给：目录能查到它声明的档位时取中间一档，查不到就不带这一项（按模型/通道自己的默认）。rootSessionId 必须显式传入。",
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
					description: "spawn 新建子会话（默认，轻装不继承对话历史，背景靠任务说明、交接单与记录传递）；continue 向 expectedChildId 指定的既有子会话追加要求，失败不换模式"
				},
				title: {
					type: "string",
					description: "给新建子会话起的标题，去首尾空白后非空、最多 80 个 UTF-8 字节；设置后固定为子会话标题，不被自动生成覆盖。只在 spawn 生效，continue 不接受"
				},
				provider: {
					type: "string",
					description: "模型提供方 id（宿主模型目录里的提供方）；与 model 必须成对提供，只在 spawn 生效；与 models 互斥；不传则按 level 自动选"
				},
				model: {
					type: "string",
					description: "模型 id（该提供方下的模型）；与 provider 必须成对提供，只在 spawn 生效；与 models 互斥；不传则按 level 自动选"
				},
				models: {
					type: "array",
					description: "显式模型列表：provider+model 对象数组（至少 1 项，无上限）；与 provider/model 互斥，只在 spawn 生效；列表内按配置权重选首项、其余按同一顺序回退，失败只在列表内回退，不从全局按 level 选候选",
					items: {
						type: "object",
						additionalProperties: false,
						properties: {
							provider: {
								type: "string",
								description: "模型提供方 id（宿主模型目录里的提供方）"
							},
							model: {
								type: "string",
								description: "模型 id（该提供方下的模型）"
							}
						},
						required: ["provider", "model"]
					}
				},
				level: {
					type: "string",
					enum: [...DISPATCH_LEVELS],
					description: "能力级别：high/medium/low（界面显示 高/中/低），不传默认 medium；只对 spawn 生效。不传 provider/model 时从该级别的候选里均匀随机选一个并自动排成回退链"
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
					titleStatus: {
						type: "object",
						additionalProperties: false,
						description: "请求了 title 时才出现：子会话标题是否已固定；失败只说明原因，不影响派发",
						properties: {
							requested: {
								type: "string",
								description: "去首尾空白后的请求标题"
							},
							applied: {
								type: "boolean",
								description: "是否已设置为固定标题"
							},
							title: {
								type: "string",
								description: "宿主实际保存的标题（设置成功时）"
							},
							reason: {
								type: "string",
								description: "标题未设置的原因（设置失败时）"
							}
						},
						required: ["requested", "applied"]
					},
					model: {
						type: "object",
						additionalProperties: false,
						description: "实际传给子会话的第一个候选（洗牌后的第一项）；候选为空时不出现",
						properties: {
							provider: { type: "string" },
							model: { type: "string" }
						},
						required: ["provider", "model"]
					},
					explicitModel: {
						type: "object",
						additionalProperties: false,
						description: "显式指定的模型（传了 provider + model 或 models 时才出现）：单模型时为首项，回退链去重续接按 level 选出的候选；列表时为列表加权后的实际首项",
						properties: {
							provider: { type: "string" },
							model: { type: "string" }
						},
						required: ["provider", "model"]
					},
					explicitModels: {
						type: "array",
						description: "显式模型列表（传了 models 时才出现）：按配置权重排定的完整顺序，首项即本次派出的模型，其余依次为失败回退链（仅限列表内）",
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
					level: {
						type: "object",
						additionalProperties: false,
						description: "能力级别结果：请求的级别与实际派出的级别（退让时不同，fallback 写明原因与被放弃级的归因）",
						properties: {
							requested: {
								type: "string",
								enum: [...DISPATCH_LEVELS],
								description: "请求级别"
							},
							used: {
								type: "string",
								enum: [...DISPATCH_LEVELS],
								description: "实际派出的级别"
							},
							source: {
								type: "string",
								enum: [
									"explicit",
									"preset",
									"default"
								],
								description: "派出模型生效级别的来源"
							},
							explicit: {
								type: "object",
								additionalProperties: false,
								description: "显式指定的模型（传了 provider + model 或 models 时才出现）：标识本次使用了指定模型，列表时为首项",
								properties: {
									provider: { type: "string" },
									model: { type: "string" }
								},
								required: ["provider", "model"]
							},
							fallback: {
								type: "object",
								additionalProperties: false,
								description: "退到「中」时才有：被放弃那一级（请求级）的原因",
								properties: {
									from: {
										type: "string",
										enum: [...DISPATCH_LEVELS],
										description: "被放弃的级别"
									},
									reason: {
										type: "string",
										enum: ["no-routable", "no-quota-sufficient"]
									},
									skipped: {
										type: "array",
										description: "被放弃级的不可用清单（与顶层 catalog.skipped / quota.skipped 同形状）",
										items: {
											type: "object",
											additionalProperties: false,
											properties: {
												provider: { type: "string" },
												model: { type: "string" },
												cause: {
													type: "string",
													enum: [
														"quota",
														"missing",
														"provider-empty"
													]
												},
												reason: { type: "string" },
												observed: { type: "number" }
											},
											required: [
												"provider",
												"model",
												"cause",
												"reason"
											]
										}
									},
									note: {
										type: "string",
										description: "人可读的一句话说明"
									}
								},
								required: [
									"from",
									"reason",
									"note"
								]
							},
							note: {
								type: "string",
								description: "人可读的一句话说明（没有退让时只描述实际派出的那一档）"
							}
						},
						required: [
							"requested",
							"used",
							"source"
						]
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
								description: "请求级别的全部候选（含退让链上的「中」）额度不足：已忽略额度预判、照常派"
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
			const selection = validateModelSelection(a, mode);
			const requestedTitle = validateDispatchTitle(a.title, mode);
			const explicitModel = selection.kind === "single" ? {
				provider: selection.provider,
				model: selection.model
			} : void 0;
			const explicitModelList = selection.kind === "list" ? selection.models : void 0;
			if (deps.subagents === void 0) throw new CollaborationError("IO_ERROR", "subagents 服务不可用：无法创建子会话（检查宿主装载）");
			const parent = exec?.agent;
			if (parent === void 0) throw new CollaborationError("INVALID_INPUT", "router_dispatch 需要调用方 agent（exec.agent 缺失）");
			const parentSessionId = agentId(parent);
			const execSignal = exec?.signal;
			const signal = execSignal instanceof AbortSignal ? execSignal : dispatchLifetime.signal;
			if (mode === "continue") {
				const childId$1 = nonEmpty(a.expectedChildId, "expectedChildId");
				const owners = (await deps.records.list(rootSessionId, { kind: "assignment" })).filter((row) => (row.sessions ?? []).some((link) => link.sessionId === childId$1));
				if (owners.length === 0) throw new CollaborationError("INVALID_INPUT", `没有登记子会话 ${childId$1} 的分工记录，已停止；用 router_record_list(kind=assignment) 核对 expectedChildId，不得臆造。`);
				if (owners.length > 1) throw new CollaborationError("INVALID_INPUT", `子会话 ${childId$1} 登记在多个分工下（${owners.map((r) => r.taskId).join("、")}），归属不唯一，已停止；请先核对并消除冲突。`);
				const owner = owners[0];
				const taskId$1 = owner.taskId;
				const owned = await deps.records.read(rootSessionId, taskId$1, taskId$1);
				const appended = `${owned.record.body}\n\n${APPEND_MARKER}\n${task}`;
				await deps.records.update(rootSessionId, taskId$1, taskId$1, { body: appended });
				const roleLabel = (owner.sessions ?? []).find((link) => link.sessionId === childId$1)?.label;
				let duty$1;
				if (roleLabel !== void 0) try {
					duty$1 = {
						roleName: roleLabel,
						description: (await deps.roles.read(roleLabel)).description.trim()
					};
				} catch (error) {
					console.warn("[dsh-router] continue: role duty lookup failed, message sent without duty gist:", error instanceof Error ? error.message : String(error));
				}
				const text = composeContinueMessage({
					task,
					taskId: taskId$1,
					taskTitle: owned.record.title,
					duty: duty$1
				});
				try {
					if (!deps.subagents.sendMessage) throw new Error("宿主缺少向子会话投递的能力");
					const messageId = await deps.subagents.sendMessage(parent, childId$1, [{
						type: "text",
						text
					}], { signal });
					deps.slotKeeper?.markActive(childId$1);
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
			const level = a.level === void 0 ? "medium" : a.level;
			if (level !== "high" && level !== "medium" && level !== "low") throw new CollaborationError("INVALID_INPUT", `level 必须是 ${DISPATCH_LEVELS.join(" / ")}`);
			if (deps.sessionRules !== void 0 && (deps.childIds === void 0 || deps.roleDuties === void 0)) throw new CollaborationError("IO_ERROR", "派发已拒绝：会话规则快照依赖缺失（childIds / roleDuties / sessionRules 未装配）");
			let catalog;
			let role;
			let explicitFirst;
			let explicitListSequence;
			const weightMap = /* @__PURE__ */ new Map();
			let weightMapLoaded = false;
			const loadWeights = async () => {
				if (weightMapLoaded) return;
				weightMapLoaded = true;
				try {
					const saved = await deps.modelWeights?.read();
					for (const entry of saved?.entries ?? []) weightMap.set(`${entry.provider}\0${entry.model.trim().toLowerCase()}`, entry.weight);
				} catch {}
			};
			if (explicitModelList !== void 0) {
				catalog = await readDispatchCatalog(deps.modelCatalog, signal);
				if (catalog.problem !== void 0) throw new CollaborationError("INVALID_INPUT", `派发已拒绝：读取宿主模型目录失败（${catalog.problem}），无法校验显式模型列表。请稍后重试，或在模型设置里确认模型目录可用。`);
				const providers = catalog.read.routableProviders.map((id) => ({ id }));
				const invalid = explicitModelList.filter((candidate) => judgeRoutable(providers, catalog.read.groups.find((g) => g.id === candidate.provider)?.models, candidate.provider, candidate.model) !== "present");
				if (invalid.length > 0) throw new CollaborationError("INVALID_INPUT", `派发已拒绝：显式模型列表中的 ${invalid.map((candidate) => `${candidate.provider}/${candidate.model}`).join("、")} 不在宿主可路由目录里（或提供方当前无可用模型）。请核对模型设置或模型目录。`);
				await loadWeights();
				const ordered = weightedOrder(explicitModelList, weightMap, deps.random);
				if (ordered.length === 0) throw new CollaborationError("INVALID_INPUT", "派发已拒绝：显式模型列表内全部模型的权重都不大于 0，没有可派发的候选。");
				explicitListSequence = ordered;
				explicitFirst = ordered[0];
				role = await deps.roles.read(roleName);
			} else if (explicitModel !== void 0) {
				catalog = await readDispatchCatalog(deps.modelCatalog, signal);
				const verdict = judgeRoutable(catalog.read.routableProviders.map((id) => ({ id })), catalog.read.groups.find((g) => g.id === explicitModel.provider)?.models, explicitModel.provider, explicitModel.model);
				if (verdict !== "present") {
					const reason = verdict === "missing" ? "模型不在目录里" : "提供方当前无可用模型（可能已被隐藏）";
					throw new CollaborationError("INVALID_INPUT", `派发已拒绝：显式指定的模型 ${explicitModel.provider}/${explicitModel.model} ${reason}。请核对模型设置或模型目录。`);
				}
				explicitFirst = {
					provider: explicitModel.provider,
					model: explicitModel.model
				};
				role = await deps.roles.read(roleName);
				await loadWeights();
			} else {
				role = await deps.roles.read(roleName);
				catalog = await readDispatchCatalog(deps.modelCatalog, signal);
				await loadWeights();
			}
			const gate = deps.concurrency;
			const explicitLevels = /* @__PURE__ */ new Map();
			try {
				const labels = await deps.modelLevels?.read();
				if (!labels?.problem && !labels?.problemIo) for (const entry of labels?.entries ?? []) explicitLevels.set(`${entry.provider}\0${modelKey(entry.model)}`, entry.level);
			} catch {}
			let views;
			let picked;
			let used;
			let finalSequence;
			let ignoreQuota = false;
			if (explicitModelList !== void 0) {
				finalSequence = explicitListSequence;
				const listView = {
					routable: [],
					quotaSufficient: [],
					catalogView: {
						sequence: [],
						skipped: [],
						allMissing: false,
						allHidden: false
					},
					quotaView: {
						sequence: [],
						skipped: [],
						allSkipped: false
					},
					breakerView: {
						sequence: [],
						skipped: [],
						allTripped: false
					}
				};
				views = [listView];
				picked = {
					view: listView,
					sequence: finalSequence
				};
				used = level;
			} else {
				/** 按权重排序（权重 0 = 永不选）；没有权重表时行为与均匀随机一致。 */
				const order = (models) => weightMap.size === 0 ? shuffleCandidates(models, deps.random) : weightedOrder(models, weightMap, deps.random);
				/** 去掉跑满的 provider；全满时返回空并记下满的家。 */
				const withRoom = (models) => {
					if (gate === void 0) return {
						usable: [...models],
						full: []
					};
					return {
						usable: models.filter((candidate) => gate.hasRoom(candidate.provider)),
						full: [...new Set(models.filter((candidate) => !gate.hasRoom(candidate.provider)).map((candidate) => candidate.provider))]
					};
				};
				const installed = new Set(catalog.read.routableProviders);
				for (const failure of catalog.read.failures) if (failure.id) installed.add(failure.id);
				try {
					const llm = deps.llm?.();
					if (llm?.listProviders) {
						const providers = await withTimeout(Promise.resolve().then(() => llm.listProviders()));
						if (Array.isArray(providers)) {
							for (const provider of providers) if (provider.id) installed.add(provider.id);
						}
					}
				} catch {}
				const members = levelMembers(level, catalog, explicitLevels, installed);
				const chain = level === "medium" ? ["medium"] : [level, "medium"];
				views = [];
				const fullProviders = [];
				let chosen;
				ignoreQuota = false;
				for (let i = 0; i < chain.length; i++) {
					const step = chain[i];
					const view = await filterLevel(i === 0 ? members : levelMembers(step, catalog, explicitLevels, installed), deps, signal, catalog, installed);
					views.push(view);
					if (explicitFirst !== void 0 && view.routable.length === 0) {
						if (i < chain.length - 1) continue;
						chosen = {
							view,
							sequence: []
						};
						break;
					}
					if (view.routable.length === 0) {
						if (i === chain.length - 1) {
							const original = views[0];
							if (original.routable.length > 0) {
								ignoreQuota = true;
								const relaxedOriginal = withRoom(original.routable);
								if (relaxedOriginal.usable.length === 0) {
									if (explicitFirst !== void 0) {
										chosen = {
											view: original,
											sequence: []
										};
										break;
									}
									throw new CollaborationError("INVALID_INPUT", `派发已拒绝：可用的模型所在提供方都已跑满并发上限（${[...new Set(relaxedOriginal.full)].join("、")}）。请等已有子会话结束后重试，或在模型能力级别面板里调高该家的并发数。`);
								}
								chosen = {
									view: original,
									sequence: order(relaxedOriginal.usable)
								};
								break;
							}
							throw new CollaborationError("INVALID_INPUT", rejectMessage(level, views, catalog));
						}
						continue;
					}
					if (view.quotaSufficient.length > 0) {
						const room = withRoom(view.quotaSufficient);
						if (room.usable.length > 0) {
							chosen = {
								view,
								sequence: order(room.usable)
							};
							break;
						}
						if (i < chain.length - 1) {
							fullProviders.push(...room.full);
							continue;
						}
						if (explicitFirst !== void 0) {
							ignoreQuota = true;
							chosen = {
								view,
								sequence: []
							};
							break;
						}
						throw new CollaborationError("INVALID_INPUT", `派发已拒绝：可用的模型所在提供方都已跑满并发上限（${[...new Set(room.full)].join("、")}）。请等已有子会话结束后重试，或在模型能力级别面板里调高该家的并发数。`);
					}
					if (i < chain.length - 1) continue;
					ignoreQuota = true;
					const relaxed = withRoom(view.routable);
					if (relaxed.usable.length === 0) {
						if (explicitFirst !== void 0) {
							chosen = {
								view,
								sequence: []
							};
							break;
						}
						throw new CollaborationError("INVALID_INPUT", `派发已拒绝：可用的模型所在提供方都已跑满并发上限（${[...new Set(relaxed.full)].join("、")}）。请等已有子会话结束后重试，或在模型能力级别面板里调高该家的并发数。`);
					}
					chosen = {
						view,
						sequence: order(relaxed.usable)
					};
					break;
				}
				picked = chosen;
				used = chain[views.indexOf(picked.view)];
				finalSequence = picked.sequence;
				if (explicitFirst !== void 0) finalSequence = [explicitFirst, ...picked.sequence.filter((c) => !(c.provider === explicitFirst.provider && c.model === explicitFirst.model))];
			}
			const isExplicit = (c) => explicitFirst !== void 0 && c.provider === explicitFirst.provider && c.model === explicitFirst.model;
			const rawBreakerView = picked.view.breakerView;
			const breakerView = explicitFirst === void 0 ? rawBreakerView : {
				...rawBreakerView,
				skipped: rawBreakerView.skipped.filter((row) => !isExplicit(row)),
				allTripped: rawBreakerView.allTripped && rawBreakerView.skipped.every(isExplicit) ? false : rawBreakerView.allTripped
			};
			const rawCatalogView = picked.view.catalogView;
			const catalogView = explicitFirst === void 0 ? rawCatalogView : {
				...rawCatalogView,
				skipped: rawCatalogView.skipped.filter((row) => !isExplicit(row))
			};
			const rawQuotaView = picked.view.quotaView;
			const quotaView = explicitFirst === void 0 ? rawQuotaView : {
				...rawQuotaView,
				skipped: rawQuotaView.skipped.filter((row) => !isExplicit(row)),
				allSkipped: rawQuotaView.allSkipped && rawQuotaView.skipped.every(isExplicit) ? false : rawQuotaView.allSkipped
			};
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
			const duties = deps.roleDuties;
			const duty = {
				roleName: role.name,
				description: role.description.trim()
			};
			const sharedBackground = await resolveTaskBackground(deps.records, rootSessionId, taskId);
			const briefing = composeDispatchInstruction({
				task,
				taskId,
				rootSessionId
			});
			const request = {
				prompt: [{
					type: "text",
					text: composeDispatchInstruction({
						task,
						taskId,
						rootSessionId,
						sharedBackground
					})
				}],
				parent,
				maxDepth: 2
			};
			const first = finalSequence[0];
			if (first !== void 0) {
				const catalogFace = deps.modelCatalog?.();
				const effort = await childReasoningEffortOption(catalogFace?.resolveModelInfo ? { resolveModelInfo: catalogFace.resolveModelInfo.bind(catalogFace) } : deps.llm?.(), first, signal);
				request.agentOptions = {
					provider: first.provider,
					model: first.model,
					...effort === void 0 ? {} : { reasoningEffort: effort }
				};
			}
			const release = first === void 0 ? void 0 : gate?.acquire(first.provider);
			let reservedChildId;
			if (deps.childIds !== void 0 && duties !== void 0) try {
				reservedChildId = await deps.childIds.reserve({
					taskId,
					roleName: role.name
				});
			} catch (error) {
				release?.();
				throw new CollaborationError("IO_ERROR", `子会话 ID 预分配失败，已拒绝派发（未创建子会话${createdTask ? await discardCreatedTask(deps, rootSessionId, taskId) : ""}）：${error instanceof Error ? error.message : String(error)}`, { cause: error });
			}
			if (reservedChildId !== void 0 && duties !== void 0) {
				duties.prime(reservedChildId, duty);
				try {
					await duties.bind({
						sessionId: reservedChildId,
						rootSessionId,
						taskId
					});
				} catch (error) {
					release?.();
					await revokeReservedChild(deps, reservedChildId);
					throw new CollaborationError("IO_ERROR", `会话绑定写入失败，已拒绝派发（未创建子会话${createdTask ? await discardCreatedTask(deps, rootSessionId, taskId) : ""}）：${error instanceof Error ? error.message : String(error)}`, { cause: error });
				}
				if (deps.sessionRules !== void 0) {
					const frozen = await deps.sessionRules.freezeChild({
						sessionId: reservedChildId,
						rootSessionId,
						...parentSessionId === "" ? {} : { parentSessionId },
						taskId,
						roleName: role.name,
						description: duty.description
					});
					if (!frozen.ok) {
						release?.();
						await revokeReservedChild(deps, reservedChildId);
						throw new CollaborationError("IO_ERROR", `会话规则快照写入失败，已拒绝派发（未创建子会话${createdTask ? await discardCreatedTask(deps, rootSessionId, taskId) : ""}）：${frozen.message ?? "未知原因"}`);
					}
				}
			}
			let startedActivation;
			try {
				startedActivation = await deps.subagents.startActivation({
					provider: "spawn",
					label: `${role.name}·${taskId}`,
					parent,
					prompt: request.prompt,
					maxDepth: request.maxDepth,
					...request.agentOptions === void 0 ? {} : { agentOptions: request.agentOptions },
					signal,
					delivery: "parent",
					...reservedChildId === void 0 ? {} : { childId: reservedChildId },
					request
				});
			} catch (error) {
				release?.();
				if (reservedChildId !== void 0) await revokeReservedChild(deps, reservedChildId);
				if (createdTask) await discardCreatedTask(deps, rootSessionId, taskId);
				throw error;
			}
			const childId = startedActivation.childId;
			if (reservedChildId !== void 0 && childId !== reservedChildId) {
				release?.();
				if (startedActivation.result !== void 0 && typeof startedActivation.result.catch === "function") startedActivation.result.catch(() => {});
				await revokeReservedChild(deps, reservedChildId);
				const cleanup = createdTask ? await discardCreatedTask(deps, rootSessionId, taskId) : "";
				throw new CollaborationError("IO_ERROR", `子会话 ID 不一致，本次派发已作废：预留 ${reservedChildId}，宿主返回 ${childId}。该会话已启动但本次派发作废，不要把它当成员使用${cleanup}。`);
			}
			let titleStatus;
			if (requestedTitle !== void 0) try {
				if (deps.renameChildTitle === void 0) titleStatus = {
					requested: requestedTitle,
					applied: false,
					reason: "宿主会话标题服务不可用"
				};
				else {
					const renamed = await deps.renameChildTitle(childId, requestedTitle);
					titleStatus = renamed.ok ? {
						requested: requestedTitle,
						applied: true,
						...typeof renamed.title === "string" ? { title: renamed.title } : {}
					} : {
						requested: requestedTitle,
						applied: false,
						reason: renamed.reason
					};
				}
			} catch (error) {
				titleStatus = {
					requested: requestedTitle,
					applied: false,
					reason: error instanceof Error ? error.message : String(error)
				};
			}
			const titleInfo = titleStatus === void 0 ? {} : { titleStatus };
			if (release !== void 0) {
				const pending = startedActivation.result;
				let released = false;
				const releaseOnce = () => {
					if (released) return;
					released = true;
					deps.slotKeeper?.forget(childId);
					release();
				};
				if (pending !== void 0 && typeof pending.then === "function") {
					pending.then(releaseOnce, releaseOnce);
					deps.slotKeeper?.track({
						childId,
						provider: first.provider,
						model: first.model,
						release: releaseOnce
					});
				} else releaseOnce();
			}
			if (first !== void 0 && deps.childModelRuns !== void 0) deps.childModelRuns.set(childId, {
				sequence: finalSequence,
				index: 0,
				phase: "armed",
				rootSessionId,
				taskId,
				roleName: role.name,
				parentSessionId,
				failures: []
			});
			if (reservedChildId === void 0) {
				duties?.prime(childId, duty);
				await bindRoleDuty(deps, childId, rootSessionId, taskId);
			}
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
				note: breakerView.allTripped ? "全部候选处于熔断中，仍按回退链派出" : `跳过了 ${breakerView.skipped.length} 个熔断中的候选`
			} };
			const catalogInfo = catalogView.skipped.length === 0 ? {} : { catalog: {
				skipped: catalogView.skipped,
				...catalogView.allHidden ? { allHidden: true } : {},
				note: catalogFilterNote(catalogView)
			} };
			const quotaInfo = quotaView.skipped.length === 0 && !quotaView.allSkipped ? {} : { quota: {
				...quotaView.skipped.length > 0 ? { skipped: quotaView.skipped } : {},
				...quotaView.allSkipped ? { allSkipped: true } : {},
				note: quotaView.allSkipped ? "全部候选额度不足，已忽略额度预判、照常派" : `额度预判跳过了 ${quotaView.skipped.length} 个额度不足的候选`
			} };
			const fallbackView = explicitFirst === void 0 && used !== level ? views[0] : void 0;
			const levelInfo = buildLevelInfo(level, picked, views, fallbackView, ignoreQuota, explicitLevels, finalSequence, explicitFirst);
			if (explicitModelList !== void 0 && explicitFirst !== void 0) levelInfo.note = `使用显式模型列表派发，首项 ${explicitFirst.provider}/${explicitFirst.model}（失败回退仅限列表内）`;
			const explicitModelInfo = explicitFirst !== void 0 ? { explicitModel: {
				provider: explicitFirst.provider,
				model: explicitFirst.model
			} } : {};
			const explicitModelsInfo = explicitModelList !== void 0 && explicitListSequence !== void 0 ? { explicitModels: explicitListSequence.map((candidate) => ({
				provider: candidate.provider,
				model: candidate.model
			})) } : {};
			const explicitNote = explicitFirst !== void 0 ? explicitModelList !== void 0 && explicitListSequence !== void 0 ? `【显式模型列表】${explicitListSequence.map((candidate) => `${candidate.provider}/${candidate.model}`).join("、")}；本次首项 ${explicitFirst.provider}/${explicitFirst.model}；失败回退仅限列表内（按上述顺序依次切换）。\n\n` : finalSequence.length > 1 ? `【显式指定模型】派发使用 ${explicitFirst.provider}/${explicitFirst.model}，失败后回退到按级别选出的候选。` : `【显式指定模型】派发使用 ${explicitFirst.provider}/${explicitFirst.model}（无其他回退候选）。` : "";
			try {
				const saved = await deps.records.create(rootSessionId, {
					kind: "assignment",
					taskId,
					title: `${role.name}：${task.slice(0, 40)}`,
					body: explicitNote || levelInfo.fallback === void 0 ? `${explicitNote}${explicitNote && levelInfo.fallback !== void 0 ? "\n\n" : ""}${levelInfo.fallback === void 0 ? briefing : `${levelFallbackLine(levelInfo)}\n\n${briefing}`}` : `${levelFallbackLine(levelInfo)}\n\n${briefing}`,
					workLabel: "待处理",
					sessions: [{
						sessionId: childId,
						label: role.name,
						...parentSessionId === "" ? {} : { parentSessionId }
					}]
				});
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
					...explicitModelInfo,
					...explicitModelsInfo,
					level: levelInfo,
					...breakerInfo,
					...catalogInfo,
					...quotaInfo,
					...titleInfo
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					childId,
					taskId,
					createdTask,
					recordError: `子会话已创建（${childId}），但分工记录登记失败：${message}——请用 router_record_create 补记并关联该子会话`,
					...sentModel,
					...explicitModelInfo,
					...explicitModelsInfo,
					level: levelInfo,
					...breakerInfo,
					...catalogInfo,
					...quotaInfo,
					...titleInfo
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
/** 只按本次可路由目录快照求交；额外 provider 名单仅用于不可路由归因。 */
function filterByCatalog(sequence, catalog, installed) {
	const kept = [];
	const skipped = [];
	const providers = catalog.read.routableProviders.map((id) => ({ id }));
	for (const candidate of sequence) {
		const models = catalog.read.groups.find((g) => g.id === candidate.provider)?.models;
		const verdict = judgeRoutable(providers, models, candidate.provider, candidate.model);
		if (verdict === "present") {
			kept.push(candidate);
			continue;
		}
		if (verdict === "missing" || installed.has(candidate.provider)) {
			const reason = verdict === "missing" ? "missing" : "provider-empty";
			skipped.push({
				...candidate,
				reason
			});
			console.log(`[dsh-router] 派发跳过：provider=${candidate.provider} model=${candidate.model} reason=${reason}`);
		}
	}
	return {
		sequence: kept,
		skipped,
		allMissing: kept.length === 0,
		allHidden: kept.length === 0 && skipped.length > 0 && skipped.every((row) => row.reason === "provider-empty")
	};
}
/** 目录读取超时（毫秒）：整份目录逐模型 resolveModelInfo 很贵，5 秒上限（D7）。 */
const CATALOG_READ_TIMEOUT_MS = 5e3;
/**
* 读一次可路由目录（sessionController.modelCatalog()），带 5 秒超时与耗时日志（稳定字段
* ms/providers/models）。读不到（缺席/抛错/形状不对/超时）不抛，返回 problem 由调用方拒绝派发。
*/
async function readDispatchCatalog(face, signal) {
	const started = Date.now();
	const fail = (problem) => ({
		read: {
			groups: [],
			routableProviders: [],
			failures: [],
			problem: "shape"
		},
		ms: Date.now() - started,
		problem
	});
	if (face === void 0) return fail("absent");
	let catalogFace;
	try {
		catalogFace = face();
	} catch {
		return fail("absent");
	}
	if (catalogFace === void 0 || typeof catalogFace.modelCatalog !== "function") return fail("absent");
	let timer;
	const expired = new Promise((_, reject) => {
		timer = setTimeout(() => reject(/* @__PURE__ */ new Error("model catalog read timed out")), CATALOG_READ_TIMEOUT_MS);
		if (typeof timer.unref === "function") timer.unref();
	});
	try {
		const read = parseModelCatalog(await Promise.race([Promise.resolve(catalogFace.modelCatalog()), expired]));
		if (read === void 0 || read.problem === "shape") return fail("shape");
		return {
			read,
			ms: Date.now() - started
		};
	} catch (error) {
		if (signal.aborted) return fail("threw");
		return fail(error instanceof Error && error.message === "model catalog read timed out" ? "timeout" : "threw");
	} finally {
		if (timer !== void 0) clearTimeout(timer);
	}
}
/** 把 CatalogFilter 的 skipped 拍平成可进 level.fallback.skipped 的形状。 */
function flattenCatalogSkipped(view) {
	return view.skipped.map((row) => ({
		provider: row.provider,
		model: row.model,
		reason: row.reason
	}));
}
/**
* 计算某级别 L 的成员并走三道过滤（目录 → 熔断 → 额度）。
* 成员 = 目录中生效级别为 L 的对 ∪ 显式标签为 L 的对 ∪ 预填为 L 的对（预填对只在 provider
* 出现在宿主名单里时才算）。角色围栏不参与派发。
*/
async function filterLevel(candidates, deps, signal, catalog, installed) {
	const catalogView = filterByCatalog(candidates, catalog, installed);
	const breakerView = filterTripped(catalogView.sequence, deps.breakers);
	const quotaView = await filterByQuota(breakerView.sequence, deps.modelQuotas, signal);
	return {
		routable: [...breakerView.sequence],
		quotaSufficient: quotaView.allSkipped ? [] : quotaView.sequence,
		catalogView,
		quotaView,
		breakerView
	};
}
/** 全集按二元组去重后统一计算显式 > 预填 > 默认；整条退让链复用一次标签快照。 */
function levelMembers(level, catalog, explicitLevels, installed) {
	const pairs = /* @__PURE__ */ new Map();
	const add = (provider, model) => {
		pairs.set(`${provider}\0${model}`, {
			provider,
			model
		});
	};
	for (const group of catalog.read.groups) for (const model of group.models) if (typeof model.id === "string") add(group.id, model.id);
	for (const key of explicitLevels.keys()) {
		const [provider, model] = key.split("\0");
		if (provider === MODEL_WIDE_PROVIDER) continue;
		add(provider, model);
	}
	for (const preset of ["high", "low"]) for (const [provider, model] of presetPairs(preset)) if (installed.has(provider)) add(provider, model);
	return [...pairs.values()].filter((pair) => effectiveLevelOf(pair.provider, pair.model, explicitLevelFor(pair.provider, pair.model, explicitLevels)).level === level);
}
/** 构造退让时的 fallback（skipped 合并目录与额度归因）。 */
function buildFallback(from, reason, catalogSkipped, quotaSkipped) {
	const parts = [];
	if (catalogSkipped.length > 0) {
		const hidden = catalogSkipped.filter((r) => r.reason === "provider-empty").map((r) => `${r.provider}/${r.model}`);
		const missing = catalogSkipped.filter((r) => r.reason === "missing").map((r) => `${r.provider}/${r.model}`);
		if (hidden.length > 0) parts.push(`${hidden.join("、")}（提供方可能已被隐藏）`);
		if (missing.length > 0) parts.push(`${missing.join("、")}（不在模型目录里）`);
	}
	if (quotaSkipped.length > 0) parts.push(`额度不足：${quotaSkipped.map((r) => `${r.provider}/${r.model}`).join("、")}`);
	const note = reason === "no-routable" ? `「${fromLabel(from)}」没有可路由的模型${parts.length > 0 ? `（${parts.join("；")}）` : ""}，已退到「中」派发` : `「${fromLabel(from)}」可路由的模型全部额度不足${parts.length > 0 ? `（${parts.join("；")}）` : ""}，已退到「中」派发`;
	return {
		from,
		reason,
		skipped: [...catalogSkipped.map((r) => ({
			...r,
			cause: r.reason
		})), ...quotaSkipped.map((r) => ({
			...r,
			cause: "quota"
		}))],
		note
	};
}
function fromLabel(level) {
	return level === "high" ? "高" : level === "low" ? "低" : "中";
}
/** 级别退让写进分工记录正文的首行说明。 */
function levelFallbackLine(info) {
	if (info.fallback === void 0) return "";
	return `${LEVEL_FALLBACK_MARKER}${info.fallback.note}。`;
}
/** 构造 level 返回值块。 */
function buildLevelInfo(requested, picked, views, fallbackView, ignoreQuota, explicitLevels, finalSequence, explicitFirst) {
	const first = finalSequence[0];
	const effective = first === void 0 ? void 0 : effectiveLevelOf(first.provider, first.model, explicitLevelFor(first.provider, first.model, explicitLevels));
	const source = effective === void 0 ? "default" : effective.source;
	const used = effective === void 0 ? requested : effective.level;
	const info = {
		requested,
		used,
		source,
		...explicitFirst !== void 0 ? { explicit: {
			provider: explicitFirst.provider,
			model: explicitFirst.model
		} } : {},
		note: used === requested ? `按「${fromLabel(used)}」派发` : `已退到「${fromLabel(used)}」派发`
	};
	if (explicitFirst !== void 0) info.note = `使用显式指定的模型 ${explicitFirst.provider}/${explicitFirst.model}`;
	if (fallbackView !== void 0) {
		const catalogSkipped = flattenCatalogSkipped(fallbackView.catalogView);
		const quotaSkipped = fallbackView.quotaView.skipped;
		info.fallback = buildFallback(requested, fallbackView.routable.length === 0 ? "no-routable" : "no-quota-sufficient", catalogSkipped, quotaSkipped);
		info.note = `本次按「${fromLabel(used)}」派发；${info.fallback.note}`;
	} else if (ignoreQuota) info.note = views.length > 1 && used === requested ? `「中」没有可路由模型，已忽略额度预判、按请求级别派发` : `「${fromLabel(used)}」全部额度不足，已忽略额度预判照常派`;
	return info;
}
/** 拒绝派发消息（链上两级都没有可路由候选）。 */
function rejectMessage(requested, views, catalog) {
	const lines = [];
	if (catalog.problem !== void 0) {
		const why = catalog.problem === "absent" ? "宿主 sessionController 未注入，router 取不到模型目录服务" : catalog.problem === "timeout" ? `读取超时（>${CATALOG_READ_TIMEOUT_MS}ms，已等 ${catalog.ms}ms）` : catalog.problem === "threw" ? "读取抛错（宿主 modelCatalog() 拒绝）" : "返回形状不符（缺 groups / routableProviders）";
		lines.push(`派发已拒绝：模型目录为空或当前全部不可路由，已无法创建子会话（这通常是宿主模型目录服务未就绪，而非级别选错；原因：${why}，耗时 ${catalog.ms}ms）。`);
		lines.push("请稍后重试，或在模型设置里确认模型行已接入可路由目录后重试。");
		return lines.join(" ");
	}
	lines.push("派发已拒绝：所选级别及其退让链上没有任何可路由的模型，已无法创建子会话。");
	for (const view of views) {
		const skipped = flattenCatalogSkipped(view.catalogView);
		if (skipped.length === 0) continue;
		const hidden = skipped.filter((r) => r.reason === "provider-empty").map((r) => `${r.provider}/${r.model}`);
		const missing = skipped.filter((r) => r.reason === "missing").map((r) => `${r.provider}/${r.model}`);
		if (hidden.length > 0) lines.push(`提供方当前无可用模型（可能已被隐藏）：${hidden.join("、")}`);
		if (missing.length > 0) lines.push(`模型不在模型目录里：${missing.join("、")}`);
	}
	const routableLevels = [];
	const seen = /* @__PURE__ */ new Set();
	for (const group of catalog.read.groups) for (const model of group.models) {
		if (typeof model.id !== "string") continue;
		const lv = effectiveLevelOf(group.id, model.id, void 0).level;
		if (lv !== requested && lv !== "medium" && !seen.has(lv)) {
			seen.add(lv);
			routableLevels.push(fromLabel(lv));
		}
	}
	if (routableLevels.length > 0) lines.push(`其他级别有可路由模型（${routableLevels.join("、")}），可显式传 level 指定该级别后重试。`);
	lines.push("也可在模型设置里调整能力级别标签，或恢复被隐藏/取消勾选的模型后重试。");
	return lines.join(" ");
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
function agentId(agent) {
	if (typeof agent === "object" && agent !== null && typeof agent.id === "string") return agent.id;
	return "";
}
/** 落盘会话绑定（跨重启仍能反查角色，也是「是不是子会话」的判据）。失败只告警：子会话已经启动，不能因绑定失败翻脸。 */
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
/**
* 启动前绑定失败或启动失败时，清理本次自动新建的任务记录（调用方传进来的任务不动）。
* 清理失败只告警、不掩盖原始错误；返回拼进拒绝原因的短语，让模型知道任务记录留没留。
*/
async function discardCreatedTask(deps, rootSessionId, taskId) {
	const removeTask = deps.records.removeTask;
	if (removeTask === void 0) {
		console.warn("[dsh-router] record store cannot discard the task created by a refused dispatch:", taskId);
		return "；本次自动新建的任务记录未清理";
	}
	try {
		await removeTask.call(deps.records, rootSessionId, taskId);
		return "；本次自动新建的任务记录已清理";
	} catch (error) {
		console.warn("[dsh-router] discarding the task created by a refused dispatch failed:", error instanceof Error ? error.message : String(error));
		return "；本次自动新建的任务记录未清理";
	}
}
/**
* 撤销本次预留的子会话 ID：清掉职责预热与本进程写下的会话绑定，只动这一个 ID；
* 序号不回退（发号器已落盘）。撤销失败只告警——不掩盖原始错误。
*/
async function revokeReservedChild(deps, sessionId) {
	const duties = deps.roleDuties;
	if (duties?.unbind === void 0) {
		if (duties !== void 0) console.warn("[dsh-router] role duty service cannot revoke a reserved session:", sessionId);
	} else try {
		await duties.unbind(sessionId);
	} catch (error) {
		console.warn("[dsh-router] revoking reserved child failed:", error instanceof Error ? error.message : String(error));
	}
	if (deps.sessionRules !== void 0) try {
		await deps.sessionRules.remove(sessionId);
	} catch (error) {
		console.warn("[dsh-router] removing reserved child rules failed:", error instanceof Error ? error.message : String(error));
	}
}
/** 校验 models 数组的一项：只允许 provider/model 两个非空字符串字段。 */
function parseExplicitModelItem(value, index) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CollaborationError("INVALID_INPUT", `models[${index}] 必须是 {provider, model} 对象`);
	const record = value;
	if (Object.keys(record).some((key) => key !== "provider" && key !== "model")) throw new CollaborationError("INVALID_INPUT", `models[${index}] 只能包含 provider 与 model 两个字段`);
	return {
		provider: nonEmpty(record.provider, `models[${index}].provider`).trim(),
		model: nonEmpty(record.model, `models[${index}].model`).trim()
	};
}
/** 标题最多占 80 个 UTF-8 字节，与宿主默认标题预算一致。 */
const MAX_DISPATCH_TITLE_BYTES = 80;
/** 校验固定子会话标题：未提供则略过；只在 spawn 生效；按 UTF-8 字节计长，不自行截断。 */
function validateDispatchTitle(value, mode) {
	if (value === void 0) return void 0;
	if (mode === "continue") throw new CollaborationError("INVALID_INPUT", "title 只在 spawn 生效，continue 模式不接受（向既有子会话追加要求不能改标题）");
	if (typeof value !== "string") throw new CollaborationError("INVALID_INPUT", "title 必须是字符串");
	const title = value.trim();
	if (title === "") throw new CollaborationError("INVALID_INPUT", "title 去首尾空白后不能为空");
	if (Buffer.byteLength(title, "utf8") > MAX_DISPATCH_TITLE_BYTES) throw new CollaborationError("INVALID_INPUT", `title 最多 ${MAX_DISPATCH_TITLE_BYTES} 个 UTF-8 字节（当前 ${Buffer.byteLength(title, "utf8")} 字节），请截短后重试`);
	return title;
}
/**
* 校验显式模型选择：provider + model 必须成对；models 为非空对象数组、项内字段非空、无重复项；
* models 与 provider/model 互斥；两者都只在 spawn 生效（continue 携带则拒绝）。
* 全部校验都在任何副作用之前完成。
*/
function validateModelSelection(args, mode) {
	const hasProvider = args.provider !== void 0;
	const hasModel = args.model !== void 0;
	if (args.models !== void 0) {
		if (mode === "continue") throw new CollaborationError("INVALID_INPUT", "models 只在 spawn 生效，continue 模式不接受（向既有子会话追加要求不能改模型）");
		if (hasProvider || hasModel) throw new CollaborationError("INVALID_INPUT", "models 与 provider/model 互斥，不能同时提供");
		if (!Array.isArray(args.models)) throw new CollaborationError("INVALID_INPUT", "models 必须是 {provider, model} 对象数组");
		if (args.models.length === 0) throw new CollaborationError("INVALID_INPUT", "models 至少需要 1 个模型（空数组不接受）");
		const models = [];
		const seen = /* @__PURE__ */ new Set();
		for (let i = 0; i < args.models.length; i++) {
			const item = parseExplicitModelItem(args.models[i], i);
			const key = `${item.provider}\0${modelKey(item.model)}`;
			if (seen.has(key)) throw new CollaborationError("INVALID_INPUT", `models 中存在重复项：${item.provider}/${item.model}`);
			seen.add(key);
			models.push(item);
		}
		return {
			kind: "list",
			models
		};
	}
	if (!hasProvider && !hasModel) return { kind: "none" };
	if (mode === "continue") throw new CollaborationError("INVALID_INPUT", "provider/model 只在 spawn 生效，continue 模式不接受（向既有子会话追加要求不能改模型）");
	if (!hasProvider || !hasModel) throw new CollaborationError("INVALID_INPUT", "provider 和 model 必须成对提供（都传或都不传）");
	return {
		kind: "single",
		provider: nonEmpty(args.provider, "provider"),
		model: nonEmpty(args.model, "model")
	};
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
* 选范围：全量交接——第一个非系统消息节点（原始任务消息，保留）之后 → 当前回合开始之前，
* 只含已闭合回合；旧交接单一并进范围被取代。终点按配对回退。没有可压的新内容返回 null
* （第一轮 / 范围里只有旧交接单，别原样自我替换）。
*/
function findCompactRange(session, balancedBefore) {
	const nodes = session.surface.nodes;
	if (nodes.length === 0) return null;
	let startIndex = 0;
	while (startIndex < nodes.length && isSystemMessageEvent(eventAt(session, nodes[startIndex]))) startIndex += 1;
	if (startIndex >= nodes.length) return null;
	if (!isCheckpointEvent(eventAt(session, nodes[startIndex]))) startIndex += 1;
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
	const shadowedSeqs = nodes.slice(startIndex, endIndex + 1);
	let sinceCheckpointSeq = null;
	let hasNewContent = false;
	for (const seq of shadowedSeqs) if (isCheckpointEvent(eventAt(session, seq))) sinceCheckpointSeq = seq;
	else hasNewContent = true;
	if (!hasNewContent) return null;
	return {
		startSeq: nodes[startIndex],
		endSeq: nodes[endIndex],
		shadowedSeqs,
		sinceCheckpointSeq
	};
}
/** brief 四点对应的小节标题（设计 §6 口径：原始目标 / 后续仍然有效的要求；缺的分点省略）。 */
const BRIEF_ORIGINAL_HEADING = "## 原始目标";
const BRIEF_REQUIREMENTS_HEADING = "## 后续仍然有效的要求";
/**
* 渲染 brief：originalRequirement + motivation/process 进「原始目标」，spec 进
* 「后续仍然有效的要求」。没提供的分点直接省略，整段没东西就整节省略。
*/
function renderBriefSections(brief) {
	const lines = [];
	const original = typeof brief?.originalRequirement === "string" ? brief.originalRequirement.trim() : "";
	const motivation = typeof brief?.motivation === "string" ? brief.motivation.trim() : "";
	const process$1 = typeof brief?.process === "string" ? brief.process.trim() : "";
	if (original !== "" || motivation !== "" || process$1 !== "") {
		lines.push(BRIEF_ORIGINAL_HEADING);
		if (original !== "") lines.push(original);
		if (motivation !== "") lines.push(`- 为什么要做：${motivation}`);
		if (process$1 !== "") lines.push(`- 形成过程：${process$1}`);
		lines.push("");
	}
	const spec = typeof brief?.spec === "string" ? brief.spec.trim() : "";
	if (spec !== "") lines.push(BRIEF_REQUIREMENTS_HEADING, spec, "");
	return lines;
}
/**
* 渲染交接单正文。确定性纯函数：相同记录 → 逐字相同。
* 任务每个一行（状态、标题、taskId、子会话、最近报告），**不复制任务正文**。
* notes 进「关键结论 / 已确认的决定 / 未决问题」，空则省略该节。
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
		const parts = [`taskId：${task.taskId}`];
		if (task.sessions.length > 0) parts.push(`子会话：${task.sessions.map((s) => `${s.label}=${s.sessionId}`).join("、")}`);
		if (task.latestReportTitle !== void 0 && task.latestReportTitle !== "") parts.push(`最近报告：${task.latestReportTitle}`);
		const lines$1 = [`${indent}- [${task.workLabel}] ${task.title}（${parts.join("；")}）`];
		for (const child of byParent.get(task.taskId) ?? []) lines$1.push(...renderTask(child, depth + 1));
		return lines$1;
	};
	const taskLines = roots.flatMap((task) => renderTask(task, 0));
	const notes = input.notes.map((note) => note.trim()).filter((note) => note !== "");
	const lines = [
		SUMMARY_OPEN_TAG,
		"# 交接单",
		"这是前一段对话的交接单，取代了之前全部对话（含更早的交接单）。",
		"把它当作已确立的背景，不要复述、不要确认；直接从后面的消息继续。",
		"",
		...renderBriefSections(input.brief),
		`## 任务（共 ${String(tasks.length)} 条）`,
		...taskLines.length === 0 ? ["（没有任务记录）"] : taskLines,
		""
	];
	if (notes.length > 0) lines.push("## 关键结论 / 已确认的决定 / 未决问题", ...notes.map((note) => `- ${note}`), "");
	if (typeof input.rootSessionId === "string" && input.rootSessionId !== "") lines.push("## 必要引用", `- rootSessionId：${input.rootSessionId}`, "");
	lines.push("## 下一步", "- 查记录用 router_record_list / router_record_read（工作记录不自动注入上下文）。", "- 追加需求：router_record_list(taskId, kind=assignment) 查子会话 → router_dispatch(mode=continue, expectedChildId=…)。", "- 同一会话继续：会话 ID、rootSessionId、子会话树、工作记录都没变，不需要重新组队；要完整记录正文用 router_record_read。", SUMMARY_CLOSE_TAG);
	return lines.join("\n");
}
function isCjkIdeograph(codePoint) {
	return codePoint >= 13312 && codePoint <= 19903 || codePoint >= 19968 && codePoint <= 40959 || codePoint >= 63744 && codePoint <= 64255 || codePoint >= 131072 && codePoint <= 191471 || codePoint >= 196608 && codePoint <= 205743;
}
/** 本地估算：CJK 统一表意字符按 1 token，其余字符每 4 个计 1（不足 4 进 1）。 */
function estimateCjk4(text) {
	let cjk = 0;
	let other = 0;
	for (const ch of text) if (isCjkIdeograph(ch.codePointAt(0))) cjk += 1;
	else other += 1;
	return cjk + Math.ceil(other / 4);
}
/** 优先用宿主 tokenMeter；拿不到或调用失败退回 cjk-4（两种算法不混用）。 */
function pickEstimator(tokenMeter) {
	if (typeof tokenMeter?.estimateMessage === "function") try {
		const fn = (text) => Number(tokenMeter.estimateMessage({
			role: "user",
			content: [{
				type: "text",
				text
			}]
		}));
		const probe = fn("a");
		if (Number.isFinite(probe) && probe > 0) return {
			kind: "meter",
			estimate: fn
		};
	} catch {}
	return {
		kind: "cjk-4",
		estimate: estimateCjk4
	};
}
/** 被遮蔽节点的近似文本（JSON 序列化；只用于估算，不写进上下文）。 */
function shadowedText(session, seqs) {
	const parts = [];
	for (const seq of seqs) {
		const event = eventAt(session, seq);
		if (event === void 0) continue;
		try {
			parts.push(JSON.stringify(event.data ?? ""));
		} catch {
			parts.push(String(event.data ?? ""));
		}
	}
	return parts.join("\n");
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
		description: "自交接（自己交给自己）：把本会话此前的全部工作对话（含更早的交接单）一次性替换成一份**交接单**（主会话用；由你决定何时调）。范围：旧交接单一并被取代，当前这轮（含本次调用）一个字不动；工具调用/结果不会被切开。内容：从工作记录生成的任务列表（每条任务的状态、一句目标、子会话、最近报告；子任务挂在父任务下）+ 需求背景四点（brief：用户的原始需求 / 为什么要做 / 任务形成过程 / 任务的规范化说明——能写就写、不掌握可留空，不强求四点全有）+ 你用 notes 附上的关键决策 / 未决事项。它不花一次模型调用、不调宿主摘要器；被换掉的对话被这份交接单原位取代，之后每步都能看到。调完同一会话继续：会话 ID、rootSessionId、子会话树、工作记录都不变，不需要重新组队。什么时候调：阶段结束、进入新阶段、或上下文明显变长时；连续几轮拷问/讨论尘埃落定之后也可以——可反复调，每次都是把此前全部历史加旧交接单换成新的一份。缩减比例不足 50%（估算）时返回 compacted:false，不写 surface。调之前先把关键决策写进任务描述（router_record_update）——记录是交接单的来源，对话里没进记录的东西只有 notes 能带走。返回 compacted:false 表示没有可压的新内容（刚交接完且没有新内容 / 当前是第一轮），不是错误。",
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
					description: "可选：关键决策 / 发现 / 用户纠正 / 未决事项，每条一句。记录里没有的对话结论靠它带走。"
				},
				brief: {
					type: "object",
					additionalProperties: false,
					description: "可选：需求背景四点说明，写进交接单「需求背景 / 形成过程」一节。能写就写、不掌握可留空（不写），不强求四点全有；哪点留空哪点就不出现，整份不传则整节省略。",
					properties: {
						originalRequirement: {
							type: "string",
							description: "用户的原始需求是什么（可留空）"
						},
						motivation: {
							type: "string",
							description: "有没有说过为什么要做这个任务（可留空）"
						},
						process: {
							type: "string",
							description: "中间经过了什么样的大致过程，形成了这个任务（可留空）"
						},
						spec: {
							type: "string",
							description: "这个任务的规范化说明是什么（可留空）"
						}
					}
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
						description: "compacted=false 时：为什么没有可压的新内容"
					},
					compactionId: { type: "string" },
					checkpointSeq: {
						type: "number",
						description: "落地的那条交接单消息的 seq"
					},
					startSeq: { type: "number" },
					endSeq: { type: "number" },
					shadowedCount: {
						type: "number",
						description: "被遮蔽的 surface 节点数"
					},
					estimatedReduction: {
						type: "number",
						description: "估算缩减比例（1 - 交接单估算 / 被遮段估算；不足 0.5 不落地）"
					},
					estimate: {
						type: "string",
						enum: ["meter", "cjk-4"],
						description: "缩减估算算法"
					},
					sinceCheckpointSeq: {
						type: "number",
						description: "被取代范围里最近一份旧交接单的 seq；缺席 = 范围里没有旧交接单"
					},
					taskCount: { type: "number" },
					checkpoint: {
						type: "string",
						description: "写进去的交接单正文（原样；下一步在被替换的 user/message 里也能看到它）"
					}
				},
				required: ["compacted"]
			},
			render: (_args, value) => {
				const v = value;
				if (v.compacted !== true) return [{
					type: "text",
					text: `未交接：${v.reason ?? "没有可压的新内容"}`
				}];
				return [{
					type: "text",
					text: `已交接 ${String(v.shadowedCount)} 个节点、任务 ${String(v.taskCount)} 条（交接单已原位取代此前对话；估算算法 ${String(value.estimate ?? "unknown")}）。`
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
			let brief;
			if (a.brief !== void 0) {
				const raw = a.brief;
				if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new CollaborationError("INVALID_INPUT", "brief 必须是对象（四个可选字符串字段）");
				const source = raw;
				const parsed = {};
				for (const key of [
					"originalRequirement",
					"motivation",
					"process",
					"spec"
				]) {
					const value = source[key];
					if (value !== void 0 && typeof value !== "string") throw new CollaborationError("INVALID_INPUT", `brief.${key} 必须是字符串（不掌握就留空或不写）`);
					if (typeof value === "string") parsed[key] = value;
				}
				brief = parsed;
			}
			const session = sessionOf(exec);
			const range = findCompactRange(session, balancedBefore);
			if (range === null) return {
				compacted: false,
				reason: "没有可压的新内容：范围里只有旧交接单（刚交接完、没有新增已闭合内容），或当前是第一轮"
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
				brief,
				rootSessionId
			});
			const estimator = pickEstimator(deps.tokenMeter);
			const beforeTokens = estimator.estimate(shadowedText(session, range.shadowedSeqs));
			const afterTokens = estimator.estimate(text);
			const reduction = beforeTokens > 0 ? 1 - afterTokens / beforeTokens : 0;
			if (reduction < .5) {
				const percent = Math.round(reduction * 1e4) / 100;
				return {
					compacted: false,
					reason: `缩减比例不足 50%（估算 ${String(percent)}%，算法 ${estimator.kind}）：不落地交接单`,
					estimatedReduction: Math.round(reduction * 1e4) / 1e4,
					estimate: estimator.kind
				};
			}
			const compactionId = CompactionId(uuid());
			session.append("compaction/start", {
				turn: null,
				compactionId
			}, { surfaceOp: "append" });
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
				session.append("compaction/end", {
					turn: null,
					compactionId
				}, { surfaceOp: "append" });
				return {
					compacted: true,
					compactionId,
					checkpointSeq: landed.seq,
					startSeq: range.startSeq,
					endSeq: range.endSeq,
					shadowedCount: range.shadowedSeqs.length,
					sinceCheckpointSeq: range.sinceCheckpointSeq ?? void 0,
					taskCount: lines.length,
					estimatedReduction: Math.round(reduction * 1e4) / 1e4,
					estimate: estimator.kind,
					checkpoint: text
				};
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				try {
					session.append("compaction/end", {
						turn: null,
						compactionId,
						error: detail
					}, { surfaceOp: "append" });
				} catch {}
				throw new CollaborationError("IO_ERROR", `交接落地失败（锁已闭合）：${detail}`, { cause: error });
			}
		}
	};
}

//#endregion
//#region src/collaboration/open-session.ts
/** 新会话固定用的预设 id（Router 主会话）。 */
const ROUTER_AGENT_PRESET = "dsh-router";
/** 弹窗问题的稳定 id（回答按 id 路由，不随文案变）。 */
const QUESTION_ID = "open-new-session";
/** 弹窗问题的逐字文案（设计修订版 §3，<title> 换成传入标题）。 */
function formatQuestionText(title) {
	return `这个请求与当前任务无关：${title}。要新开一个会话来处理吗？`;
}
/** 弹窗问题详情里用户原话的前缀与截断字数（详情只附原话前 200 字，不带理由）。 */
const QUESTION_DETAIL_PREFIX = "用户原话：";
const QUESTION_DETAIL_LIMIT = 200;
/** 弹窗选项逐字文案（只有两个，不提供「就在本会话做」）。 */
const OPTION_OPEN = "新开会话";
const OPTION_DECLINE = "先不做";
/** 分流留痕记录的标题（设计修订版 §5，固定）。 */
const TRACE_TITLE = "已分流到新会话";
/** 参数上限（设计修订版 §1）。 */
const TITLE_MAX = 120;
const UTTERANCE_MAX = 2e4;
const REASON_MAX = 1e3;
/**
* 拼投给新会话的第一条消息（纯函数）：按设计修订版 §3 的原文——来源说明两句同一行
* （句末冒号）、一个空行、用户原话（逐字），不多出空行。
*/
function formatOpeningMessage(input) {
	return `这是从另一个 Router 会话转来的需求（来源会话：${input.sourceSessionId}）。下面空行之后是用户的原话，请把它当作新任务处理：\n\n${input.utterance}`;
}
/**
* 弹窗问题详情（纯函数）：只附原话前 200 字（超长加省略号），不加判断理由那一行、
* 不对原话做 trim（设计修订版 §3）。
*/
function formatQuestionDetail(input) {
	const chars = Array.from(input.utterance);
	return `${QUESTION_DETAIL_PREFIX}${chars.length <= QUESTION_DETAIL_LIMIT ? input.utterance : `${chars.slice(0, QUESTION_DETAIL_LIMIT).join("")}…`}`;
}
/**
* 把一次用户回答归成 OpenChoice（纯函数）。判定规则（设计修订版 §2/§3）：
* - 自定义文字（custom 非空白）→ 'custom'（只作附言转述，不当成「新开会话」）；
* - 选中含「新开会话」→ 'opened'；
* - 选中「先不做」→ 'declined'；
* - selected 为空且没有自定义文字（含未答）→ 'skipped'。
*/
function classifyChoice(answer) {
	if (answer === void 0) return "skipped";
	if (typeof answer.custom === "string" && answer.custom.trim() !== "") return "custom";
	const selected = Array.isArray(answer.selected) ? answer.selected : [];
	if (selected.includes(OPTION_OPEN)) return "opened";
	if (selected.includes(OPTION_DECLINE)) return "declined";
	return "skipped";
}
/** 分流留痕记录的正文（设计修订版 §5：新会话号、原话、理由、来源会话号；未送达加行）。 */
function formatTraceBody(input) {
	const lines = [
		`新会话：${input.newSessionId}`,
		`用户原话：${input.utterance}`,
		`判断理由：${input.reason}`,
		`来源会话：${input.sourceSessionId}`
	];
	if (!input.promptAccepted) lines.push("原话未送达");
	return lines.join("\n");
}
/**
* 判定新会话建在哪（设计修订版 §1/§2）：工作区服务可用、且恰好一个工作区的成员含当前
* 会话号 → 只传 workspaceId；否则有 cwd（当前会话的 exec.agent.session.header.cwd）→ 只传
* cwd；两样都没有 → 空对象（调用方据此返回 NO_CWD，不弹窗不建会话）。命中多个工作区按传
* cwd 处理；工作区服务没注入、或 list() 抛错（查不到工作区）时都按「不在工作区」处理、走 cwd。
*/
function resolveLocation(exec, workspaceRegistry) {
	const sessionId = exec?.agent?.id;
	if (typeof sessionId === "string" && sessionId !== "" && workspaceRegistry !== void 0) try {
		const members = workspaceRegistry.list().filter((ws) => ws.sessionIds.includes(sessionId));
		if (members.length === 1) return { workspaceId: members[0].id };
	} catch (error) {
		console.warn("[dsh-router] open-session workspaceRegistry.list failed (fallback to cwd):", error instanceof Error ? error.message : String(error));
	}
	const cwd = exec?.agent?.session?.header?.cwd;
	if (typeof cwd === "string" && cwd !== "") return { cwd };
	return {};
}
/**
* 分流留痕挂到哪条任务（设计修订版 §5 三级）：
* 1. 活跃任务（workLabel 不是「已报告」）里 updatedAt 最新的一条（时间相同按 id 排）；
* 2. 没有活跃任务 → 全部任务里 updatedAt 最新的一条；
* 3. 完全没有任务 → undefined（不凭空建任务，recorded 为 false）。
*/
async function resolveTraceTaskId(records, rootSessionId) {
	const tasks = await records.list(rootSessionId, { kind: "task" });
	const latest = (rows) => {
		return [...rows].sort((left, right) => right.updatedAt - left.updatedAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))[0]?.taskId;
	};
	const active = tasks.filter((task) => task.workLabel !== "已报告");
	return latest(active.length > 0 ? active : tasks);
}
/**
* 写分流留痕（设计修订版 §5）：挂靠三级（活跃任务 updatedAt 最新 → 全部任务 updatedAt 最新 →
* 无任务不记）。写记录失败（含读任务列表抛错）不致命：recorded 为 false、recordError 带原因，
* 会话号与 promptAccepted 照常返回。
*/
async function writeTrace(deps, currentSessionId, newSessionId, utterance, reason, promptAccepted) {
	let targetTaskId;
	try {
		targetTaskId = await resolveTraceTaskId(deps.records, currentSessionId);
	} catch (error) {
		return {
			recorded: false,
			recordError: `读取任务列表失败：${error instanceof Error ? error.message : String(error)}`
		};
	}
	if (targetTaskId === void 0) return {
		recorded: false,
		recordError: "当前没有任何任务可挂靠，分流留痕未写入"
	};
	try {
		return {
			recorded: true,
			recordId: (await deps.records.create(currentSessionId, {
				kind: "report",
				taskId: targetTaskId,
				title: TRACE_TITLE,
				body: formatTraceBody({
					newSessionId,
					utterance,
					reason,
					sourceSessionId: currentSessionId,
					promptAccepted
				}),
				workLabel: "已报告",
				sessions: [{
					sessionId: newSessionId,
					label: "分流到的新会话"
				}]
			})).record.id
		};
	} catch (error) {
		return {
			recorded: false,
			recordError: error instanceof Error ? error.message : String(error)
		};
	}
}
/**
* 构造 router_open_session 工具定义。
*
* 执行顺序（设计修订版 §4，前八个错误码在弹窗前抛出 → 不留会话）：
*  1. 校验参数（title/utterance/reason 必填且非空、长度上限）→ INVALID_INPUT；
*  2. 判角色：拿不到调用方 → NO_AGENT；kind() child → NOT_ROOT、unknown → KIND_UNKNOWN（都不弹窗不建会话）；
*  3. 确认 userQuestions 在 → NO_QUESTIONS；sessionController 在 → NO_CONTROLLER；
*  4. 定位置（resolveLocation）→ 两样都读不到 → NO_CWD；
*  5. 弹窗 ask → 用户选「先不做」/自定义/跳过 → 不建会话，返回 opened:false；ask 抛错 → ASK_FAILED；
*  6. 弹窗后、create 前再查 signal → 中止返回 dismissed（此时还没建会话）；
*  7. create → CREATE_FAILED；
*  8. create 后再查 signal → 中止/中止抛错：会话已建、原话没投 → 如实返回会话号、promptAccepted:false；
*  9. rename 标题 → titled:false（标题失败不致命，回传入标题）；
* 10. prompt（新 requestId = randomUUID，投原文）→ 投失败如实返回会话号、promptAccepted:false；
* 11. records 写分流留痕 → recorded:false + recordError 不致命；
* 12. 返回 opened:true（jumped:false）。
*/
function buildOpenSessionTool(deps) {
	return {
		name: "router_open_session",
		description: "把与当前任务无关的用户请求分流到一个新开的 Router 会话：调用即弹宿主原生提问浮窗（只有「新开会话」「先不做」两个选项），用户选「新开会话」就立即新建一个独立的 Router 根会话（同预设、同目录或同工作区），把用户原话发给它开工。传入：title（新会话标题，≤120 字）、utterance（用户原话，逐字照抄，≤2万）、reason（判断「与当前任务无关」的理由，≤1000）。返回：opened:false 时带 choice（declined/custom/dismissed/skipped）；opened:true 时带新会话 sessionId 与标题，jumped 恒为 false（宿主不支持让插件切会话，请把会话号与标题告诉用户、指引从会话列表或工作台记录打开）。只在确定请求与当前任务无关时调用；拿不准先在对话里用文字问一句，不要弹窗。",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				title: {
					type: "string",
					description: "新会话标题（≤120 字，非空）"
				},
				utterance: {
					type: "string",
					description: "用户原话（逐字照抄，≤2万字，非空）"
				},
				reason: {
					type: "string",
					description: "判断「与当前任务无关」的理由（≤1000 字，非空）"
				}
			},
			required: [
				"title",
				"utterance",
				"reason"
			]
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					opened: { type: "boolean" },
					choice: {
						type: "string",
						enum: [
							"declined",
							"custom",
							"dismissed",
							"skipped"
						]
					},
					custom: { type: "string" },
					sessionId: { type: "string" },
					title: { type: "string" },
					titled: { type: "boolean" },
					promptAccepted: { type: "boolean" },
					recordId: { type: "string" },
					recorded: { type: "boolean" },
					recordError: { type: "string" },
					jumped: { type: "boolean" }
				},
				required: ["opened"]
			},
			render: (_args, value) => [{
				type: "text",
				text: JSON.stringify(value)
			}]
		},
		async execute(args, exec) {
			if (typeof args !== "object" || args === null || Array.isArray(args)) throw new CollaborationError("INVALID_INPUT", "参数必须是对象");
			const a = args;
			const title = typeof a.title === "string" ? a.title.trim() : "";
			const utterance = typeof a.utterance === "string" ? a.utterance : "";
			const reason = typeof a.reason === "string" ? a.reason.trim() : "";
			if (title === "") throw new CollaborationError("INVALID_INPUT", "title 必须是非空字符串");
			if (utterance.trim() === "") throw new CollaborationError("INVALID_INPUT", "utterance 必须是非空字符串（用户原话逐字照抄）");
			if (reason === "") throw new CollaborationError("INVALID_INPUT", "reason 必须是非空字符串");
			if (Array.from(title).length > TITLE_MAX) throw new CollaborationError("INVALID_INPUT", `title 超过 ${TITLE_MAX} 字`);
			if (Array.from(utterance).length > UTTERANCE_MAX) throw new CollaborationError("INVALID_INPUT", `utterance 超过 ${UTTERANCE_MAX} 字`);
			if (Array.from(reason).length > REASON_MAX) throw new CollaborationError("INVALID_INPUT", `reason 超过 ${REASON_MAX} 字`);
			const execFace = exec ?? {};
			const signal = execFace.signal instanceof AbortSignal ? execFace.signal : void 0;
			const agent = execFace.agent;
			const currentSessionId = typeof agent?.id === "string" ? agent.id : "";
			if (currentSessionId === "") throw new CollaborationError("NO_AGENT", "拿不到调用方会话：无法确认由哪个会话分流");
			const kind = deps.kindOf === void 0 ? "unknown" : deps.kindOf(currentSessionId);
			if (kind === "child") throw new CollaborationError("NOT_ROOT", "只有 Router 会话能分流新任务");
			if (kind === "unknown") throw new CollaborationError("KIND_UNKNOWN", "这次没能确认会话身份，请重试");
			const userQuestions = deps.faces.userQuestions;
			const sessionController = deps.faces.sessionController;
			const workspaceRegistry = deps.faces.workspaceRegistry;
			if (userQuestions === void 0) throw new CollaborationError("NO_QUESTIONS", "宿主提问浮窗服务不可用：无法弹出「新开会话」确认");
			if (sessionController === void 0) throw new CollaborationError("NO_CONTROLLER", "宿主会话控制器不可用：无法新建会话");
			const location = resolveLocation(execFace, workspaceRegistry);
			if (location.workspaceId === void 0 && location.cwd === void 0) throw new CollaborationError("NO_CWD", "当前会话既不在任何工作区、也读不到目录：无法建新会话的位置");
			const question = {
				id: QUESTION_ID,
				question: formatQuestionText(title),
				detail: formatQuestionDetail({ utterance }),
				header: "新开会话",
				options: [{
					label: OPTION_OPEN,
					description: "新建一个独立的 Router 会话处理这个请求"
				}, {
					label: OPTION_DECLINE,
					description: "不新建，继续当前会话"
				}],
				multiSelect: false
			};
			if (signal?.aborted) return {
				opened: false,
				choice: "dismissed"
			};
			let answer;
			try {
				const result = await userQuestions.ask({
					questions: [question],
					agent,
					signal
				});
				answer = (Array.isArray(result?.answers) ? result.answers : []).find((item) => item?.id === QUESTION_ID);
			} catch (error) {
				const code = error?.code;
				if (code === "ASK_CANCELLED" || code === "ASK_ABORTED" || (signal?.aborted ?? false)) return {
					opened: false,
					choice: "dismissed"
				};
				throw new CollaborationError("ASK_FAILED", `提问浮窗失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
			}
			const choice = classifyChoice(answer);
			if (choice !== "opened") {
				const customText = choice === "custom" && typeof answer?.custom === "string" ? answer.custom : void 0;
				return {
					opened: false,
					choice,
					...customText === void 0 ? {} : { custom: customText }
				};
			}
			if (signal?.aborted) return {
				opened: false,
				choice: "dismissed"
			};
			let created;
			try {
				created = await sessionController.create({
					agentPreset: ROUTER_AGENT_PRESET,
					...location.workspaceId !== void 0 ? { workspaceId: location.workspaceId } : location.cwd !== void 0 ? { cwd: location.cwd } : {}
				});
			} catch (error) {
				throw new CollaborationError("CREATE_FAILED", `新建会话失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
			}
			const newSessionId = created.sessionId;
			if (deps.onSessionCreated !== void 0) try {
				await deps.onSessionCreated(newSessionId);
			} catch (error) {
				console.warn("[dsh-router] open-session root rules freeze failed (lazy generation will retry):", error instanceof Error ? error.message : String(error));
			}
			if (signal?.aborted ?? false) return {
				opened: true,
				sessionId: newSessionId,
				title,
				titled: false,
				promptAccepted: false,
				jumped: false,
				...await writeTrace(deps, currentSessionId, newSessionId, utterance, reason, false)
			};
			let titled = false;
			let finalTitle = title;
			try {
				const renamed = await sessionController.rename({
					sessionId: newSessionId,
					title
				});
				titled = true;
				if (typeof renamed?.title === "string" && renamed.title !== "") finalTitle = renamed.title;
			} catch (error) {
				console.warn("[dsh-router] open-session rename failed (non-fatal):", error instanceof Error ? error.message : String(error));
			}
			const opening = formatOpeningMessage({
				sourceSessionId: currentSessionId,
				utterance
			});
			const promptSignal = signal ?? new AbortController().signal;
			let promptAccepted = false;
			try {
				await sessionController.prompt({
					sessionId: newSessionId,
					mode: "queue",
					requestId: randomUUID(),
					content: [{
						type: "text",
						text: opening
					}]
				}, promptSignal);
				promptAccepted = true;
			} catch (error) {
				console.warn("[dsh-router] open-session prompt failed (session created, utterance not delivered):", error instanceof Error ? error.message : String(error));
			}
			const trace = await writeTrace(deps, currentSessionId, newSessionId, utterance, reason, promptAccepted);
			return {
				opened: true,
				sessionId: newSessionId,
				title: finalTitle,
				titled,
				promptAccepted,
				jumped: false,
				...trace
			};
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
/** 角色模板 schema。 */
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
			description: "职责说明"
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
/**
* 给 router_dispatch 包一层「异常留痕」：任何上抛的错误都先把 stack 追加到
* `$DSH_HOME/router/dispatch-error.log`，再把原错误原样抛回去。
*
* 为什么需要它：宿主侧抛出的 TypeError 只有一行 message 回到工具调用方，没有调用栈，
* 光靠 message 无法判断是路由、目录、还是子会话创建那一步。留痕不改变行为，只补证据。
* 写日志本身失败一律吞掉——诊断不能影响派发。
*/
function withDispatchErrorLog(tool) {
	return {
		...tool,
		async execute(args, exec) {
			try {
				return await tool.execute(args, exec);
			} catch (error) {
				try {
					const home = process.env["DSH_HOME"] !== void 0 && process.env["DSH_HOME"] !== "" ? process.env["DSH_HOME"] : join(homedir(), ".dsh");
					mkdirSync(join(home, "router"), { recursive: true });
					const stack = error instanceof Error ? error.stack ?? `${error.name}: ${error.message}` : String(error);
					appendFileSync(join(home, "router", "dispatch-error.log"), `${(/* @__PURE__ */ new Date()).toISOString()}\n${stack}\n\n`, "utf8");
				} catch {}
				throw error;
			}
		}
	};
}
/**
* 构建团队协作工具集。records/roles 为存储单实例，subagents 为宿主子代理服务
* （base 全局提供，缺席时派发工具明确报错、其余九条工具照常注册）。rootSessionId
* 始终显式传入；存储为字段校验的最终权威，本层只拦包装层坏值。
*/
function buildCollaborationTools(deps) {
	const { records, roles } = deps;
	/** 角色保存成功后同步重读角色目录缓存（只影响之后才生成的快照）。 */
	const onRolesChanged = () => {
		try {
			deps.sessionRules?.refreshRoleCatalog();
		} catch (error) {
			console.warn("[dsh-router] role catalog refresh failed:", error instanceof Error ? error.message : String(error));
		}
	};
	return [
		withDispatchErrorLog(buildDispatchTool({
			records,
			roles,
			subagents: deps.subagents,
			renameChildTitle: deps.renameChildTitle,
			sessionRules: deps.sessionRules,
			childModelRuns: deps.childModelRuns,
			roleDuties: deps.roleDuties,
			childIds: deps.childIds,
			random: deps.random,
			breakers: deps.modelBreakers,
			llm: deps.llm,
			modelCatalog: deps.modelCatalog,
			modelLevels: deps.modelLevels,
			modelWeights: deps.modelWeights,
			concurrency: deps.concurrency,
			slotKeeper: deps.slotKeeper,
			modelQuotas: deps.modelQuotas
		})),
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
				return await records.create(rootSessionId, input);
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
				return await records.update(rootSessionId, taskId, recordId, patch);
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
			description: "创建或修改角色模板（按名 upsert：同名覆盖职责说明，角色 ID 与文件路径不变）。角色模板是职责文本，一个角色一个 md 文件（文件名 = 角色 ID），可直接手工编辑。带 id 时按该 ID 更新（改名只改内容）；名称全局唯一，与别的角色重名会报错。",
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
				const id = typeof input.id === "string" && input.id.trim() !== "" ? input.id.trim() : void 0;
				if (id !== void 0) {
					const saved$1 = await roles.save({
						id,
						name: name$1,
						description
					});
					onRolesChanged();
					return saved$1;
				}
				const existing = (await roles.list()).find((role) => role.name === name$1);
				const saved = existing !== void 0 ? await roles.save({
					id: existing.id,
					name: name$1,
					description
				}) : await roles.save({
					name: name$1,
					description
				});
				onRolesChanged();
				return saved;
			}
		},
		buildOpenSessionTool(deps.openSession ?? {
			records,
			faces: {
				userQuestions: void 0,
				sessionController: void 0,
				workspaceRegistry: void 0
			}
		}),
		buildCompactTool({
			records,
			tokenMeter: deps.tokenMeter?.()
		})
	];
}

//#endregion
//#region src/collaboration/child-id.ts
/** 协作命名空间（与 RecordStore/RoleStore 一致）。 */
const NAMESPACE = "collaboration";
/** 序号文件名（collaboration/child-id-seq.json）。 */
const SEQ_FILE = "child-id-seq.json";
function isEnoent(error) {
	return typeof error === "object" && error !== null && error.code === "ENOENT";
}
/** 只留小写字母与数字，其余折成连字符；首尾连字符去掉。 */
function slug(value, max) {
	return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max);
}
/**
* 任务段：**完整**任务 ID（UUID 原样；其余字符折成连字符）。只取前 8 位会让前 8 位相同的
* 两个任务撞号（序号是按任务各算各的），所以整段都放进来。
*/
function taskSegment(taskId) {
	const s = slug(taskId, taskId.length);
	return s === "" ? "task" : s;
}
/**
* 角色段：可读片段 + 角色名哈希前 6 位。哈希是必须的——不同角色名会折成同一个片段
* （「Codex 代码审查员」「Codex 实施工程师」都折成 codex），而序号是按角色名各算各的，
* 不加哈希两个角色会拿到同一个 ID。
*/
function roleSegment(roleName) {
	const s = slug(roleName, 24);
	const hash = createHash("sha256").update(roleName).digest("hex").slice(0, 6);
	return `${s === "" ? "role" : s}-${hash}`;
}
function isCount(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
/** 读序号文件：不存在＝空表；存在但读不懂＝抛错（不猜、不覆盖）。 */
async function readSeq(path) {
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (isEnoent(error)) return /* @__PURE__ */ new Map();
		throw error;
	}
	let raw;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new Error(`子会话序号文件不是合法 JSON：${path}`);
	}
	const tasks = raw?.tasks;
	if (typeof raw !== "object" || raw === null || typeof tasks !== "object" || tasks === null || Array.isArray(tasks)) throw new Error(`子会话序号文件形状不对：${path}`);
	const table = /* @__PURE__ */ new Map();
	for (const [taskId, roles] of Object.entries(tasks)) {
		if (typeof roles !== "object" || roles === null || Array.isArray(roles)) throw new Error(`子会话序号文件形状不对：${path}`);
		const byRole = /* @__PURE__ */ new Map();
		for (const [roleName, count] of Object.entries(roles)) {
			if (!isCount(count)) throw new Error(`子会话序号文件形状不对：${path}`);
			byRole.set(roleName, count);
		}
		table.set(taskId, byRole);
	}
	return table;
}
/** 写序号文件：临时文件 + rename 原子替换（半截文件不算数）。 */
async function writeSeq(path, table) {
	await mkdir(join(path, ".."), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
	const tasks = {};
	for (const [taskId, byRole] of table) tasks[taskId] = Object.fromEntries(byRole);
	try {
		await writeFile(tmp, `${JSON.stringify({
			version: 1,
			tasks
		}, null, 2)}\n`, "utf8");
		await rename(tmp, path);
	} catch (error) {
		try {
			await rm(tmp, { force: true });
		} catch {}
		throw error;
	}
}
/** 创建发号器（按 dataDir 落盘）。 */
function createChildIdReserver(deps) {
	const path = join(deps.dataDir, NAMESPACE, SEQ_FILE);
	/** 发号器实例的随机标记（每次装配各有一个）：同一 dataDir 被多个进程或多个实例共用时靠它保证 ID 不撞。 */
	const processTag = randomBytes(4).toString("hex");
	/** 进程内高水位（任务 × 角色）：文件被别的进程/旧备份覆盖或被删时，同一进程也不重发旧号。 */
	const issued = /* @__PURE__ */ new Map();
	let tail = Promise.resolve();
	return { reserve({ taskId, roleName }) {
		const next = tail.then(async () => {
			if (taskId.trim() === "" || roleName.trim() === "") throw new Error("预分配子会话 ID 需要 taskId 与角色名");
			const table = await readSeq(path);
			const byRole = table.get(taskId) ?? /* @__PURE__ */ new Map();
			const high = issued.get(taskId) ?? /* @__PURE__ */ new Map();
			const seq = Math.max(byRole.get(roleName) ?? 0, high.get(roleName) ?? 0) + 1;
			byRole.set(roleName, seq);
			table.set(taskId, byRole);
			await writeSeq(path, table);
			high.set(roleName, seq);
			issued.set(taskId, high);
			return `t${taskSegment(taskId)}-${roleSegment(roleName)}-${seq}-${processTag}`;
		});
		tail = next.catch(() => void 0);
		return next;
	} };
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
/** dataDir 缺失的告警只出一次（进程内）：配置级问题用启动级告警，不在每次派发时刷屏。 */
let warnedMissingDataDir = false;
/** 注册十条协作工具（含 router_open_session）；返回联合注销器交给宿主 effect 生命周期。disposal 干净。 */
function apply(ctx) {
	const dataDir = ctx.routerCollaboration.dataDir;
	if (typeof dataDir !== "string" || dataDir === "") {
		if (!warnedMissingDataDir) {
			warnedMissingDataDir = true;
			console.warn("[dsh-router] collaboration dataDir 未配置：子会话 ID 与规则快照无法在启动前落盘，派发会被拒绝。");
		}
	}
	const faces = {
		userQuestions: void 0,
		sessionController: void 0,
		workspaceRegistry: void 0
	};
	const openSessionFibers = [];
	const inject$1 = ctx.inject;
	for (const key of [
		"userQuestions",
		"sessionController",
		"workspaceRegistry"
	]) {
		const fiber = inject$1?.([key], (child) => {
			const value = child[key];
			if (value !== void 0 && value !== null) faces[key] = value;
			const injected = value;
			child.effect?.(() => () => {
				if (faces[key] === injected) faces[key] = void 0;
			});
		});
		if (typeof fiber === "object" && fiber !== null) openSessionFibers.push(fiber);
	}
	let tokenMeterFace;
	const meterFiber = inject$1?.(["tokenMeter"], (child) => {
		const value = child.tokenMeter;
		if (value !== void 0 && typeof value.estimateMessage === "function") tokenMeterFace = value;
		const injected = value;
		child.effect?.(() => () => {
			if (tokenMeterFace === injected) tokenMeterFace = void 0;
		});
	});
	if (typeof meterFiber === "object" && meterFiber !== null) openSessionFibers.push(meterFiber);
	const disposers = buildCollaborationTools({
		records: ctx.routerCollaboration.records,
		roles: ctx.routerCollaboration.roles,
		subagents: ctx.subagents,
		sessionRules: ctx.routerCollaboration.sessionRules,
		tokenMeter: () => tokenMeterFace,
		childModelRuns: ctx.routerCollaboration.childModelRuns,
		roleDuties: (() => {
			const duties = ctx.routerCollaboration.roleDuties;
			if (duties === void 0) return void 0;
			return {
				prime: duties.prime.bind(duties),
				bind: duties.bind.bind(duties),
				unbind: duties.unbind?.bind(duties)
			};
		})(),
		renameChildTitle: ctx.routerCollaboration.renameChildTitle,
		childIds: typeof dataDir === "string" && dataDir !== "" ? createChildIdReserver({ dataDir }) : void 0,
		modelBreakers: ctx.routerCollaboration.modelBreakers,
		llm: ctx.routerCollaboration.getLlm,
		modelCatalog: ctx.routerCollaboration.modelCatalog,
		modelLevels: ctx.routerCollaboration.modelLevels,
		modelWeights: ctx.routerCollaboration.modelWeights,
		concurrency: ctx.routerCollaboration.providerConcurrency?.gate,
		slotKeeper: ctx.routerCollaboration.slotKeeper,
		modelQuotas: ctx.routerCollaboration.modelQuotas,
		random: ctx.routerCollaboration.nextDispatchRandom,
		openSession: {
			records: ctx.routerCollaboration.records,
			kindOf: (sessionId) => ctx.routerCollaboration.roleDuties?.kind(sessionId) ?? "unknown",
			onSessionCreated: async (sessionId) => {
				const rules = ctx.routerCollaboration.sessionRules;
				if (rules === void 0) return;
				try {
					const result = await rules.freezeRoot(sessionId);
					if (!result.ok) console.warn("[dsh-router] open-session root rules freeze failed (lazy generation will retry):", result.message ?? "unknown");
				} catch (error) {
					console.warn("[dsh-router] open-session root rules freeze failed (lazy generation will retry):", error instanceof Error ? error.message : String(error));
				}
			},
			faces
		}
	}).map((definition) => ctx.tools.register(definition));
	return () => {
		for (const dispose of disposers) dispose?.();
		for (const fiber of openSessionFibers) try {
			const result = fiber.dispose?.();
			if (result !== void 0) Promise.resolve(result).catch(() => {});
		} catch {}
	};
}

//#endregion
export { Config, apply, inject, name };
//# sourceMappingURL=tools.js.map