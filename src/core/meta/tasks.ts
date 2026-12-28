import { promises as fs } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../fs/atomicWrite'
import type {
  StickyNoteState,
  Subtask,
  Task,
  TaskList,
  RepeatRule,
  TaskPriority,
  TaskStatus,
  TaskTrashEntry,
  TasksFile,
  TasksLoadResult
} from '../../shared/types'

/**
 * 清单数据（meta/tasks.json）的规范化与读写。
 *
 * 为什么要规范化：这份文件是明文 JSON，用户可能直接用编辑器改，
 * 也可能被外部 AI 工具写坏。读取时逐字段校验，坏数据只丢掉单条，
 * 不让整个清单模块打不开；写回时同样走一遍，界面拿到的就是磁盘上的样子。
 *
 * 安全约定（2026-12-18）：
 * - "文件不存在"和"文件存在但读不出来/解析失败"必须区分：后者备份原文件、
 *   返回 corrupted=true，由界面进入只读保护，绝不能用空档案覆盖原文件。
 * - 空标题不再丢弃整条任务：编辑过程中标题可能暂时为空，回退为「未命名任务」。
 * - 每次成功写入前保留上一版 tasks.json.bak。
 */

const TASKS_FILE = 'tasks.json'
const BACKUP_FILE = 'tasks.json.bak'
const CORRUPT_BACKUP_FILE = 'tasks.corrupt.bak'
const TRASH_FILE = join('.orbit', 'tasks-trash.json')
const TRASH_LIMIT = 200

/** 合法的任务状态 / 优先级档位 */
const STATUSES: TaskStatus[] = ['todo', 'doing', 'done']
const PRIORITIES: TaskPriority[] = ['high', 'medium', 'low']
const REPEATS: RepeatRule[] = ['daily', 'weekdays', 'weekly', 'monthly']

function metaDir(root: string): string {
  return join(root, 'meta')
}

function emptyTasks(): TasksFile {
  return { version: 1, groups: [], lists: [] }
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

/**
 * 日期只接受真实存在的 YYYY-MM-DD。
 * 只查正则会放过 2026-12-99 这种坏值，排序和时间线会因此多出一个永远到不了的列。
 */
function normalizeDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
  const date = new Date(y, mo - 1, d)
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null
  return value
}

/** 逐任务提醒时刻：只接受真实存在的 YYYY-MM-DDTHH:mm（本地时间，不带时区） */
function normalizeRemindAt(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value)
  if (!m) return null
  if (!normalizeDate(`${m[1]}-${m[2]}-${m[3]}`)) return null
  const hh = Number(m[4])
  const mm = Number(m[5])
  if (hh > 23 || mm > 59) return null
  return value
}

/** 字符串数组：去重、去空、限长，避免手改文件时塞进奇怪的值 */
function stringList(value: unknown, limit = 64): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const s = item.trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= limit) break
  }
  return out
}

function normalizeSubtask(raw: unknown, seen: Set<string>): Subtask | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Record<string, unknown>
  const id = asString(s.id)
  const title = asString(s.title).trim()
  if (!id || !title || seen.has(id)) return null
  seen.add(id)
  return { id, title, done: s.done === true }
}

function normalizeSticky(raw: unknown): StickyNoteState | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Record<string, unknown>
  if (typeof s.x !== 'number' || !Number.isFinite(s.x)) return null
  if (typeof s.y !== 'number' || !Number.isFinite(s.y)) return null
  return { x: Math.round(s.x), y: Math.round(s.y), pinned: s.pinned !== false }
}

