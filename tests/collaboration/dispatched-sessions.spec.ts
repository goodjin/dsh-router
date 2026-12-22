/**
 * 派发子会话汇总来源测试（设计文档 §5.1 / §8）。
 *
 * 覆盖：
 *  - 多个根会话汇总；只取 kind === 'assignment' 记录（report/task 忽略）；
 *  - 同一子会话出现多次（续派、多次分工）取 updatedAt 最大者；
 *  - parentSessionId 从记录 sessions[] 带出；旧记录缺省照常输出（无该字段）；
 *  - label 缺失（空白）时回退 title 里「：」前的部分；
 *  - workLabel 原样透传（未知值不拦）；
 *  - path-guard：符号链接目录 / 符号链接文件跳过；
 *  - 缓存：整次扫描 2 秒内复用；文件变化（mtime/size）后重读；并发调用共享同一在途扫描。
 */

import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { createDispatchedSessionsSource, SCAN_REUSE_MS, type DispatchedSessionsFs } from '../../src/collaboration/dispatched-sessions.ts'
import { createRecordStore } from '../../src/collaboration/records.ts'

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

async function freshDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'router-dispatched-'))
  roots.push(dir)
  return dir
}

/** 写一条 assignment 记录（走真实 RecordStore），返回 { dataDir, recordPath }。 */
async function seedAssignment(dataDir: string, opts: {
  rootSessionId: string
  title: string
  body?: string
  workLabel?: string
  sessions: Array<{ sessionId: string; label: string; parentSessionId?: string }>
  kind?: 'assignment' | 'report'
}): Promise<{ taskId: string; recordId: string; path: string }> {
  const store = createRecordStore(dataDir)
  const task = await store.create(opts.rootSessionId, { kind: 'task', title: `任务 ${opts.rootSessionId}`, body: '目标' })
  const saved = await store.create(opts.rootSessionId, {
    kind: opts.kind ?? 'assignment',
    taskId: task.record.taskId,
    title: opts.title,
    body: opts.body ?? '正文',
    ...(opts.workLabel === undefined ? {} : { workLabel: opts.workLabel as never }),
    sessions: opts.sessions,
  })
  return { taskId: task.record.taskId, recordId: saved.record.id, path: saved.path }
}

