import { reactive } from 'vue'
import type {
  Subtask,
  Task,
  TaskList,
  TaskPriority,
  TaskStatus
} from '../../../shared/types'
import { workspace } from '../composables/useWorkspace'

/**
 * 清单模块的渲染层单例。
 *
 * 与 goals store 同一套路：整份数据放内存里改，改完再整份落盘，
 * 主进程只做校验与原子写。工作台、清单页、番茄钟页共用这一份，
 * 任何一处改动三处同步。
 */
const PREF_KEY = 'orbit.tasks.prefs.v1'

interface Prefs {
  view: string
  mode: 'list' | 'board' | 'timeline'
  groupBy: 'list' | 'date' | 'priority' | 'tag'
  sort: 'due' | 'priority' | 'title' | 'manual'
  collapsed: Record<string, boolean>
  detailWidth: number
}

function loadPrefs(): Prefs {
  const base: Prefs = {
    view: 'all',
    mode: 'list',
    groupBy: 'list',
    sort: 'due',
    collapsed: {},
    detailWidth: 400
  }
  try {
    const raw = localStorage.getItem(PREF_KEY)
    if (!raw) return base
    const saved = JSON.parse(raw) as Partial<Prefs>
    return {
      view: typeof saved.view === 'string' ? saved.view : base.view,
      mode: ['list', 'board', 'timeline'].includes(saved.mode as string)
        ? (saved.mode as Prefs['mode'])
        : base.mode,
      groupBy: ['list', 'date', 'priority', 'tag'].includes(saved.groupBy as string)
        ? (saved.groupBy as Prefs['groupBy'])
        : base.groupBy,
      sort: ['due', 'priority', 'title', 'manual'].includes(saved.sort as string)
        ? (saved.sort as Prefs['sort'])
        : base.sort,
      collapsed: saved.collapsed && typeof saved.collapsed === 'object' ? saved.collapsed : {},
      detailWidth:
        typeof saved.detailWidth === 'number' && saved.detailWidth >= 300 && saved.detailWidth <= 720
          ? saved.detailWidth
          : base.detailWidth
    }
  } catch {
    return base
  }
}

function savePrefs(): void {
  try {
    localStorage.setItem(
      PREF_KEY,
      JSON.stringify({
        view: tasks.view,
        mode: tasks.mode,
        groupBy: tasks.groupBy,
        sort: tasks.sort,
        collapsed: tasks.collapsed,
        detailWidth: tasks.detailWidth
      })
    )
  } catch {
    // 隐私模式下 localStorage 可能不可写，忽略即可，不影响主功能
  }
}

const prefs = loadPrefs()

export const tasks = reactive({
  groups: [] as string[],
  lists: [] as TaskList[],
  loaded: false,
  loading: false,
  error: '',
  /** 左侧智能视图 / 某个清单 */
  view: prefs.view,
  mode: prefs.mode,
  groupBy: prefs.groupBy,
  sort: prefs.sort,
  /** 任务搜索（标题 / 标签 / 清单名 / 备注 / 子任务） */
  q: '',
  filterTag: '',
  filterPrio: '' as '' | TaskPriority,
  onlyOverdue: false,
  /** 左栏清单名过滤 */
  leftQ: '',
  openSubs: {} as Record<string, boolean>,
  collapsed: prefs.collapsed,
  renaming: null as string | null,
  selectedId: null as string | null,
  detailWidth: prefs.detailWidth
})

/* ------------------------------------------------------------------
   日期小工具（全部按本地时区，避免 UTC 跨天）
   ------------------------------------------------------------------ */