function normalizeTask(raw: unknown, seen: Set<string>): Task | null {
  if (!raw || typeof raw !== 'object') return null
  const t = raw as Record<string, unknown>
  const id = asString(t.id)
  if (!id || seen.has(id)) return null
  seen.add(id)

  // 空标题不丢整条：详情面板编辑时标题会短暂为空，回退成占位名，避免误删任务
  const title = asString(t.title).trim() || '未命名任务'

  const status = STATUSES.includes(t.status as TaskStatus) ? (t.status as TaskStatus) : 'todo'
  const priority = PRIORITIES.includes(t.priority as TaskPriority)
    ? (t.priority as TaskPriority)
    : null

  const subSeen = new Set<string>()
  const subtasks = Array.isArray(t.subtasks)
    ? t.subtasks
        .map((s) => normalizeSubtask(s, subSeen))
        .filter((s): s is Subtask => s !== null)
    : []

  const estimate = typeof t.estimate === 'number' && Number.isFinite(t.estimate) && t.estimate > 0
    ? Math.round(t.estimate)
    : null

  const doneAt = normalizeDate(t.doneAt)

  return {
    id,
    title,
    status,
    priority,
    tags: stringList(t.tags),
    due: normalizeDate(t.due),
    start: normalizeDate(t.start),
    scheduled: normalizeDate(t.scheduled),
    estimate,
    subtasks,
    goal: typeof t.goal === 'string' && t.goal ? t.goal : null,
    note: asString(t.note),
    createdAt: normalizeDate(t.createdAt) ?? new Date().toISOString().slice(0, 10),
    // 标成完成却没写完成日时补今天，保证 meta 行有内容可显示
    doneAt: status === 'done' ? (doneAt ?? new Date().toISOString().slice(0, 10)) : null,
    repeat: REPEATS.includes(t.repeat as RepeatRule) ? (t.repeat as RepeatRule) : null,
    archived: t.archived === true,
    blockedBy: typeof t.blockedBy === 'string' && t.blockedBy ? t.blockedBy : null,
    remindAt: normalizeRemindAt(t.remindAt),
    sticky: normalizeSticky(t.sticky)
  }
}

function normalizeList(raw: unknown, seen: Set<string>, stats?: { dropped: number }): TaskList | null {
  if (!raw || typeof raw !== 'object') {
    if (stats) stats.dropped += 1
    return null
  }
  const l = raw as Record<string, unknown>
  const id = asString(l.id)
  if (!id || seen.has(id)) {
    if (stats) stats.dropped += 1
    return null
  }
  seen.add(id)
  const name = asString(l.name).trim() || '未命名清单'

  const taskSeen = new Set<string>()
  const rawTasks = Array.isArray(l.tasks) ? l.tasks : []
  const tasks = rawTasks
    .map((t) => normalizeTask(t, taskSeen))
    .filter((t): t is Task => t !== null)
  if (stats) stats.dropped += rawTasks.length - tasks.length

  return {
    id,
    name,
    group: asString(l.group).trim(),
    pinned: l.pinned === true,
    tasks
  }
}

/** 整份文件规范化：名单去重、清单/任务去重、空分组保留 */
function normalizeTasks(raw: unknown, stats?: { dropped: number }): TasksFile {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const groups = stringList(source.groups)

  const listSeen = new Set<string>()
  const rawLists = Array.isArray(source.lists) ? source.lists : []
  const lists = rawLists
    .map((l) => normalizeList(l, listSeen, stats))
    .filter((l): l is TaskList => l !== null)
  if (stats && !Array.isArray(source.lists) && source.lists !== undefined) stats.dropped += 1

  // 清单里出现但没登记到名册的分组补进去，保证左栏一定看得到
  for (const list of lists) {
    if (list.group && !groups.includes(list.group)) groups.push(list.group)
  }

  return { version: 1, groups, lists }
}

/** 把损坏的原文件复制一份留底；已存在旧备份时不覆盖，返回备份路径 */
async function backupCorrupt(root: string, file: string): Promise<string | null> {
  const target = join(metaDir(root), CORRUPT_BACKUP_FILE)
  try {
    await fs.access(target)
    return target
  } catch {
    // 还没有备份，继续复制
  }
  try {
    await fs.copyFile(file, target)
    return target
  } catch {
    return null
  }
}

/**
 * 读文件：区分「不存在」「正常」「损坏」三种情况。
 * 损坏时返回空档案 + corrupted=true，并尽量把原文件备份到 meta/tasks.corrupt.bak。
 */
