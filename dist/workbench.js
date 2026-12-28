import Schema from "@deepseek-ai/schemastery";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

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
//#region src/collaboration/path-guard.ts
/** 会话 ID 合法性（规则快照 / 前缀统计 / 刷新与统计路由共用）：非空、不含路径分隔符与空字节。 */
function isValidSessionId(value) {
	if (typeof value !== "string" || value.trim() === "") return false;
	for (const ch of value) {
		const code = ch.codePointAt(0);
		if (code === 47 || code === 92 || code === 0) return false;
	}
	return true;
}

//#endregion
//#region src/collaboration/records.ts
const RECORD_KINDS = new Set([
	"task",
	"assignment",
	"report",
	"summary"
]);
const WORK_LABELS = new Set([
	"待处理",
	"进行中",
	"受阻",
	"已报告"
]);
/** UUID v4 形态（含版本位 4、变体位 8/9/a/b）——taskId/recordId 必须匹配，拒绝任意路径。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function isUuid(value) {
	return UUID_RE.test(value);
}
/** 非空字符串判定（可选字段与必需字段共用同一规则，不 as 虚假类型掩盖检查）。 */
function isNonEmptyString(value) {
	return typeof value === "string" && value.length > 0;
}
/** sessions 形状：省略合法；存在须为数组，每项含非空 sessionId/label；可选 parentSessionId 出现时须非空字符串。 */
function areSessionLinksValid(links) {
	if (links === void 0) return true;
	if (!Array.isArray(links)) return false;
	for (const link of links) {
		if (typeof link !== "object" || link === null) return false;
		const l = link;
		if (!isNonEmptyString(l.sessionId) || !isNonEmptyString(l.label)) return false;
		if (l.parentSessionId !== void 0 && !isNonEmptyString(l.parentSessionId)) return false;
	}
	return true;
}
/** artifacts 形状：省略合法；存在须为数组，每项含非空 location/label。 */
function areArtifactRefsValid(refs) {
	if (refs === void 0) return true;
	if (!Array.isArray(refs)) return false;
	for (const ref of refs) {
		if (typeof ref !== "object" || ref === null) return false;
		const r = ref;
		if (!isNonEmptyString(r.location) || !isNonEmptyString(r.label)) return false;
	}
	return true;
}
/** 落库记录的形状校验：JSON 合法但结构不符也算损坏。复用与入参同一套字段规则。 */
function isWorkRecordShape(value) {
	if (typeof value !== "object" || value === null) return false;
	const r = value;
	return typeof r.id === "string" && typeof r.taskId === "string" && typeof r.rootSessionId === "string" && isNonEmptyString(r.title) && typeof r.body === "string" && typeof r.createdAt === "number" && typeof r.updatedAt === "number" && RECORD_KINDS.has(r.kind) && (r.workLabel === void 0 || WORK_LABELS.has(r.workLabel)) && areSessionLinksValid(r.sessions) && areArtifactRefsValid(r.artifacts) && (r.parentRecordId === void 0 || typeof r.parentRecordId === "string" && isUuid(r.parentRecordId));
}
function parseRecord(text, path) {
	let raw;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		throw new CollaborationError("CORRUPT_RECORD", `记录 JSON 损坏: ${path}`, { cause: error });
	}
	if (!isWorkRecordShape(raw)) throw new CollaborationError("CORRUPT_RECORD", `记录结构不符: ${path}`);
	return raw;
}

