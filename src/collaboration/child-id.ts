/**
 * 子会话 ID 预分配（2026-12-16 起）。
 *
 * 派发要先把「职责预热 + 会话绑定」写在启动之前——子会话第一轮组装系统提示词时，绑定文件
 * 与职责缓存必须已经在（否则首轮拿不到职责段）。要写绑定就得先知道子会话 ID：宿主
 * startActivation 接受顶层 `childId`（0.2.2-rc.1 起，采纳为子会话 ID；更早的宿主忽略它），
 * 所以这里按「任务 × 角色」发号：
 *
 *   t<完整任务 ID>-<角色段>-<序号>-<发号器标记>
 *   例：t600b3687-6fb9-4d94-b474-05402ee454d0-role-3f9a1c-1-9f2c41ab
 *
 * 序号各算各的，**只增不复用**：号在返回前就写盘，派发失败、撤销、重试都不回退（重试换新号），
 * 所以一个号只对应一次派发尝试。进程内用一条 promise 链串行化，保证并发派发不拿到同一个号。
 *
 * **同一 dataDir 可能同时被多个宿主进程使用**（桌面版与命令行默认都落在 ~/.dsh/router）：
 * 序号文件各自读改写、互相覆盖，序号本身跨进程不可靠。所以 ID 末尾带发号器实例级的随机标记
 * （跨进程不可能撞号），进程内另记一份高水位（文件被别的进程或旧备份覆盖、被删，同一进程也不
 * 重发旧号）。跨进程只保证 ID 不撞；序号文件只保证单进程内只增不复用。
 *
 * 序号文件读不出来（不是合法 JSON / 形状不对 / 读盘失败）时抛错：派发侧据此退回「启动后再
 * 绑定」的旧时序并告警，绝不在不知道上一个号的情况下从头发号（那会与宿主里已有的会话撞号）。
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 协作命名空间（与 RecordStore/RoleStore 一致）。 */
const NAMESPACE = 'collaboration'
/** 序号文件名（collaboration/child-id-seq.json）。 */
const SEQ_FILE = 'child-id-seq.json'

/** 子会话 ID 发号器（派发侧依赖；缺席时派发不预分配，走启动后再绑定的旧时序）。 */
export interface ChildIdReserver {
  /** 取下一个号并落盘（任务 × 角色各自计数，只增不复用）。 */
  reserve(input: { taskId: string; roleName: string }): Promise<string>
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/** 只留小写字母与数字，其余折成连字符；首尾连字符去掉。 */
function slug(value: string, max: number): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max)
}

/**
 * 任务段：**完整**任务 ID（UUID 原样；其余字符折成连字符）。只取前 8 位会让前 8 位相同的
 * 两个任务撞号（序号是按任务各算各的），所以整段都放进来。
 */
function taskSegment(taskId: string): string {
  const s = slug(taskId, taskId.length)
  return s === '' ? 'task' : s
}

/**
 * 角色段：可读片段 + 角色名哈希前 6 位。哈希是必须的——不同角色名会折成同一个片段
 * （「Codex 代码审查员」「Codex 实施工程师」都折成 codex），而序号是按角色名各算各的，
 * 不加哈希两个角色会拿到同一个 ID。
 */
function roleSegment(roleName: string): string {
  const s = slug(roleName, 24)
  const hash = createHash('sha256').update(roleName).digest('hex').slice(0, 6)
  return `${s === '' ? 'role' : s}-${hash}`
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** 读序号文件：不存在＝空表；存在但读不懂＝抛错（不猜、不覆盖）。 */
async function readSeq(path: string): Promise<Map<string, Map<string, number>>> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (isEnoent(error)) return new Map()
    throw error
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error(`子会话序号文件不是合法 JSON：${path}`)
  }
  const tasks = (raw as { tasks?: unknown } | null)?.tasks
  if (typeof raw !== 'object' || raw === null || typeof tasks !== 'object' || tasks === null || Array.isArray(tasks)) {
    throw new Error(`子会话序号文件形状不对：${path}`)
  }
  const table = new Map<string, Map<string, number>>()
  for (const [taskId, roles] of Object.entries(tasks as Record<string, unknown>)) {
    if (typeof roles !== 'object' || roles === null || Array.isArray(roles)) {
      throw new Error(`子会话序号文件形状不对：${path}`)
    }
    const byRole = new Map<string, number>()
    for (const [roleName, count] of Object.entries(roles as Record<string, unknown>)) {
      if (!isCount(count)) throw new Error(`子会话序号文件形状不对：${path}`)
      byRole.set(roleName, count)
    }
    table.set(taskId, byRole)
  }
  return table
}

/** 写序号文件：临时文件 + rename 原子替换（半截文件不算数）。 */
async function writeSeq(path: string, table: Map<string, Map<string, number>>): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  // 临时文件名每次都不同：同一 dataDir 上的并发写者（别的进程、同进程里的另一个发号器）各写各的，
  // 不会互相把对方的临时文件 rename 走。
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  const tasks: Record<string, Record<string, number>> = {}
  for (const [taskId, byRole] of table) tasks[taskId] = Object.fromEntries(byRole)
  try {
    await writeFile(tmp, `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`, 'utf8')
    await rename(tmp, path)
  } catch (error) {
    try {
      await rm(tmp, { force: true })
    } catch {
      // 清临时文件失败不掩盖原始错误。
    }
    throw error
  }
}

/** 创建发号器（按 dataDir 落盘）。 */
export function createChildIdReserver(deps: { dataDir: string }): ChildIdReserver {
  const path = join(deps.dataDir, NAMESPACE, SEQ_FILE)
  /** 发号器实例的随机标记（每次装配各有一个）：同一 dataDir 被多个进程或多个实例共用时靠它保证 ID 不撞。 */
  const processTag = randomBytes(4).toString('hex')
  /** 进程内高水位（任务 × 角色）：文件被别的进程/旧备份覆盖或被删时，同一进程也不重发旧号。 */
  const issued = new Map<string, Map<string, number>>()
  // 串行链：后一次等前一次落定（成功失败都继续发号——已写盘的号不回退）。
  let tail: Promise<unknown> = Promise.resolve()
  return {
    reserve({ taskId, roleName }): Promise<string> {
      const next = tail.then(async () => {
        if (taskId.trim() === '' || roleName.trim() === '') throw new Error('预分配子会话 ID 需要 taskId 与角色名')
        const table = await readSeq(path)
        const byRole = table.get(taskId) ?? new Map<string, number>()
        const high = issued.get(taskId) ?? new Map<string, number>()
        const seq = Math.max(byRole.get(roleName) ?? 0, high.get(roleName) ?? 0) + 1
        byRole.set(roleName, seq)
        table.set(taskId, byRole)
        await writeSeq(path, table)
        high.set(roleName, seq)
        issued.set(taskId, high)
        return `t${taskSegment(taskId)}-${roleSegment(roleName)}-${seq}-${processTag}`
      })
      tail = next.catch(() => undefined)
      return next
    },
  }
}
