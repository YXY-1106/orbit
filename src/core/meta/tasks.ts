import { promises as fs } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../fs/atomicWrite'
import type { Subtask, Task, TaskList, TaskPriority, TaskStatus, TasksFile } from '../../shared/types'

/**
 * 清单数据（meta/tasks.json）的规范化与读写。
 *
 * 为什么要规范化：这份文件是明文 JSON，用户可能直接用编辑器改，
 * 也可能被外部 AI 工具写坏。读取时逐字段校验，坏数据只丢掉单条，
 * 不让整个清单模块打不开；写回时同样走一遍，界面拿到的就是磁盘上的样子。
 */

const TASKS_FILE = 'tasks.json'

/** 合法的任务状态 / 优先级档位 */
const STATUSES: TaskStatus[] = ['todo', 'doing', 'done']
const PRIORITIES: TaskPriority[] = ['high', 'medium', 'low']

function metaDir(root: string): string {
  return join(root, 'meta')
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

function normalizeTask(raw: unknown, seen: Set<string>): Task | null {
  if (!raw || typeof raw !== 'object') return null
  const t = raw as Record<string, unknown>
  const id = asString(t.id)
  const title = asString(t.title).trim()
  if (!id || !title || seen.has(id)) return null
  seen.add(id)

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
    doneAt: status === 'done' ? (doneAt ?? new Date().toISOString().slice(0, 10)) : null
  }
}

function normalizeList(raw: unknown, seen: Set<string>): TaskList | null {
  if (!raw || typeof raw !== 'object') return null
  const l = raw as Record<string, unknown>
  const id = asString(l.id)
  const name = asString(l.name).trim()
  if (!id || !name || seen.has(id)) return null
  seen.add(id)

  const taskSeen = new Set<string>()
  const tasks = Array.isArray(l.tasks)
    ? l.tasks
        .map((t) => normalizeTask(t, taskSeen))
        .filter((t): t is Task => t !== null)
    : []

  return {
    id,
    name,
    group: asString(l.group).trim(),
    pinned: l.pinned === true,
    tasks
  }
}

/** 整份文件规范化：名单去重、清单/任务去重、空分组保留 */
function normalizeTasks(raw: unknown): TasksFile {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const groups = stringList(source.groups)

  const listSeen = new Set<string>()
  const lists = Array.isArray(source.lists)
    ? source.lists
        .map((l) => normalizeList(l, listSeen))
        .filter((l): l is TaskList => l !== null)
    : []

  // 清单里出现但没登记到名册的分组补进去，保证左栏一定看得到
  for (const list of lists) {
    if (list.group && !groups.includes(list.group)) groups.push(list.group)
  }

  return { version: 1, groups, lists }
}

/** 读文件；不存在或损坏时返回空档案（而不是抛错，让页面能正常打开） */
export async function readTasks(root: string): Promise<TasksFile> {
  try {
    const raw = await fs.readFile(join(metaDir(root), TASKS_FILE), 'utf8')
    return normalizeTasks(JSON.parse(raw) as unknown)
  } catch {
    return { version: 1, groups: [], lists: [] }
  }
}

/** 原子写入并返回规范化结果，供界面直接刷新，保证内存与磁盘一致 */
export async function writeTasks(root: string, raw: unknown): Promise<TasksFile> {
  const file = normalizeTasks(raw)
  await fs.mkdir(metaDir(root), { recursive: true })
  await atomicWriteFile(join(metaDir(root), TASKS_FILE), JSON.stringify(file, null, 2) + '\n')
  return file
}
