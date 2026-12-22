import { reactive } from 'vue'
import type {
  CheckinReminder,
  CheckinRemindersFile,
  Countdown,
  GoalLabel,
  GoalNode,
  LabelTone,
  WorkspaceNode
} from '../../../shared/types'
import { workspace } from '../composables/useWorkspace'

/**
 * 目标 / 标记 / 倒数日的渲染层单例。
 *
 * 为什么整棵树放在渲染层：需求要求"整棵树写在一个 JSON 文件里"，
 * 界面增删改都在内存里完成，再整份落盘，主进程只做校验与原子写。
 * 工作台、目标页、倒数日页共用这一份数据，任何一处改动三处同步。
 */
export const goals = reactive({
  nodes: [] as GoalNode[],
  labels: [] as GoalLabel[],
  countdowns: [] as Countdown[],
  /** goalId -> 已打卡日期数组（YYYY-MM-DD） */
  checkins: {} as Record<string, string[]>,
  /** 提醒配置：总开关、稍后分钟数、若干条提醒 */
  reminders: {
    version: 1,
    enabled: false,
    snooze: 10,
    times: []
  } as CheckinRemindersFile,
  loaded: false,
  loading: false,
  error: '',
  /** 树视图 / 网格视图，记住上次选择（需求 S13） */
  view: (localStorage.getItem('orbit.goals.view') === 'grid' ? 'grid' : 'tree') as 'tree' | 'grid',
  /** 当前标记筛选，all 表示不筛 */
  filter: 'all',
  /** 默认排序方式（需求 S09） */
  sort: 'name' as 'name' | 'date',
  /** 详情面板选中的节点 */
  selectedId: null as string | null
})

/* ------------------------------------------------------------------
   日期工具
   ------------------------------------------------------------------ */

