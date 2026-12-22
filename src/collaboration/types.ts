/**
 * 轻量团队协作共享类型与结构化错误（计划 Task 1）。
 *
 * 新代码全部集中于 src/collaboration/；本模块只定义数据类型、存储接口与
 * CollaborationError，零 node 依赖、零宿主（DSH）依赖、零旧 TaskLedger/RouterCore 依赖。
 * 数据布局：collaboration/roots/<sha256(rootSessionId)>/tasks/<taskId>/<recordId>.json，
 * 角色位于 collaboration/roles/<角色名>.md（正文是职责；可选文末候选围栏）。
 * rootSessionId 哈希只用于文件名，不产生权限。
 */

/** 记录种类：任务说明 / 分工记录 / 工作报告 / 汇总报告。 */
export type RecordKind = 'task' | 'assignment' | 'report' | 'summary'

/** 工作标签：仅四态，不从会话结束或测试退出码推断业务完成。 */
export type WorkLabel = '待处理' | '进行中' | '受阻' | '已报告'

/** 会话关联：仅用于展示与跳转，不自动读取或执行。 */
export interface SessionLink {
  sessionId: string
  label: string
  /**
   * 派发该子会话时的父会话 id（可选，只增不改：旧记录没有这个字段照常读）。
   * 由 router_dispatch 在登记分工记录时写入（派发时父会话已知）；树形会话列表据此把
   * 子会话挂到父会话行下面，缺省时由浏览器侧用会话清单的父子关系补。
   */
  parentSessionId?: string
}

/** 成果引用：展示引用，不自动读取、执行或覆盖目标。 */
export interface ArtifactRef {
  location: string
  label: string
}

/** 新建记录入参。空 body 合法，空 title 不合法。 */
export interface RecordDraft {
  kind: RecordKind
  taskId?: string
  parentRecordId?: string
  title: string
  body: string
  workLabel?: WorkLabel
  sessions?: SessionLink[]
  artifacts?: ArtifactRef[]
}

/** 落库后的完整工作记录。种类、归属（taskId/rootSessionId）与创建时间不可更新。 */
export interface WorkRecord extends RecordDraft {
  id: string
  taskId: string
  rootSessionId: string
  createdAt: number
  updatedAt: number
}

/** 更新补丁：只允许改标题、正文、工作标签、会话关联与成果引用。 */
export type RecordPatch = Partial<Pick<RecordDraft, 'title' | 'body' | 'workLabel' | 'sessions' | 'artifacts'>>

/** 列表查询：可选按任务与种类过滤。 */
export interface RecordQuery {
  taskId?: string
  kind?: RecordKind
}

/** 保存结果：记录与其实际落盘路径（模型无需猜测路径）。 */
export interface SavedRecord {
  record: WorkRecord
  path: string
}

/**
 * 角色模板：一个角色一个 md 文件。文件名 = 角色 ID（稳定，不随名称变）。
 * name 是角色名（可变，改名只改文件内容、路径不动）；description 是职责正文。
 * 候选模型围栏已退役（派发按能力级别选模型），角色文件只存围栏 + 职责正文。
 */
export interface RoleTemplate {
  /** 角色 ID（=md 文件名主干）。一经分配不再变化，改名也不变。 */
  id: string
  /** 角色名（可改；全局唯一）。 */
  name: string
  description: string
}

/** 工作记录存储：模型主导读写，文件是唯一事实源，无全局索引/Markdown 副本。 */
export interface RecordStore {
  create(rootSessionId: string, input: RecordDraft): Promise<SavedRecord>
  read(rootSessionId: string, taskId: string, recordId: string): Promise<SavedRecord>
  list(rootSessionId: string, query?: RecordQuery): Promise<WorkRecord[]>
  update(rootSessionId: string, taskId: string, recordId: string, patch: RecordPatch): Promise<SavedRecord>
  /**
   * 清理一个还没有任何子记录的任务记录（派发在启动前被拒绝时，删掉本次自动新建的任务）。
   * 任务不存在 → false；任务下已有别的记录 → 拒绝（INVALID_INPUT），绝不连带删除。
   */
  removeTask?(rootSessionId: string, taskId: string): Promise<boolean>
}