export async function readTasksSafe(root: string): Promise<TasksLoadResult> {
  const file = join(metaDir(root), TASKS_FILE)
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return { file: emptyTasks(), corrupted: false, backupPath: null, dropped: 0, error: '' }
    }
    const backupPath = await backupCorrupt(root, file)
    return {
      file: emptyTasks(),
      corrupted: true,
      backupPath,
      dropped: 0,
      error: `读取清单文件失败：${err instanceof Error ? err.message : String(err)}`
    }
  }

  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('顶层结构不是对象')
    }
    const stats = { dropped: 0 }
    const normalized = normalizeTasks(parsed, stats)
    return {
      file: normalized,
      corrupted: false,
      backupPath: null,
      dropped: stats.dropped,
      error: ''
    }
  } catch (err) {
    const backupPath = await backupCorrupt(root, file)
    return {
      file: emptyTasks(),
      corrupted: true,
      backupPath,
      dropped: 0,
      error: `清单文件解析失败：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

/** 兼容旧调用：读不到或损坏时返回空档案（不抛错） */
export async function readTasks(root: string): Promise<TasksFile> {
  return (await readTasksSafe(root)).file
}

/** 原子写入并返回规范化结果，供界面直接刷新，保证内存与磁盘一致 */
export async function writeTasks(root: string, raw: unknown): Promise<TasksFile> {
  const file = normalizeTasks(raw)
  await fs.mkdir(metaDir(root), { recursive: true })
  const target = join(metaDir(root), TASKS_FILE)
  // 写入前保留上一版，手改写坏 / 误删时还有一份可回退
  await fs.copyFile(target, join(metaDir(root), BACKUP_FILE)).catch(() => undefined)
  await atomicWriteFile(target, JSON.stringify(file, null, 2) + '\n')
  return file
}

/* ------------------------------------------------------------------
   清单回收站（.orbit/tasks-trash.json）
   删除的清单 / 任务先落这里，界面「回收站」可恢复或清空。
   ------------------------------------------------------------------ */

function trashPath(root: string): string {
  return join(root, TRASH_FILE)
}

function isTrashEntry(raw: unknown): raw is TaskTrashEntry {
  if (!raw || typeof raw !== 'object') return false
  const e = raw as Record<string, unknown>
  if (typeof e.id !== 'string' || !e.id) return false
  if (e.kind !== 'list' && e.kind !== 'task') return false
  if (typeof e.deletedAt !== 'number') return false
  if (typeof e.label !== 'string') return false
  if (!e.payload || typeof e.payload !== 'object') return false
  const payload = e.payload as Record<string, unknown>
  if (e.kind === 'list') return !!payload.list && typeof payload.list === 'object'
  return !!payload.task && typeof payload.task === 'object' && typeof payload.listId === 'string'
}

export async function readTrash(root: string): Promise<TaskTrashEntry[]> {
  try {
    const raw = await fs.readFile(trashPath(root), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    const entries = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : []
    return entries.filter(isTrashEntry)
  } catch {
    return []
  }
}

async function writeTrash(root: string, entries: TaskTrashEntry[]): Promise<void> {
  await fs.mkdir(join(root, '.orbit'), { recursive: true })
  await atomicWriteFile(
    trashPath(root),
    JSON.stringify({ version: 1, entries }, null, 2) + '\n'
  )
}

export async function addTrashEntry(root: string, entry: TaskTrashEntry): Promise<TaskTrashEntry[]> {
  const list = await readTrash(root)
  const next = [entry, ...list.filter((e) => e.id !== entry.id)].slice(0, TRASH_LIMIT)
  await writeTrash(root, next)
  return next
}

export async function removeTrashEntry(root: string, id: string): Promise<TaskTrashEntry[]> {
  const list = await readTrash(root)
  const next = list.filter((e) => e.id !== id)
  await writeTrash(root, next)
  return next
}

export async function clearTrash(root: string): Promise<void> {
  await writeTrash(root, [])
}