describe('dispatched-sessions — 多根汇总与行形状', () => {
  it('汇总全部根会话的 assignment 记录：带 childSessionId / parentSessionId / roleName / workLabel / 时间戳 / 排查字段', async () => {
    const dataDir = await freshDir()
    await seedAssignment(dataDir, {
      rootSessionId: 'root-a',
      title: '执行者：做一件事',
      workLabel: '进行中',
      sessions: [{ sessionId: 'child-a1', label: '执行者', parentSessionId: 'parent-a' }],
    })
    await seedAssignment(dataDir, {
      rootSessionId: 'root-b',
      title: '调研员：查一件事',
      workLabel: '待处理',
      sessions: [{ sessionId: 'child-b1', label: '调研员' }],
    })
    const source = createDispatchedSessionsSource({ dataDir })
    const snapshot = await source.list()
    expect(snapshot.rows.map((r) => r.childSessionId).sort()).toEqual(['child-a1', 'child-b1'])
    const a1 = snapshot.rows.find((r) => r.childSessionId === 'child-a1')!
    expect(a1).toMatchObject({
      parentSessionId: 'parent-a',
      roleName: '执行者',
      workLabel: '进行中',
      rootSessionId: 'root-a',
    })
    expect(typeof a1.createdAt).toBe('number')
    expect(typeof a1.updatedAt).toBe('number')
    const b1 = snapshot.rows.find((r) => r.childSessionId === 'child-b1')!
    expect('parentSessionId' in b1).toBe(false)
    expect(b1).toMatchObject({ roleName: '调研员', workLabel: '待处理', rootSessionId: 'root-b' })
    expect(snapshot.etag.startsWith('"')).toBe(true)
    expect(typeof snapshot.generatedAt).toBe('number')
  })

  it('非 assignment 记录忽略（report 的 sessions 不进汇总）；无记录时返回空清单', async () => {
    const dataDir = await freshDir()
    await seedAssignment(dataDir, {
      rootSessionId: 'root-a',
      title: '执行者：报告',
      kind: 'report',
      sessions: [{ sessionId: 'child-report', label: '执行者' }],
    })
    const source = createDispatchedSessionsSource({ dataDir })
    const snapshot = await source.list()
    expect(snapshot.rows).toEqual([])
    const emptyDir = await freshDir()
    expect((await createDispatchedSessionsSource({ dataDir: emptyDir }).list()).rows).toEqual([])
  })

  it('同一子会话出现多次时取 updatedAt 最大者', async () => {
    const dataDir = await freshDir()
    // 用可控时钟写两条记录：第二条 updatedAt 更大。
    let clock = 1000
    const store = createRecordStore(dataDir, { now: () => (clock += 1000) })
    const task = await store.create('root-a', { kind: 'task', title: '任务', body: '目标' })
    await store.create('root-a', {
      kind: 'assignment',
      taskId: task.record.taskId,
      title: '执行者：第一次',
      body: '旧',
      workLabel: '待处理',
      sessions: [{ sessionId: 'child-dup', label: '执行者', parentSessionId: 'parent-old' }],
    })
    await store.create('root-a', {
      kind: 'assignment',
      taskId: task.record.taskId,
      title: '调研员：第二次',
      body: '新',
      workLabel: '进行中',
      sessions: [{ sessionId: 'child-dup', label: '调研员', parentSessionId: 'parent-new' }],
    })
    const snapshot = await createDispatchedSessionsSource({ dataDir }).list()
    expect(snapshot.rows).toHaveLength(1)
    expect(snapshot.rows[0]).toMatchObject({
      childSessionId: 'child-dup',
      parentSessionId: 'parent-new',
      roleName: '调研员',
      workLabel: '进行中',
    })
  })

  it('label 缺失（空白）时回退 title 里「：」前的部分；workLabel 未知值原样透传', async () => {
    const dataDir = await freshDir()
    await seedAssignment(dataDir, {
      rootSessionId: 'root-a',
      title: '调研员：查一件事',
      workLabel: '受阻',
      sessions: [{ sessionId: 'child-blank-label', label: '   ', parentSessionId: 'p' }],
    })
    const snapshot = await createDispatchedSessionsSource({ dataDir }).list()
    expect(snapshot.rows[0]).toMatchObject({ roleName: '调研员', workLabel: '受阻' })
  })

  it('rows 稳定排序：createdAt 升序，再按 childSessionId；同内容多次扫描 ETag 相同', async () => {
    const dataDir = await freshDir()
    await seedAssignment(dataDir, {
      rootSessionId: 'root-a',
      title: 'a',
      sessions: [
        { sessionId: 'child-2', label: 'a' },
        { sessionId: 'child-1', label: 'a' },
      ],
    })
    const source = createDispatchedSessionsSource({ dataDir, now: () => 10_000 })
    const first = await source.list()
    expect(first.rows.map((r) => r.childSessionId)).toEqual(['child-1', 'child-2'])
    const second = await createDispatchedSessionsSource({ dataDir, now: () => 20_000 }).list()
    expect(second.etag).toBe(first.etag)
  })
})