/** 角色模板存储：用户与模型通过同一保存能力创建/修改（带 ID 按 ID 更新、不带 ID 新建；名称唯一）。 */
export interface RoleStore {
  list(): Promise<RoleTemplate[]>
  /** 按角色名读一个角色模板；名读不到时按 ID 读（派发可容忍传 ID）。 */
  read(key: string): Promise<RoleTemplate>
  /**
   * 保存角色。带 id = 按该 ID 更新（改名只改文件内容、文件路径不动）；
   * 不带 id = 新建（按名称派生确定性 ID）。
   * 名称全局唯一：与别的角色重名整次拒绝（INVALID_INPUT），不静默产生两个同名角色。
   */
  save(input: { id?: string; name: string; description: string }): Promise<RoleTemplate>
  /**
   * 按角色名或 ID 删除角色模板文件；不存在时静默返回 false。只给「退役预置角色」用：
   * 职责正文仍等于某版预置文本（= 用户没改过）才删，用户改过的永不动。
   */
  remove(key: string): Promise<boolean>
  /** 一次性把旧版 <uuid>.json 角色迁成 md；原 json 保留不删，坏文件跳过。 */
  migrateLegacyJson(): Promise<void>
  /**
   * 一次性把旧格式（文件名=角色名、无角色围栏）的 md 迁成 <id>.md 新格式：
   * 先写新文件、确认可读且正文逐字保留，再删旧文件；迁移残留（旧文件与新文件同名同角色）
   * 直接删旧文件。迁移前把整个 roles 目录备份到 collaboration/roles.bak-<时间戳>/（只备一次）。
   */
  migrateToIds(): Promise<RoleMigrationReport>
  /**
   * 坏角色文件清单（角色围栏坏、读失败、PathGuard 判定）：逐文件容错后跳过的文件，
   * 每项带 file（文件名）、path（绝对路径）、code、message。坏文件不自动改写、不自动删除。
   */
  problems(): Promise<RoleProblem[]>
}

/** 一个坏角色文件的问题（readAll 逐文件容错跳过时记录）。 */
export interface RoleProblem {
  /** 角色 ID 主干（= 文件名去掉 .md；read(坏文件 id) 按它命中、save 新建避让用它）。 */
  file: string
  /** 绝对路径。 */
  path: string
  /** 错误码（INVALID_INPUT = 角色围栏坏；IO_ERROR = 读失败等）。 */
  code: string
  /** 错误消息。 */
  message: string
}

/** 一次性 ID 迁移的结果（供启动日志与报告引用）。 */
export interface RoleMigrationReport {
  /** 迁移成功（写成新格式文件并删掉旧文件）的角色数。 */
  migrated: number
  /** 清掉的迁移残留（旧格式重复文件）数。 */
  removed: number
  /** 备份目录路径；没有需要迁移的旧文件时缺省。 */
  backupPath?: string
}

/**
 * 协作域结构化错误码。记录/模板/派发等操作各取一类，调用方按 code 分流，不解析消息文本。
 * - INVALID_INPUT：调用方传参坏（缺字段、类型不对、枚举外取值）。
 * - NOT_FOUND / CORRUPT_RECORD / IO_ERROR：存储层读到的记录/文件问题。
 * - NO_QUESTIONS / NO_CONTROLLER / CREATE_FAILED：router_open_session（无关新任务分流）
 *   的机会式宿主服务缺失或建会话失败——弹窗前抛出，不留半成品会话。
 * - NOT_ROOT / KIND_UNKNOWN / NO_AGENT / NO_CWD / ASK_FAILED：router_open_session 的调用方
 *   与位置判定——非根会话、读不出身份、拿不到调用方、两处位置都读不到、提问服务抛错，
 *   都在弹窗前抛出，不留会话。
 */
export type CollaborationErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CORRUPT_RECORD'
  | 'IO_ERROR'
  | 'NO_QUESTIONS'
  | 'NO_CONTROLLER'
  | 'CREATE_FAILED'
  | 'NOT_ROOT'
  | 'KIND_UNKNOWN'
  | 'NO_AGENT'
  | 'NO_CWD'
  | 'ASK_FAILED'

/** 协作域统一错误。 */
export class CollaborationError extends Error {
  /** 错误码，调用方以此分流。 */
  readonly code: CollaborationErrorCode

  constructor(code: CollaborationErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'CollaborationError'
    this.code = code
  }
}

/** 文件 stat 的最小形状（lstat 返回满足此接口）。 */
export interface FileStat {
  isSymbolicLink(): boolean
  isFile(): boolean
}

/**
 * 协作存储依赖的最小文件系统能力。生产用 node:fs/promises 实现；
 * 测试注入内存/真实临时目录实现并可让 rename 失败以验证保旧文件。
 */
export interface CollaborationFs {
  mkdirp(dir: string): Promise<void>
  readFile(path: string): Promise<string>
  readdir(path: string): Promise<string[]>
  writeFile(path: string, content: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  remove(path: string): Promise<void>
  lstat(path: string): Promise<FileStat>
}

/** RecordStore 可注入依赖：时间、UUID 与文件系统，供单测固定。 */
export interface RecordStoreDeps {
  now?: () => number
  uuid?: () => string
  fs?: CollaborationFs
}

/** RoleStore 可注入依赖：文件系统（md 无时间戳/编号，供单测注入）与时钟（备份目录时间戳）。 */
export interface RoleStoreDeps {
  fs?: CollaborationFs
  /** 当前时间（毫秒）；只用于备份目录名的时间戳，供单测固定。 */
  now?: () => number
}
