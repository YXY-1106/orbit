import { reactive, watch } from 'vue'
import type {
  RepeatRule,
  Subtask,
  Task,
  TaskList,
  TaskPriority,
  TaskStatus,
  TaskTrashEntry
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
  /** 数据文件损坏后的只读保护：为 true 时禁止一切保存，直到修复并重新加载 */
  readOnly: false,
  corruptError: '',
  backupPath: null as string | null,
  /** 一次性提示（例如规范化丢弃了坏数据） */
  notice: '',
  /** 回收站条目（删除的清单 / 任务） */
  trash: [] as TaskTrashEntry[],
  trashLoaded: false,
  /** 已完成视图里是否同时显示已归档任务 */
  showArchived: false,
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
  detailWidth: prefs.detailWidth,
  /** 桌面便签发来的「在清单中定位 / 高亮」请求：App 写入，清单页消费 */
  locateIds: [] as string[],
  locateAt: 0,
  /** 桌面便签「去清单选择」：清单页据此让行尾便签开关闪一下 */
  pickPulseAt: 0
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

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** Date → 本地日期 YYYY-MM-DD */
function dateOf(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** Date → 本地提醒时刻 YYYY-MM-DDTHH:mm（不带时区，和 tasks.json 里的格式一致） */
export function stampOf(d: Date): string {
  return `${dateOf(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** 把 YYYY-MM-DDTHH:mm 解析成本地 Date；非法值返回 null */
export function parseStamp(value: string | null | undefined): Date | null {
  if (!value) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const hh = Number(m[4])
  const mm = Number(m[5])
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59) return null
  const date = new Date(y, mo - 1, d, hh, mm, 0, 0)
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null
  return date
}

/** 提醒时刻的展示文案：今天 14:30 / 明天 09:00 / 12月26日 14:30 */
export function fmtRemind(remindAt: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(remindAt ?? '')
  if (!m) return ''
  const day = `${m[1]}-${m[2]}-${m[3]}`
  const hm = `${m[4]}:${m[5]}`
  if (day === todayISO()) return `今天 ${hm}`
  if (day === shiftISO(1)) return `明天 ${hm}`
  return `${Number(m[2])}月${Number(m[3])}日 ${hm}`
}

/** 提醒时刻是否已经到点（未完成任务的 meta 行据此显示「已到点」） */
export function isRemindPassed(task: Task): boolean {
  if (!task.remindAt || task.status === 'done') return false
  return (parseStamp(task.remindAt)?.getTime() ?? Infinity) <= Date.now()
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

export const REPEAT_LABEL: Record<RepeatRule, string> = {
  daily: '每天',
  weekdays: '工作日',
  weekly: '每周',
  monthly: '每月'
}

/** 周期任务的下一次日期：从基准日往后推一个周期（工作日跳过周末，每月按月末夹取） */
export function nextRepeatDate(fromISO: string, rule: RepeatRule): string {
  const [y, m, d] = fromISO.split('-').map(Number)
  const date = new Date(y, m - 1, d)
  const fmt = (v: Date): string =>
    `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
  if (rule === 'daily') {
    date.setDate(date.getDate() + 1)
    return fmt(date)
  }
  if (rule === 'weekdays') {
    do {
      date.setDate(date.getDate() + 1)
    } while (date.getDay() === 0 || date.getDay() === 6)
    return fmt(date)
  }
  if (rule === 'weekly') {
    date.setDate(date.getDate() + 7)
    return fmt(date)
  }
  // monthly：目标月没有同一天（如 1-31 → 2 月）时落到该月最后一天
  const day = date.getDate()
  const target = new Date(date.getFullYear(), date.getMonth() + 1, 1)
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate()
  target.setDate(Math.min(day, lastDay))
  return fmt(target)
}

/* ------------------------------------------------------------------
   读取 / 落盘
   ------------------------------------------------------------------ */

export function resetTasks(): void {
  tasks.groups = []
  tasks.lists = []
  tasks.loaded = false
  tasks.loading = false
  tasks.selectedId = null
  tasks.error = ''
  tasks.readOnly = false
  tasks.corruptError = ''
  tasks.backupPath = null
  tasks.notice = ''
  tasks.trash = []
  tasks.trashLoaded = false
  tasks.showArchived = false
  tasks.openSubs = {}
  tasks.locateIds = []
  tasks.locateAt = 0
  tasks.pickPulseAt = 0
  lastGoodTitles.clear()
}

/** 每个任务最后一次非空标题：标题被清空时兜底，避免整条任务被规范化丢掉 */
const lastGoodTitles = new Map<string, string>()

function rememberTitles(): void {
  lastGoodTitles.clear()
  for (const item of allItems()) {
    if (item.task.title.trim()) lastGoodTitles.set(item.task.id, item.task.title)
  }
}

/** 把磁盘 / 其它窗口给的文件内容应用到内存 */
function applyFile(file: { groups: string[]; lists: TaskList[] }): void {
  tasks.groups = file.groups
  tasks.lists = file.lists
  tasks.loaded = true
  rememberTitles()
  if (!tasks.lists.some((l) => l.tasks.some((t) => t.id === tasks.selectedId))) {
    tasks.selectedId = null
  }
  // 视图指向的清单被外部删掉了，回落到全部任务
  if (tasks.view.startsWith('list:') && !tasks.lists.some((l) => l.id === tasks.view.slice(5))) {
    tasks.view = 'all'
    savePrefs()
  }
}

let reloadQueued = false

export async function loadTasks(force = false): Promise<void> {
  if (!workspace.root) {
    resetTasks()
    return
  }
  if (tasks.loading) {
    // 正在读盘时又来了强制刷新：等这次读完再补一次，不能直接丢掉
    if (force) reloadQueued = true
    return
  }
  if (tasks.loaded && !force) return

  tasks.loading = true
  tasks.error = ''
  try {
    const res = await window.orbit.tasks.load()
    if (!res) {
      resetTasks()
      return
    }
    tasks.readOnly = res.corrupted
    tasks.corruptError = res.corrupted ? res.error || '清单数据文件损坏' : ''
    tasks.backupPath = res.backupPath
    if (res.corrupted) {
      // 只读保护：展示空档案 + 顶部横幅，禁止任何保存，绝不用空数据覆盖原文件
      tasks.groups = res.file.groups
      tasks.lists = res.file.lists
      tasks.loaded = true
      tasks.selectedId = null
      return
    }
    applyFile(res.file)
    if (res.dropped > 0) {
      tasks.notice = `读取清单时发现 ${res.dropped} 条无法识别的数据，已忽略；保存前会把当前文件备份为 meta/tasks.json.bak`
    }
  } catch (err) {
    tasks.error = err instanceof Error ? err.message : '读取清单失败'
  } finally {
    tasks.loading = false
    if (reloadQueued) {
      reloadQueued = false
      void loadTasks(true)
    }
  }
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** 串行写队列：连续改动时保证落盘顺序与内存顺序一致 */
let writeQueue: Promise<unknown> = Promise.resolve()
let pending = false
let pendingRemote: { groups: string[]; lists: TaskList[] } | null = null

/**
 * 其它窗口保存后推过来的变更：
 * 本地没有未落盘输入时直接应用；本地正在输入（pending）时先把自己的改动落盘，
 * 再从磁盘重读，避免把刚敲的字冲掉。
 */
export function applyRemote(file: { groups: string[]; lists: TaskList[] }): void {
  if (tasks.readOnly) return
  if (pending) {
    pendingRemote = file
    return
  }
  if (tasks.loading) {
    reloadQueued = true
    return
  }
  applyFile(file)
}

/** 持久化前的兜底：标题为空的用最后一条非空标题（或占位名）补上，绝不把空标题写盘 */
function sanitizeForSave(): { version: number; groups: string[]; lists: TaskList[] } {
  for (const list of tasks.lists) {
    for (const task of list.tasks) {
      if (!task.title.trim()) {
        const fallback = lastGoodTitles.get(task.id)
        task.title = fallback && fallback.trim() ? fallback : '未命名任务'
      } else {
        lastGoodTitles.set(task.id, task.title)
      }
    }
  }
  return plain({ version: 1, groups: tasks.groups, lists: tasks.lists })
}

function doPersist(): Promise<boolean> {
  pending = false
  if (tasks.readOnly) {
    tasks.error = '清单数据文件损坏，当前处于只读保护，本次改动未保存'
    return Promise.resolve(false)
  }
  const rootAtStart = workspace.root
  const payload = sanitizeForSave()
  const before = JSON.stringify(payload)
  writeQueue = writeQueue.then(async () => {
    try {
      // 工作区已经切走：这份数据属于旧工作区，不能再写进新工作区
      if (!rootAtStart || workspace.root !== rootAtStart) return false
      const file = await window.orbit.tasks.save(payload)
      // 只有磁盘真的修正了坏数据才整体回填。
      // 正常保存不替换数组引用：否则每敲一个字就让所有依赖 lists 的 computed 重算，
      // 详情面板持有的任务对象也会失效（性能与正确性都受影响）。
      const after = JSON.stringify({ version: 1, groups: file.groups, lists: file.lists })
      if (after !== before) {
        tasks.groups = file.groups
        tasks.lists = file.lists
        rememberTitles()
      }
      if (pendingRemote) {
        pendingRemote = null
        void loadTasks(true)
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

/** 标题输入：为空时只改内存、不安排落盘；非空时记住最后有效标题并防抖保存 */
export function setTaskTitle(id: string, value: string): void {
  const found = findTask(id)
  if (!found) return
  found.task.title = value
  if (value.trim()) {
    lastGoodTitles.set(id, value)
    schedulePersist()
  }
}

/** 标题输入框失焦 / 切换任务时收尾：还是空的就把最后一条有效标题恢复回来 */
export async function finalizeTitle(id: string): Promise<void> {
  const found = findTask(id)
  if (!found || found.task.title.trim()) return
  found.task.title = lastGoodTitles.get(id) || '未命名任务'
  await persist()
}

/* ------------------------------------------------------------------
   工作区切换：先由 App.openPath 在切换前 flush，这里负责 root 变化后的重置与重读
   ------------------------------------------------------------------ */
let lastRoot = workspace.root
watch(
  () => workspace.root,
  (root) => {
    if (root === lastRoot) return
    lastRoot = root
    window.clearTimeout(persistTimer)
    pending = false
    pendingRemote = null
    resetTasks()
    if (root) void loadTasks(true)
  }
)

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
  // 已归档任务只在「已完成」视图打开「显示已归档」时出现
  if (t.archived && !(view === 'done' && tasks.showArchived)) return false
  if (view === 'done') return t.status === 'done'
  if (t.status === 'done' && !keepDone) return false
  if (view === 'overdue') return !!t.due && t.due < todayISO()
  if (view === 'today') {
    const today = todayISO()
    // 今天 = 已逾期 / 截止今天 / 计划今天 / 开始今天（三个日期各有角色，见详情面板）
    return (!!t.due && t.due <= today) || t.scheduled === today || t.start === today
  }
  if (view === 'week') {
    // 近 7 天 = 今天起含今天共 7 天；有截止看截止，没有截止看计划
    const d = t.due || t.scheduled
    return !!d && d >= todayISO() && d <= shiftISO(6)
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
  // 已完成视图按「按截止」排序时，用户真正想看的是最近完成的，按 doneAt 倒序
  if (tasks.view === 'done' && tasks.sort === 'due') {
    return list.sort((a, b) => (b.task.doneAt || '').localeCompare(a.task.doneAt || ''))
  }
  return list.sort((a, b) => {
    if (tasks.sort === 'title') return a.task.title.localeCompare(b.task.title, 'zh-Hans-CN')
    if (tasks.sort === 'priority') {
      const rank = { high: 0, medium: 1, low: 2 }
      const ra = a.task.priority ? rank[a.task.priority] : 9
      const rb = b.task.priority ? rank[b.task.priority] : 9
      if (ra !== rb) return ra - rb
    }
    const da = a.task.due || a.task.scheduled || a.task.start || '9999-12-31'
    const db = b.task.due || b.task.scheduled || b.task.start || '9999-12-31'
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
  /** 一个任务可以属于多个分组（按标签分组时每个标签都出现一次） */
  const keysOf = (item: TaskItem): string[] => {
    const t = item.task
    if (tasks.groupBy === 'list') return [item.list.name]
    if (tasks.groupBy === 'priority') {
      return [t.priority ? `${PRIO_LABEL[t.priority]} ${PRIO_TEXT[t.priority]}` : '无优先级']
    }
    if (tasks.groupBy === 'tag') {
      return t.tags.length ? t.tags.map((tag) => `#${tag}`) : ['无标签']
    }
    // 按日期分组：有截止看截止，没有截止看计划
    const d = t.due || t.scheduled
    if (!d) return ['无日期']
    if (d < today) return ['逾期']
    if (d === today) return ['今天']
    if (d === shiftISO(1)) return ['明天']
    if (d <= shiftISO(6)) return ['本周内']
    return ['以后']
  }

  const map = new Map<string, TaskItem[]>()
  for (const item of items) {
    for (const key of keysOf(item)) {
      const list = map.get(key) ?? []
      list.push(item)
      map.set(key, list)
    }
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
  if (tasks.groupBy === 'tag') {
    keys = keys
      .filter((k) => k !== '无标签')
      .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
    if (map.has('无标签')) keys.push('无标签')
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
  if (tasks.view === 'overdue') return '逾期'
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
    doneAt: null,
    repeat: null,
    archived: false,
    blockedBy: null,
    remindAt: null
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
  // 删除先进回收站：3.2 秒撤销只是快捷入口，之后还能在「回收站」里找回
  await pushTrash({
    id: newId('x'),
    kind: 'list',
    deletedAt: Date.now(),
    label: list.name,
    listName: list.name,
    payload: { list: plain(list) }
  })
  return { list, index }
}

export async function restoreList(list: TaskList, index: number): Promise<void> {
  tasks.lists.splice(Math.min(index, tasks.lists.length), 0, list)
  rememberTitles()
  await persist()
}

/* ------------------------------------------------------------------
   回收站
   ------------------------------------------------------------------ */

async function pushTrash(entry: TaskTrashEntry): Promise<void> {
  if (tasks.readOnly) return
  try {
    tasks.trash = await window.orbit.tasks.trash.add(entry)
    tasks.trashLoaded = true
  } catch {
    // 回收站写失败不阻断删除主流程；内存撤销仍可用
  }
}

export async function loadTrash(force = false): Promise<void> {
  if (!workspace.root) return
  if (tasks.trashLoaded && !force) return
  try {
    tasks.trash = await window.orbit.tasks.trash.list()
    tasks.trashLoaded = true
  } catch {
    tasks.trash = []
  }
}

export async function clearTaskTrash(): Promise<void> {
  try {
    await window.orbit.tasks.trash.clear()
  } catch {
    // 忽略：清空失败时保持现状
  }
  tasks.trash = []
}

/** 从回收站恢复一条：清单插回原位置，任务回到原清单（清单没了回落收集箱） */
export async function restoreFromTrash(entry: TaskTrashEntry): Promise<boolean> {
  if (entry.kind === 'list') {
    const list = (entry.payload as { list: TaskList }).list
    if (tasks.lists.some((l) => l.id === list.id)) {
      // 已经存在（例如重复点击恢复）：只清掉回收站条目
      await removeTrash(entry.id)
      return true
    }
    // 原分组可能已经被删了，回落到未分组
    const group = list.group && groupNames().includes(list.group) ? list.group : ''
    const restored: TaskList = { ...plain(list), group }
    tasks.lists.push(restored)
    rememberTitles()
    await persist()
    await removeTrash(entry.id)
    return true
  }
  const payload = entry.payload as { task: Task; listId: string; index: number }
  const existing = findTask(payload.task.id)
  if (existing) {
    await removeTrash(entry.id)
    return true
  }
  const target = findList(payload.listId) ?? ensureInbox()
  const index = Math.max(0, Math.min(payload.index, target.tasks.length))
  target.tasks.splice(index, 0, plain(payload.task))
  rememberTitles()
  await persist()
  await removeTrash(entry.id)
  return true
}

async function removeTrash(id: string): Promise<void> {
  try {
    tasks.trash = await window.orbit.tasks.trash.remove(id)
  } catch {
    tasks.trash = tasks.trash.filter((e) => e.id !== id)
  }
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

/** 日期是否真实存在（YYYY-MM-DD） */
function isValidISODate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) return false
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false
  const date = new Date(y, mo - 1, d)
  return date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d
}

/**
 * 快速添加语法：#标签、!高/!中/!低/!1/!2/!3、10m/1h、@11-25 / @2026-11-25 / @今天 / @明天 / @后天，
 * 以及自然时间提醒：半小时后 / 30分钟后 / 2小时后 / @14:30 / 15:30 / @下午3点半 / 9点。
 *
 * 所有语法标记都要求出现在行首或空白之后，避免把「复习!高数」「C#入门」这类正常标题拆坏。
 * 短日期不带年份：算出来已经早于今天的，按"下一个该日子"补到下一年（12 月写 @01-05 不会直接变逾期）。
 * 非法日期（@02-30）不消费，留在标题里让用户看见。
 */
export function parseQuickInput(raw: string): {
  title: string
  tags: string[]
  priority: TaskPriority | null
  estimate: number | null
  due: string | null
  remindAt: string | null
} {
  let s = raw
  const tags: string[] = []
  s = s.replace(/(^|\s)#([^\s#]+)/g, (_m, lead: string, tag: string) => {
    tags.push(tag)
    return lead
  })

  let priority: TaskPriority | null = null
  const pm = /(^|\s)!(高|中|低|1|2|3)(?=\s|$)/.exec(s)
  if (pm) {
    priority = { 高: 'high', 中: 'medium', 低: 'low', 1: 'high', 2: 'medium', 3: 'low' }[
      pm[2]
    ] as TaskPriority
    s = s.replace(pm[0], pm[1])
  }

  let estimate: number | null = null
  const em = /(^|\s)(\d+)\s*(分钟|min|小时|hr|h|m)(?=\s|,|$)/i.exec(s)
  if (em) {
    const n = Number.parseInt(em[2], 10)
    if (n > 0) {
      estimate = /小时|hr|h/i.test(em[3]) ? n * 60 : n
      s = s.replace(em[0], em[1])
    }
  }

  let due: string | null = null
  const today = todayISO()
  const year = today.slice(0, 4)

  // 关键词：@今天 / @明天 / @后天
  const kw = /(^|\s)@(今天|明天|后天)(?=\s|$|\d|凌晨|早上|上午|中午|下午|傍晚|晚上)/.exec(s)
  if (kw) {
    const offset = kw[2] === '今天' ? 0 : kw[2] === '明天' ? 1 : 2
    due = shiftISO(offset)
    s = s.replace(kw[0], kw[1])
  }

  // 完整日期：@2026-11-25（非法日期不消费）
  if (!due) {
    const fullRe = /(^|\s)@(\d{4})-(\d{1,2})-(\d{1,2})(?=\s|$)/g
    let m: RegExpExecArray | null
    while ((m = fullRe.exec(s))) {
      const candidate = `${m[2]}-${m[3].padStart(2, '0')}-${m[4].padStart(2, '0')}`
      if (isValidISODate(candidate)) {
        due = candidate
        s = s.replace(m[0], m[1])
        break
      }
    }
  }

  // 短日期：@11-25 / @01-05；早于今天的自动算下一年
  if (!due) {
    const shortRe = /(^|\s)@(\d{1,2})-(\d{1,2})(?=\s|$)/g
    let m: RegExpExecArray | null
    while ((m = shortRe.exec(s))) {
      let candidate = `${year}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
      if (!isValidISODate(candidate)) continue
      if (candidate < today) {
        candidate = `${Number(year) + 1}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
        if (!isValidISODate(candidate)) continue
      }
      due = candidate
      s = s.replace(m[0], m[1])
      break
    }
  }

  // ------------------------------------------------------------------
  // 自然时间 → 逐任务提醒（remindAt）
  // 支持：半小时后 / 30分钟后 / 1.5小时后、@14:30 / 15:30、@下午3点半 / 9点
  // ------------------------------------------------------------------
  let remindAt: string | null = null
  const now = new Date()

  // 相对时间：从「现在」往后算，直接得出提醒时刻
  // 中文习惯里时间短语后面常常不带空格（「半小时后提交复盘」），所以不要求尾部空白
  const rel =
    /(^|\s)(半个?小时|(\d+(?:\.\d+)?)\s*个?\s*分钟|(\d+(?:\.\d+)?)\s*个?\s*小时)(?:之?后)/.exec(
      s
    )
  if (rel) {
    let mins = 30
    if (rel[3]) mins = Math.round(Number(rel[3]))
    else if (rel[4]) mins = Math.round(Number(rel[4]) * 60)
    if (mins > 0 && mins <= 60 * 24 * 30) {
      remindAt = stampOf(new Date(now.getTime() + mins * 60_000))
      s = s.replace(rel[0], rel[1])
    }
  }

  // 绝对时刻：到点若已过去，顺延到明天（和「今天 14:30」的直觉一致）
  if (!remindAt) {
    let clock: { h: number; m: number; text: string; lead: string; index: number } | null = null

    const colon = /(^|\s)(@?)(\d{1,2})[:：](\d{2})(?!\d)/.exec(s)
    if (colon) {
      const h = Number(colon[3])
      const m = Number(colon[4])
      if (h <= 23 && m <= 59) {
        clock = { h, m, text: colon[0], lead: colon[1], index: colon.index }
      }
    }

    if (!clock) {
      const dianRe =
        /(^|\s)(@?)(凌晨|早上|上午|中午|下午|傍晚|晚上)?(\d{1,2})点(半|整|(\d{1,2})分?)?/g
      let m: RegExpExecArray | null
      while ((m = dianRe.exec(s))) {
        const at = m.index
        const bare = !m[2] && !m[3]
        // 不带 @ 也不带时段词的裸「N点」：避开「第3点」「3点建议」这类序数 / 普通词用法，
        // 必须和后面的内容隔开（空格 / 标点）才当作时刻
        if (bare && s.slice(0, at).trimEnd().endsWith('第')) continue
        if (bare) {
          const nextChar = s.charAt(at + m[0].length)
          if (nextChar && !/[\s,，。；;]/.test(nextChar)) continue
        }
        let h = Number(m[4])
        const period = m[3]
        if (period && /下午|傍晚|晚上/.test(period)) {
          if (h < 12) h += 12
        } else if (period === '中午') {
          if (h < 11) h += 12
        } else if (period === '凌晨' && h === 12) {
          h = 0
        }
        if (h > 23) continue
        const part = m[5] ?? ''
        let mm = 0
        if (part === '半') mm = 30
        else if (part === '整' || !part) mm = 0
        else mm = Number(m[6])
        if (mm > 59) continue
        clock = { h, m: mm, text: m[0], lead: m[1], index: at }
        break
      }
    }

    if (clock) {
      let target: Date
      if (due) {
        target = new Date(
          Number(due.slice(0, 4)),
          Number(due.slice(5, 7)) - 1,
          Number(due.slice(8, 10)),
          clock.h,
          clock.m,
          0,
          0
        )
        if (due === todayISO() && target.getTime() <= now.getTime()) {
          target.setDate(target.getDate() + 1)
        }
      } else {
        target = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
          clock.h,
          clock.m,
          0,
          0
        )
        if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1)
      }
      remindAt = stampOf(target)
      s = s.slice(0, clock.index) + clock.lead + s.slice(clock.index + clock.text.length)
    }
  }

  // 设了提醒却没写日期：截止日跟着提醒当天走，保证任务能出现在「今天 / 近7天」视图
  if (remindAt && !due) due = remindAt.slice(0, 10)

  return { title: s.replace(/\s+/g, ' ').trim(), tags, priority, estimate, due, remindAt }
}

export async function addTask(
  raw: string,
  opts: { goal?: string | null } = {}
): Promise<Task | null> {
  const parsed = parseQuickInput(raw)
  if (!parsed.title) return null
  const list = targetList()
  const task = emptyTask(parsed.title)
  task.tags = parsed.tags
  task.priority = parsed.priority
  task.estimate = parsed.estimate
  task.due = parsed.due
  task.remindAt = parsed.remindAt
  task.goal = opts.goal ?? null
  // 在「今天 / 近 7 天」里添加任务时默认截止今天，否则任务会立刻从当前视图消失
  if (!task.due && (tasks.view === 'today' || tasks.view === 'week')) {
    task.due = todayISO()
  }
  list.tasks.push(task)
  lastGoodTitles.set(task.id, task.title)
  await persist()
  return task
}

/**
 * 周期任务完成后生成下一次：新任务回到未开始，子任务全部重置为未勾选。
 * 基准日优先用原定日期（补做时不会因为晚完成而漂移），没有日期就用今天。
 */
const spawnedNext = new Map<string, string>()

function spawnNextRepeat(found: TaskItem): void {
  const t = found.task
  if (!t.repeat) return
  const today = todayISO()
  const base = t.due || t.scheduled || today
  const nextDue = nextRepeatDate(base >= today ? base : today, t.repeat)
  const next: Task = {
    ...plain(t),
    id: newId('t'),
    status: 'todo',
    doneAt: null,
    createdAt: today,
    subtasks: t.subtasks.map((s) => ({ ...s, id: newId('s'), done: false }))
  }
  if (t.due) next.due = nextDue
  else next.scheduled = nextDue
  // 周期任务带提醒：下一次沿用同一个时刻，只把日期推到下一周期
  if (t.remindAt) next.remindAt = `${nextDue}T${t.remindAt.slice(11)}`
  const index = found.list.tasks.findIndex((x) => x.id === t.id)
  found.list.tasks.splice(index + 1, 0, next)
  lastGoodTitles.set(next.id, next.title)
  spawnedNext.set(t.id, next.id)
}

/** 撤销完成时把刚生成的"下一次"一并收回，避免撤销后留下重复任务 */
export async function undoSpawnedNext(taskId: string): Promise<boolean> {
  const nextId = spawnedNext.get(taskId)
  if (!nextId) return false
  spawnedNext.delete(taskId)
  for (const list of tasks.lists) {
    const i = list.tasks.findIndex((t) => t.id === nextId)
    if (i >= 0) {
      list.tasks.splice(i, 1)
      await persist()
      return true
    }
  }
  return false
}

/** 前置任务还没完成时返回它，否则 null */
export function blockerOf(task: Task): Task | null {
  if (!task.blockedBy) return null
  const found = findTask(task.blockedBy)
  if (!found || found.task.status === 'done') return null
  return found.task
}

export async function updateTask(
  id: string,
  patch: Partial<
    Pick<
      Task,
      | 'title'
      | 'note'
      | 'status'
      | 'priority'
      | 'tags'
      | 'due'
      | 'start'
      | 'scheduled'
      | 'goal'
      | 'repeat'
      | 'blockedBy'
      | 'remindAt'
    >
  >,
  immediate = false
): Promise<boolean> {
  const found = findTask(id)
  if (!found) return false
  const prevStatus = found.task.status
  const nextPatch = { ...patch }
  // 前置任务未完成时不允许标记完成
  if (nextPatch.status === 'done' && prevStatus !== 'done' && blockerOf(found.task)) {
    return false
  }
  // 通过通用更新清空标题时，回退到最后一条非空标题，避免把任务写成空标题
  if (typeof nextPatch.title === 'string' && !nextPatch.title.trim()) {
    nextPatch.title = lastGoodTitles.get(id) || found.task.title || '未命名任务'
  }
  Object.assign(found.task, nextPatch)
  // 设了提醒但还没有截止日：把截止日补成提醒当天，任务才会出现在「今天 / 近7天」视图
  if (nextPatch.remindAt && !found.task.due) found.task.due = nextPatch.remindAt.slice(0, 10)
  if (typeof nextPatch.title === 'string' && nextPatch.title.trim()) {
    lastGoodTitles.set(id, nextPatch.title)
  }
  if (found.task.status === 'done' && !found.task.doneAt) found.task.doneAt = todayISO()
  if (found.task.status !== 'done') found.task.doneAt = null
  // 从非完成切到完成：周期任务自动生成下一次
  if (prevStatus !== 'done' && found.task.status === 'done') spawnNextRepeat(found)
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
  await pushTrash({
    id: newId('x'),
    kind: 'task',
    deletedAt: Date.now(),
    label: found.task.title,
    listName: found.list.name,
    payload: { task: plain(found.task), listId: found.list.id, index }
  })
  return { task: found.task, list: found.list, index }
}

export async function restoreTask(item: { task: Task; list: TaskList; index: number }): Promise<void> {
  if (findTask(item.task.id)) return
  item.list.tasks.splice(Math.min(item.index, item.list.tasks.length), 0, item.task)
  rememberTitles()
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
    if (blockerOf(found.task)) return false
    found.task.status = 'done'
    found.task.doneAt = todayISO()
    spawnNextRepeat(found)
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


/* ------------------------------------------------------------------
   批量操作 / 归档 / 清单模板（2026-12-18 第二批）
   ------------------------------------------------------------------ */

/** 批量改状态：完成时写 doneAt，周期任务照常生成下一次；被前置阻塞的跳过 */
export async function batchSetStatus(ids: string[], status: TaskStatus): Promise<number> {
  let changed = 0
  const today = todayISO()
  for (const id of ids) {
    const found = findTask(id)
    if (!found) continue
    const t = found.task
    if (t.status === status) continue
    if (status === 'done') {
      if (blockerOf(t)) continue
      const prev = t.status
      t.status = 'done'
      t.doneAt = today
      if (prev !== 'done') spawnNextRepeat(found)
    } else {
      t.status = status
      t.doneAt = null
    }
    changed += 1
  }
  if (changed) await persist()
  return changed
}

/** 批量改截止日期（传 null 清空） */
export async function batchSetDue(ids: string[], due: string | null): Promise<number> {
  let changed = 0
  for (const id of ids) {
    const found = findTask(id)
    if (!found) continue
    found.task.due = due
    changed += 1
  }
  if (changed) await persist()
  return changed
}

/** 批量移动到指定清单（保留原顺序追加到末尾） */
export async function batchMoveToList(ids: string[], listId: string): Promise<number> {
  const target = findList(listId)
  if (!target) return 0
  let changed = 0
  const idSet = new Set(ids)
  for (const list of tasks.lists) {
    if (list.id === target.id) continue
    const moving = list.tasks.filter((t) => idSet.has(t.id))
    if (!moving.length) continue
    list.tasks = list.tasks.filter((t) => !idSet.has(t.id))
    target.tasks.push(...moving)
    changed += moving.length
  }
  if (changed) await persist()
  return changed
}

/** 批量删除：逐条走 removeTask，所以每一条都会进回收站、可单独恢复 */
export async function batchRemove(ids: string[]): Promise<number> {
  let n = 0
  for (const id of ids) {
    const res = await removeTask(id)
    if (res) n += 1
  }
  return n
}

/** 把 doneAt 早于 N 天前的已完成任务标记为归档（默认 30 天） */
export async function archiveCompletedBefore(days = 30): Promise<number> {
  const cutoff = shiftISO(-days)
  let n = 0
  for (const item of allItems()) {
    const t = item.task
    if (t.status === 'done' && !t.archived && t.doneAt && t.doneAt <= cutoff) {
      t.archived = true
      n += 1
    }
  }
  if (n) await persist()
  return n
}

export async function setArchived(id: string, on: boolean): Promise<boolean> {
  const found = findTask(id)
  if (!found) return false
  found.task.archived = on
  await persist()
  return true
}

export type ListTemplate = 'blank' | 'exam' | 'habit' | 'chapter'

/** 新建清单时按模板预置一组任务（空白清单不预置） */
export async function applyListTemplate(listId: string, template: ListTemplate): Promise<number> {
  const list = findList(listId)
  if (!list || template === 'blank') return 0
  const today = todayISO()
  interface Draft {
    title: string
    priority?: TaskPriority
    estimate?: number
    due?: string
    tags?: string[]
    repeat?: RepeatRule
  }
  const presets: Record<Exclude<ListTemplate, 'blank'>, Draft[]> = {
    habit: [
      { title: '每天背单词', estimate: 30, due: today, tags: ['习惯'], repeat: 'daily' },
      { title: '整理错题', estimate: 30, due: today, tags: ['习惯'], repeat: 'weekdays' },
      { title: '每周复盘', estimate: 45, due: shiftISO(6), tags: ['复盘'], repeat: 'weekly' }
    ],
    exam: [
      { title: '梳理考试大纲与题型', priority: 'high', due: shiftISO(1), tags: ['计划'] },
      { title: '制定周计划', priority: 'high', due: shiftISO(2), tags: ['计划'] },
      { title: '第一轮章节精读', estimate: 120, due: shiftISO(7), tags: ['复习'] },
      { title: '章节习题一刷', estimate: 90, due: shiftISO(14), tags: ['刷题'] },
      { title: '错题整理', estimate: 60, due: shiftISO(15), tags: ['错题'] },
      { title: '模拟考一次', priority: 'high', estimate: 120, due: shiftISO(21), tags: ['模拟'] }
    ],
    chapter: [
      { title: '通读本章教材', estimate: 40, due: today, tags: ['章节'] },
      { title: '整理本章笔记', estimate: 30, due: shiftISO(1), tags: ['章节'] },
      { title: '完成课后习题', estimate: 60, due: shiftISO(2), tags: ['刷题'] },
      { title: '错题回顾', estimate: 20, due: shiftISO(3), tags: ['错题'] }
    ]
  }
  const drafts = presets[template]
  for (const d of drafts) {
    const task = emptyTask(d.title)
    task.priority = d.priority ?? null
    task.estimate = d.estimate ?? null
    task.due = d.due ?? null
    task.tags = d.tags ?? []
    task.repeat = d.repeat ?? null
    list.tasks.push(task)
    lastGoodTitles.set(task.id, task.title)
  }
  await persist()
  return drafts.length
}