export function todayISO(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function shiftISO(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** YYYY-MM-DD → MM-DD，用于表格 meta 行 */
export function shortDate(iso: string | null): string {
  if (!iso) return ''
  const parts = iso.split('-')
  return parts.length === 3 ? `${parts[1]}-${parts[2]}` : iso
}

export const PRIO_LABEL: Record<TaskPriority, string> = {
  high: 'P1',
  medium: 'P2',
  low: 'P3'
}

export const PRIO_TEXT: Record<TaskPriority, string> = {
  high: '高',
  medium: '中',
  low: '低'
}

/* ------------------------------------------------------------------
   读取 / 落盘
   ------------------------------------------------------------------ */

export function resetTasks(): void {
  tasks.groups = []
  tasks.lists = []
  tasks.loaded = false
  tasks.selectedId = null
  tasks.error = ''
  tasks.openSubs = {}
}

export async function loadTasks(force = false): Promise<void> {
  if (!workspace.root) {
    resetTasks()
    return
  }
  if (tasks.loading || (tasks.loaded && !force)) return

  tasks.loading = true
  tasks.error = ''
  try {
    const file = await window.orbit.tasks.load()
    if (!file) {
      resetTasks()
      return
    }
    tasks.groups = file.groups
    tasks.lists = file.lists
    tasks.loaded = true
    if (!tasks.lists.some((l) => l.tasks.some((t) => t.id === tasks.selectedId))) {
      tasks.selectedId = null
    }
    // 视图指向的清单被外部删掉了，回落到全部任务
    if (tasks.view.startsWith('list:') && !tasks.lists.some((l) => l.id === tasks.view.slice(5))) {
      tasks.view = 'all'
      savePrefs()
    }
  } catch (err) {
    tasks.error = err instanceof Error ? err.message : '读取清单失败'
  } finally {
    tasks.loading = false
  }
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** 串行写队列：连续改动时保证落盘顺序与内存顺序一致 */
let writeQueue: Promise<unknown> = Promise.resolve()
let pending = false

function doPersist(): Promise<boolean> {
  pending = false
  const payload = plain({ version: 1, groups: tasks.groups, lists: tasks.lists })
  const before = JSON.stringify(payload)
  writeQueue = writeQueue.then(async () => {
    try {
      const file = await window.orbit.tasks.save(payload)
      // 只有磁盘真的修正了坏数据才整体回填。
      // 正常保存不替换数组引用：否则每敲一个字就让所有依赖 lists 的 computed 重算，
      // 详情面板持有的任务对象也会失效（性能与正确性都受影响）。
      const after = JSON.stringify({ version: 1, groups: file.groups, lists: file.lists })
      if (after !== before) {
        tasks.groups = file.groups
        tasks.lists = file.lists
      }
      return true
    } catch (err) {
      tasks.error = err instanceof Error ? err.message : '保存清单失败'
      return false
    }
  })
  return writeQueue as Promise<boolean>
}

/** 立即落盘（创建 / 删除这类结构性改动用） */
export function persist(): Promise<boolean> {
  return doPersist()
}

/**
 * 输入类改动用 200ms 合并，避免每敲一个字就写一次磁盘。
 * 关窗前的 flush 保证最后一下也落盘。
 */
export function schedulePersist(): void {
  pending = true
  window.clearTimeout(persistTimer)
  persistTimer = window.setTimeout(() => void doPersist(), 200)
}

let persistTimer = 0

export function flushPersist(): Promise<boolean> | null {
  if (!pending) return null
  window.clearTimeout(persistTimer)
  return doPersist()
}

/** 视图偏好（不落工作区，跟着机器走） */
export function setView(view: string): void {
  tasks.view = view
  tasks.selectedId = null
  savePrefs()
}
export function setMode(mode: Prefs['mode']): void {
  tasks.mode = mode
  savePrefs()
}
export function setGroupBy(value: Prefs['groupBy']): void {
  tasks.groupBy = value
  savePrefs()
}
export function setSort(value: Prefs['sort']): void {
  tasks.sort = value
  savePrefs()
}
export function setDetailWidth(width: number): void {
  tasks.detailWidth = width
  savePrefs()
}
export function toggleCollapsed(key: string): void {
  if (tasks.collapsed[key]) delete tasks.collapsed[key]
  else tasks.collapsed[key] = true
  savePrefs()
}
export function clearFilters(): void {
  tasks.q = ''
  tasks.filterTag = ''
  tasks.filterPrio = ''
  tasks.onlyOverdue = false
}

/* ------------------------------------------------------------------
   基础查询
   ------------------------------------------------------------------ */

export interface TaskItem {
  list: TaskList
  task: Task
}

export function allItems(): TaskItem[] {
  const out: TaskItem[] = []
  for (const list of tasks.lists) {
    for (const task of list.tasks) out.push({ list, task })
  }
  return out
}

export function findTask(id: string | null): TaskItem | null {
  if (!id) return null
  for (const list of tasks.lists) {
    const task = list.tasks.find((t) => t.id === id)
    if (task) return { list, task }
  }
  return null
}

export function findList(id: string): TaskList | null {
  return tasks.lists.find((l) => l.id === id) ?? null
}

/** 视图范围（智能视图 / 指定清单）；keepDone 用于看板与时间线 */
function inView(item: TaskItem, keepDone: boolean, view = tasks.view): boolean {
  const t = item.task
  if (view === 'done') return t.status === 'done'
  if (t.status === 'done' && !keepDone) return false
  if (view === 'today') return !!t.due && t.due <= todayISO()
  if (view === 'week') {
    return !!t.due && t.due >= todayISO() && t.due <= shiftISO(7)
  }
  if (view.startsWith('list:')) return item.list.id === view.slice(5)
  return true
}

/** 搜索 + 标签 + 优先级 + 逾期，四个条件同时生效 */
function matches(item: TaskItem): boolean {
  const t = item.task
  const q = tasks.q.trim().toLowerCase()
  if (q) {
    const hay = [
      t.title,
      t.note,
      item.list.name,
      ...t.tags,
      ...t.subtasks.map((s) => s.title)
    ]
      .join(' ')
      .toLowerCase()
    if (!hay.includes(q)) return false
  }
  if (tasks.filterTag && !t.tags.includes(tasks.filterTag)) return false
  if (tasks.filterPrio && t.priority !== tasks.filterPrio) return false
  if (
    tasks.onlyOverdue &&
    !(t.due && t.due < todayISO() && t.status !== 'done')
  ) {
    return false
  }
  return true
}

export function visibleItems(keepDone = false): TaskItem[] {
  const list = allItems().filter((i) => inView(i, keepDone) && matches(i))
  if (tasks.sort === 'manual') return list
  return list.sort((a, b) => {
    if (tasks.sort === 'title') return a.task.title.localeCompare(b.task.title, 'zh-Hans-CN')
    if (tasks.sort === 'priority') {
      const rank = { high: 0, medium: 1, low: 2 }
      const ra = a.task.priority ? rank[a.task.priority] : 9
      const rb = b.task.priority ? rank[b.task.priority] : 9
      if (ra !== rb) return ra - rb
    }
    const da = a.task.due || a.task.scheduled || '9999-12-31'
    const db = b.task.due || b.task.scheduled || '9999-12-31'
    return da.localeCompare(db)
  })
}

/** 统计某个视图的任务数；不改全局 view，避免模板里调用时反复触发响应式更新 */
export function countFor(view: string): number {
  return allItems().filter((i) => inView(i, false, view)).length
}

export function activeCount(list: TaskList): number {
  return list.tasks.filter((t) => t.status !== 'done').length
}

/** 左栏分组名册 + 清单分桶（空分组保留，未分组永远最后） */
export interface GroupBucket {
  group: string
  lists: TaskList[]
}

export function groupNames(): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const g of tasks.groups) {
    if (g && !seen.has(g)) {
      seen.add(g)
      out.push(g)
    }
  }
  for (const l of tasks.lists) {
    if (l.group && !seen.has(l.group)) {
      seen.add(l.group)
      out.push(l.group)
    }
  }
  return out
}

export function groupBuckets(): GroupBucket[] {
  const buckets: GroupBucket[] = groupNames().map((g) => ({ group: g, lists: [] }))
  const none: GroupBucket = { group: '', lists: [] }
  for (const list of tasks.lists) {
    if (!list.group) {
      none.lists.push(list)
      continue
    }
    const hit = buckets.find((b) => b.group === list.group)
    if (hit) hit.lists.push(list)
    else buckets.push({ group: list.group, lists: [list] })
  }
  buckets.push(none)
  return buckets
}

/** 列表视图的分组（按清单 / 日期 / 优先级 / 标签） */
export interface ItemGroup {
  key: string
  items: TaskItem[]
}

export function groupedItems(items: TaskItem[]): ItemGroup[] {
  const today = todayISO()
  const keyOf = (item: TaskItem): string => {
    const t = item.task
    if (tasks.groupBy === 'list') return item.list.name
    if (tasks.groupBy === 'priority') {
      return t.priority ? `${PRIO_LABEL[t.priority]} ${PRIO_TEXT[t.priority]}` : '无优先级'
    }
    if (tasks.groupBy === 'tag') return t.tags.length ? `#${t.tags[0]}` : '无标签'
    if (!t.due) return '无日期'
    if (t.due < today) return '逾期'
    if (t.due === today) return '今天'
    if (t.due === shiftISO(1)) return '明天'
    if (t.due <= shiftISO(7)) return '本周内'
    return '以后'
  }

  const map = new Map<string, TaskItem[]>()
  for (const item of items) {
    const key = keyOf(item)
    const list = map.get(key) ?? []
    list.push(item)
    map.set(key, list)
  }

  let keys = [...map.keys()]
  if (tasks.groupBy === 'list') keys = tasks.lists.map((l) => l.name).filter((k) => map.has(k))
  if (tasks.groupBy === 'date') {
    const order = ['逾期', '今天', '明天', '本周内', '以后', '无日期']
    keys.sort((a, b) => order.indexOf(a) - order.indexOf(b))
  }
  if (tasks.groupBy === 'priority') {
    const order = ['P1 高', 'P2 中', 'P3 低', '无优先级']
    keys.sort((a, b) => order.indexOf(a) - order.indexOf(b))
  }
  return keys.map((key) => ({ key, items: map.get(key) ?? [] }))
}

/** 标签筛选项：从现有任务汇总 */
export function allTags(): string[] {
  const seen = new Set<string>()
  for (const item of allItems()) for (const tag of item.task.tags) seen.add(tag)
  return [...seen].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
}

export function viewTitle(): string {
  if (tasks.view === 'all') return '全部任务'
  if (tasks.view === 'today') return '今天'
  if (tasks.view === 'week') return '近 7 天'
  if (tasks.view === 'done') return '已完成'
  const list = findList(tasks.view.slice(5))
  return list ? list.name : '清单'
}

/* ------------------------------------------------------------------
   ID 与默认值
   ------------------------------------------------------------------ */

function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

function emptyTask(title: string): Task {
  return {
    id: newId('t'),
    title,
    status: 'todo',
    priority: null,
    tags: [],
    due: null,
    start: null,
    scheduled: null,
    estimate: null,
    subtasks: [],
    goal: null,
    note: '',
    createdAt: todayISO(),
    doneAt: null
  }
}

/** 保证至少有一个清单可放任务（智能视图下用收集箱） */
function ensureInbox(): TaskList {
  let inbox = tasks.lists.find((l) => l.name === '收集箱' && !l.group)
  if (!inbox) inbox = tasks.lists.find((l) => l.id === 'l-inbox')
  if (!inbox) {
    inbox = { id: newId('l'), name: '收集箱', group: '', tasks: [] }
    tasks.lists.push(inbox)
  }
  return inbox
}

/** 新任务落到当前清单；智能视图落到收集箱 */
export function targetList(): TaskList {
  if (tasks.view.startsWith('list:')) {
    const list = findList(tasks.view.slice(5))
    if (list) return list
  }
  return ensureInbox()
}

/* ------------------------------------------------------------------
   清单 / 分组 CRUD
   ------------------------------------------------------------------ */

export async function createList(name: string, group: string): Promise<TaskList | null> {
  const trimmed = name.trim()
  if (!trimmed) return null
  if (group && !tasks.groups.includes(group)) tasks.groups.push(group)
  const list: TaskList = { id: newId('l'), name: trimmed, group, tasks: [] }
  tasks.lists.push(list)
  tasks.view = `list:${list.id}`
  tasks.selectedId = null
  delete tasks.collapsed[group || '__none']
  await persist()
  savePrefs()
  return list
}

export async function renameList(id: string, name: string): Promise<boolean> {
  const list = findList(id)
  const trimmed = name.trim()
  if (!list || !trimmed) return false
  list.name = trimmed
  tasks.renaming = null
  await persist()
  return true
}

export async function moveListToGroup(id: string, group: string): Promise<boolean> {
  const list = findList(id)
  if (!list) return false
  list.group = group
  list.pinned = false
  if (group && !tasks.groups.includes(group)) tasks.groups.push(group)
  delete tasks.collapsed[group || '__none']
  await persist()
  return true
}

/** 置顶：挪到所属组第一位；取消置顶回组末 */
export async function pinList(id: string, on: boolean): Promise<boolean> {
  const list = findList(id)
  if (!list) return false
  const group = list.group || ''
  list.pinned = on
  tasks.lists = tasks.lists.filter((l) => l.id !== id)
  if (on) {
    const first = tasks.lists.findIndex((l) => (l.group || '') === group)
    if (first >= 0) tasks.lists.splice(first, 0, list)
    else tasks.lists.push(list)
  } else {
    let last = -1
    tasks.lists.forEach((l, i) => {
      if ((l.group || '') === group) last = i
    })
    tasks.lists.splice(last + 1, 0, list)
  }
  delete tasks.collapsed[group || '__none']
  await persist()
  return true
}

export async function removeList(id: string): Promise<{ list: TaskList; index: number } | null> {
  const index = tasks.lists.findIndex((l) => l.id === id)
  if (index < 0) return null
  const [list] = tasks.lists.splice(index, 1)
  if (tasks.view === `list:${id}`) tasks.view = 'all'
  if (tasks.selectedId && !findTask(tasks.selectedId)) tasks.selectedId = null
  savePrefs()
  await persist()
  return { list, index }
}

export async function restoreList(list: TaskList, index: number): Promise<void> {
  tasks.lists.splice(Math.min(index, tasks.lists.length), 0, list)
  await persist()
}

/** 同组内上移 / 下移 */
export async function moveList(id: string, dir: -1 | 1): Promise<boolean> {
  const list = findList(id)
  if (!list) return false
  const group = list.group || ''
  const siblings = tasks.lists
    .map((l, i) => ({ l, i }))
    .filter((x) => (x.l.group || '') === group)
  const pos = siblings.findIndex((x) => x.l.id === id)
  const to = siblings[pos + dir]
  if (!to) return false
  tasks.lists[siblings[pos].i] = to.l
  tasks.lists[to.i] = list
  list.pinned = false
  await persist()
  return true
}

export async function createGroup(name: string): Promise<boolean> {
  const trimmed = name.trim()
  if (!trimmed || trimmed === '未分组' || groupNames().includes(trimmed)) return false
  tasks.groups.push(trimmed)
  delete tasks.collapsed[trimmed]
  await persist()
  return true
}

export async function renameGroup(oldName: string, newName: string): Promise<boolean> {
  const trimmed = newName.trim()
  if (!oldName || !trimmed || trimmed === '未分组') return false
  if (trimmed !== oldName && groupNames().includes(trimmed)) return false
  for (const list of tasks.lists) {
    if ((list.group || '') === oldName) list.group = trimmed
  }
  const index = tasks.groups.indexOf(oldName)
  tasks.groups = tasks.groups.filter((g) => g !== oldName)
  if (index >= 0) tasks.groups.splice(index, 0, trimmed)
  else tasks.groups.push(trimmed)
  if (tasks.collapsed[oldName]) {
    delete tasks.collapsed[oldName]
    tasks.collapsed[trimmed] = true
  }
  savePrefs()
  await persist()
  return true
}

export async function removeGroup(name: string): Promise<{ affected: TaskList[] } | null> {
  if (!name) return null
  const affected = tasks.lists.filter((l) => (l.group || '') === name)
  for (const list of affected) list.group = ''
  tasks.groups = tasks.groups.filter((g) => g !== name)
  delete tasks.collapsed[name]
  savePrefs()
  await persist()
  return { affected }
}

export async function restoreGroup(name: string, affected: TaskList[]): Promise<void> {
  for (const list of affected) list.group = name
  if (!tasks.groups.includes(name)) tasks.groups.push(name)
  savePrefs()
  await persist()
}

/* ------------------------------------------------------------------
   任务 CRUD
   ------------------------------------------------------------------ */

/**
 * 快速添加语法：#标签、!高/!中/!低/!1/!2/!3、10m/1h、@11-25 / @2026-11-25
 */
export function parseQuickInput(raw: string): {
  title: string
  tags: string[]
  priority: TaskPriority | null
  estimate: number | null
  due: string | null
} {
  let s = ` ${raw} `
  const tags = [...s.matchAll(/#([^\s#]+)/g)].map((m) => m[1])
  s = s.replace(/#([^\s#]+)/g, ' ')

  let priority: TaskPriority | null = null
  const pm = s.match(/!(高|中|低|1|2|3)/)
  if (pm) {
    priority = { 高: 'high', 中: 'medium', 低: 'low', 1: 'high', 2: 'medium', 3: 'low' }[
      pm[1]
    ] as TaskPriority
    s = s.replace(pm[0], ' ')
  }

  let estimate: number | null = null
  const em = s.match(/(\d+)\s*(分钟|min|小时|hr|h|m)(?=[\s,]|$)/i)
  if (em) {
    const n = Number.parseInt(em[1], 10)
    estimate = /小时|hr|h/i.test(em[2]) ? n * 60 : n
    s = s.replace(em[0], ' ')
  }

  let due: string | null = null
  const full = s.match(/@(\d{4})-(\d{1,2})-(\d{1,2})/)
  const short = s.match(/@(\d{1,2})-(\d{1,2})(?!\d)/)
  if (full) {
    due = `${full[1]}-${full[2].padStart(2, '0')}-${full[3].padStart(2, '0')}`
    s = s.replace(full[0], ' ')
  } else if (short) {
    due = `${todayISO().slice(0, 4)}-${short[1].padStart(2, '0')}-${short[2].padStart(2, '0')}`
    s = s.replace(short[0], ' ')
  }

  return { title: s.replace(/\s+/g, ' ').trim(), tags, priority, estimate, due }
}

export async function addTask(raw: string): Promise<Task | null> {
  const parsed = parseQuickInput(raw)
  if (!parsed.title) return null
  const list = targetList()
  const task = emptyTask(parsed.title)
  task.tags = parsed.tags
  task.priority = parsed.priority
  task.estimate = parsed.estimate
  task.due = parsed.due
  list.tasks.push(task)
  await persist()
  return task
}

export async function updateTask(
  id: string,
  patch: Partial<Pick<Task, 'title' | 'note' | 'status' | 'priority' | 'tags' | 'due' | 'start' | 'scheduled' | 'goal'>>,
  immediate = false
): Promise<boolean> {
  const found = findTask(id)
  if (!found) return false
  Object.assign(found.task, patch)
  if (found.task.status === 'done' && !found.task.doneAt) found.task.doneAt = todayISO()
  if (found.task.status !== 'done') found.task.doneAt = null
  if (immediate) await persist()
  else schedulePersist()
  return true
}

export async function removeTask(id: string): Promise<{ task: Task; list: TaskList; index: number } | null> {
  const found = findTask(id)
  if (!found) return null
  const index = found.list.tasks.findIndex((t) => t.id === id)
  found.list.tasks.splice(index, 1)
  if (tasks.selectedId === id) tasks.selectedId = null
  await persist()
  return { task: found.task, list: found.list, index }
}

export async function restoreTask(item: { task: Task; list: TaskList; index: number }): Promise<void> {
  item.list.tasks.splice(Math.min(item.index, item.list.tasks.length), 0, item.task)
  await persist()
}

/** 勾选完成：取消完成时回到 todo，完成时写 doneAt */
export async function toggleTask(id: string): Promise<boolean> {
  const found = findTask(id)
  if (!found) return false
  if (found.task.status === 'done') {
    found.task.status = 'todo'
    found.task.doneAt = null
  } else {
    found.task.status = 'done'
    found.task.doneAt = todayISO()
  }
  await persist()
  return true
}

export async function setTaskStatus(id: string, status: TaskStatus): Promise<boolean> {
  return updateTask(id, { status }, true)
}

/** 手动排序：把 from 移到 to 之前/之后，支持跨清单 */
export async function moveTask(from: string, to: string, after: boolean): Promise<boolean> {
  if (from === to) return false
  const a = findTask(from)
  const b = findTask(to)
  if (!a || !b) return false
  a.list.tasks = a.list.tasks.filter((t) => t.id !== from)
  const index = b.list.tasks.findIndex((t) => t.id === to)
  b.list.tasks.splice(index + (after ? 1 : 0), 0, a.task)
  await persist()
  return true
}

/** 看板拖拽：改状态并同步 doneAt */
export async function setTaskStatusByDrop(id: string, status: TaskStatus): Promise<boolean> {
  return updateTask(id, { status }, true)
}

/* ---------- 子任务 ---------- */

export async function addSubtask(taskId: string, title: string): Promise<Subtask | null> {
  const found = findTask(taskId)
  const trimmed = title.trim()
  if (!found || !trimmed) return null
  const sub: Subtask = { id: newId('s'), title: trimmed, done: false }
  found.task.subtasks.push(sub)
  await persist()
  return sub
}

export async function toggleSubtask(taskId: string, subId: string): Promise<boolean> {
  const found = findTask(taskId)
  const sub = found?.task.subtasks.find((s) => s.id === subId)
  if (!sub) return false
  sub.done = !sub.done
  await persist()
  return true
}

export async function removeSubtask(taskId: string, subId: string): Promise<boolean> {
  const found = findTask(taskId)
  if (!found) return false
  found.task.subtasks = found.task.subtasks.filter((s) => s.id !== subId)
  await persist()
  return true
}

/** 子任务展开状态（不落盘，页面内临时） */
export function toggleSubOpen(id: string): void {
  if (tasks.openSubs[id]) delete tasks.openSubs[id]
  else tasks.openSubs[id] = true
}