//#endregion
//#region src/collaboration/dispatched-sessions.ts
/** 整次扫描的复用窗口（毫秒）：2 秒内重复请求不再扫盘。 */
const SCAN_REUSE_MS = 2e3;
/** 汇总快照里 rows 的稳定哈希 → HTTP ETag（带双引号）。 */
function etagOfRows(rows) {
	return `"${createHash("sha256").update(JSON.stringify(rows)).digest("hex")}"`;
}
/** 空清单快照（来源缺席时的兜底；etag 与空 rows 一致）。 */
function emptyDispatchedSessionsSnapshot(generatedAt = 0) {
	const rows = [];
	return {
		rows,
		generatedAt,
		etag: etagOfRows(rows)
	};
}
function nodeFs() {
	return {
		readdir: (path) => readdir(path),
		lstat: async (path) => {
			const stat = await lstat(path);
			return {
				isSymbolicLink: () => stat.isSymbolicLink(),
				isDirectory: () => stat.isDirectory(),
				isFile: () => stat.isFile(),
				mtimeMs: stat.mtimeMs,
				size: stat.size
			};
		},
		readFile: (path) => readFile(path, "utf8")
	};
}
function isEnoent(error) {
	return typeof error === "object" && error !== null && error.code === "ENOENT";
}
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** 角色名：sessions[].label；缺失时回退 title 里「：」（或半角冒号）前的部分。 */
function roleNameOf(label, title) {
	if (typeof label === "string" && label.trim() !== "") return label;
	const trimmed = title.trim();
	const sep = trimmed.search(/[：:]/);
	const head = sep >= 0 ? trimmed.slice(0, sep).trim() : trimmed;
	return head !== "" ? head : trimmed;
}
/** 把一条 assignment 记录摊平成行（每条 sessions[] 项一行）。 */
function rowsOfRecord(record) {
	if (record.kind !== "assignment") return [];
	const sessions = record.sessions ?? [];
	const rows = [];
	for (const link of sessions) {
		if (!isRecord(link)) continue;
		const childSessionId = typeof link.sessionId === "string" ? link.sessionId : "";
		if (childSessionId === "") continue;
		const parentSessionId = typeof link.parentSessionId === "string" && link.parentSessionId !== "" ? link.parentSessionId : void 0;
		rows.push({
			childSessionId,
			...parentSessionId === void 0 ? {} : { parentSessionId },
			rootSessionId: record.rootSessionId,
			taskId: record.taskId,
			roleName: roleNameOf(link.label, record.title),
			workLabel: typeof record.workLabel === "string" ? record.workLabel : "",
			createdAt: record.createdAt,
			updatedAt: record.updatedAt
		});
	}
	return rows;
}
/** 同一子会话出现多次（续派、多次分工）时取 updatedAt 最大者；并列时取 createdAt 大者、再按路径序。 */
function preferRow(current, next) {
	if (current === void 0) return next;
	if (next.updatedAt !== current.updatedAt) return next.updatedAt > current.updatedAt ? next : current;
	if (next.createdAt !== current.createdAt) return next.createdAt > current.createdAt ? next : current;
	return current;
}
/** 稳定排序：createdAt 升序，再按 childSessionId。 */
function sortRows(rows) {
	return rows.sort((a, b) => a.createdAt - b.createdAt || (a.childSessionId < b.childSessionId ? -1 : a.childSessionId > b.childSessionId ? 1 : 0));
}
/** 创建汇总来源（缓存 + 并发保护；无 IO 直到首次 list()）。 */
function createDispatchedSessionsSource(deps) {
	const fs = deps.fs ?? nodeFs();
	const now = deps.now ?? (() => Date.now());
	const base = join(deps.dataDir, "collaboration");
	const rootsDir = join(base, "roots");
	/** 文件缓存：路径 → { mtimeMs, size, record }（record 为 null = 坏文件/非 assignment，跳过）。 */
	let fileCache = /* @__PURE__ */ new Map();
	let lastScan;
	let inFlight;
	/** 目录链上的组件不得是符号链接（沿用 PathGuard 口径）；返回 false 表示跳过该项。 */
	const dirSafe = async (path) => {
		try {
			const stat = await fs.lstat(path);
			return !stat.isSymbolicLink() && stat.isDirectory();
		} catch (error) {
			if (isEnoent(error)) return false;
			return false;
		}
	};
	const readFileCached = async (path) => {
		let stat;
		try {
			stat = await fs.lstat(path);
		} catch {
			return null;
		}
		if (stat.isSymbolicLink() || !stat.isFile()) return null;
		const cached = fileCache.get(path);
		if (cached !== void 0 && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.record;
		let record = null;
		try {
			record = parseRecord(await fs.readFile(path), path);
		} catch {
			record = null;
		}
		fileCache.set(path, {
			mtimeMs: stat.mtimeMs,
			size: stat.size,
			record
		});
		return record;
	};
	const scan = async (at) => {
		const nextCache = /* @__PURE__ */ new Map();
		const byChild = /* @__PURE__ */ new Map();
		let rootNames = [];
		try {
			if (!await dirSafe(base) || !await dirSafe(rootsDir)) {
				fileCache = nextCache;
				const rows$1 = [];
				return {
					rows: rows$1,
					generatedAt: at,
					etag: etagOfRows(rows$1)
				};
			}
			rootNames = await fs.readdir(rootsDir);
		} catch {
			rootNames = [];
		}
		rootNames.sort();
		for (const rootName of rootNames) {
			const rootDir = join(rootsDir, rootName);
			const tasksDir = join(rootDir, "tasks");
			if (!await dirSafe(rootDir) || !await dirSafe(tasksDir)) continue;
			let taskNames = [];
			try {
				taskNames = await fs.readdir(tasksDir);
			} catch {
				continue;
			}
			taskNames.sort();
			for (const taskName of taskNames) {
				const taskDir = join(tasksDir, taskName);
				if (!await dirSafe(taskDir)) continue;
				let fileNames = [];
				try {
					fileNames = await fs.readdir(taskDir);
				} catch {
					continue;
				}
				fileNames.sort();
				for (const fileName of fileNames) {
					if (!fileName.endsWith(".json")) continue;
					const filePath = join(taskDir, fileName);
					const record = await readFileCached(filePath);
					const fresh = fileCache.get(filePath);
					if (fresh !== void 0) nextCache.set(filePath, fresh);
					if (record === null || record.kind !== "assignment") continue;
					for (const row of rowsOfRecord(record)) byChild.set(row.childSessionId, preferRow(byChild.get(row.childSessionId), row));
				}
			}
		}
		fileCache = nextCache;
		const rows = sortRows([...byChild.values()]);
		return {
			rows,
			generatedAt: at,
			etag: etagOfRows(rows)
		};
	};
	const list = () => {
		const at = now();
		if (lastScan !== void 0 && at - lastScan.at < SCAN_REUSE_MS) return Promise.resolve(lastScan.snapshot);
		if (inFlight !== void 0) return inFlight;
		const run = scan(at).then((snapshot) => {
			lastScan = {
				at,
				snapshot
			};
			return snapshot;
		}).finally(() => {
			inFlight = void 0;
		});
		inFlight = run;
		return run;
	};
	return { list };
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
//#region src/collaboration/model-weights.ts
const DEFAULT_MODEL_WEIGHT = 5;
const FILE_RELATIVE$1 = join("collaboration", "model-weights.json");

//#endregion
//#region src/collaboration/provider-concurrency.ts
const FILE_RELATIVE = join("collaboration", "provider-concurrency.json");

//#endregion
//#region src/collaboration/routes.ts
/** 三条路由前缀（与客户端 api 一侧逐字对齐）。 */
const COLLABORATION_RECORDS_PATH = "/router/collaboration/records";
const COLLABORATION_RECORD_PATH = "/router/collaboration/record";
const COLLABORATION_ROLES_PATH = "/router/collaboration/roles";
const COLLABORATION_MODELS_PATH = "/router/collaboration/models";
const COLLABORATION_PROMPT_PATH = "/router/collaboration/prompt";
/** 模型能力级别（GET 一次读全部 / PUT 单条改；§3.5）。 */
const COLLABORATION_MODEL_LEVELS_PATH = "/router/collaboration/model-levels";
/** 坏角色文件清单（只读；不改 GET /roles 响应）。 */
const COLLABORATION_ROLE_PROBLEMS_PATH = "/router/collaboration/role-problems";
/**
* Router 派出的子会话汇总（左侧会话树形列表的数据源，设计文档 §5.1）。
* GET → { rows, generatedAt }，带 ETag；If-None-Match 命中返回 304。只读。
*/
const COLLABORATION_DISPATCHED_SESSIONS_PATH = "/router/collaboration/dispatched-sessions";
/** 工作台显式刷新某个会话的规则快照（人管理面；模型没有对应工具）。 */
const COLLABORATION_SESSION_RULES_REFRESH_PATH = "/router/collaboration/session-rules/refresh";
/** 前缀一致性与缓存统计（GET ?sessionId=；只返回累计数字与哈希，不返回原文）。 */
const COLLABORATION_PREFIX_STATS_PATH = "/router/collaboration/prefix-stats";
/** 从会话控制器（≤0.3）或模型控制器（≥0.4，`catalog()`）读取目录的最小包装。 */
function wrapCatalogReader(getSc, getMc) {
	return () => {
		const sc = getSc();
		if (sc !== void 0 && typeof sc.modelCatalog === "function") return { modelCatalog: sc.modelCatalog.bind(sc) };
		const mc = getMc();
		if (mc !== void 0 && typeof mc.catalog === "function") return { modelCatalog: () => mc.catalog() };
	};
}
/** POST 体上限：1MiB（1024×1024）简单 UI 传输限（非源存储约束）；按累计字节计，非 string 长度。 */
const BODY_LIMIT = 1024 * 1024;
/**
* 请求体超过 1MiB 上限。HTTP 层传输契约错误，**不进** CollaborationError 枚举
* （该枚举只容记录/模板四码），由 errorStatus 映射 413、errorCodeOf 给 BODY_TOO_LARGE。
*/
var BodyTooLargeError = class extends Error {
	constructor(message) {
		super(message);
		this.name = "BodyTooLargeError";
	}
};
/** CollaborationError.code → HTTP 状态。 */
function errorStatus(error) {
	if (error instanceof BodyTooLargeError) return 413;
	if (error instanceof SyntaxError) return 400;
	if (error instanceof CollaborationError) switch (error.code) {
		case "INVALID_INPUT": return 400;
		case "NOT_FOUND": return 404;
		case "CORRUPT_RECORD":
		case "IO_ERROR": return 500;
		default: return 500;
	}
	return 500;
}
/** 错误体里的 code：让客户端按 code 分流（store 错误用其 code，其余给传输码）。 */
/** 宿主 webServer 对重复 (kind, path) 的拒绝：别名路由据此让位。 */
function isDuplicateRouteError(error) {
	return error instanceof Error && error.message.startsWith("webserver: duplicate ");
}
function errorCodeOf(error, status) {
	if (error instanceof CollaborationError) return error.code;
	if (error instanceof SyntaxError) return "INVALID_INPUT";
	if (status === 405) return "METHOD_NOT_ALLOWED";
	if (status === 413) return "BODY_TOO_LARGE";
	return "INTERNAL_ERROR";
}
/** JSON 应答：no-store + 显式长度；可带额外响应头（如 ETag）。304 无体。 */
function respondJson(response, status, body, headers) {
	const base = {
		"cache-control": "no-store",
		...headers ?? {}
	};
	if (status !== 304) {
		base["content-type"] = "application/json";
		base["content-length"] = Buffer.byteLength(body);
	}
	response.writeHead(status, base);
	if (status === 304) {
		response.end();
		return;
	}
	response.end(body);
}
/**
* 读请求体：按**累计字节**（Buffer.length，非解码后 string 长度）限 1MiB。
* 跨块的多字节字符在 `end` 时一次性 `Buffer.concat` 解码，避免逐块 toString 把中文拆字成替换符。
* 越限即拒（停止累计、不销毁 socket，让 413 正常回出）；拒绝后再来的 data/end/error 一律忽略。
*/
function readBody(request) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		let settled = false;
		request.on("data", (chunk) => {
			if (settled) return;
			size += chunk.length;
			if (size > BODY_LIMIT) {
				settled = true;
				reject(new BodyTooLargeError(`请求体过大（超过 ${BODY_LIMIT} 字节上限）`));
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => {
			if (settled) return;
			settled = true;
			resolve(Buffer.concat(chunks).toString("utf8"));
		});
		request.on("error", (error) => {
			if (settled) return;
			settled = true;
			reject(error);
		});
	});
}
/**
* 挂 exact 路由。webServer/connection 缺席时不挂（不挡装载）；
* 每条路由先过 connection.admit 同一登录准入，再校验方法，再进逻辑。
*/
function registerCollaborationRoutes(ctx, deps) {
	if (ctx.webServer === void 0 || ctx.connection === void 0) return;
	const handle = (path, methods, logic, options) => {
		const allow = methods.join(", ");
		ctx.effect(() => {
			try {
				return ctx.webServer?.register({
					kind: "exact",
					path,
					async handler(request, response, peer) {
						const admission = peer !== void 0 ? { peer } : ctx.connection?.admit(request);
						if (admission !== void 0 && "rejection" in admission) {
							response.writeHead(admission.rejection);
							response.end(admission.rejection === 401 ? "unauthorized" : "forbidden");
							return;
						}
						if (request.method === void 0 || !methods.includes(request.method)) {
							response.writeHead(405, { allow });
							response.end(JSON.stringify({ error: {
								code: "METHOD_NOT_ALLOWED",
								message: `method not allowed（允许 ${allow}）`
							} }));
							return;
						}
						try {
							const { status, body, headers } = await logic(request);
							respondJson(response, status, body, headers);
						} catch (error) {
							const status = errorStatus(error);
							const code = errorCodeOf(error, status);
							const message = status >= 500 ? error instanceof CollaborationError ? error.message : "internal error" : error instanceof Error ? error.message : String(error);
							respondJson(response, status, JSON.stringify({ error: {
								code,
								message
							} }));
						}
					}
				});
			} catch (error) {
				if (options?.optional === true && isDuplicateRouteError(error)) {
					console.warn(`[dsh-router] 路由 ${path} 已被其它插件注册，跳过该别名（不挡其它路由）`);
					return () => {};
				}
				throw error;
			}
		}, `dsh-router: collaboration ${allow} ${path}`);
	};
	handle(COLLABORATION_RECORDS_PATH, ["GET"], async (request) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		const rootSessionId = url.searchParams.get("rootSessionId") ?? "";
		if (rootSessionId === "") throw new CollaborationError("INVALID_INPUT", "rootSessionId 查询参数必填");
		const taskId = url.searchParams.get("taskId") ?? void 0;
		const kindParam = url.searchParams.get("kind") ?? void 0;
		const query = {};
		if (taskId !== void 0) query.taskId = taskId;
		if (kindParam !== void 0) query.kind = kindParam;
		const records = await deps.records.list(rootSessionId, query);
		return {
			status: 200,
			body: JSON.stringify(records)
		};
	});
	handle(COLLABORATION_RECORD_PATH, ["GET"], async (request) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		const rootSessionId = url.searchParams.get("rootSessionId") ?? "";
		const taskId = url.searchParams.get("taskId") ?? "";
		const recordId = url.searchParams.get("recordId") ?? "";
		if (rootSessionId === "") throw new CollaborationError("INVALID_INPUT", "rootSessionId 查询参数必填");
		if (taskId === "") throw new CollaborationError("INVALID_INPUT", "taskId 查询参数必填");
		if (recordId === "") throw new CollaborationError("INVALID_INPUT", "recordId 查询参数必填");
		const saved = await deps.records.read(rootSessionId, taskId, recordId);
		return {
			status: 200,
			body: JSON.stringify(saved)
		};
	});
	handle(COLLABORATION_ROLES_PATH, ["GET", "POST"], async (request) => {
		if (request.method === "GET") {
			const roles = await deps.roles.list();
			return {
				status: 200,
				body: JSON.stringify(roles)
			};
		}
		const raw = await readBody(request);
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			throw new CollaborationError("INVALID_INPUT", `请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new CollaborationError("INVALID_INPUT", "请求体须为 JSON 对象");
		const body = parsed;
		const input = {
			name: typeof body.name === "string" ? body.name : "",
			description: typeof body.description === "string" ? body.description : ""
		};
		if (typeof body.id === "string" && body.id.trim() !== "") input.id = body.id.trim();
		const saved = await deps.roles.save(input);
		try {
			deps.sessionRules?.refreshRoleCatalog?.();
		} catch {}
		return {
			status: 200,
			body: JSON.stringify(saved)
		};
	});
	handle(COLLABORATION_PROMPT_PATH, ["GET", "PUT"], async (request) => {
		const routerPrompt = deps.routerPrompt;
		if (routerPrompt === void 0) throw new CollaborationError("INVALID_INPUT", "Router 手册服务不可用");
		if (request.method === "GET") {
			await routerPrompt.refresh();
			return {
				status: 200,
				body: JSON.stringify({
					prompt: routerPrompt.get(),
					path: routerPrompt.path
				})
			};
		}
		const raw = await readBody(request);
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			throw new CollaborationError("INVALID_INPUT", `请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new CollaborationError("INVALID_INPUT", "请求体须为 JSON 对象");
		const body = parsed;
		if (typeof body.prompt !== "string") throw new CollaborationError("INVALID_INPUT", "prompt 必须是字符串");
		if (body.prompt.trim() === "") throw new CollaborationError("INVALID_INPUT", "Router 手册不能为空");
		await routerPrompt.save(body.prompt);
		return {
			status: 200,
			body: JSON.stringify({
				prompt: body.prompt,
				path: routerPrompt.path
			})
		};
	});
	handle(COLLABORATION_MODELS_PATH, ["GET"], async () => {
		const sc = deps.sessionController?.();
		if (sc === void 0 || typeof sc.modelCatalog !== "function") return {
			status: 200,
			body: JSON.stringify({
				unavailable: true,
				providers: []
			})
		};
		try {
			const catalog = await sc.modelCatalog();
			if (catalog === null || typeof catalog !== "object" || !Array.isArray(catalog.groups)) return {
				status: 200,
				body: JSON.stringify({
					unavailable: true,
					providers: []
				})
			};
			const providers = catalog.groups.flatMap((group) => {
				if (group === null || typeof group !== "object" || typeof group.id !== "string") return [];
				const name$1 = typeof group.name === "string" ? group.name : group.id;
				const models = Array.isArray(group.models) ? group.models.flatMap((item) => item !== null && typeof item === "object" && typeof item.id === "string" && typeof item.name === "string" ? [{
					id: item.id,
					name: item.name
				}] : []) : [];
				return [{
					id: group.id,
					name: name$1,
					models
				}];
			});
			return {
				status: 200,
				body: JSON.stringify({
					unavailable: false,
					providers
				})
			};
		} catch {
			return {
				status: 200,
				body: JSON.stringify({
					unavailable: true,
					providers: []
				})
			};
		}
	});
	/**
	* 模型能力级别面板与 12 个消费仓行下拉共用的读模型（§3.5）：
	*   entries = 可路由目录（sessionController）∪ 显式标签 ∪ 已安装 provider 的预填对；
	*   catalogUnavailable：目录读不到（同 models 路由口径，不挡配置）；
	*   problem：标签文件损坏（corrupt/io），按空表 + 提示；损坏时预填仍给（面板可改）。
	* 预填对只在其 provider 出现在宿主名单（groups ∪ listProviders）里才算（没装的不显示）。
	*/
	/** 读请求体并解析成 JSON 对象（坏 JSON / 非对象都按 INVALID_INPUT 拒）。 */
	async function parseJsonObject(request) {
		const raw = await readBody(request);
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			throw new CollaborationError("INVALID_INPUT", `请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new CollaborationError("INVALID_INPUT", "请求体须为 JSON 对象");
		return parsed;
	}
	/** 能力级别的读写逻辑：Router 自己的路由与插件侧的统一路径共用同一份实现。 */
	const modelLevelsLogic = async (request) => {
		if (request.method === "GET") {
			const store$1 = deps.modelLevels;
			if (store$1 === void 0) return {
				status: 200,
				body: JSON.stringify({
					path: void 0,
					catalogUnavailable: true,
					entries: [],
					problem: "model-levels store unavailable"
				})
			};
			const read = await store$1.read();
			const sc = deps.sessionController?.();
			const installed = /* @__PURE__ */ new Set();
			let catalogUnavailable = true;
			const catalogGroups = [];
			if (sc !== void 0 && typeof sc.modelCatalog === "function") try {
				const catalog = await sc.modelCatalog();
				if (catalog !== null && typeof catalog === "object" && Array.isArray(catalog.groups)) {
					catalogUnavailable = false;
					for (const group of catalog.groups) if (group !== null && typeof group === "object" && typeof group.id === "string") {
						installed.add(group.id);
						catalogGroups.push(group);
					}
				}
			} catch {
				catalogUnavailable = true;
			}
			const llm = deps.llm?.();
			if (llm !== void 0 && typeof llm.listProviders === "function") try {
				const providers = await llm.listProviders();
				if (Array.isArray(providers)) {
					for (const provider$1 of providers) if (provider$1 !== null && typeof provider$1 === "object" && typeof provider$1.id === "string") installed.add(provider$1.id);
				}
			} catch {}
			const weightMap = /* @__PURE__ */ new Map();
			try {
				const savedWeights = await deps.modelWeights?.read();
				for (const entry of savedWeights?.entries ?? []) weightMap.set(`${entry.provider}\0${entry.model.trim().toLowerCase()}`, entry.weight);
			} catch {}
			const explicitByKey = /* @__PURE__ */ new Map();
			for (const e of read.entries) explicitByKey.set(`${e.provider}\0${e.model.trim().toLowerCase()}`, e.level);
			const modelKeyOf = (model$1) => model$1.trim().toLowerCase();
			const merged = /* @__PURE__ */ new Map();
			for (const group of catalogGroups) {
				const providerName = typeof group.name === "string" && group.name !== "" ? group.name : group.id;
				if (!Array.isArray(group.models)) continue;
				for (const model$1 of group.models) {
					if (model$1 === null || typeof model$1 !== "object" || typeof model$1.id !== "string" || typeof model$1.name !== "string") continue;
					const key = modelKeyOf(model$1.id);
					const row = merged.get(key);
					if (row === void 0) merged.set(key, {
						model: model$1.id,
						modelName: model$1.name,
						providers: [group.id],
						providerNames: [providerName],
						routable: true
					});
					else {
						if (!row.providers.includes(group.id)) {
							row.providers.push(group.id);
							row.providerNames.push(providerName);
						}
						row.routable = true;
					}
				}
			}
			for (const e of read.entries) {
				if (e.provider === MODEL_WIDE_PROVIDER) {
					const key$1 = modelKeyOf(e.model);
					if (merged.get(key$1) === void 0) merged.set(key$1, {
						model: e.model,
						modelName: e.model,
						providers: [],
						providerNames: [],
						routable: false
					});
					continue;
				}
				const key = modelKeyOf(e.model);
				const row = merged.get(key);
				if (row === void 0) merged.set(key, {
					model: e.model,
					modelName: e.model,
					providers: [e.provider],
					providerNames: [e.provider],
					routable: false
				});
				else if (!row.providers.includes(e.provider)) {
					row.providers.push(e.provider);
					row.providerNames.push(e.provider);
				}
			}
			const entries = [...merged.values()].map((row) => {
				const probe = row.providers[0] ?? "";
				const resolved = effectiveLevelOf(probe, row.model, explicitLevelFor(probe, row.model, explicitByKey));
				const modelId = row.model.trim().toLowerCase();
				const weights = {};
				for (const provider$1 of row.providers) weights[provider$1] = weightMap.get(`${provider$1}\0${modelId}`) ?? weightMap.get(`\0${modelId}`) ?? DEFAULT_MODEL_WEIGHT;
				const weight = weights[probe] ?? weightMap.get(`\0${modelId}`) ?? DEFAULT_MODEL_WEIGHT;
				return {
					provider: probe,
					providers: [...row.providers],
					providerName: row.providerNames.join("、") || row.model,
					model: row.model,
					modelName: row.modelName,
					level: resolved.level,
					source: resolved.source,
					weight,
					weights,
					routable: row.routable
				};
			}).sort((left, right) => left.model.localeCompare(right.model));
			const body$1 = {
				path: read.path,
				catalogUnavailable,
				entries,
				...read.problem === void 0 && read.problemIo === void 0 ? {} : { problem: read.problem ?? read.problemIo }
			};
			return {
				status: 200,
				body: JSON.stringify(body$1)
			};
		}
		const store = deps.modelLevels;
		if (store === void 0) throw new CollaborationError("INVALID_INPUT", "模型能力级别存储不可用");
		const raw = await readBody(request);
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			throw new CollaborationError("INVALID_INPUT", `请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new CollaborationError("INVALID_INPUT", "请求体须为 JSON 对象");
		const body = parsed;
		const model = typeof body.model === "string" ? body.model.trim() : "";
		if (model === "") throw new CollaborationError("INVALID_INPUT", "model 必填");
		const provider = MODEL_WIDE_PROVIDER;
		if (body.level !== null && body.level !== "high" && body.level !== "medium" && body.level !== "low") throw new CollaborationError("INVALID_INPUT", "level 须为 high / medium / low 或 null");
		const level = body.level;
		const result = await store.set({
			provider,
			model,
			level
		});
		return {
			status: 200,
			body: JSON.stringify({ entry: {
				provider: result.entry.provider,
				model: result.entry.model,
				level: result.entry.level,
				source: result.entry.source
			} })
		};
	};
	handle(COLLABORATION_MODEL_LEVELS_PATH, ["GET", "PUT"], modelLevelsLogic);
	handle("/model-levels/levels", ["GET", "PUT"], modelLevelsLogic, { optional: true });
	/** 模型权重：GET 列已保存的权重；PUT { model, weight }（weight 为 0–10 或 null = 回到默认 5）。 */
	handle(COLLABORATION_MODEL_WEIGHTS_PATH, ["GET", "PUT"], async (request) => {
		const store = deps.modelWeights;
		if (store === void 0) throw new CollaborationError("INVALID_INPUT", "模型权重存储不可用");
		if (request.method === "GET") {
			const read = await store.read();
			return {
				status: 200,
				body: JSON.stringify({
					path: read.path,
					default: DEFAULT_MODEL_WEIGHT,
					entries: read.entries,
					...read.problem === void 0 ? {} : { problem: read.problem }
				})
			};
		}
		const body = await parseJsonObject(request);
		const model = typeof body["model"] === "string" ? body["model"] : "";
		const provider = typeof body["provider"] === "string" ? body["provider"] : "";
		const weight = body["weight"] === null ? null : body["weight"];
		if (weight !== null && weight !== void 0 && typeof weight !== "number") throw new CollaborationError("INVALID_INPUT", "weight 须为数字或 null");
		const saved = await store.set({
			provider,
			model,
			weight: weight ?? null
		});
		return {
			status: 200,
			body: JSON.stringify({ entry: saved })
		};
	});
	/** 每家并发上限：GET 返回默认值、各家覆盖与当前占用；PUT { default } 或 { provider, limit }（limit null = 回到默认）。 */
	handle(COLLABORATION_PROVIDER_CONCURRENCY_PATH, ["GET", "PUT"], async (request) => {
		const concurrency = deps.concurrency;
		if (concurrency === void 0) throw new CollaborationError("INVALID_INPUT", "并发配置不可用");
		if (request.method === "GET") {
			const read = await concurrency.store.read(concurrency.gate);
			return {
				status: 200,
				body: JSON.stringify(read)
			};
		}
		const body = await parseJsonObject(request);
		const def = typeof body["default"] === "number" ? body["default"] : void 0;
		const provider = typeof body["provider"] === "string" ? body["provider"] : void 0;
		const limit = body["limit"] === null ? null : typeof body["limit"] === "number" ? body["limit"] : void 0;
		const saved = await concurrency.store.set({
			...def === void 0 ? {} : { default: def },
			...provider === void 0 ? {} : {
				provider,
				limit: limit ?? null
			}
		}, concurrency.gate);
		return {
			status: 200,
			body: JSON.stringify({
				default: saved.default,
				limits: saved.limits
			})
		};
	});
	/**
	* 工作台显式刷新某个会话的规则快照（人管理面；模型没有对应工具，不做跨会话程序化通道）。
	* 只刷新操作者点名的一个会话；服务端校验 sessionId 合法（非空、无路径分隔符），
	* 目标文件由服务端用 PathGuard 守在 collaboration/sessions 里；安全文件不动。
	* 成功 → { ok:true, contentHash, previousHash }（contentHash 为落盘后再读回校验的哈希）；
	* 失败 → 非 200 + { ok:false, code, message }，不装成功。
	*/
	handle(COLLABORATION_SESSION_RULES_REFRESH_PATH, ["POST"], async (request) => {
		const sessionId = (await parseJsonObject(request)).sessionId;
		if (!isValidSessionId(sessionId)) return {
			status: 400,
			body: JSON.stringify({
				ok: false,
				code: "INVALID_INPUT",
				message: "sessionId 必须是非空字符串，且不含路径分隔符或空字节"
			})
		};
		const service = deps.sessionRules;
		if (service === void 0) return {
			status: 500,
			body: JSON.stringify({
				ok: false,
				code: "IO_ERROR",
				message: "会话规则快照服务不可用"
			})
		};
		const result = await service.refresh(sessionId);
		if (!result.ok) {
			const code = result.code ?? "IO_ERROR";
			return {
				status: code === "INVALID_INPUT" ? 400 : code === "NOT_FOUND" ? 404 : 500,
				body: JSON.stringify({
					ok: false,
					code,
					message: result.message ?? "刷新规则失败"
				})
			};
		}
		return {
			status: 200,
			body: JSON.stringify({
				ok: true,
				contentHash: result.contentHash,
				previousHash: result.previousHash ?? null
			})
		};
	});
	/** 前缀一致性与缓存统计累计（GET ?sessionId=）：只返回数字、变化点计数与工具表哈希/字节，不含原文。 */
	handle(COLLABORATION_PREFIX_STATS_PATH, ["GET"], async (request) => {
		const sessionId = new URL(request.url ?? "/", "http://localhost").searchParams.get("sessionId") ?? "";
		if (!isValidSessionId(sessionId)) throw new CollaborationError("INVALID_INPUT", "sessionId 查询参数必填，且不得含路径分隔符或空字节");
		if (deps.prefixStats === void 0) throw new CollaborationError("IO_ERROR", "前缀统计服务不可用");
		return {
			status: 200,
			body: JSON.stringify(deps.prefixStats.snapshot(sessionId))
		};
	});
	handle(COLLABORATION_ROLE_PROBLEMS_PATH, ["GET"], async () => {
		const problems = deps.roleProblems === void 0 ? [] : await deps.roleProblems();
		return {
			status: 200,
			body: JSON.stringify({ problems })
		};
	});
	/**
	* 派发子会话汇总（左侧会话树形列表数据源，设计文档 §5.1）。
	* 覆盖全部根会话的一次性薄路由（浏览器不按会话行逐个请求）；只读。
	* ETag 是 rows 的稳定哈希；If-None-Match 命中返回 304（无体，仅带 ETag）。
	*/
	handle(COLLABORATION_DISPATCHED_SESSIONS_PATH, ["GET"], async (request) => {
		const snapshot = deps.dispatchedSessions === void 0 ? emptyDispatchedSessionsSnapshot() : await deps.dispatchedSessions.list();
		const etag = snapshot.etag;
		const rawHeader = request.headers?.["if-none-match"];
		const ifNoneMatch = Array.isArray(rawHeader) ? rawHeader.join(",") : rawHeader;
		if (typeof ifNoneMatch === "string" && ifNoneMatch.trim() !== "") {
			if (ifNoneMatch.split(",").map((value) => value.trim().replace(/^W\//, "")).includes(etag)) return {
				status: 304,
				body: "",
				headers: { etag }
			};
		}
		return {
			status: 200,
			body: JSON.stringify({
				rows: snapshot.rows,
				generatedAt: snapshot.generatedAt
			}),
			headers: { etag }
		};
	});
}
/** 权重路由路径（面板读写单个模型的权重）。 */
const COLLABORATION_MODEL_WEIGHTS_PATH = "/router/collaboration/model-weights";
/** 并发路由路径（面板读写每家的并发上限）。 */
const COLLABORATION_PROVIDER_CONCURRENCY_PATH = "/router/collaboration/provider-concurrency";

//#endregion
//#region src/workbench.ts
/** 本入口的插件名（诊断显示用）。 */
const name = "router-workbench";
/** 必需依赖：webServer/connection 挂路由，routerCollaboration 取共享存储单实例。 */
const inject = [
	"webServer",
	"connection",
	"routerCollaboration"
];
/** 行配置：无（与 tools 行同款空对象，让形状显式、可测）。 */
const Config = Schema.object({});
/**
* 注册五条工作台路由（records / record / roles / models / prompt），与工具行共享同一
* RecordStore/RoleStore 单实例。sessionController 可选注入（models 路由用）；取不到时
* models 路由返回 unavailable:true。返回联合注销器交给宿主 effect 生命周期。
*/
function apply(ctx) {
	let scFace;
	let mcFace;
	let scWarned = false;
	const warnScUnavailable = () => {
		if (scWarned) return;
		scWarned = true;
		console.warn("[dsh-router] workbench: sessionController.modelCatalog 不可用，models 路由将返回 unavailable:true");
	};
	let llmFace;
	const fibers = [];
	const track = (fiber) => {
		if (typeof fiber === "object" && fiber !== null) fibers.push(fiber);
	};
	const injectFn = ctx.inject;
	if (typeof injectFn !== "function") warnScUnavailable();
	else {
		track(injectFn(["sessionController"], (child) => {
			const sc = child.sessionController;
			if (sc !== void 0 && typeof sc.modelCatalog === "function") scFace = sc;
			else if (mcFace === void 0) warnScUnavailable();
		}));
		track(injectFn(["modelController"], (child) => {
			const mc = child.modelController;
			if (mc !== void 0 && typeof mc.catalog === "function") mcFace = { catalog: () => mc.catalog() };
		}));
		track(injectFn(["llm"], (child) => {
			const llm = child.llm;
			if (llm !== void 0 && typeof llm.listProviders === "function" && typeof llm.listModels === "function") llmFace = llm;
		}));
	}
	try {
		registerCollaborationRoutes(ctx, {
			records: ctx.routerCollaboration.records,
			roles: ctx.routerCollaboration.roles,
			routerPrompt: ctx.routerCollaboration.routerPrompt,
			sessionRules: ctx.routerCollaboration.sessionRules,
			prefixStats: ctx.routerCollaboration.prefixStats,
			sessionController: wrapCatalogReader(() => scFace, () => mcFace),
			llm: () => llmFace,
			modelLevels: ctx.routerCollaboration.modelLevels,
			modelWeights: ctx.routerCollaboration.modelWeights,
			concurrency: ctx.routerCollaboration.providerConcurrency,
			roleProblems: ctx.routerCollaboration.roleProblems,
			dispatchedSessions: createDispatchedSessionsSource({ dataDir: ctx.routerCollaboration.dataDir })
		});
		console.log("[dsh-router] workbench routes registered: /router/collaboration/records, /router/collaboration/record, /router/collaboration/roles, /router/collaboration/models, /router/collaboration/prompt, /router/collaboration/model-levels, /router/collaboration/model-weights, /router/collaboration/provider-concurrency, /router/collaboration/role-problems, /router/collaboration/dispatched-sessions, /router/collaboration/session-rules/refresh, /router/collaboration/prefix-stats");
	} catch (error) {
		console.warn("[dsh-router] workbench routes registration failed:", error instanceof Error ? error.message : String(error));
	}
	return () => {
		for (const fiber of fibers) try {
			const result = fiber.dispose?.();
			if (result !== void 0 && typeof result.then === "function") result.catch(() => {});
		} catch {}
	};
}

//#endregion
export { Config, apply, inject, name };
//# sourceMappingURL=workbench.js.map