/** 今天的 YYYY-MM-DD（按本地时区，避免 UTC 跨天） */
export function todayISO(): string {
  const d = new Date()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

/**
 * 距目标日期还有多少天。
 * 参数 date：YYYY-MM-DD；为空或非法时返回 null。
 * 返回：正数是未来、0 是今天、负数是已过期。
 */
export function daysUntil(date: string | null | undefined): number | null {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const target = new Date(`${date}T00:00:00`)
  if (Number.isNaN(target.getTime())) return null
  const now = new Date()
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((target.getTime() - base.getTime()) / 86400000)
}

/** 把分钟级时间戳转成"14:32 / 昨天 / 3 天前"这类口语化时间（工作台用） */
export function relativeTime(mtimeMs: number): string {
  const now = new Date()
  const then = new Date(mtimeMs)
  const hm = `${String(then.getHours()).padStart(2, '0')}:${String(then.getMinutes()).padStart(2, '0')}`
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfThen = new Date(then.getFullYear(), then.getMonth(), then.getDate()).getTime()
  const days = Math.round((startOfToday - startOfThen) / 86400000)

  if (days <= 0) return hm
  if (days === 1) return '昨天'
  if (days < 7) return `${days} 天前`
  if (days < 14) return '上周'
  return `${Math.floor(days / 7)} 周前`
}

/* ------------------------------------------------------------------
   打卡工具
   ------------------------------------------------------------------ */

/** 相对今天偏移 n 天的日期（n 为负表示过去），按本地时区 */
export function dateOffset(n: number, base = new Date()): string {
  const d = new Date(base)
  d.setDate(d.getDate() + n)
  return todayISOFor(d)
}

/** 任意 Date 的本地 YYYY-MM-DD */
function todayISOFor(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

/** 某目标已打卡的全部日期（升序） */
export function checkinDates(id: string): string[] {
  return goals.checkins[id] ?? []
}

/** 某目标某天是否已打卡；不传日期取今天 */
export function isChecked(id: string, date = todayISO()): boolean {
  return checkinDates(id).includes(date)
}

/**
 * 缺卡：日期早于今天且未打卡。
 * 今天未打卡不算缺卡（当日仍可补），未来日期也不算。
 */
export function isMissed(id: string, date = todayISO()): boolean {
  if (date >= todayISO()) return false
  return !isChecked(id, date)
}

/** 切换某目标某天的打卡，返回切换后的状态 */
export async function toggleCheckin(id: string, date = todayISO()): Promise<boolean> {
  const list = goals.checkins[id] ? [...goals.checkins[id]] : []
  const at = list.indexOf(date)
  if (at >= 0) list.splice(at, 1)
  else list.push(date)
  list.sort()
  goals.checkins[id] = list
  await persistCheckins()
  return at < 0
}

/**
 * 连续打卡天数：从今天往回数；今天还没打则从昨天起算，
 * 免得白天还没打卡时连续数被误显示成 0。
 */
export function checkinStreak(id: string): number {
  const arr = checkinDates(id)
  let cursor = isChecked(id, todayISO()) ? 0 : -1
  let n = 0
  while (arr.includes(dateOffset(cursor))) {
    n += 1
    cursor -= 1
  }
  return n
}

/** 某月打卡天数；month 是 0 起的月份（与 Date.getMonth 一致） */
export function checkinMonthCount(id: string, year: number, month: number): number {
  const pre = `${year}-${String(month + 1).padStart(2, '0')}-`
  return checkinDates(id).filter((d) => d.startsWith(pre)).length
}

/** 最近 7 天（含今天）的打卡格子数据，供打卡卡片与工作台速览复用 */
export function recentCheckinDays(id: string, count = 7): { date: string; checked: boolean; missed: boolean }[] {
  return Array.from({ length: count }, (_, i) => {
    const date = dateOffset(i - (count - 1))
    return { date, checked: isChecked(id, date), missed: isMissed(id, date) }
  })
}

/* ------------------------------------------------------------------
   提醒设置
   ------------------------------------------------------------------ */

/**
 * 提醒列表：当前目标相关的排最前，其次按时间升序。
 * 只排序、不改数据，也不在界面上标"当前"——用户不要那个标识，但顺序仍要帮他快速找到。
 */
export function sortedReminders(currentGoalId?: string | null): CheckinReminder[] {
  return [...goals.reminders.times].sort((a, b) => {
    const pa = currentGoalId && (a.scope === currentGoalId || a.scope === 'all') ? 0 : 1
    const pb = currentGoalId && (b.scope === currentGoalId || b.scope === 'all') ? 0 : 1
    if (pa !== pb) return pa - pb
    return a.time.localeCompare(b.time)
  })
}

/** 新增一条提醒 */
export async function addReminder(draft: {
  time: string
  scope: string
  on?: boolean
}): Promise<boolean> {
  const time = /^(\d{1,2}):(\d{2})$/.exec(draft.time)
  if (!time) return false
  const h = Number(time[1])
  const m = Number(time[2])
  if (h > 23 || m > 59) return false

  goals.reminders.times.push({
    id: `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    time: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
    scope: draft.scope,
    on: draft.on !== false
  })
  return persistReminders()
}

/** 修改一条提醒（时间 / 目标 / 开关） */
export async function updateReminder(
  id: string,
  patch: Partial<Pick<CheckinReminder, 'time' | 'scope' | 'on'>>
): Promise<boolean> {
  const item = goals.reminders.times.find((r) => r.id === id)
  if (!item) return false
  if (patch.time !== undefined) item.time = patch.time
  if (patch.scope !== undefined) item.scope = patch.scope
  if (patch.on !== undefined) item.on = patch.on
  return persistReminders()
}

/** 删除一条提醒 */
export async function removeReminder(id: string): Promise<boolean> {
  goals.reminders.times = goals.reminders.times.filter((r) => r.id !== id)
  return persistReminders()
}

/** 总开关 */
export async function setRemindersEnabled(enabled: boolean): Promise<boolean> {
  goals.reminders.enabled = enabled
  return persistReminders()
}

/** 「稍后提醒」延后分钟数 */
export async function setSnooze(minutes: number): Promise<boolean> {
  goals.reminders.snooze = minutes
  return persistReminders()
}

/* ------------------------------------------------------------------
   读取与落盘
   ------------------------------------------------------------------ */

/** 换工作区时清空，避免上一个工作区的目标串到新工作区 */
export function resetGoals(): void {
  goals.nodes = []
  goals.labels = []
  goals.countdowns = []
  goals.checkins = {}
  goals.reminders = { version: 1, enabled: false, snooze: 10, times: [] }
  goals.loaded = false
  goals.selectedId = null
  goals.error = ''
}

/**
 * 读取当前工作区的五份元数据。
 * 参数 force：为 true 时忽略 loaded 缓存强制重读（工作区切换后使用）。
 */
export async function loadGoals(force = false): Promise<void> {
  if (!workspace.root) {
    resetGoals()
    return
  }
  if (goals.loading || (goals.loaded && !force)) return

  goals.loading = true
  goals.error = ''
  try {
    const snapshot = await window.orbit.goals.load()
    if (!snapshot) {
      resetGoals()
      return
    }
    goals.nodes = snapshot.goals.nodes
    goals.labels = snapshot.labels.labels
    goals.countdowns = snapshot.countdowns.items
    goals.checkins = snapshot.checkins?.days ?? {}
    goals.reminders = snapshot.reminders ?? {
      version: 1,
      enabled: false,
      snooze: 10,
      times: []
    }
    goals.loaded = true
    // 选中项可能已不存在（换了工作区），回落到第一个目标
    if (!goals.nodes.some((n) => n.id === goals.selectedId)) {
      goals.selectedId = goals.nodes.find((n) => n.kind === 'goal')?.id ?? null
    }
  } catch (err) {
    goals.error = err instanceof Error ? err.message : '读取目标失败'
  } finally {
    goals.loading = false
  }
}

/**
 * 传给主进程前先脱掉 Vue 的响应式代理。
 * 为什么：ipcRenderer.invoke 走结构化克隆，Proxy 不可克隆，
 * 直接传会抛 "An object could not be cloned."，整份数据就保存不下来。
 */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** 整棵树落盘；失败时把原因留在 error 上，界面提示但不回滚内存（下次保存会再写一遍） */
async function persistTree(): Promise<boolean> {
  try {
    const file = await window.orbit.goals.saveTree(plain(goals.nodes))
    goals.nodes = file.nodes
    return true
  } catch (err) {
    goals.error = err instanceof Error ? err.message : '保存目标失败'
    return false
  }
}

/** 标记字典落盘 */
async function persistLabels(): Promise<boolean> {
  try {
    const file = await window.orbit.goals.saveLabels(plain(goals.labels))
    goals.labels = file.labels
    return true
  } catch (err) {
    goals.error = err instanceof Error ? err.message : '保存标记失败'
    return false
  }
}

/** 倒数日落盘 */
async function persistCountdowns(): Promise<boolean> {
  try {
    const file = await window.orbit.goals.saveCountdowns(plain(goals.countdowns))
    goals.countdowns = file.items
    return true
  } catch (err) {
    goals.error = err instanceof Error ? err.message : '保存倒数日失败'
    return false
  }
}

/** 打卡记录落盘；主进程会顺手清掉已删目标的记录 */
async function persistCheckins(): Promise<boolean> {
  try {
    const file = await window.orbit.goals.saveCheckins(plain(goals.checkins))
    goals.checkins = file.days
    return true
  } catch (err) {
    goals.error = err instanceof Error ? err.message : '保存打卡记录失败'
    return false
  }
}

/** 提醒配置落盘；主进程会按新配置重新排班 */
async function persistReminders(): Promise<boolean> {
  try {
    const file = await window.orbit.goals.saveReminders(plain(goals.reminders))
    goals.reminders = file
    return true
  } catch (err) {
    goals.error = err instanceof Error ? err.message : '保存提醒设置失败'
    return false
  }
}

/* ------------------------------------------------------------------
   树结构工具
   ------------------------------------------------------------------ */

/** 生成稳定 ID：前缀 + 时间 + 随机串，够短又能一眼看出类型 */
function newId(prefix: 'g' | 'c' | 'l'): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/** 按 id 找节点 */
export function findNode(id: string | null): GoalNode | null {
  if (!id) return null
  return goals.nodes.find((n) => n.id === id) ?? null
}

/** 取某个父节点下的全部直接子节点（未排序，按存储顺序） */
export function childrenOf(parentId: string | null): GoalNode[] {
  return goals.nodes.filter((n) => n.parent === parentId)
}

/** 摊平所有目标（不含分组） */
export function allGoals(nodes: GoalNode[] = goals.nodes): GoalNode[] {
  return nodes.filter((n) => n.kind === 'goal')
}

/**
 * 一组兄弟节点的展示顺序。
 * 规则：拖拽过的按 sort 序号（缺口不影响），没拖过的走默认规则——
 * 分组在前、目标在后；同类型再按名称或目标日期（需求 S09/S10）。
 */
export function sortSiblings(list: GoalNode[]): GoalNode[] {
  return [...list].sort((a, b) => {
    const sa = a.sort ?? Infinity
    const sb = b.sort ?? Infinity
    if (sa !== sb) return sa < sb ? -1 : 1

    if (a.kind !== b.kind) return a.kind === 'group' ? -1 : 1

    if (goals.sort === 'date') {
      const da = a.exam || '9999-99-99'
      const db = b.exam || '9999-99-99'
      if (da !== db) return da < db ? -1 : 1
    }
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })
}

/** 当前筛选下的展示子节点；筛选对分组做"子树里有命中的目标就保留"的处理 */
export function visibleChildren(parentId: string | null): GoalNode[] {
  const list = sortSiblings(childrenOf(parentId))
  if (goals.filter === 'all') return list
  return list.filter((node) => matchesFilter(node))
}

/** 某个节点是否命中当前标记筛选（分组向下看子节点） */
export function matchesFilter(node: GoalNode): boolean {
  if (goals.filter === 'all') return true
  if (node.kind === 'goal') return (node.labels ?? []).includes(goals.filter)
  return childrenOf(node.id).some((child) => matchesFilter(child))
}

/** candidate 是否是 ancestor 的后代：用于阻止把分组拖进自己的子树 */
function isDescendant(candidate: string, ancestor: string): boolean {
  let cur = findNode(candidate)
  let guard = 0
  while (cur?.parent && guard <= goals.nodes.length) {
    if (cur.parent === ancestor) return true
    cur = findNode(cur.parent)
    guard += 1
  }
  return false
}

/** 节点的层级深度，用于树视图缩进（0 表示顶层） */
export function depthOf(node: GoalNode): number {
  let depth = 0
  let cur: GoalNode | null = node
  while (cur?.parent && depth < 20) {
    cur = findNode(cur.parent)
    depth += 1
  }
  return depth
}

/** 统计某个目录下的 Markdown 笔记数量（目标详情 / 速览卡片用） */
export function noteCountUnder(path: string | null | undefined): number {
  if (!path) return 0
  let count = 0
  const walk = (nodes: WorkspaceNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'file') {
        if (/\.md$/i.test(node.name) && node.relPath.startsWith(path + '/')) count += 1
      } else {
        walk(node.children ?? [])
      }
    }
  }
  walk(workspace.tree)
  return count
}

/* ------------------------------------------------------------------
   目标 / 分组的增删改
   ------------------------------------------------------------------ */

/** 新建目标的入参 */
export interface GoalDraft {
  name: string
  parentId: string | null
  /** 关联目录（工作区相对路径），留空表示暂不关联 */
  path: string | null
  labels: string[]
  exam: string | null
  note: string
  /** 是否在关联目录不存在时新建；新建目标默认 true */
  createDir: boolean
}

/** 新建目标：写入 nodes 并落盘；失败返回 false */
export async function createGoal(draft: GoalDraft): Promise<boolean> {
  const name = draft.name.trim()
  if (!name) {
    goals.error = '名称不能为空'
    return false
  }

  const node: GoalNode = {
    id: newId('g'),
    kind: 'goal',
    name,
    parent: draft.parentId,
    path: draft.path ? draft.path.replace(/\\/g, '/').replace(/\/+$/, '') : null,
    labels: [...draft.labels],
    exam: draft.exam || null,
    note: draft.note.trim()
  }
  goals.nodes.push(node)

  // 勾了"新建目录"且目录还不存在：交给主进程建，随后文件树会自动刷新
  if (draft.createDir && node.path) {
    try {
      await window.orbit.goals.ensureDir(node.path)
    } catch (err) {
      goals.error = err instanceof Error ? err.message : '创建目录失败'
    }
  }

  const ok = await persistTree()
  if (ok) goals.selectedId = node.id
  return ok
}

/**
 * 批量把已有目录登记成目标（需求 S03「批量选择目录」/ S18「扫描已有目录」）。
 * 参数 dirs：工作区相对路径数组；parentId：挂到哪个分组下，null 为顶层。
 * 名称取目录末段，目录内容原样不动；已有关联同一目录的目标会被跳过。
 */
export async function createGoalsFromDirs(
  dirs: string[],
  parentId: string | null
): Promise<boolean> {
  const claimed = new Set(
    goals.nodes.filter((n) => n.kind === 'goal' && n.path).map((n) => n.path as string)
  )

  let added = 0
  for (const dir of dirs) {
    const path = dir.replace(/\\/g, '/').replace(/\/+$/, '')
    if (!path || claimed.has(path)) continue
    claimed.add(path)
    goals.nodes.push({
      id: newId('g'),
      kind: 'goal',
      name: path.split('/').pop() ?? path,
      parent: parentId,
      path,
      labels: [],
      exam: null,
      note: ''
    })
    added += 1
  }

  if (!added) return true
  return persistTree()
}

/** 新建分组；parentId 为 null 时建在顶层 */export async function createGroup(name: string, parentId: string | null): Promise<boolean> {
  const trimmed = name.trim()
  if (!trimmed) {
    goals.error = '名称不能为空'
    return false
  }
  const node: GoalNode = { id: newId('g'), kind: 'group', name: trimmed, parent: parentId }
  goals.nodes.push(node)
  const ok = await persistTree()
  if (ok) goals.selectedId = node.id
  return ok
}

/** 重命名：ID 不变，笔记与关联都不受影响（需求 S04/S16） */
export async function renameNode(id: string, name: string): Promise<boolean> {
  const node = findNode(id)
  const trimmed = name.trim()
  if (!node || !trimmed) return false
  node.name = trimmed
  return persistTree()
}

/** 修改目标的属性（就地编辑用）：只覆盖传进来的字段 */
export async function updateGoal(
  id: string,
  patch: Partial<Pick<GoalNode, 'path' | 'labels' | 'exam' | 'note'>>
): Promise<boolean> {
  const node = findNode(id)
  if (!node || node.kind !== 'goal') return false
  if (patch.path !== undefined) {
    node.path = patch.path ? patch.path.replace(/\\/g, '/').replace(/\/+$/, '') : null
  }
  if (patch.labels !== undefined) node.labels = [...patch.labels]
  if (patch.exam !== undefined) node.exam = patch.exam || null
  if (patch.note !== undefined) node.note = patch.note
  return persistTree()
}

/**
 * 拖拽移动 / 排序。
 * 参数 id：被拖的节点；parentId：目标父节点（null 为顶层）；index：在目标父级里的落点下标。
 * 落点确定后给这一层所有兄弟统一编号，从此这一层按 sort 排序（需求 S10）。
 */
export async function moveNode(
  id: string,
  parentId: string | null,
  index: number
): Promise<boolean> {
  const node = findNode(id)
  if (!node) return false
  if (parentId === id || (parentId && isDescendant(parentId, id))) return false

  const targetParent = findNode(parentId)
  // 目标不能作为父节点：只有分组能装东西
  if (targetParent && targetParent.kind !== 'group') return false

  const list = sortSiblings(childrenOf(parentId)).filter((n) => n.id !== id)
  const at = Math.max(0, Math.min(index, list.length))
  list.splice(at, 0, node)

  node.parent = parentId
  list.forEach((n, i) => {
    n.sort = (i + 1) * 10
  })

  return persistTree()
}

/**
 * 删除节点及其子树。
 * 参数 id：要删的节点；withDir：勾了"同时删除关联目录"时为 true，
 * 目录会被移入 .orbit/trash（不做真删除），目录里的笔记也随之离开工作区。
 */
export async function removeNode(id: string, withDir = false): Promise<boolean> {
  const node = findNode(id)
  if (!node) return false

  // 收集整棵子树的 id，一次删干净，避免留下孤儿节点
  const doomed = new Set<string>([id])
  let grew = true
  while (grew) {
    grew = false
    for (const n of goals.nodes) {
      if (n.parent && doomed.has(n.parent) && !doomed.has(n.id)) {
        doomed.add(n.id)
        grew = true
      }
    }
  }

  // 关联目录只删被删节点自己的那个，子目标的目录各自保留
  const dirPath = node.kind === 'goal' ? node.path : null
  const removedGoalIds = new Set(
    goals.nodes.filter((n) => doomed.has(n.id) && n.kind === 'goal').map((n) => n.id)
  )

  goals.nodes = goals.nodes.filter((n) => !doomed.has(n.id))

  // 被删目标的倒数日退化成手填，保留用户已经看到的日期，不连坐删除
  let countdownChanged = false
  for (const cd of goals.countdowns) {
    if (cd.goalId && removedGoalIds.has(cd.goalId)) {
      cd.goalId = null
      countdownChanged = true
    }
  }

  // 打卡记录与专属提醒随目标一起清掉；scope='all' 的全局提醒保留
  let checkinChanged = false
  for (const id of removedGoalIds) {
    if (goals.checkins[id]) {
      delete goals.checkins[id]
      checkinChanged = true
    }
  }
  let reminderChanged = false
  const keptTimes = goals.reminders.times.filter((r) => {
    if (r.scope !== 'all' && removedGoalIds.has(r.scope)) {
      reminderChanged = true
      return false
    }
    return true
  })
  if (reminderChanged) goals.reminders.times = keptTimes

  if (goals.selectedId && doomed.has(goals.selectedId)) goals.selectedId = null

  if (withDir && dirPath) {
    try {
      await window.orbit.goals.trashDir(dirPath)
    } catch (err) {
      goals.error = err instanceof Error ? err.message : '删除目录失败'
    }
  }

  const ok = await persistTree()
  if (countdownChanged) await persistCountdowns()
  if (checkinChanged) await persistCheckins()
  if (reminderChanged) await persistReminders()
  return ok
}

/* ------------------------------------------------------------------
   标记字典
   ------------------------------------------------------------------ */

/** 取标记定义；找不到时给一个中性兜底，界面不至于显示空 chip */
export function labelOf(id: string): GoalLabel {
  return goals.labels.find((l) => l.id === id) ?? { id, name: id, tone: 'blue' }
}

/** 某个标记被多少个目标引用 */
export function labelUseCount(id: string): number {
  return goals.nodes.filter((n) => n.kind === 'goal' && (n.labels ?? []).includes(id)).length
}

/** 新增标记：名称重复时直接返回已有的 id */
export async function addLabel(name: string, tone: LabelTone, desc = ''): Promise<boolean> {
  const trimmed = name.trim()
  if (!trimmed) return false
  const existed = goals.labels.find((l) => l.name === trimmed)
  if (existed) return true
  const label: GoalLabel = { id: newId('l'), name: trimmed, tone }
  if (desc.trim()) label.desc = desc.trim()
  goals.labels.push(label)
  return persistLabels()
}

/** 改标记：改名、改色调、改说明一处生效，所有引用它的目标同步变化（需求 S06） */
export async function updateLabel(
  id: string,
  name: string,
  tone: LabelTone,
  desc = ''
): Promise<boolean> {
  const label = goals.labels.find((l) => l.id === id)
  const trimmed = name.trim()
  if (!label || !trimmed) return false
  label.name = trimmed
  label.tone = tone
  if (desc.trim()) label.desc = desc.trim()
  else delete label.desc
  return persistLabels()
}

/** 删标记：连同所有目标上的引用一起清掉，避免留下指向不存在标记的脏数据 */
export async function deleteLabel(id: string): Promise<boolean> {
  goals.labels = goals.labels.filter((l) => l.id !== id)
  let touched = false
  for (const node of goals.nodes) {
    if (node.kind !== 'goal' || !node.labels?.includes(id)) continue
    node.labels = node.labels.filter((x) => x !== id)
    touched = true
  }
  const okLabels = await persistLabels()
  if (touched) await persistTree()
  return okLabels
}

/* ------------------------------------------------------------------
   倒数日
   ------------------------------------------------------------------ */

/**
 * 倒数日的生效日期：绑定了目标就取目标的目标日期（需求 N02），
 * 目标还没填日期时退回手填日期。
 */
export function countdownDate(cd: Countdown): string {
  if (cd.goalId) {
    const goal = findNode(cd.goalId)
    if (goal?.exam) return goal.exam
  }
  return cd.date
}

/** 倒数日来源文案：绑定目标 / 手动 */
export function countdownSource(cd: Countdown): string {
  const goal = cd.goalId ? findNode(cd.goalId) : null
  return goal ? `绑定目标 · ${goal.name}` : '手动'
}

/**
 * 卡片上那组数字的三段：前缀、数字、单位。
 * 过期写成「已过 N 天」而不是「过期」——事情发生了，只是过去了（需求 N05）。
 * 工作台与倒数日页共用，避免两处文案越写越不一样。
 */
export function countdownParts(date: string | null | undefined): {
  pre: string
  n: string
  u: string
} {
  const d = daysUntil(date)
  if (d === null) return { pre: '', n: '—', u: '未设日期' }
  if (d < 0) return { pre: '已过', n: String(Math.abs(d)), u: '天' }
  if (d === 0) return { pre: '', n: '0', u: '今天' }
  return { pre: '', n: String(d), u: '天后' }
}

/** 新增倒数日，默认落在 30 天后，用户再改日期 */
export async function addCountdown(draft: {
  title: string
  date: string
  goalId: string | null
  note: string
}): Promise<boolean> {
  const title = draft.title.trim()
  if (!title) {
    goals.error = '标题不能为空'
    return false
  }
  goals.countdowns.push({
    id: newId('c'),
    title,
    date: draft.date || todayISO(),
    goalId: draft.goalId,
    note: draft.note.trim()
  })
  return persistCountdowns()
}

/** 修改倒数日 */
export async function updateCountdown(
  id: string,
  patch: Partial<Pick<Countdown, 'title' | 'date' | 'goalId' | 'note'>>
): Promise<boolean> {
  const cd = goals.countdowns.find((c) => c.id === id)
  if (!cd) return false
  if (patch.title !== undefined) {
    const trimmed = patch.title.trim()
    if (!trimmed) return false
    cd.title = trimmed
  }
  if (patch.date !== undefined) cd.date = patch.date || cd.date
  if (patch.goalId !== undefined) cd.goalId = patch.goalId
  if (patch.note !== undefined) cd.note = patch.note.trim()
  return persistCountdowns()
}

/** 删除倒数日 */
export async function removeCountdown(id: string): Promise<boolean> {
  goals.countdowns = goals.countdowns.filter((c) => c.id !== id)
  return persistCountdowns()
}

/** 按剩余天数升序：最紧急的排前面，已过期的排最后（需求 N05） */
export function sortedCountdowns(list: Countdown[] = goals.countdowns): Countdown[] {
  const key = (cd: Countdown): number => {
    const d = daysUntil(countdownDate(cd))
    if (d === null) return 9e9
    return d < 0 ? 9e9 - 1 : d
  }
  return [...list].sort((a, b) => key(a) - key(b))
}

/* ------------------------------------------------------------------
   视图偏好
   ------------------------------------------------------------------ */

/** 切换树 / 网格，并记住选择（需求 S13） */
export function setView(view: 'tree' | 'grid'): void {
  goals.view = view
  localStorage.setItem('orbit.goals.view', view)
}

/** 切换筛选 / 排序：只改内存，下次打开回到默认 */
export function setFilter(id: string): void {
  goals.filter = id
}

export function setSort(sort: 'name' | 'date'): void {
  goals.sort = sort
}