describe('dispatched-sessions — path-guard（符号链接跳过）', () => {
  it('符号链接的根会话目录 / 任务目录 / 记录文件一律跳过', async () => {
    const dataDir = await freshDir()
    await seedAssignment(dataDir, {
      rootSessionId: 'root-real',
      title: '执行者：真实',
      sessions: [{ sessionId: 'child-real', label: '执行者' }],
    })
    // 另建一个目录放一条合法记录，然后用符号链接挂进 roots 与某任务目录。
    const outside = await freshDir()
    const saved = await seedAssignment(outside, {
      rootSessionId: 'root-outside',
      title: '执行者：外部',
      sessions: [{ sessionId: 'child-outside', label: '执行者' }],
    })
    const realRootDir = join(dataDir, 'collaboration', 'roots', 'symlink-root')
    const outsideRoots = join(outside, 'collaboration', 'roots')
    // 把外部根目录（真实存在、含 tasks）符号链接成 dataDir 下的一个根会话目录。
    const { readdir } = await import('node:fs/promises')
    const outsideRootName = (await readdir(outsideRoots))[0]!
    await symlink(join(outsideRoots, outsideRootName), realRootDir)
    // 在真实根目录下塞一个符号链接记录文件（指向外部记录）。
    const realRoots = join(dataDir, 'collaboration', 'roots')
    const realRootName = (await readdir(realRoots)).find((n) => n !== 'symlink-root')!
    const realTaskDir = join(realRoots, realRootName, 'tasks', saved.taskId)
    const { mkdir } = await import('node:fs/promises')
    await mkdir(realTaskDir, { recursive: true })
    await symlink(saved.path, join(realTaskDir, 'linked-record.json'))

    const snapshot = await createDispatchedSessionsSource({ dataDir }).list()
    expect(snapshot.rows.map((r) => r.childSessionId)).toEqual(['child-real'])
  })
})

describe('dispatched-sessions — 缓存与并发保护', () => {
  it('2 秒内复用整次扫描；文件变化后重读新内容', async () => {
    const dataDir = await freshDir()
    const seeded = await seedAssignment(dataDir, {
      rootSessionId: 'root-a',
      title: '执行者：第一次',
      workLabel: '待处理',
      sessions: [{ sessionId: 'child-1', label: '执行者' }],
    })
    let now = 1000
    const source = createDispatchedSessionsSource({ dataDir, now: () => now })
    const first = await source.list()
    expect(first.rows[0]!.workLabel).toBe('待处理')

    // 改盘：直接把记录文件改成另一条更大的 assignment 记录（size 变化触发文件缓存失效）。
    const { readFile } = await import('node:fs/promises')
    const raw = JSON.parse(await readFile(seeded.path, 'utf8')) as Record<string, unknown>
    raw.workLabel = '进行中'
    raw.body = '改过的正文'.repeat(20)
    await writeFile(seeded.path, JSON.stringify(raw, null, 2), 'utf8')

    // 2 秒窗口内：仍返回旧快照（不重读盘）。
    now = 1000 + SCAN_REUSE_MS - 1
    const reused = await source.list()
    expect(reused.rows[0]!.workLabel).toBe('待处理')

    // 过窗口后：重新扫描，文件缓存按 mtime/size 失效并重读。
    now = 1000 + SCAN_REUSE_MS
    const refreshed = await source.list()
    expect(refreshed.rows[0]!.workLabel).toBe('进行中')
  })

  it('并发调用共享同一在途扫描（readdir roots 只发生一次）', async () => {
    const dataDir = await freshDir()
    await seedAssignment(dataDir, {
      rootSessionId: 'root-a',
      title: '执行者：并发',
      sessions: [{ sessionId: 'child-1', label: '执行者' }],
    })
    const nodeFs = await import('node:fs/promises')
    let rootsReads = 0
    const countingFs: DispatchedSessionsFs = {
      readdir: async (path) => {
        if (path.endsWith(join('collaboration', 'roots'))) rootsReads += 1
        return nodeFs.readdir(path)
      },
      lstat: async (path) => {
        const stat = await nodeFs.lstat(path)
        return {
          isSymbolicLink: () => stat.isSymbolicLink(),
          isDirectory: () => stat.isDirectory(),
          isFile: () => stat.isFile(),
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        }
      },
      readFile: (path) => nodeFs.readFile(path, 'utf8'),
    }
    const source = createDispatchedSessionsSource({ dataDir, fs: countingFs, now: () => 5000 })
    const [a, b, c] = await Promise.all([source.list(), source.list(), source.list()])
    expect(rootsReads).toBe(1)
    expect(a.rows).toEqual(b.rows)
    expect(b.rows).toEqual(c.rows)
    expect(a.rows).toHaveLength(1)
  })
})
