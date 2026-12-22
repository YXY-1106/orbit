<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import AppModal from '../components/AppModal.vue'
import Select from '../components/Select.vue'
import DatePicker from '../components/DatePicker.vue'
import TimeWheel from '../components/TimeWheel.vue'
import { workspace } from '../composables/useWorkspace'
import { useKeyCommand } from '../composables/useKeymap'
import {
  addLabel,
  addReminder,
  checkinMonthCount,
  checkinStreak,
  createGoal,
  createGoalsFromDirs,
  createGroup,
  daysUntil,
  deleteLabel,
  findNode,
  goals,
  isChecked,
  isMissed,
  labelOf,
  labelUseCount,
  loadGoals,
  moveNode,
  noteCountUnder,
  recentCheckinDays,
  relativeTime,
  removeNode,
  removeReminder,
  renameNode,
  setFilter,
  setRemindersEnabled,
  setSnooze,
  setSort,
  setView,
  sortSiblings,
  sortedReminders,
  todayISO,
  toggleCheckin,
  updateGoal,
  updateLabel,
  updateReminder,
  visibleChildren,
  type GoalDraft
} from '../stores/goals'
import { notes } from '../stores/notes'
import * as T from '../stores/tasks'
import type {
  CheckinAlertPayload,
  DirCheckResult,
  GoalLabel,
  GoalNode,
  LabelTone,
  RecentNote
} from '../../../shared/types'

/**
 * 目标模块（v2.1）：多层树 + 网格两种视图、目标详情、标记字典、检查目录。
 *
 * 数据全部来自 stores/goals，整棵树每次改动后整份落盘到 meta/goals.json。
 * 这里只负责界面状态：展开、选中、拖拽落点、弹窗表单。
 */
const emit = defineEmits<{
  (e: 'navigate', key: string): void
  (e: 'open-workspace'): void
}>()

/**
 * 标签调色盘：柔和浅底 + 同色深字，黑白灰界面里唯一的彩色点缀。
 * 与 shared/types 的 LabelTone、ui.html 草图一一对应。
 */
const TAG_COLORS: { tone: LabelTone; name: string; hex: string }[] = [
  { tone: 'red', name: '红', hex: '#E5705F' },
  { tone: 'orange', name: '橙', hex: '#E39A4B' },
  { tone: 'amber', name: '琥珀', hex: '#D9AE3F' },
  { tone: 'green', name: '绿', hex: '#5BA977' },
  { tone: 'teal', name: '青', hex: '#49A79C' },
  { tone: 'blue', name: '蓝', hex: '#5B8DE5' },
  { tone: 'violet', name: '紫', hex: '#9B72D4' },
  { tone: 'pink', name: '粉', hex: '#DB709E' },
  { tone: 'gray', name: '灰', hex: '#8493A8' }
]

/** 数据里的 tone 值 → CSS class（tone-red 等） */
const tagClass = (tone: LabelTone): string => `tone-${tone}`
/** 取色调的十六进制，色板用 */
const tagHex = (tone: LabelTone): string =>
  TAG_COLORS.find((c) => c.tone === tone)?.hex ?? '#5B8DE5'

/** 折叠的分组：默认全部展开，只记录被手动收起的分组 */
const collapsed = ref<Set<string>>(new Set())

/** 拖拽状态：dragId 为被拖节点，dropTarget 为当前落点与区域 */
const dragId = ref<string | null>(null)
const dropTarget = ref<{ id: string; zone: 'top' | 'bottom' | 'into' } | null>(null)

/** 工具栏下拉：筛选 / 排序 */
const filterOpen = ref(false)
const sortOpen = ref(false)

/** 详情是否处于就地编辑（需求 S16：默认只读） */
const editing = ref(false)

/** 详情「＋ 标签」的候选浮层：读态 / 编辑态都能开 */
const labelPickerOpen = ref(false)
/** 选择器内联的「新建自定义标签」表单 */
const tpNewOpen = ref(false)
const tpName = ref('')
const tpTone = ref<LabelTone>('blue')

/** 各弹窗的开关 */
const goalModal = ref(false)
const groupModal = ref(false)
const labelModal = ref(false)
const batchModal = ref(false)
const checkModal = ref(false)
/** 打卡月历弹窗 */
const calModal = ref(false)
/** 提醒设置弹窗 */
const remindModal = ref(false)
const pendingDelete = ref<GoalNode | null>(null)

/** 弹窗里的错误提示（提交失败时显示，不弹系统提示框） */
const modalError = ref('')

/** 新建目标表单 */
const goalForm = reactive({
  name: '',
  parentId: '',
  path: '',
  /** 用户是否手动改过路径：没改过就跟着名称自动填 courses/名称 */
  pathTouched: false,
  labels: [] as string[],
  exam: '',
  note: '',
  createDir: true
})

/** 新建分组表单 */
const groupForm = reactive({ name: '', parentId: '' })

/** 重命名：直接挂在左侧树的目标标题位置上，不再弹窗打断操作 */
const renamingId = ref<string | null>(null)
const renameDraft = ref('')
const renameInput = ref<HTMLInputElement | null>(null)
/** Enter 提交后输入框会被移除，blur 可能再触发一次，这里保证只提交一次 */
let renameFinished = false

/** 就地编辑表单（标签已移到读态直接管理，不再进编辑表单） */
const editForm = reactive({ name: '', exam: '', note: '' })

/** 标签管理弹窗：新建草稿（名称 + 说明 + 颜色） */
const newLabel = reactive({ name: '', desc: '', tone: 'blue' as LabelTone })
/** 标签管理：行内编辑 id 与草稿 */
const editingLabelId = ref<string | null>(null)
const labelEditDraft = reactive({ name: '', desc: '', tone: 'blue' as LabelTone })
/** 标签管理：两步确认删除，记住第一次点的是哪个 */
const pendingLabelDelete = ref<string | null>(null)

/** 检查目录结果 */
const dirCheck = ref<DirCheckResult | null>(null)
const dirCheckBusy = ref(false)

/** 批量建目标的候选目录与勾选项 */
const dirList = ref<string[]>([])
const dirPicked = ref<Set<string>>(new Set())
const dirFilter = ref('')
/** 候选目录的排序方式：同级目录按名称升序或降序排列 */
const dirSort = ref<'asc' | 'desc'>('asc')
/** 被手动收起的候选目录（默认全展开：层级最多三层，展开反而更好找） */
const dirCollapsed = ref<Set<string>>(new Set())

/** 「同时删除关联目录」的选择：记住上次（需求 S03） */
const deleteWithDir = ref(localStorage.getItem('orbit.goals.deleteDir') === '1')
const deleteDirOptions = computed(() => {
  const node = pendingDelete.value
  if (!node) return [] as string[]
  // 删分组时，子目标各自的目录都保留，只提示会被删的那个
  return node.kind === 'goal' && node.path ? [node.path] : []
})

/** 右键菜单状态 */
interface CtxMenuState {
  visible: boolean
  x: number
  y: number
  target: GoalNode | null
  type: 'row' | 'detail'
}

const ctxMenu = reactive<CtxMenuState>({
  visible: false,
  x: 0,
  y: 0,
  target: null,
  type: 'row'
})

/** 显示行尾更多按钮的菜单（左侧树中的更多） */
function showRowMenu(e: PointerEvent, node: GoalNode): void {
  e.stopPropagation()
  // 短暂延迟后再显示，避免点击立即触发的冲突
  setTimeout(() => {
    ctxMenu.x = e.clientX
    ctxMenu.y = e.clientY
    ctxMenu.target = node
    ctxMenu.type = 'row'
    ctxMenu.visible = true
  }, 0)
}

/** 显示目标详情更多按钮的菜单（右侧详情中的更多） */
function showDetailMenu(e: PointerEvent, node: GoalNode): void {
  e.stopPropagation()
  // 必须在 setTimeout 外先保存 currentTarget：事件派发结束后 currentTarget 会被置空，
  // 回调里再取就是 null，菜单永远弹不出来
  const btn = e.currentTarget as HTMLElement
  setTimeout(() => {
    const rect = btn.getBoundingClientRect()
    // 菜单弹在按钮下方，右缘与按钮右缘对齐，避免被窗口右边界裁掉
    const menuWidth = 186
    ctxMenu.x = Math.max(8, rect.right - menuWidth)
    ctxMenu.y = rect.bottom + 6
    ctxMenu.target = node
    ctxMenu.type = 'detail'
    ctxMenu.visible = true
  }, 0)
}

/** 显示右键菜单 */
function showContextMenu(e: PointerEvent, node: GoalNode): void {
  e.preventDefault()
  showRowMenu(e, node)
}

/** 隐藏右键菜单 */
function hideContextMenu(): void {
  ctxMenu.visible = false
}

/* ------------------------------------------------------------------
   读取与状态
   ------------------------------------------------------------------ */

/** 在文件管理器中显示目标目录 */
function revealInFileManager(node: GoalNode): void {
  if (node.path) {
    void window.orbit.goals.revealInFileManager(node.path)
  }
}

/** 最近笔记（S19）：按当前目标关联目录取 5 条；「查看全部」展开后取该目录全部；工作台那份是全工作区 */
const RECENT_LIMIT = 5
const recent = ref<RecentNote[]>([])
/** 是否已展开显示全部最近笔记 */
const recentExpanded = ref(false)
/** 请求序号：快速切目标时，只让最后一次请求的结果生效，避免旧结果盖掉新目标 */
let recentSeq = 0

/** limit <= 0 表示该目录全部；展开状态决定取 5 条还是全部 */
async function loadRecent(dir: string, limit: number): Promise<void> {
  const seq = ++recentSeq
  if (!workspace.root) {
    recent.value = []
    return
  }
  try {
    const list = await window.orbit.notes.recent(limit, dir)
    // 只有最后一次请求才写回：换目标后旧目录的迟到结果必须丢弃
    if (seq === recentSeq) recent.value = list
  } catch {
    if (seq === recentSeq) recent.value = []
  }
}

/** 按当前选中目标的关联目录重取；未关联目录的目标直接清空。展开状态切换目标时保留 */
function loadRecentForSelected(): void {
  const node = selected.value
  if (node?.kind === 'goal' && node.path) {
    void loadRecent(node.path, recentExpanded.value ? 0 : RECENT_LIMIT)
  } else {
    recentSeq++
    recent.value = []
  }
}

/** 「查看全部 / 收起」：在本区块切换 5 条与全部，不跳页 */
function toggleRecentExpanded(): void {
  recentExpanded.value = !recentExpanded.value
  loadRecentForSelected()
}

/** 点最近笔记：切到笔记页并直接打开这一篇（与工作台同款链路） */
function openRecentNote(relPath: string): void {
  notes.pendingOpen = relPath
  emit('navigate', 'notes')
}

onMounted(() => {
  void loadGoals()
  void T.loadTasks()
  loadRecentForSelected()
  offChanged = window.orbit.goals.onChanged(() => {
    // 其他窗口改了目标：重新读一遍，保持三处一致
    void loadGoals(true)
  })
  window.addEventListener('resize', fitTreeLabels)
})

onUnmounted(() => {
  offChanged?.()
  window.removeEventListener('resize', fitTreeLabels)
})

let offChanged: (() => void) | null = null

// 换工作区后重新读取（App 会把新状态写进 workspace 单例）
watch(
  () => workspace.root,
  () => {
    collapsed.value = new Set()
    editing.value = false
    void loadGoals(true)
    void T.loadTasks(true)
    loadRecentForSelected()
  }
)

/* ------------------------------------------------------------------
   树与网格
   ------------------------------------------------------------------ */

/** 树列表容器：渲染后量一下名称有没有被标签挤成省略号 */
const treeList = ref<HTMLElement | null>(null)

/**
 * 目标行的标签多了会把名称压成省略号。渲染后逐行量：
 * 名称一旦被截断，就给这一行加 .labels-below，把标签整组挪到下一行，
 * 标题始终完整可读（与 ui.html 草图一致）。
 */
function fitTreeLabels(): void {
  const root = treeList.value
  if (!root) return
  root.querySelectorAll<HTMLElement>('.st-row.goal').forEach((row) => {
    row.classList.remove('labels-below')       // 先复位再量
    const nm = row.querySelector<HTMLElement>('.nm')
    const meta = row.querySelector<HTMLElement>('.st-meta')
    if (!nm || !meta || !meta.children.length) return
    if (nm.scrollWidth > nm.clientWidth + 1) row.classList.add('labels-below')
  })
}

/** 树视图的行：按当前筛选与折叠状态摊平，depth 用来缩进 */
const rows = computed(() => {
  const out: { node: GoalNode; depth: number; hasKids: boolean; open: boolean }[] = []
  const walk = (parent: string | null, depth: number): void => {
    for (const node of visibleChildren(parent)) {
      const hasKids = node.kind === 'group' && visibleChildren(node.id).length > 0
      const open = hasKids && !collapsed.value.has(node.id)
      out.push({ node, depth, hasKids, open })
      if (open) walk(node.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
})

/**
 * 树行 / 标签字典变化后重排标签换行（等 DOM 更新完再量）。
 * 必须放在 rows 定义之后：watch 创建时会立刻求值 getter，提前引用会触发 TDZ 报错，
 * 进而让整个 GoalsView setup 失败、App 启动流程卡在「正在启动 Orbit…」。
 */
watch([() => rows.value, () => goals.labels, () => goals.view], () => {
  void nextTick(fitTreeLabels)
}, { deep: true })

/** 网格视图：当前筛选下的所有目标，按默认规则排序 */
const gridGoals = computed(() => {
  const flat = goals.nodes.filter((n) => n.kind === 'goal')
  return sortSiblings(flat)
})

/** 所有分组，用于弹窗里的"父分组"下拉；depth 用来做缩进 */
const groupOptions = computed(() => {
  const out: { id: string; label: string }[] = []
  const walk = (parent: string | null, depth: number): void => {
    for (const node of sortSiblings(childrenOf(parent))) {
      if (node.kind !== 'group') continue
      out.push({ id: node.id, label: `${'　'.repeat(depth)}${node.name}` })
      walk(node.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
})

/** Select 组件用的选项：在 groupOptions 前加「顶层」兜底项 */
const groupSelectOptions = computed(() => [
  { value: '', label: '顶层' },
  ...groupOptions.value.map((g) => ({ value: g.id, label: g.label })),
])

/** 当前选中节点；数据被替换后重新计算，避免拿到旧对象 */
const selected = computed(() => findNode(goals.selectedId))

/**
 * 切换目标 / 目标换了关联目录时，重取该目录的最近笔记。
 * 直接监听选中目标的 path：未关联目录的目标得到 undefined，会清空列表。
 * loadGoals 异步完成后 selected 从无到有，也会被这里覆盖到。
 */
watch(
  () => (selected.value?.kind === 'goal' ? selected.value.path : null),
  () => loadRecentForSelected()
)

/** 选中的是分组还是目标 */
const selectedIsGroup = computed(() => selected.value?.kind === 'group')

/** 选中目标在列表里的笔记数（详情与卡片共用） */
const selectedNoteCount = computed(() => noteCountUnder(selected.value?.path))

/* ---------- 关联任务：任务详情里「所属目标」绑到当前目标的任务 ---------- */
const goalTasks = computed(() => {
  const id = selected.value?.id
  if (!id || selected.value?.kind !== 'goal') return []
  return T.allItems()
    .filter((i) => i.task.goal === id)
    .sort((a, b) => {
      const da = a.task.status === 'done' ? 1 : 0
      const db = b.task.status === 'done' ? 1 : 0
      if (da !== db) return da - db
      const ta = a.task.due || a.task.scheduled || '9999-12-31'
      const tb = b.task.due || b.task.scheduled || '9999-12-31'
      return ta.localeCompare(tb)
    })
})

const goalTaskDone = computed(() => goalTasks.value.filter((i) => i.task.status === 'done').length)

const goalTaskDraft = ref('')

async function addGoalTask(): Promise<void> {
  const id = selected.value?.id
  const raw = goalTaskDraft.value.trim()
  if (!id || !raw) return
  const created = await T.addTask(raw, { goal: id })
  if (created) goalTaskDraft.value = ''
}

function openGoalTask(taskId: string): void {
  T.setView('all')
  T.tasks.selectedId = taskId
  emit('navigate', 'tasks')
}

/** 选中的分组下的直接子节点 */
const selectedChildren = computed(() =>
  selected.value ? sortSiblings(childrenOf(selected.value.id)) : []
)

/** 分组详情里的目标 / 子分组数量 */
const groupStats = computed(() => {
  const kids = selectedChildren.value
  return {
    goals: kids.filter((n) => n.kind === 'goal').length,
    groups: kids.filter((n) => n.kind === 'group').length
  }
})

/** 距今天数（详情卡片用）：负数表示已过 */
const selectedDays = computed(() => daysUntil(selected.value?.exam))

/**
 * 目标日期卡片的倒计时视图。
 * 未到 → 「还有 xx 天」，已过 → 「已过 xx 天」，当天算「还有 0 天」。
 * tone 按剩余天数分档，越临近越暖，用颜色提醒剩余时间。
 */
function countdownView(d: number | null): { prefix: string; num: string; unit: string; tone: string } {
  if (d === null) return { prefix: '', num: '—', unit: '', tone: 'none' }
  if (d < 0) return { prefix: '已过', num: String(Math.abs(d)), unit: '天', tone: 'past' }
  if (d <= 6) return { prefix: '还有', num: String(d), unit: '天', tone: 'urgent' }
  if (d <= 29) return { prefix: '还有', num: String(d), unit: '天', tone: 'near' }
  if (d <= 89) return { prefix: '还有', num: String(d), unit: '天', tone: 'soon' }
  if (d <= 179) return { prefix: '还有', num: String(d), unit: '天', tone: 'mid' }
  return { prefix: '还有', num: String(d), unit: '天', tone: 'far' }
}

const countdown = computed(() => countdownView(selectedDays.value))

/* ------------------------------------------------------------------
   打卡与提醒（v3.1）：只接待选中的是「目标」时展示
   ------------------------------------------------------------------ */

/** 当前打卡目标 id：选中的是分组时为空，打卡卡整体隐藏 */
const checkinGoalId = computed(() =>
  selected.value?.kind === 'goal' ? selected.value.id : ''
)

/** 今天的日期，模板里显示与比较共用 */
const today = computed(() => todayISO())

const todayChecked = computed(() =>
  checkinGoalId.value ? isChecked(checkinGoalId.value, today.value) : false
)

/** 连续打卡天数 */
const streakDays = computed(() =>
  checkinGoalId.value ? checkinStreak(checkinGoalId.value) : 0
)

/** 本月打卡天数 */
const monthChecked = computed(() => {
  if (!checkinGoalId.value) return 0
  const now = new Date()
  return checkinMonthCount(checkinGoalId.value, now.getFullYear(), now.getMonth())
})

/** 近 7 天格子 */
const weekDays = computed(() =>
  checkinGoalId.value ? recentCheckinDays(checkinGoalId.value, 7) : []
)
const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六']
function weekLabel(date: string): string {
  return WEEK_CN[new Date(date + 'T00:00:00').getDay()]
}
function dayNumber(date: string): number {
  return Number(date.slice(-2))
}

/** 今日打卡按钮：切换后 store 自动落盘，界面靠响应式自动刷新 */
async function onToggleToday(): Promise<void> {
  if (!checkinGoalId.value) return
  await toggleCheckin(checkinGoalId.value, today.value)
}

/** 月历弹窗：打开时定位到本月 */
const calCursor = reactive({ year: new Date().getFullYear(), month: new Date().getMonth() })
function openCalendar(): void {
  if (!checkinGoalId.value) return
  const now = new Date()
  calCursor.year = now.getFullYear()
  calCursor.month = now.getMonth()
  calModal.value = true
}
function shiftMonth(step: number): void {
  const d = new Date(calCursor.year, calCursor.month + step, 1)
  calCursor.year = d.getFullYear()
  calCursor.month = d.getMonth()
}

/** 月历格子：周日起，out 表示不属于本月 */
const calCells = computed(() => {
  const id = checkinGoalId.value
  const first = new Date(calCursor.year, calCursor.month, 1).getDay()
  const total = new Date(calCursor.year, calCursor.month + 1, 0).getDate()
  const cells: {
    date: string
    day: number
    out: boolean
    checked: boolean
    missed: boolean
    today: boolean
  }[] = []
  const iso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

  for (let i = 0; i < first; i += 1) {
    const d = new Date(calCursor.year, calCursor.month, 1 - (first - i))
    cells.push({ date: iso(d), day: d.getDate(), out: true, checked: false, missed: false, today: false })
  }
  for (let day = 1; day <= total; day += 1) {
    const date = `${calCursor.year}-${String(calCursor.month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    cells.push({
      date,
      day,
      out: false,
      checked: id ? isChecked(id, date) : false,
      missed: id ? isMissed(id, date) : false,
      today: date === today.value
    })
  }
  while (cells.length % 7 !== 0) {
    const last = new Date(calCursor.year, calCursor.month, cells.length - first + 1)
    cells.push({
      date: iso(last),
      day: last.getDate(),
      out: true,
      checked: false,
      missed: false,
      today: false
    })
  }
  return cells
})

/** 点月历格子补卡 / 取消；未来日期与相邻月的格子不允许操作 */
async function onCalendarPick(cell: { date: string; out: boolean }): Promise<void> {
  if (!checkinGoalId.value || cell.out) return
  if (cell.date > today.value) return
  await toggleCheckin(checkinGoalId.value, cell.date)
}

/** 近 7 天格子的点击：同样不允许给未来日期打卡 */
async function onWeekPick(date: string): Promise<void> {
  if (!checkinGoalId.value || date > today.value) return
  await toggleCheckin(checkinGoalId.value, date)
}

/* ---- 提醒设置弹窗 ---- */

/** 打开提醒设置 */
function openRemind(): void {
  remindModal.value = true
}

/** 提醒列表：当前目标相关的排最前，但不显示任何「当前」标识 */
const remindList = computed(() => sortedReminders(checkinGoalId.value || null))

/** 目标下拉选项：全部目标 + 每个具体目标 */
const remindScopeOptions = computed(() => [
  { value: 'all', label: '全部目标' },
  ...goals.nodes.filter((n) => n.kind === 'goal').map((n) => ({ value: n.id, label: n.name }))
])

/** 概览统计 */
const remindEnabledCount = computed(() => goals.reminders.times.filter((r) => r.on).length)
const remindCoveredGoals = computed(() =>
  new Set(goals.reminders.times.filter((r) => r.on).map((r) => r.scope)).size
)

/** 新增一条提醒：默认落在当前目标、早上 8 点 */
async function onAddReminder(): Promise<void> {
  await addReminder({ time: '08:00', scope: checkinGoalId.value || 'all', on: true })
}
async function onRemindTime(id: string, time: string): Promise<void> {
  await updateReminder(id, { time })
}
async function onRemindScope(id: string, scope: string): Promise<void> {
  await updateReminder(id, { scope })
}
async function onRemindToggle(id: string, on: boolean): Promise<void> {
  await updateReminder(id, { on })
}
async function onRemindDelete(id: string): Promise<void> {
  await removeReminder(id)
}
async function onRemindEnabled(enabled: boolean): Promise<void> {
  await setRemindersEnabled(enabled)
}
async function onSnoozeChange(value: string): Promise<void> {
  await setSnooze(Number(value))
}

/** 稍后提醒分钟数的下拉选项 */
const snoozeOptions = [
  { value: '5', label: '5 分钟' },
  { value: '10', label: '10 分钟' },
  { value: '30', label: '30 分钟' },
  { value: '60', label: '60 分钟' }
]

/** 预览通知效果：直接弹出带按钮的系统级提醒窗口 */
function previewAlert(): void {
  const payload: CheckinAlertPayload = {
    scope: checkinGoalId.value || 'all',
    time: goals.reminders.times[0]?.time ?? today.value
  }
  window.orbit.goals.previewAlert(payload)
}

/** 分组的子节点需要 childrenOf，单独包一层避免模板里到处写 store 调用 */
function childrenOf(parentId: string | null): GoalNode[] {
  return goals.nodes.filter((n) => n.parent === parentId)
}

function toggleGroup(id: string): void {
  if (collapsed.value.has(id)) collapsed.value.delete(id)
  else collapsed.value.add(id)
  // 直接改 Set 不会触发响应，重新赋值一份
  collapsed.value = new Set(collapsed.value)
}

function select(node: GoalNode): void {
  goals.selectedId = node.id
  editing.value = false
  hideContextMenu()
}

/** 网格里点卡片：切回树视图并选中，详情才有地方显示 */
function openFromGrid(node: GoalNode): void {
  setView('tree')
  select(node)
}

/* ------------------------------------------------------------------
   拖拽：上下＝调整顺序，分组中部＝移入分组（需求 S04/S10）
   ------------------------------------------------------------------ */

function onDragStart(e: DragEvent, node: GoalNode): void {
  dragId.value = node.id
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', node.id)
  }
}

function onDragOver(e: DragEvent, node: GoalNode): void {
  if (!dragId.value || dragId.value === node.id) return
  e.preventDefault()
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const ratio = (e.clientY - rect.top) / rect.height
  let zone: 'top' | 'bottom' | 'into'
  if (node.kind === 'group' && ratio > 0.28 && ratio < 0.72) zone = 'into'
  else zone = ratio < 0.5 ? 'top' : 'bottom'
  dropTarget.value = { id: node.id, zone }
}

function onDragLeave(node: GoalNode): void {
  if (dropTarget.value?.id === node.id) dropTarget.value = null
}

async function onDrop(node: GoalNode): Promise<void> {
  const sourceId = dragId.value
  const target = dropTarget.value
  dragId.value = null
  dropTarget.value = null
  if (!sourceId || !target) return

  if (target.zone === 'into') {
    // 移入分组：放在该分组子节点的最后
    await moveNode(sourceId, node.id, sortSiblings(childrenOf(node.id)).length)
    collapsed.value.delete(node.id)
    return
  }

  // 调整顺序：落到目标行的前面或后面，保持和这一层的兄弟编号一致
  const parent = node.parent
  const list = sortSiblings(childrenOf(parent)).filter((n) => n.id !== sourceId)
  const idx = list.findIndex((n) => n.id === node.id)
  if (idx === -1) return
  await moveNode(sourceId, parent, target.zone === 'bottom' ? idx + 1 : idx)
}

/* ------------------------------------------------------------------
   弹窗：新建 / 编辑 / 删除 / 标记 / 批量 / 检查目录
   ------------------------------------------------------------------ */

/** 打开新建目标弹窗；parentId 可选，从分组详情进入时带上 */
function openGoalModal(parentId: string | null = null): void {
  goalForm.name = ''
  goalForm.parentId = parentId ?? ''
  goalForm.path = ''
  goalForm.pathTouched = false
  goalForm.labels = []
  goalForm.exam = ''
  goalForm.note = ''
  goalForm.createDir = true
  modalError.value = ''
  goalModal.value = true
}

/** 名称变动时，如果用户没手动改过路径，就跟着改成 courses/名称 */
watch(
  () => goalForm.name,
  (name) => {
    if (goalForm.pathTouched) return
    goalForm.path = name.trim() ? `courses/${name.trim()}` : ''
  }
)

async function pickGoalPath(): Promise<void> {
  try {
    const rel = await window.orbit.goals.pickDir(goalForm.path || undefined)
    if (rel) {
      goalForm.path = rel
      goalForm.pathTouched = true
    }
  } catch (err) {
    modalError.value = err instanceof Error ? err.message : '选择目录失败'
  }
}

async function submitGoal(): Promise<void> {
  modalError.value = ''
  const draft: GoalDraft = {
    name: goalForm.name,
    parentId: goalForm.parentId || null,
    path: goalForm.path.trim() || null,
    labels: goalForm.labels,
    exam: goalForm.exam || null,
    note: goalForm.note,
    createDir: goalForm.createDir && !!goalForm.path.trim()
  }
  const ok = await createGoal(draft)
  if (!ok) {
    modalError.value = goals.error || '新建目标失败'
    return
  }
  goalModal.value = false
  // 新建后确保它在父分组里可见
  if (draft.parentId) collapsed.value.delete(draft.parentId)
}

function openGroupModal(parentId: string | null = null): void {
  groupForm.name = ''
  groupForm.parentId = parentId ?? ''
  modalError.value = ''
  groupModal.value = true
}

async function submitGroup(): Promise<void> {
  modalError.value = ''
  const ok = await createGroup(groupForm.name, groupForm.parentId || null)
  if (!ok) {
    modalError.value = goals.error || '新建分组失败'
    return
  }
  groupModal.value = false
  if (groupForm.parentId) collapsed.value.delete(groupForm.parentId)
}

/**
 * 开始就地重命名：把名称抄进草稿，光标落到标题位置的输入框里。
 * 与笔记模块一致，选中原名，直接敲键盘就能覆盖。
 */
function startRename(node: GoalNode): void {
  hideContextMenu()

  // 节点可能被收在分组里或筛掉了：先让它可见，否则输入框没有地方渲染
  let parentId = node.parent
  let guard = 0
  while (parentId && guard < 20) {
    collapsed.value.delete(parentId)
    parentId = findNode(parentId)?.parent ?? null
    guard += 1
  }
  collapsed.value = new Set(collapsed.value)
  if (!rows.value.some((row) => row.node.id === node.id)) setFilter('all')

  renameFinished = false
  renamingId.value = node.id
  renameDraft.value = node.name
  void nextTick(() => {
    renameInput.value?.focus()
    renameInput.value?.select()
  })
}

/** v-for 里的 ref 会收集成数组，用函数 ref 只拿当前那一个输入框 */
function setRenameInput(el: unknown): void {
  renameInput.value = (el as HTMLInputElement) || null
}

/** 提交重命名：稳定 ID 不变，笔记与关联都不受影响 */
async function commitRename(): Promise<void> {
  if (renameFinished) return
  renameFinished = true

  const id = renamingId.value
  const name = renameDraft.value.trim()
  renamingId.value = null
  if (!id) return

  // 空名视为放弃，保留原名
  if (!name) return
  const node = findNode(id)
  if (!node || node.name === name) return

  const ok = await renameNode(id, name)
  // 失败时把输入框放回去，让用户改个名字再试
  if (!ok) {
    modalError.value = goals.error || '重命名失败'
    renameFinished = false
    renamingId.value = id
    renameDraft.value = name
    void nextTick(() => {
      renameInput.value?.focus()
      renameInput.value?.select()
    })
  }
}

/** 放弃本次改名（Esc 或点空白） */
function cancelRename(): void {
  if (renameFinished) return
  renameFinished = true
  renamingId.value = null
}

/**
 * 输入框里的回车 / Esc。
 * 中文输入法还在选词时按回车只是上屏，不能当成提交，否则名字会被截断。
 */
function onRenameKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'Enter') {
    e.preventDefault()
    void commitRename()
  } else if (e.key === 'Escape') {
    e.preventDefault()
    cancelRename()
  }
}

/** 进入就地编辑：把当前值抄进表单（需求 S16）；标签读态就能改，不进表单 */
function startEdit(): void {
  const node = selected.value
  if (!node || node.kind !== 'goal') return
  editForm.name = node.name
  editForm.exam = node.exam || ''
  editForm.note = node.note || ''
  editing.value = true
  hideContextMenu()
  labelPickerOpen.value = false
}

/** 结束编辑：标题、日期、备注一次写回（标签已改为读态直接落盘） */
async function finishEdit(): Promise<void> {
  const id = selected.value?.id
  if (!id) return
  const ok = await updateGoal(id, {
    exam: editForm.exam,
    note: editForm.note
  })
  if (editForm.name.trim() && editForm.name.trim() !== selected.value?.name) {
    await renameNode(id, editForm.name)
  }
  if (!ok) modalError.value = goals.error || '保存失败'
  editing.value = false
  labelPickerOpen.value = false
}

function cancelEdit(): void {
  editing.value = false
  labelPickerOpen.value = false
  modalError.value = ''
}

/* ------------------------------------------------------------------
   目标详情的标签：读态直接增删（不必进编辑态）
   ------------------------------------------------------------------ */

/** 切换「＋ 标签」浮层 */
function toggleLabelPicker(): void {
  labelPickerOpen.value = !labelPickerOpen.value
  tpNewOpen.value = false
  tpName.value = ''
  modalError.value = ''
}

/** 给当前目标挂上 / 摘掉一个标签，直接落盘 */
async function toggleGoalLabel(id: string): Promise<void> {
  const node = selected.value
  if (!node || node.kind !== 'goal') return
  const labels = [...(node.labels ?? [])]
  const i = labels.indexOf(id)
  if (i === -1) labels.push(id)
  else labels.splice(i, 1)
  await updateGoal(node.id, { labels })
}

/** 详情内联「新建自定义标签」：建字典 + 挂到当前目标（已存在则只挂载，不误摘） */
async function createInlineTag(): Promise<void> {
  const name = tpName.value.trim()
  if (!name) { modalError.value = '先填标签名'; return }
  const ok = await addLabel(name, tpTone.value)
  if (!ok) { modalError.value = goals.error || '创建标签失败'; return }
  const created = goals.labels.find((l) => l.name === name)
  const node = selected.value
  if (created && node?.kind === 'goal' && !(node.labels ?? []).includes(created.id)) {
    await toggleGoalLabel(created.id)
  }
  tpName.value = ''
  tpNewOpen.value = false
  labelPickerOpen.value = false
  modalError.value = ''
}

/** 更换关联目录（只改 path，ID 与其它属性不变） */
async function changePath(): Promise<void> {
  const node = selected.value
  if (!node || node.kind !== 'goal') return
  try {
    const rel = await window.orbit.goals.pickDir(node.path || undefined)
    if (rel) await updateGoal(node.id, { path: rel })
  } catch (err) {
    goals.error = err instanceof Error ? err.message : '选择目录失败'
  }
}

/** 清除关联：目录和里面的笔记都保留，只是目标不再指向它 */
async function clearPath(): Promise<void> {
  const node = selected.value
  if (!node) return
  await updateGoal(node.id, { path: null })
  hideContextMenu()
}

/** 删除入口：先弹二次确认，确认框里可勾选同时删除目录 */
function askDelete(node: GoalNode | null = selected.value): void {
  if (!node) return
  pendingDelete.value = node
}

async function confirmDelete(): Promise<void> {
  const node = pendingDelete.value
  pendingDelete.value = null
  if (!node) return
  const withDir = deleteWithDir.value && node.kind === 'goal' && !!node.path
  const ok = await removeNode(node.id, withDir)
  if (!ok && goals.error) modalError.value = goals.error
}

/** 删除勾选项立即记住，下次打开沿用 */
watch(deleteWithDir, (value) => {
  localStorage.setItem('orbit.goals.deleteDir', value ? '1' : '0')
})

/* ---------- 标签管理 ---------- */

function openLabels(): void {
  newLabel.name = ''
  newLabel.desc = ''
  newLabel.tone = 'blue'
  editingLabelId.value = null
  pendingLabelDelete.value = null
  modalError.value = ''
  labelModal.value = true
}

async function submitNewLabel(): Promise<void> {
  if (!newLabel.name.trim()) { modalError.value = '先填标签名'; return }
  const ok = await addLabel(newLabel.name, newLabel.tone, newLabel.desc)
  if (!ok) { modalError.value = goals.error || '创建失败'; return }
  newLabel.name = ''
  newLabel.desc = ''
  modalError.value = ''
}

/** 行内编辑：把标签现有值抄进草稿 */
function startEditLabel(label: GoalLabel): void {
  pendingLabelDelete.value = null
  editingLabelId.value = label.id
  labelEditDraft.name = label.name
  labelEditDraft.desc = label.desc || ''
  labelEditDraft.tone = label.tone
}

function cancelEditLabel(): void {
  editingLabelId.value = null
}

/** 行内保存：改名 / 改色 / 改说明一次落盘，所有引用处同步 */
async function saveLabelRow(id: string): Promise<void> {
  if (!labelEditDraft.name.trim()) { modalError.value = '标签名不能为空'; return }
  const ok = await updateLabel(id, labelEditDraft.name, labelEditDraft.tone, labelEditDraft.desc)
  if (!ok) { modalError.value = goals.error || '保存失败'; return }
  editingLabelId.value = null
  modalError.value = ''
}

/** 两步确认删除：第一次点变成「确认删除」，再点才真删 */
async function removeLabelRow(id: string): Promise<void> {
  if (pendingLabelDelete.value !== id) {
    editingLabelId.value = null
    pendingLabelDelete.value = id
    return
  }
  const ok = await deleteLabel(id)
  pendingLabelDelete.value = null
  if (!ok && goals.error) modalError.value = goals.error
}

/* ---------- 批量选择目录 ---------- */

async function openBatch(): Promise<void> {
  modalError.value = ''
  dirFilter.value = ''
  dirSort.value = 'asc'
  dirCollapsed.value = new Set()
  dirPicked.value = new Set()
  batchModal.value = true
  try {
    const list = await window.orbit.goals.listDirs()
    const claimed = new Set(goals.nodes.filter((n) => n.kind === 'goal' && n.path).map((n) => n.path))
    // 已经是目标的目录不再列出，避免重复建
    dirList.value = list.filter((dir) => !claimed.has(dir))
  } catch (err) {
    modalError.value = err instanceof Error ? err.message : '读取目录失败'
    dirList.value = []
  }
}

/** 候选目录树的节点：name 只用于展示，path 才是身份 */
interface DirNode {
  name: string
  path: string
  children: DirNode[]
}

/**
 * 过滤后仍要保留命中项的所有祖先，否则树会缺层级、看不出目录在哪。
 * 返回空集表示没在过滤（交给调用方按"全显示"处理）。
 */
const dirVisibleSet = computed<Set<string>>(() => {
  const q = dirFilter.value.trim().toLowerCase()
  if (!q) return new Set<string>()
  const keep = new Set<string>()
  for (const dir of dirList.value) {
    if (!dir.toLowerCase().includes(q)) continue
    const parts = dir.split('/')
    // 命中项自身 + 每一级祖先都保留
    for (let i = 1; i <= parts.length; i++) keep.add(parts.slice(0, i).join('/'))
  }
  return keep
})

/** 把扁平路径列表拼成树，同一层的兄弟节点按当前排序规则排列 */
const dirTree = computed<DirNode[]>(() => {
  const root: DirNode = { name: '', path: '', children: [] }
  const byPath = new Map<string, DirNode>([['', root]])
  const visible = dirVisibleSet.value

  for (const dir of dirList.value) {
    if (visible.size && !visible.has(dir)) continue
    const parts = dir.split('/')
    let parent = root
    for (let i = 0; i < parts.length; i++) {
      const path = parts.slice(0, i + 1).join('/')
      let node = byPath.get(path)
      if (!node) {
        node = { name: parts[i], path, children: [] }
        byPath.set(path, node)
        parent.children.push(node)
      }
      parent = node
    }
  }

  // 逐层排序：中文按拼音，数字按数值（ch2 排在 ch10 前面）
  const direction = dirSort.value === 'asc' ? 1 : -1
  const sortTree = (nodes: DirNode[]): void => {
    nodes.sort((a, b) => direction * a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }))
    nodes.forEach((n) => sortTree(n.children))
  }
  sortTree(root.children)
  return root.children
})

/** 是否正在过滤：过滤时全部强制展开，折叠箭头也一并隐藏 */
const dirFiltering = computed(() => dirFilter.value.trim().length > 0)

/** 树摊平成可渲染的行；过滤时强制展开，保证命中项一定看得见 */
const dirRows = computed(() => {
  const filtering = !!dirVisibleSet.value.size
  const out: { node: DirNode; depth: number; hasKids: boolean; open: boolean }[] = []

  const walk = (nodes: DirNode[], depth: number): void => {
    for (const node of nodes) {
      const hasKids = node.children.length > 0
      const open = hasKids && (filtering || !dirCollapsed.value.has(node.path))
      out.push({ node, depth, hasKids, open })
      if (open) walk(node.children, depth + 1)
    }
  }

  walk(dirTree.value, 0)
  return out
})

/** 展开 / 收起某一级目录 */
function toggleDirOpen(path: string): void {
  if (dirCollapsed.value.has(path)) dirCollapsed.value.delete(path)
  else dirCollapsed.value.add(path)
  // 直接改 Set 不触发响应，重新赋值一份
  dirCollapsed.value = new Set(dirCollapsed.value)
}

function toggleDirPick(dir: string): void {
  if (dirPicked.value.has(dir)) dirPicked.value.delete(dir)
  else dirPicked.value.add(dir)
  dirPicked.value = new Set(dirPicked.value)
}

async function submitBatch(): Promise<void> {
  const picked = [...dirPicked.value]
  if (!picked.length) return
  const ok = await createGoalsFromDirs(picked, null)
  if (!ok) {
    modalError.value = goals.error || '批量新建失败'
    return
  }
  batchModal.value = false
}

/* ---------- 检查目录：路径按层级展示 ---------- */

interface PathTreeNode {
  name: string
  path: string
  children: PathTreeNode[]
}

/**
 * 把一组目录路径摊平成带缩进的行（检查目录的三个分组共用）。
 * 参数 paths：工作区相对路径数组。
 * 返回：按名称排序（数字按数值）、全部展开的行，depth 用于缩进。
 */
function pathRows(paths: string[]): { name: string; path: string; depth: number }[] {
  const root: PathTreeNode = { name: '', path: '', children: [] }
  const byPath = new Map<string, PathTreeNode>([['', root]])

  for (const dir of paths) {
    const parts = dir.split('/')
    let parent = root
    for (let i = 0; i < parts.length; i++) {
      const path = parts.slice(0, i + 1).join('/')
      let node = byPath.get(path)
      if (!node) {
        node = { name: parts[i], path, children: [] }
        byPath.set(path, node)
        parent.children.push(node)
      }
      parent = node
    }
  }

  const out: { name: string; path: string; depth: number }[] = []
  const walk = (nodes: PathTreeNode[], depth: number): void => {
    nodes.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }))
    for (const node of nodes) {
      out.push({ name: node.name, path: node.path, depth })
      walk(node.children, depth + 1)
    }
  }
  walk(root.children, 0)
  return out
}

/** 三个分组的树形行：缺失的目录、还没登记的目录、被多个目标共用的目录 */
const missingRows = computed(() => pathRows((dirCheck.value?.missing ?? []).map((m) => m.path)))
const untrackedRows = computed(() => pathRows(dirCheck.value?.untracked ?? []))
const sharedRows = computed(() => pathRows((dirCheck.value?.shared ?? []).map((s) => s.path)))

/** 只有真正缺失的那一级才给「重新选择」，它的祖先只是用来还原层级 */
function isMissingLeaf(path: string): boolean {
  return (dirCheck.value?.missing ?? []).some((m) => m.path === path)
}

/** 共用目录被哪些目标指向 */
function sharedNames(path: string): string {
  return (dirCheck.value?.shared ?? []).find((s) => s.path === path)?.names.join(' / ') ?? ''
}

/** 按路径修一条缺失的目标：id 由路径查回来，模板里就不必写非空断言 */
async function repairMissingByPath(path: string): Promise<void> {
  const id = (dirCheck.value?.missing ?? []).find((m) => m.path === path)?.id
  if (id) await repairMissing(id)
}

/* ---------- 检查目录 ---------- */

async function openCheck(): Promise<void> {
  // 上一次保存失败的提示不该带到这次弹窗里
  modalError.value = ''
  dirCheck.value = null
  dirCheckBusy.value = true
  checkModal.value = true
  try {
    const payload = goals.nodes
      .filter((n) => n.kind === 'goal' && n.path)
      .map((n) => ({ id: n.id, name: n.name, path: n.path as string }))
    // payload 由普通对象拼成，但目标可能仍带响应式引用，这里再脱一次代理保险
    dirCheck.value = await window.orbit.goals.checkDirs(JSON.parse(JSON.stringify(payload)))
  } catch (err) {
    modalError.value = err instanceof Error ? err.message : '检查目录失败'
  } finally {
    dirCheckBusy.value = false
  }
}

/** 检查目录里"找不到的文件夹"：重新选一个目录修好这条目标 */
async function repairMissing(id: string): Promise<void> {
  try {
    const rel = await window.orbit.goals.pickDir()
    if (!rel) return
    await updateGoal(id, { path: rel })
    await openCheck()
  } catch (err) {
    modalError.value = err instanceof Error ? err.message : '修复失败'
  }
}

/** 检查目录里"还没成为目标的文件夹"：直接建一条目标（不动目录内容） */
async function claimUntracked(path: string): Promise<void> {
  await createGoalsFromDirs([path], null)
  await openCheck()
}

/* ------------------------------------------------------------------
   其它
   ------------------------------------------------------------------ */

/** 筛选下拉里的选项：全部 + 标记字典 */
const filterOptions = computed(() => [
  { id: 'all', name: '全部' },
  ...goals.labels.map((l) => ({ id: l.id, name: l.name }))
])

function applyFilter(id: string): void {
  setFilter(id)
  filterOpen.value = false
}

function applySort(mode: 'name' | 'date'): void {
  setSort(mode)
  sortOpen.value = false
}

/** 卡片/详情里的倒计时文案 */
function daysText(date: string | null | undefined): { num: string; unit: string } {
  const d = daysUntil(date)
  if (d === null) return { num: '—', unit: '未设日期' }
  if (d < 0) return { num: String(Math.abs(d)), unit: '天前（已过期）' }
  if (d === 0) return { num: '0', unit: '今天到期' }
  return { num: String(d), unit: '天后' }
}

/** 数字标记被几个目标引用 */
function useCount(id: string): number {
  return labelUseCount(id)
}

/**
 * Esc：先退出改名，再退出详情编辑，最后收起菜单。
 * 其余按键走 useKeymap 注册的命令（F2 改名、Ctrl+N 新建），可在设置里改。
 */
function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  if (calModal.value) { calModal.value = false; return }
  if (remindModal.value) { remindModal.value = false; return }
  if (renamingId.value) cancelRename()
  else if (labelPickerOpen.value) { labelPickerOpen.value = false; tpNewOpen.value = false }
  else if (editing.value) cancelEdit()
  else if (ctxMenu.visible) hideContextMenu()
}

useKeyCommand('goals.rename', () => {
  if (goals.view !== 'tree') return false
  const node = findNode(goals.selectedId)
  if (!node) return false
  startRename(node)
  return true
})

useKeyCommand('app.new', () => {
  openGoalModal(null)
  return true
})

/** 点击菜单外任意位置时收起右键 / 更多菜单（参照 ui.html 的 pickMenu 关闭逻辑） */
function onDocPointerdown(e: PointerEvent): void {
  const el = e.target as Element
  // 点标签选择器与触发按钮之外：收起浮层
  if (labelPickerOpen.value && !el.closest?.('.lb-picker') && !el.closest?.('.lb-add')) {
    labelPickerOpen.value = false
    tpNewOpen.value = false
  }
  if (!ctxMenu.visible) return
  // 点在菜单里面：交给菜单项自己的 click 处理，这里不抢
  if (el.closest?.('.ctx-menu')) return
  hideContextMenu()
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown)
  document.addEventListener('pointerdown', onDocPointerdown)
})

onUnmounted(() => {
  document.removeEventListener('keydown', onKeydown)
  document.removeEventListener('pointerdown', onDocPointerdown)
})
</script>

<template>
  <div class="goals">
    <!-- 目标右键菜单（左侧树中的更多） -->
    <div
      v-if="ctxMenu.visible && ctxMenu.type === 'row'"
      class="ctx-menu"
      :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
      @click.stop
    >
      <button class="ctx-item" @click="openGoalModal(ctxMenu.target?.kind === 'group' ? ctxMenu.target!.id : null); ctxMenu.visible = false">
        在此新建目标
      </button>
      <button class="ctx-item" @click="openGroupModal(ctxMenu.target?.kind === 'group' ? ctxMenu.target!.id : null); ctxMenu.visible = false">
        在此新建分组
      </button>
      <div class="ctx-sep" />
      <button class="ctx-item" @click="startRename(ctxMenu.target!); ctxMenu.visible = false">
        重命名
        <span class="hk">F2</span>
      </button>
      <button
        v-if="ctxMenu.target?.kind === 'goal'"
        class="ctx-item"
        @click="changePath(); ctxMenu.visible = false"
      >
        关联目录…
      </button>
      <div class="ctx-sep" />
      <button
        v-if="ctxMenu.target?.kind === 'goal'"
        class="ctx-item"
        @click="revealInFileManager(ctxMenu.target!); ctxMenu.visible = false"
      >
        在文件管理器中显示
      </button>
      <div class="ctx-sep" />
      <button
        class="ctx-item danger"
        @click="askDelete(ctxMenu.target!); ctxMenu.visible = false"
      >
        删除
        <span class="hk">Del</span>
      </button>
    </div>

    <!-- 目标详情更多菜单（右侧详情中的更多） -->
    <div
      v-if="ctxMenu.visible && ctxMenu.type === 'detail'"
      class="ctx-menu"
      :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
      @click.stop
    >
      <button class="ctx-item" @click="startEdit(); ctxMenu.visible = false">
        编辑
      </button>
      <button
        v-if="ctxMenu.target?.path"
        class="ctx-item"
        @click="changePath(); ctxMenu.visible = false"
      >
        更换关联目录…
      </button>
      <button
        v-else
        class="ctx-item"
        @click="changePath(); ctxMenu.visible = false"
      >
        关联目录…
      </button>
      <button
        v-if="ctxMenu.target?.path"
        class="ctx-item"
        @click="clearPath(); ctxMenu.visible = false"
      >
        清除关联
      </button>
      <div class="ctx-sep" />
      <button
        class="ctx-item danger"
        @click="askDelete(ctxMenu.target!); ctxMenu.visible = false"
      >
        删除
      </button>
    </div>
    <!-- ---------- 工具条 ---------- -->
    <div class="bar">
      <button
        class="icon-tool"
        :data-tip="goals.view === 'tree' ? '切换到网格视图' : '切换到树视图'"
        aria-label="切换树 / 网格视图"
        @click="setView(goals.view === 'tree' ? 'grid' : 'tree')"
      >
        <svg v-if="goals.view === 'tree'" width="15" height="15" viewBox="0 0 16 16" fill="none">
          <path
            d="M2.8 3.4h10.4M5.5 8h7.7M5.5 12.6h7.7"
            stroke="currentColor"
            stroke-width="1.3"
            stroke-linecap="round"
          />
          <circle cx="3.1" cy="8" r=".85" fill="currentColor" />
          <circle cx="3.1" cy="12.6" r=".85" fill="currentColor" />
        </svg>
        <svg v-else width="15" height="15" viewBox="0 0 16 16" fill="none">
          <rect x="2.6" y="2.6" width="4.4" height="4.4" rx="1.1" stroke="currentColor" stroke-width="1.3" />
          <rect x="9" y="2.6" width="4.4" height="4.4" rx="1.1" stroke="currentColor" stroke-width="1.3" />
          <rect x="2.6" y="9" width="4.4" height="4.4" rx="1.1" stroke="currentColor" stroke-width="1.3" />
          <rect x="9" y="9" width="4.4" height="4.4" rx="1.1" stroke="currentColor" stroke-width="1.3" />
        </svg>
      </button>

      <div class="pop-wrap">
        <button
          class="icon-tool"
          :class="{ on: goals.filter !== 'all' }"
          data-tip="按标记筛选"
          aria-label="按标记筛选"
          @pointerdown.stop
          @click.stop="filterOpen = !filterOpen"
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
            <path
              d="M2.6 3.4h10.8L9.4 8.2v4.1l-2.8 1.4V8.2z"
              stroke="currentColor"
              stroke-width="1.3"
              stroke-linejoin="round"
            />
          </svg>
        </button>
        <div v-if="filterOpen" class="pop">
          <button
            v-for="opt in filterOptions"
            :key="opt.id"
            class="pop-item"
            :class="{ on: goals.filter === opt.id }"
            @click="applyFilter(opt.id)"
          >
            {{ opt.name }}
          </button>
        </div>
      </div>

      <div class="pop-wrap">
        <button
          class="icon-tool"
          data-tip="排序方式"
          aria-label="排序方式"
          @pointerdown.stop
          @click.stop="sortOpen = !sortOpen"
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
            <path
              d="M2.6 4.2h6.6M2.6 8h4.8M2.6 11.8h3"
              stroke="currentColor"
              stroke-width="1.3"
              stroke-linecap="round"
            />
            <path
              d="M12.1 4.6v7M9.8 9.3l2.3 2.3 2.3-2.3"
              stroke="currentColor"
              stroke-width="1.3"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
        <div v-if="sortOpen" class="pop">
          <button class="pop-item" :class="{ on: goals.sort === 'name' }" @click="applySort('name')">
            按名称
          </button>
          <button class="pop-item" :class="{ on: goals.sort === 'date' }" @click="applySort('date')">
            按目标日期
          </button>
        </div>
      </div>

      <span class="vd" />

      <button class="icon-tool" data-tip="新建分组" aria-label="新建分组" @click="openGroupModal()">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
          <path
            d="M2.5 4.7c0-.6.5-1.1 1.1-1.1h2.1l1.3 1.5h5.3c.6 0 1.1.5 1.1 1.1v5.3c0 .6-.5 1.1-1.1 1.1H3.6c-.6 0-1.1-.5-1.1-1.1z"
            stroke="currentColor"
            stroke-width="1.3"
            stroke-linejoin="round"
          />
          <path d="M8 7v3.2M6.4 8.6h3.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
        </svg>
      </button>

      <button class="icon-tool" data-tip="新建目标" aria-label="新建目标" @click="openGoalModal()">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
          <circle cx="8" cy="8" r="5.2" stroke="currentColor" stroke-width="1.3" />
          <path d="M8 5.6v4.8M5.6 8h4.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
        </svg>
      </button>

      <span class="cnt">{{ goals.nodes.filter((n) => n.kind === 'goal').length }} 个目标</span>

      <div class="bar-right">
        <button class="o-btn" @click="openLabels">标签管理</button>
        <button class="o-btn" @click="openCheck">检查目录</button>
      </div>
    </div>

    <!-- ---------- 未打开工作区 ---------- -->
    <div v-if="!workspace.root" class="empty full">
      <div class="mk">◎</div>
      <h3>还没有打开工作区</h3>
      <p>目标是工作区里的一份数据（meta/goals.json）。先打开或新建一个工作区，再来建目标。</p>
      <div class="ebtns">
        <button @click="emit('open-workspace')">打开工作区</button>
      </div>
    </div>

    <!-- ---------- 主体 ---------- -->
    <div v-else class="body" :class="goals.view === 'tree' ? 'tree-mode' : 'grid-mode'">
      <!-- 树 -->
      <aside v-if="goals.view === 'tree'" class="tree">
        <div class="st-list" ref="treeList">
          <div
            v-for="row in rows"
            :key="row.node.id"
            class="st-row"
            :class="[
              row.node.kind,
              {
                sel: goals.selectedId === row.node.id,
                open: row.open,
                dragging: dragId === row.node.id,
                'drop-top': dropTarget?.id === row.node.id && dropTarget.zone === 'top',
                'drop-bottom': dropTarget?.id === row.node.id && dropTarget.zone === 'bottom',
                'drop-into': dropTarget?.id === row.node.id && dropTarget.zone === 'into'
              }
            ]"
            :style="{ paddingLeft: `${6 + row.depth * 14}px` }"
            :draggable="renamingId === row.node.id ? 'false' : 'true'"
            @click="select(row.node)"
            @contextmenu="($event) => showContextMenu($event, row.node)"
            @dragstart="onDragStart($event, row.node)"
            @dragover="onDragOver($event, row.node)"
            @dragleave="onDragLeave(row.node)"
            @drop.prevent="onDrop(row.node)"
            @dragend="dragId = null"
          >
            <!-- 折叠箭头：只有分组才显示，点它不改变选中 -->
            <span
              v-if="row.node.kind === 'group'"
              class="tw"
              @click.stop="toggleGroup(row.node.id)"
            >
              ›
            </span>
            <span v-else class="tw-dot" />

            <!-- 就地重命名：输入框直接顶替标题，回车提交、Esc 放弃、失焦也算提交 -->
            <input
              v-if="renamingId === row.node.id"
              :ref="setRenameInput"
              v-model="renameDraft"
              class="rename-input"
              spellcheck="false"
              @click.stop
              @dblclick.stop
              @pointerdown.stop
              @keydown="onRenameKeydown"
              @blur="commitRename"
            />
            <span v-else class="nm">{{ row.node.name }}</span>

            <span v-if="row.node.kind === 'goal' && renamingId !== row.node.id" class="st-meta">
              <span
                v-for="id in row.node.labels ?? []"
                :key="id"
                class="lb"
                :class="tagClass(labelOf(id).tone)"
                >{{ labelOf(id).name }}</span
              >
            </span>

            <!-- 行尾更多按钮 -->
            <button
              v-if="renamingId !== row.node.id"
              class="row-more"
              data-tip="更多操作"
              aria-label="更多操作"
              @pointerdown.stop
              @click.stop="showRowMenu($event, row.node)"
            >
              ‧‧‧
            </button>
          </div>

          <div v-if="!rows.length" class="st-empty">
            <template v-if="goals.loading">读取中…</template>
            <template v-else>
              还没有目标。<br />
              新建一个目标，或扫描工作区里已有的目录。
            </template>
          </div>
        </div>

        <div class="tree-foot">
          <span>meta/goals.json</span>
          <span class="live"><span class="d" />已同步</span>
        </div>
      </aside>

      <!-- 详情 -->
      <div v-if="goals.view === 'tree'" class="detail">
        <!-- 没有选中：空状态引导（需求 S18） -->
        <div v-if="!selected" class="empty">
          <div class="mk">◎</div>
          <h3>先从左侧选一个目标</h3>
          <p>也可以直接新建目标，或扫描工作区里已有的目录批量建目标。</p>
          <div class="ebtns">
            <button @click="openGoalModal()">新建目标</button>
            <button class="sec" @click="openBatch">扫描已有目录</button>
          </div>
        </div>

        <!-- 分组详情 -->
        <template v-else-if="selectedIsGroup && selected">
          <div class="sd-head">
            <div class="sd-title-row">
              <span class="sd-title">{{ selected.name }}</span>
              <button class="sd-more" data-tip="更多操作" aria-label="更多操作" @pointerdown.stop @click.stop="showRowMenu($event, selected)">
                ⋯
              </button>
            </div>
            <div class="sd-path">{{ groupStats.goals }} 个目标 · {{ groupStats.groups }} 个子分组</div>
          </div>

          <div class="sd-counts">
            <div class="c"><span class="n">{{ groupStats.goals }}</span><span class="l">个目标</span></div>
            <div class="c"><span class="n">{{ groupStats.groups }}</span><span class="l">个子分组</span></div>
          </div>

          <div class="sd-sec">
            <h3>内容</h3>
            <div v-if="selectedChildren.length" class="list">
              <div
                v-for="child in selectedChildren"
                :key="child.id"
                class="list-row"
                @click="select(child)"
              >
                <span class="t">{{ child.name }}</span>
                <span class="p">{{ child.kind === 'group' ? '分组' : child.path || '未关联目录' }}</span>
                <span class="go">›</span>
              </div>
            </div>
            <div v-else class="empty inline sd-empty">
              <h3>这个分组还是空的</h3>
              <p>分组只用来归类。目标可以先建好，目录稍后再关联。</p>
              <div class="ebtns">
                <button @click="openGoalModal(selected?.id ?? null)">新建目标</button>
                <button class="sec" @click="openGroupModal(selected?.id ?? null)">新建子分组</button>
              </div>
            </div>
          </div>
        </template>

        <!-- 目标详情 -->
        <template v-else-if="selected">
          <div class="sd-head">
            <div class="sd-title-row">
              <input
                v-if="editing"
                v-model="editForm.name"
                class="sd-title-input"
                placeholder="目标名称"
              />
              <span v-else class="sd-title">{{ selected.name }}</span>

              <!-- 编辑态只留「完成」，改完点它退出；Esc 也能退出（需求 S16） -->
              <button v-if="editing" class="o-btn dark sd-done-btn" @click="finishEdit">完成</button>
              <button
                v-else
                class="sd-more"
                data-tip="更多操作"
                aria-label="更多操作"
                @pointerdown.stop
                @click.stop="showDetailMenu($event, selected)"
              >
                ⋯
              </button>
            </div>

            <!-- 关联目录只读展示；更换 / 清除走「⋯」菜单，不混进就地编辑 -->
            <div class="sd-dir">
              <span v-if="selected.path" class="sd-path">{{ selected.path }}</span>
              <span v-else class="sd-path none">未关联目录</span>
            </div>

            <!-- 标签：读态 / 编辑态都能直接增删；chip 上 hover 才出删除叉 -->
            <div class="sd-labels">
              <span
                v-for="id in selected.labels ?? []"
                :key="id"
                class="lb"
                :class="tagClass(labelOf(id).tone)"
              >
                {{ labelOf(id).name }}
                <button
                  class="lb-x"
                  data-tip="移除标签"
                  aria-label="移除标签"
                  @click.stop="toggleGoalLabel(id)"
                >✕</button>
              </span>

              <!-- ＋ 标签常驻，不必进编辑态 -->
              <button
                class="lb-add"
                data-tip="添加或新建标签"
                aria-label="添加标签"
                @pointerdown.stop
                @click.stop="toggleLabelPicker"
              >＋ 标签</button>

              <!-- 选择器：列全部标签（已挂的打勾）+ 底部新建自定义标签 -->
              <div v-if="labelPickerOpen" class="lb-picker" @pointerdown.stop @click.stop>
                <div class="tp-head"><b>添加标签</b><span>{{ goals.labels.length }} 个标签</span></div>
                <div class="tp-list">
                  <button
                    v-for="label in goals.labels"
                    :key="label.id"
                    class="tp-item"
                    :class="{ on: (selected.labels ?? []).includes(label.id) }"
                    @click="toggleGoalLabel(label.id)"
                  >
                    <span class="lb" :class="tagClass(label.tone)">{{ label.name }}</span>
                    <span class="ds">{{ label.desc || '' }}</span>
                    <span class="tick">{{ (selected.labels ?? []).includes(label.id) ? '✓' : '' }}</span>
                  </button>
                  <div v-if="!goals.labels.length" class="pop-item none">还没有标签，先建一个</div>
                </div>
                <div class="tp-sep" />
                <button class="tp-new" @click="tpNewOpen = !tpNewOpen">
                  <span class="plus">＋</span>新建自定义标签
                </button>
                <div v-if="tpNewOpen" class="tp-inline">
                  <input v-model="tpName" class="o-input" placeholder="标签名称，例如「重点」" maxlength="12" @keyup.enter="createInlineTag" />
                  <div class="ti-colors">
                    <button
                      v-for="c in TAG_COLORS"
                      :key="c.tone"
                      class="ti-swatch"
                      :class="{ on: tpTone === c.tone }"
                      :style="{ background: c.hex }"
                      :aria-label="`颜色 ${c.name}`"
                      @click="tpTone = c.tone"
                    />
                  </div>
                  <div class="ti-foot">
                    <button class="o-btn" @click="tpNewOpen = false">取消</button>
                    <button class="o-btn dark" @click="createInlineTag">创建并添加</button>
                  </div>
                  <div v-if="modalError" class="o-hint">{{ modalError }}</div>
                </div>
              </div>
            </div>
          </div>

          <div class="sd-cards">
            <div class="sd-card">
              <div class="cap">目标日期</div>
              <DatePicker
                v-if="editing"
                v-model="editForm.exam"
                size="sm"
                class="sd-dp"
                placeholder="未设日期"
              />
              <template v-else>
                <div class="val cd-val" :class="`cd-${countdown.tone}`">
                  <template v-if="countdown.tone === 'none'">
                    {{ countdown.num }}
                  </template>
                  <template v-else>
                    <span class="pre">{{ countdown.prefix }}</span>
                    <span class="n">{{ countdown.num }}</span>
                    <span class="unit">{{ countdown.unit }}</span>
                  </template>
                </div>
                <div class="sub cd-date">{{ selected.exam || '在详情里设置目标日期' }}</div>
              </template>
            </div>
            <div class="sd-card na">
              <div class="cap">覆盖度<span class="chip">v2.2</span></div>
              <div class="val">—</div>
              <div class="sub">章节勾选后显示</div>
            </div>
            <div class="sd-card na">
              <div class="cap">掌握度<span class="chip">v2.2</span></div>
              <div class="val">—</div>
              <div class="sub">复习卡片后计算</div>
            </div>
          </div>

          <!-- 打卡卡（v3.1）：今日勾选 + 连续天数 + 近 7 天格子；分组不显示 -->
          <div v-if="checkinGoalId" class="ck-card">
            <div class="ck-top">
              <div class="ck-today">
                <div class="ck-cap">今日打卡</div>
                <button
                  class="ck-toggle"
                  :class="{ done: todayChecked }"
                  type="button"
                  :aria-pressed="todayChecked"
                  @click="onToggleToday"
                >
                  <span class="ck-box" />
                  <span>{{ todayChecked ? '今日已打卡' : '点击打卡' }}</span>
                  <span class="ck-date">{{ today }}</span>
                </button>
              </div>
              <div class="ck-streak">
                <div><span class="n">{{ streakDays }}</span><span class="u">天</span></div>
                <div class="sub">连续打卡 · 本月 {{ monthChecked }} 天</div>
              </div>
            </div>

            <div class="ck-week">
              <div
                v-for="d in weekDays"
                :key="d.date"
                class="ck-day"
                :class="{ missed: d.missed, today: d.date === today }"
                :title="d.date"
                @click="onWeekPick(d.date)"
              >
                <div class="w">{{ weekLabel(d.date) }}</div>
                <div class="d">{{ dayNumber(d.date) }}</div>
                <div class="dot" :class="{ done: d.checked }" />
                <div v-if="d.missed" class="miss-tag">缺卡</div>
              </div>
            </div>

            <div class="ck-foot">
              <button class="cal-btn" type="button" @click="openCalendar">查看打卡月历 ›</button>
              <button class="cal-btn" type="button" @click="openRemind">打卡提醒设置 ›</button>
            </div>
          </div>

          <!-- 数量统计：笔记数现算，导图与错题要等对应模块落地 -->
          <div class="sd-counts">
            <div class="c"><span class="n">{{ selectedNoteCount }}</span><span class="l">篇笔记</span></div>
            <div class="c"><span class="n">—</span><span class="l">张导图</span></div>
            <div class="c"><span class="n">—</span><span class="l">道错题</span></div>
          </div>

          <!-- 关联任务：任务详情里「所属目标」绑定到当前目标的任务；可勾选、可新建 -->
          <div class="sd-sec">
            <h3>
              关联任务
              <span class="more gt-count">
                {{ goalTaskDone }}/{{ goalTasks.length }} 已完成
              </span>
            </h3>
            <div v-if="goalTasks.length" class="recent gt-list">
              <div v-for="item in goalTasks" :key="item.task.id" class="row gt-row">
                <button
                  class="gt-cb"
                  :class="{ on: item.task.status === 'done', half: item.task.status !== 'done' && item.task.subtasks.some((s) => s.done) }"
                  data-tip="勾选完成 / 取消完成"
                  @click.stop="T.toggleTask(item.task.id)"
                ></button>
                <div class="title" :class="{ done: item.task.status === 'done' }" @click="openGoalTask(item.task.id)">
                  {{ item.task.title }}
                </div>
                <div class="path gt-meta">
                  {{ item.list.name }}{{ item.task.due ? ` · ${T.shortDate(item.task.due)}` : '' }}
                </div>
                <div class="go" @click="openGoalTask(item.task.id)">›</div>
              </div>
            </div>
            <p v-else class="sd-note empty">还没有关联任务。在任务详情里把「所属目标」选成这个目标，或在下面直接添加。</p>
            <div class="gt-add">
              <input
                v-model="goalTaskDraft"
                type="text"
                placeholder="为这个目标添加任务，回车创建…（支持 #标签 !高 @明天）"
                @keydown.enter="addGoalTask"
              />
              <button class="cal-btn" type="button" @click="addGoalTask">添加</button>
            </div>
          </div>

          <!-- 最近笔记（S19）：只看当前目标关联目录；工作台那份是全工作区，互不影响 -->
          <div v-if="selected.path" class="sd-sec">
            <h3>最近笔记<span class="more" @click="toggleRecentExpanded">{{ recentExpanded ? '收起' : '查看全部' }} ›</span></h3>
            <div v-if="recent.length" class="recent">
              <div v-for="item in recent" :key="item.relPath" class="row" @click="openRecentNote(item.relPath)">
                <div class="title">{{ item.title }}</div>
                <div class="path">{{ item.dir || '根目录' }}</div>
                <div class="time">{{ relativeTime(item.mtimeMs) }}</div>
                <div class="go">›</div>
              </div>
            </div>
            <p v-else class="sd-note empty">
              {{ workspace.root ? '这个目录里还没有笔记。' : '打开一个工作区后，这里会列出最近看过的笔记。' }}
            </p>
          </div>

          <div class="sd-sec">
            <h3>备注</h3>
            <textarea
              v-if="editing"
              v-model="editForm.note"
              class="sd-note-input"
              placeholder="点击添加备注…"
            />
            <p v-else class="sd-note" :class="{ empty: !selected.note }">
              {{ selected.note || '还没有备注' }}
            </p>
          </div>

          <div v-if="modalError" class="err">{{ modalError }}</div>
        </template>
      </div>

      <!-- 网格 -->
      <div v-else class="grid">
        <div v-for="goal in gridGoals" :key="goal.id" class="sg-card" @click="openFromGrid(goal)">
          <div>
            <div class="sg-name">{{ goal.name }}</div>
            <div class="sg-code">{{ goal.path || '未关联目录' }}</div>
          </div>
          <div class="sg-labels">
            <span v-for="id in goal.labels ?? []" :key="id" class="lb" :class="tagClass(labelOf(id).tone)">
              {{ labelOf(id).name }}
            </span>
          </div>
          <div class="sg-cd">
            <span class="n">{{ daysText(goal.exam).num }}</span>
            <span class="u">{{ daysText(goal.exam).unit }}</span>
          </div>
          <div class="sg-foot"><span>{{ noteCountUnder(goal.path) }} 篇笔记</span></div>
        </div>

        <div v-if="!gridGoals.length" class="empty inline">
          <h3>还没有目标</h3>
          <p>新建一个目标，或扫描工作区里已有的目录。</p>
          <div class="ebtns">
            <button @click="openGoalModal()">新建目标</button>
            <button class="sec" @click="openBatch">扫描已有目录</button>
          </div>
        </div>
      </div>
    </div>

    <!-- ---------- 新建目标 ---------- -->
    <AppModal v-if="goalModal" title="新建目标" wide @close="goalModal = false">
      <div class="o-row">
        <div class="k">名称</div>
        <div class="v"><input v-model="goalForm.name" class="o-input" placeholder="例如：高等数学" autofocus /></div>
      </div>
      <div class="o-row">
        <div class="k">所属分组</div>
        <div class="v">
          <Select v-model="goalForm.parentId" :options="groupSelectOptions" />
        </div>
      </div>
      <div class="o-row">
        <div class="k">关联目录</div>
        <div class="v">
          <div class="path-field">
            <input
              v-model="goalForm.path"
              class="o-input"
              placeholder="留空即不关联"
              @input="goalForm.pathTouched = true"
            />
            <button class="o-btn" @click="pickGoalPath">浏览…</button>
          </div>
          <div class="o-hint">目录只表示笔记放哪，不影响目标本身；关联已有目录不会改动其中任何文件。</div>
        </div>
      </div>
      <div v-if="goalForm.path" class="o-row">
        <div class="k" />
        <div class="v">
          <label class="check">
            <input v-model="goalForm.createDir" type="checkbox" />
            目录不存在时自动创建
          </label>
        </div>
      </div>
      <div class="o-row">
        <div class="k">标记</div>
        <div class="v">
          <div class="lb-pick">
            <button
              v-for="label in goals.labels"
              :key="label.id"
              class="lb pick"
              :class="[tagClass(label.tone), { on: goalForm.labels.includes(label.id) }]"
              :data-tip="label.desc || label.name"
              @click="
                goalForm.labels.includes(label.id)
                  ? goalForm.labels.splice(goalForm.labels.indexOf(label.id), 1)
                  : goalForm.labels.push(label.id)
              "
            >
              {{ label.name }}
            </button>
          </div>
          <div class="o-hint">标记在「标签管理」里增删改，改一次所有目标同步。</div>
        </div>
      </div>
      <div class="o-row">
        <div class="k">目标日期</div>
        <div class="v">
          <DatePicker v-model="goalForm.exam" placeholder="未设日期" />
          <div class="o-hint">可以不填；填了之后目标列表和倒数日都会用到这个日期。</div>
        </div>
      </div>
      <div class="o-row">
        <div class="k">备注</div>
        <div class="v"><textarea v-model="goalForm.note" class="o-input" placeholder="可选" /></div>
      </div>
      <div v-if="modalError" class="err">{{ modalError }}</div>

      <template #foot>
        <button class="o-btn" @click="goalModal = false">取消</button>
        <button class="o-btn dark" @click="submitGoal">创建</button>
      </template>
    </AppModal>

    <!-- ---------- 新建分组 ---------- -->
    <AppModal v-if="groupModal" title="新建分组" @close="groupModal = false">
      <div class="o-row">
        <div class="k">名称</div>
        <div class="v"><input v-model="groupForm.name" class="o-input" placeholder="例如：理工类" autofocus /></div>
      </div>
      <div class="o-row">
        <div class="k">上级分组</div>
        <div class="v">
          <Select v-model="groupForm.parentId" :options="groupSelectOptions" />
        </div>
      </div>
      <div class="o-hint">分组只用来归类，可以任意嵌套，不带目标元数据。</div>
      <div v-if="modalError" class="err">{{ modalError }}</div>

      <template #foot>
        <button class="o-btn" @click="groupModal = false">取消</button>
        <button class="o-btn dark" @click="submitGroup">创建</button>
      </template>
    </AppModal>

    <!-- ---------- 标签管理 ---------- -->
    <AppModal v-if="labelModal" title="标签管理" wide @close="labelModal = false">
      <!-- 新建：名称 + 说明 + 调色盘 + 实时预览 -->
      <div class="lb-create">
        <div class="lc-top">
          <input v-model="newLabel.name" class="o-input lc-name" placeholder="标签名称，例如「重点」" maxlength="12" @keyup.enter="submitNewLabel" />
          <input v-model="newLabel.desc" class="o-input lc-desc" placeholder="用途说明（可选），例如 期末必考的大题" />
        </div>
        <div class="lc-bottom">
          <span class="lc-color-label">颜色</span>
          <div class="lc-colors">
            <button
              v-for="c in TAG_COLORS"
              :key="c.tone"
              class="swatch"
              :class="{ on: newLabel.tone === c.tone }"
              :style="{ background: c.hex }"
              :data-tip="c.name"
              :aria-label="`颜色 ${c.name}`"
              @click="newLabel.tone = c.tone"
            />
          </div>
          <span class="lc-preview">
            <span class="pt">预览</span>
            <span class="lb" :class="tagClass(newLabel.tone)">{{ newLabel.name || '标签名' }}</span>
          </span>
          <button class="o-btn dark lc-add" @click="submitNewLabel">添加标签</button>
        </div>
      </div>

      <div v-if="goals.labels.length" class="lb-list">
        <div
          v-for="label in goals.labels"
          :key="label.id"
          class="lb-row"
          :class="{ editing: editingLabelId === label.id }"
        >
          <!-- 行内编辑态 -->
          <template v-if="editingLabelId === label.id">
            <div class="lb-edit">
              <input v-model="labelEditDraft.name" class="o-input nm-input" placeholder="标签名" maxlength="12" />
              <input v-model="labelEditDraft.desc" class="o-input ds-input" placeholder="用途说明" />
              <div class="colors">
                <button
                  v-for="c in TAG_COLORS"
                  :key="c.tone"
                  class="swatch"
                  :class="{ on: labelEditDraft.tone === c.tone }"
                  :style="{ background: c.hex }"
                  :aria-label="`颜色 ${c.name}`"
                  @click="labelEditDraft.tone = c.tone"
                />
              </div>
              <div class="acts">
                <button class="o-btn" @click="cancelEditLabel">取消</button>
                <button class="o-btn dark" @click="saveLabelRow(label.id)">保存</button>
              </div>
            </div>
          </template>
          <!-- 只读态 -->
          <template v-else>
            <span class="sw" :style="{ background: tagHex(label.tone) }" />
            <div class="info">
              <div class="nm">{{ label.name }}</div>
              <div class="ds">{{ label.desc || '暂无说明' }}</div>
            </div>
            <span class="use">{{ useCount(label.id) }} 个目标在用</span>
            <div class="acts">
              <button class="o-btn" data-tip="编辑标签" @click="startEditLabel(label)">编辑</button>
              <button
                class="o-btn"
                :class="{ danger: pendingLabelDelete === label.id }"
                data-tip="删除标签"
                @click="removeLabelRow(label.id)"
              >{{ pendingLabelDelete === label.id ? '确认删除' : '删除' }}</button>
            </div>
          </template>
        </div>
      </div>
      <div v-else class="st-empty">还没有标签，用上方表单创建第一个。</div>
      <div class="o-hint">标签全局共享：改名、换色或删除后所有目标同步变化；一个目标可挂多个标签。</div>
      <div v-if="modalError" class="err">{{ modalError }}</div>

      <template #foot>
        <button class="o-btn dark" @click="labelModal = false">完成</button>
      </template>
    </AppModal>

    <!-- ---------- 批量选择目录 ---------- -->
    <AppModal v-if="batchModal" title="批量选择目录" wide @close="batchModal = false">
      <div class="batch-bar">
        <input v-model="dirFilter" class="o-input" placeholder="过滤目录…" />
        <Select
          v-model="dirSort"
          :options="[{ value: 'asc', label: '名称 A → Z' }, { value: 'desc', label: '名称 Z → A' }]"
        />
      </div>

      <!-- 目录按层级缩进展示：父级可以收起，勾选只针对目录本身，不会连带子目录 -->
      <div v-if="dirRows.length" class="dir-tree">
        <div
          v-for="row in dirRows"
          :key="row.node.path"
          class="dir-row"
          :style="{ paddingLeft: `${4 + row.depth * 16}px` }"
        >
          <button
            v-if="row.hasKids && !dirFiltering"
            type="button"
            class="tw"
            :class="{ open: row.open }"
            :data-tip="row.open ? '收起' : '展开'"
            :aria-label="row.open ? '收起' : '展开'"
            @click="toggleDirOpen(row.node.path)"
          >
            ›
          </button>
          <span v-else class="tw-dot" />

          <label class="pick">
            <input
              type="checkbox"
              :checked="dirPicked.has(row.node.path)"
              @change="toggleDirPick(row.node.path)"
            />
            <span class="nm" :data-tip="row.node.path">{{ row.node.name }}</span>
          </label>
        </div>
      </div>
      <div v-else class="st-empty">
        <template v-if="dirList.length">没有匹配的目录。</template>
        <template v-else>
          工作区里没有可登记的目录。<br />已经是目标的目录不会重复列出。
        </template>
      </div>
      <div class="o-hint">名称取目录末段，目录内容原样不动，只写一条目标记录。</div>
      <div v-if="modalError" class="err">{{ modalError }}</div>

      <template #foot>
        <button class="o-btn" @click="batchModal = false">取消</button>
        <button class="o-btn dark" :disabled="!dirPicked.size" @click="submitBatch">
          建为 {{ dirPicked.size }} 个目标
        </button>
      </template>
    </AppModal>

    <!-- ---------- 检查目录 ---------- -->
    <!-- 底部已有「关闭」入口，这里不再放右上角 ✕ -->
    <AppModal
      v-if="checkModal"
      title="检查目录"
      wide
      :closable="false"
      @close="checkModal = false"
    >
      <div class="check-lead">
        只读检查：目标与磁盘目录是否对得上，不会改动任何文件。
        <span class="chip">只读</span>
      </div>

      <div v-if="dirCheckBusy" class="st-empty">检查中…</div>
      <template v-else-if="dirCheck">
        <div class="check-group">
          <h4>找不到的文件夹（{{ dirCheck.missing.length }}）</h4>
          <div v-if="missingRows.length" class="dir-tree short">
            <div
              v-for="row in missingRows"
              :key="row.path"
              class="dir-row"
              :style="{ paddingLeft: `${4 + row.depth * 16}px` }"
            >
              <span class="tw-dot" />
              <span class="nm" :data-tip="row.path">{{ row.name }}</span>
              <button
                v-if="isMissingLeaf(row.path)"
                class="o-btn"
                @click="repairMissingByPath(row.path)"
              >
                重新选择
              </button>
            </div>
          </div>
          <div v-else class="check-none">没有差异</div>
        </div>

        <div class="check-group">
          <h4>还没成为目标的文件夹（{{ dirCheck.untracked.length }}）</h4>
          <div v-if="untrackedRows.length" class="dir-tree short">
            <div
              v-for="row in untrackedRows"
              :key="row.path"
              class="dir-row"
              :style="{ paddingLeft: `${4 + row.depth * 16}px` }"
            >
              <span class="tw-dot" />
              <span class="nm" :data-tip="row.path">{{ row.name }}</span>
              <button class="o-btn" @click="claimUntracked(row.path)">建为目标</button>
            </div>
          </div>
          <div v-else class="check-none">没有差异</div>
        </div>

        <div class="check-group">
          <h4>被多个目标指向的文件夹（{{ dirCheck.shared.length }}）</h4>
          <div v-if="sharedRows.length" class="dir-tree short">
            <div
              v-for="row in sharedRows"
              :key="row.path"
              class="dir-row"
              :style="{ paddingLeft: `${4 + row.depth * 16}px` }"
            >
              <span class="tw-dot" />
              <span class="nm" :data-tip="row.path">{{ row.name }}</span>
              <span class="tag">{{ sharedNames(row.path) }}</span>
            </div>
          </div>
          <div v-else class="check-none">没有差异</div>
        </div>
      </template>
      <div v-if="modalError" class="err">{{ modalError }}</div>

      <template #foot>
        <button class="o-btn" @click="checkModal = false">关闭</button>
      </template>
    </AppModal>

    <!-- ---------- 打卡月历：点日期补卡 / 取消，缺卡直接标在格子上 ---------- -->
    <AppModal v-if="calModal" title="打卡月历" @close="calModal = false">
      <div class="cal-head">
        <div class="cal-title">{{ calCursor.year }} 年 {{ calCursor.month + 1 }} 月</div>
        <div class="cal-nav">
          <button type="button" title="上个月" @click="shiftMonth(-1)">‹</button>
          <button type="button" title="下个月" @click="shiftMonth(1)">›</button>
        </div>
      </div>
      <div class="cal-grid">
        <div v-for="w in WEEK_CN" :key="w" class="cal-wd">{{ w }}</div>
        <div
          v-for="cell in calCells"
          :key="cell.date"
          class="cal-cell"
          :class="{ out: cell.out, today: cell.today, done: cell.checked, missed: cell.missed }"
          :title="cell.date"
          @click="onCalendarPick(cell)"
        >
          {{ cell.day }}
          <span v-if="cell.missed" class="miss-tag">缺卡</span>
        </div>
      </div>
      <div class="cal-legend">
        <span><i class="done" />已打卡</span>
        <span><i class="today" />今天</span>
        <span><i class="miss" />缺卡</span>
      </div>
      <template #foot>
        <button class="o-btn" @click="calModal = false">关闭</button>
      </template>
    </AppModal>

    <!-- ---------- 提醒设置：概览 + 多条提醒 + 自定义时间滚轮 ---------- -->
    <AppModal v-if="remindModal" title="打卡提醒" wide @close="remindModal = false">
      <div class="rm-summary">
        <div class="it">
          <div class="sw-row">
            <button
              class="switch"
              :class="{ on: goals.reminders.enabled }"
              type="button"
              aria-label="开关提醒"
              @click="onRemindEnabled(!goals.reminders.enabled)"
            />
            <span class="v">{{ goals.reminders.enabled ? '已开启' : '已关闭' }}</span>
          </div>
          <div class="k">定时提醒</div>
        </div>
        <div class="it">
          <div class="v">{{ remindEnabledCount }}</div>
          <div class="k">启用提醒</div>
        </div>
        <div class="it">
          <div class="v">{{ remindCoveredGoals }}</div>
          <div class="k">覆盖目标</div>
        </div>
      </div>

      <div class="rm-sec-title">
        <span>提醒时间</span><span class="ln" />
        <button class="o-btn rm-add" type="button" @click="onAddReminder">＋ 添加</button>
      </div>
      <div class="rm-list">
        <div v-for="r in remindList" :key="r.id" class="rm-row" :class="{ off: !r.on }">
          <span class="rm-idx">•</span>
          <TimeWheel :model-value="r.time" @update:model-value="(v) => onRemindTime(r.id, v)" />
          <Select
            :model-value="r.scope"
            :options="remindScopeOptions"
            placeholder="选择目标"
            @update:model-value="(v) => onRemindScope(r.id, v)"
          />
          <button
            class="switch"
            :class="{ on: r.on }"
            type="button"
            title="启用 / 停用"
            @click="onRemindToggle(r.id, !r.on)"
          />
          <button class="rm-del" type="button" title="删除这条提醒" @click="onRemindDelete(r.id)">✕</button>
        </div>
        <div v-if="!remindList.length" class="rm-empty">还没有提醒，点右上角「添加」新建一条。</div>
      </div>

      <div class="rm-footrow">
        <span class="lbl">「稍后提醒」延后</span>
        <div class="rm-snooze">
          <Select
            :model-value="String(goals.reminders.snooze)"
            :options="snoozeOptions"
            @update:model-value="onSnoozeChange"
          />
        </div>
        <span class="lbl dim">后再次提醒</span>
      </div>
      <p class="rm-hint">
        到点后系统会弹出通知卡片，窗口最小化到托盘时同样可见，可直接勾选目标打卡。
      </p>

      <template #foot>
        <button class="o-btn" type="button" @click="previewAlert">预览通知效果</button>
        <button class="o-btn dark" type="button" @click="remindModal = false">完成</button>
      </template>
    </AppModal>

    <!-- ---------- 删除确认：首行写清删什么，次行单独说明默认行为 ---------- -->
    <AppModal
      v-if="pendingDelete"
      :title="pendingDelete.kind === 'group' ? '删除分组' : '删除目标'"
      @close="pendingDelete = null"
    >
      <p class="del-title">
        删除{{ pendingDelete.kind === 'group' ? '分组' : '目标' }}「{{ pendingDelete.name }}」
      </p>
      <p class="del-sub">
        {{
          pendingDelete.kind === 'group'
            ? '分组及其下的目标会一起移除，各自的关联目录与其中的内容不受影响。'
            : '默认只从目标树移除这条记录，不删除关联目录与其中的内容。'
        }}
      </p>

      <label v-if="deleteDirOptions.length" class="del-opt">
        <input v-model="deleteWithDir" type="checkbox" />
        <span>
          同时删除关联的目录
          <span v-for="p in deleteDirOptions" :key="p" class="p">{{ p }}</span>
        </span>
      </label>

      <div v-if="deleteDirOptions.length && deleteWithDir" class="del-warn">
        目录及其中的内容会一起移入回收目录，之后可以恢复。
      </div>

      <template #foot>
        <button class="o-btn" @click="pendingDelete = null">取消</button>
        <button class="o-btn danger" @click="confirmDelete">删除</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.goals {
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* ---------- 工具条 ---------- */
.bar {
  height: 52px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 20px;
  border-bottom: 1px solid var(--line-soft);
}

.bar .cnt {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-3);
  letter-spacing: 0.04em;
}

.bar-right {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
}

.vd {
  width: 1px;
  height: 18px;
  background: var(--line);
  margin: 0 2px;
  flex-shrink: 0;
}

.icon-tool {
  width: 30px;
  height: 30px;
  padding: 0;
  flex-shrink: 0;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-3);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.14s;
}

.icon-tool:hover {
  border-color: var(--ink-3);
  color: var(--ink);
}

.icon-tool.on {
  background: var(--active);
  border-color: var(--line);
  color: var(--ink);
}

.icon-tool svg {
  display: block;
}

/* 下拉菜单 */
.pop-wrap {
  position: relative;
}

.pop {
  position: absolute;
  top: 34px;
  left: 0;
  z-index: 40;
  min-width: 132px;
  padding: 5px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  box-shadow: 0 12px 28px rgba(10, 15, 22, 0.14);
}

.pop-item {
  display: block;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
}

.pop-item:hover {
  background: var(--hover);
  color: var(--ink);
}

.pop-item.on {
  background: var(--active);
  color: var(--ink);
  font-weight: 600;
}

.pop-item.danger {
  color: var(--danger);
  font-weight: 600;
}

/* ---------- 右键菜单 ---------- */
.ctx-menu {
  position: fixed;
  min-width: 186px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  box-shadow: 0 8px 24px rgba(10, 15, 22, 0.12), 0 2px 6px rgba(10, 15, 22, 0.06);
  padding: 5px;
  z-index: 40;
}

.ctx-item {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 30px;
  padding: 0 10px;
  border-radius: 5px;
  font-size: 12.5px;
  color: var(--ink-2);
  cursor: pointer;
  transition: background 0.1s;
  background: transparent;
  border: none;
  white-space: nowrap;
  width: 100%;
  text-align: left;
}

.ctx-item:hover {
  background: var(--hover);
  color: var(--ink);
}

.ctx-item .hk {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: 9.5px;
  color: var(--ink-4);
}

.ctx-sep {
  height: 1px;
  background: var(--line-soft);
  margin: 4px 6px;
}

.ctx-item.danger {
  /* 参照 ui.html：删除项用深红色文字，不加粗，悬停时保持红色 */
  color: var(--danger-ink);
}

.ctx-item.danger:hover {
  background: var(--hover);
  color: var(--danger-ink);
}

/* ---------- 行尾「更多」按钮 ---------- */
.row-more {
  width: 20px;
  height: 20px;
  padding: 0;
  flex-shrink: 0;
  border: none;
  background: transparent;
  border-radius: 4px;
  color: var(--ink-4);
  cursor: pointer;
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 0.12s, color 0.12s;
}

.row-more:hover {
  background: var(--line);
  color: var(--ink);
}

/* ---------- 主体 ---------- */
.body {
  flex: 1;
  min-height: 0;
  display: flex;
}

.tree {
  width: 308px;
  flex-shrink: 0;
  border-right: 1px solid var(--line-soft);
  display: flex;
  flex-direction: column;
}

.st-list {
  flex: 1;
  overflow: auto;
  padding: 8px 8px 16px;
}

.st-list::-webkit-scrollbar {
  width: 8px;
}

.st-list::-webkit-scrollbar-thumb {
  background: var(--line);
  border-radius: 8px;
  border: 2px solid var(--paper);
}

.st-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  height: calc(var(--ui-list-row) - 2px);
  padding-right: 10px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.12s;
}

.st-row:hover {
  background: var(--hover);
}

.st-row.dragging {
  opacity: 0.4;
}

.st-row.drop-top {
  box-shadow: inset 0 2px 0 var(--ink);
}

.st-row.drop-bottom {
  box-shadow: inset 0 -2px 0 var(--ink);
}

.st-row.drop-into {
  background: var(--active);
  outline: 1px dashed var(--ink-3);
  outline-offset: -1px;
}

.st-row .tw {
  width: 12px;
  flex-shrink: 0;
  text-align: center;
  color: var(--ink-4);
  font-size: 10px;
  transition: transform 0.15s;
}

.st-row.open .tw {
  transform: rotate(90deg);
}

.st-row .tw-dot {
  width: 12px;
  flex-shrink: 0;
}

.st-row .nm {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: var(--ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 就地重命名：尺寸贴着原来的标题行，视觉上就是标题本身变成可编辑 */
.rename-input {
  flex: 1;
  min-width: 0;
  height: 26px;
  margin-right: 2px;
  padding: 0 6px;
  border: 1px solid var(--ink-3);
  border-radius: 5px;
  background: var(--paper);
  font-family: var(--font-sans);
  font-size: 13px;
  color: var(--ink);
  outline: none;
  box-shadow: 0 0 0 3px var(--line-soft);
}

.st-row.group .nm {
  color: var(--ink-3);
}

.st-row.goal .nm {
  color: var(--ink);
  font-weight: 500;
}

.st-row.sel {
  background: var(--active);
}

.st-row.sel::before {
  content: '';
  position: absolute;
  left: 0;
  top: 7px;
  bottom: 7px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--ink);
}

.st-row.sel .nm {
  font-weight: 600;
  color: var(--ink);
}

/* 行尾标签：默认跟在名称后；名称被挤压时整组换到下一行（.labels-below） */
.st-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 0 1 auto;
  min-width: 0;
  flex-wrap: wrap;
}

/* 标签过多、名称放不下：名称独占第一行，标签整组挪到第二行，绝不遮住标题 */
.st-row.labels-below {
  height: auto;
  min-height: 40px;
  flex-wrap: wrap;
  align-content: center;
  padding-top: 5px;
  padding-bottom: 5px;
  row-gap: 3px;
}
.st-row.labels-below .tw { order: 1; }
.st-row.labels-below .nm { order: 2; flex: 1 1 auto; }
.st-row.labels-below .row-more { order: 3; margin-left: auto; }
.st-row.labels-below .st-meta {
  order: 4;
  flex-basis: 100%;
  margin-left: 18px;
  justify-content: flex-start;
}

.tree-foot {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  border-top: 1px solid var(--line-soft);
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-4);
}

.tree-foot .live {
  display: flex;
  align-items: center;
  gap: 5px;
}

.tree-foot .live .d {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--ink-3);
}

/* ---------- 标记 chip：柔和彩色（浅底 + 同色深字 + 淡描边） ---------- */
.lb {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
  line-height: 1;
  padding: 3px 7px;
  border-radius: 5px;
  white-space: nowrap;
  border: 1px solid transparent;
  background: var(--tag-bg, var(--line-soft));
  color: var(--tag-fg, var(--ink-2));
}

.lb.tone-red {
  --tag-bg: #fbe9e7;
  --tag-fg: #b3261e;
  --tag-bd: #f3cfcb;
}
.lb.tone-orange {
  --tag-bg: #fff0e2;
  --tag-fg: #9a4c00;
  --tag-bd: #f7dcc0;
}
.lb.tone-amber {
  --tag-bg: #fdf2dc;
  --tag-fg: #8a5a00;
  --tag-bd: #f0dfb4;
}
.lb.tone-green {
  --tag-bg: #e8f5ec;
  --tag-fg: #1b6e3c;
  --tag-bd: #cfe8d7;
}
.lb.tone-teal {
  --tag-bg: #e4f4f1;
  --tag-fg: #0e6b62;
  --tag-bd: #c4e5e0;
}
.lb.tone-blue {
  --tag-bg: #e8f0fd;
  --tag-fg: #1e4fa3;
  --tag-bd: #ccddf5;
}
.lb.tone-violet {
  --tag-bg: #f1e9fb;
  --tag-fg: #6b34a8;
  --tag-bd: #dfcff1;
}
.lb.tone-pink {
  --tag-bg: #fcebf1;
  --tag-fg: #a82860;
  --tag-bd: #f4cfdf;
}
.lb.tone-gray {
  --tag-bg: #eef1f5;
  --tag-fg: #4e5a6b;
  --tag-bd: #dde3ea;
}
.lb[class*='tone-'] {
  border-color: var(--tag-bd, transparent);
}

/* 选择态用描边圈，保住颜色 */
.lb.pick {
  cursor: pointer;
  padding: 5px 9px;
  font-size: 11px;
  opacity: 0.6;
  transition: all 0.14s;
}
.lb.pick:hover {
  opacity: 1;
}
.lb.pick.on {
  opacity: 1;
  box-shadow: 0 0 0 2px var(--ink);
  font-weight: 600;
}

/* ---------- 详情 ---------- */
.detail {
  flex: 1;
  min-width: 0;
  overflow: auto;
  padding: 30px 40px 56px;
  position: relative;
}

.detail::-webkit-scrollbar {
  width: 8px;
}

.detail::-webkit-scrollbar-thumb {
  background: var(--line);
  border-radius: 8px;
  border: 2px solid var(--paper);
}

.sd-head {
  padding-bottom: 20px;
  border-bottom: 1px solid var(--line-soft);
}

.sd-title-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.sd-title {
  font-size: 23px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: var(--ink);
}

.sd-title-input {
  flex: 1;
  min-width: 0;
  margin-left: -6px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  padding: 2px 6px;
  font-family: var(--font-sans);
  font-size: 23px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: var(--ink);
  outline: none;
  transition: border-color 0.14s, background 0.14s, box-shadow 0.14s;
}

.sd-title-input:hover {
  border-color: var(--line);
}

.sd-title-input:focus {
  border-color: var(--ink-3);
  background: var(--paper);
  box-shadow: 0 0 0 3px var(--line-soft);
}

/* 编辑态右上角的「完成」 */
.sd-done-btn {
  margin-left: auto;
  height: 28px;
  font-size: 12px;
  padding: 0 12px;
}

.sd-more {
  margin-left: auto;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-3);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  /* 与 ui.html .sd-more-btn 对齐：加过渡动画 */
  transition: all 0.14s;
}

.sd-more:hover {
  /* 参照 ui.html：悬停时仅加深边框与文字颜色，不变红 */
  border-color: var(--ink-3);
  color: var(--ink);
}

.more-menu {
  position: absolute;
  right: 0;
  top: 32px;
  z-index: 40;
  min-width: 150px;
  padding: 5px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  box-shadow: 0 12px 28px rgba(10, 15, 22, 0.14);
}

.sd-dir {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  flex-wrap: wrap;
}

.sd-path {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
  letter-spacing: 0.02em;
}

.sd-path.none {
  color: var(--ink-4);
}

.sd-labels {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 14px;
  flex-wrap: wrap;
}

/* chip 上的删除叉：默认隐藏，hover 整个 chip 才淡入展开 */
.lb-x {
  width: 0;
  overflow: hidden;
  opacity: 0;
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  font-size: 10px;
  line-height: 1;
  padding: 0;
  transition: opacity 0.14s, width 0.14s, margin-left 0.14s;
}
.lb:hover .lb-x,
.lb-x:focus-visible {
  width: 10px;
  opacity: 0.75;
  margin-left: 1px;
}
.lb-x:hover {
  opacity: 1 !important;
  color: var(--danger);
}

/* ＋ 标签常驻，不必进编辑态 */
.lb-add {
  height: 22px;
  padding: 0 9px;
  border: 1px dashed var(--ink-4);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-3);
  font-family: var(--font-sans);
  font-size: 11px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  transition: all 0.14s;
}
.lb-add:hover {
  border-color: var(--ink);
  border-style: solid;
  color: var(--ink);
  background: var(--hover);
}
.lb-add:active {
  transform: translateY(1px);
}

/* 标签选择器：全部标签 + 底部新建自定义标签 */
.lb-picker {
  position: absolute;
  left: 0;
  top: 28px;
  z-index: 40;
  width: 268px;
  padding: 8px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: 0 14px 44px rgba(10, 15, 22, 0.16), 0 2px 8px rgba(10, 15, 22, 0.06);
}
.lb-picker .tp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--ink-3);
  padding: 2px 6px 8px;
}
.lb-picker .tp-head b {
  font-weight: 600;
  color: var(--ink-2);
}
.lb-picker .tp-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-height: 230px;
  overflow: auto;
}
.lb-picker .tp-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  border: none;
  border-radius: 7px;
  background: transparent;
  cursor: pointer;
  text-align: left;
  transition: background 0.12s;
}
.lb-picker .tp-item:hover {
  background: var(--hover);
}
.lb-picker .tp-item .ds {
  font-size: 10.5px;
  color: var(--ink-4);
  margin-left: auto;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 120px;
}
.lb-picker .tp-item .tick {
  margin-left: auto;
  font-size: 12px;
  color: var(--ink);
  flex-shrink: 0;
}
.lb-picker .tp-item.on .tick {
  margin-left: 0;
}
.lb-picker .tp-sep {
  height: 1px;
  background: var(--line-soft);
  margin: 6px 4px;
}
.lb-picker .tp-new {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 8px 9px;
  border: 1px dashed var(--ink-4);
  border-radius: 7px;
  background: var(--paper);
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.14s;
}
.lb-picker .tp-new:hover {
  border-color: var(--ink);
  border-style: solid;
  background: var(--hover);
  color: var(--ink);
}
.lb-picker .tp-new .plus {
  width: 17px;
  height: 17px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 5px;
  background: var(--ink);
  color: #fff;
  font-size: 13px;
  line-height: 1;
}
.tp-inline {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 8px 4px 2px;
}
.tp-inline .ti-colors {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.ti-swatch {
  width: 19px;
  height: 19px;
  padding: 0;
  border-radius: 50%;
  cursor: pointer;
  border: 2px solid var(--paper);
  box-shadow: 0 0 0 1px var(--line);
  transition: transform 0.12s, box-shadow 0.12s;
}
.ti-swatch:hover {
  transform: scale(1.12);
}
.ti-swatch.on {
  box-shadow: 0 0 0 2px var(--ink);
  transform: scale(1.08);
}
.tp-inline .ti-foot {
  display: flex;
  gap: 6px;
}
.tp-inline .ti-foot .o-btn {
  flex: 1;
}
.lb-picker .pop-item.none {
  color: var(--ink-4);
  cursor: default;
}
.lb-picker .pop-item.none:hover {
  background: transparent;
  color: var(--ink-4);
}

.none-text {
  font-size: 11.5px;
  color: var(--ink-4);
}

.sd-cards {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
  margin-top: 22px;
}

.sd-card {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 16px 18px 15px;
}

.sd-card .cap {
  display: flex;
  align-items: center;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--ink-3);
}

.sd-card .cap .chip {
  font-size: 8.5px;
  letter-spacing: 0.04em;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--line-soft);
  color: var(--ink-4);
  text-transform: none;
}

.sd-card .val {
  font-family: var(--font-mono);
  font-size: 21px;
  color: var(--ink);
  margin-top: 10px;
  line-height: 1.2;
  letter-spacing: -0.02em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sd-card .sub {
  font-size: 11.5px;
  color: var(--ink-3);
  margin-top: 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sd-card.na .val {
  color: var(--ink-4);
}

/* 卡片里的日期选择器：只留间距，高度由组件的 size="sm" 负责 */
.sd-card .sd-dp {
  margin-top: 8px;
}

/* 目标日期卡片：天数是主角，日期退到副行 */
.sd-card .cd-val {
  display: flex;
  align-items: baseline;
  gap: 4px;
  font-family: var(--font-sans);
  letter-spacing: 0;
}

.sd-card .cd-val .pre,
.sd-card .cd-val .unit {
  font-size: 14px;
}

.sd-card .cd-val .n {
  font-family: var(--font-mono);
  font-size: 30px;
  line-height: 1;
  letter-spacing: -0.03em;
  font-weight: 600;
}

.sd-card .cd-val.cd-none {
  font-size: 21px;
  color: var(--ink-4);
}

.sd-card .cd-val.cd-past { color: var(--cd-past); }
.sd-card .cd-val.cd-far { color: var(--cd-far); }
.sd-card .cd-val.cd-mid { color: var(--cd-mid); }
.sd-card .cd-val.cd-soon { color: var(--cd-soon); }
.sd-card .cd-val.cd-near { color: var(--cd-near); }
.sd-card .cd-val.cd-urgent { color: var(--cd-urgent); }

.sd-card .cd-date {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-4);
}

/* 备注输入：默认透明，聚焦才显出边框与底色 */
.sd-note-input {
  width: calc(100% + 20px);
  min-height: 64px;
  margin-left: -10px;
  resize: vertical;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  padding: 8px 10px;
  font-family: var(--font-sans);
  font-size: 13px;
  line-height: 1.85;
  color: var(--ink-2);
  outline: none;
  transition: border-color 0.14s, background 0.14s;
}

.sd-note-input:hover {
  border-color: var(--line);
}

.sd-note-input:focus {
  border-color: var(--ink-3);
  background: var(--paper);
}

.sd-note-input::placeholder {
  color: var(--ink-4);
}

.sd-sec {
  margin-top: 26px;
}

.sd-sec > h3 {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink);
  margin-bottom: 10px;
}

.sd-sec > h3 .more {
  font-size: 11.5px;
  color: var(--ink-3);
  cursor: pointer;
  font-weight: 400;
}

.sd-sec > h3 .more:hover {
  color: var(--ink);
}

.sd-note {
  font-size: 13px;
  line-height: 1.85;
  color: var(--ink-2);
  white-space: pre-wrap;
}

.sd-note.empty {
  color: var(--ink-4);
}

/* ---------- 打卡卡 ---------- */
.ck-card {
  margin-top: 18px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 13px 16px;
}
.ck-top { display: flex; align-items: center; gap: 20px; }
.ck-today { flex: 1; min-width: 0; }
.ck-cap {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.08em;
  color: var(--ink-4);
  margin-bottom: 6px;
}
.ck-toggle {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  height: 38px;
  padding: 0 14px 0 11px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--paper);
  color: var(--ink-2);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.ck-toggle:hover { background: var(--hover); border-color: var(--ink-4); color: var(--ink); }
.ck-toggle.done { background: var(--ink); border-color: var(--ink); color: var(--paper); }
.ck-box {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  border: 1.5px solid currentColor;
  border-radius: 5px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.ck-toggle.done .ck-box::after {
  content: '';
  width: 4px;
  height: 8px;
  border: solid currentColor;
  border-width: 0 2px 2px 0;
  transform: rotate(45deg) translateY(-1px);
}
.ck-date { font-family: var(--font-mono); font-size: 11px; color: var(--ink-4); margin-left: 2px; }
.ck-toggle.done .ck-date { color: var(--ink-3); }
.ck-streak { text-align: right; min-width: 112px; }
.ck-streak .n {
  font-family: var(--font-mono);
  font-size: 28px;
  font-weight: 500;
  color: var(--ink);
  line-height: 1;
  letter-spacing: -0.04em;
}
.ck-streak .u { font-size: 11.5px; color: var(--ink-3); margin-left: 3px; }
.ck-streak .sub { font-size: 10.5px; color: var(--ink-4); margin-top: 4px; }

.ck-week {
  display: flex;
  gap: 6px;
  margin-top: 12px;
  padding-top: 11px;
  border-top: 1px solid var(--line-soft);
}
.ck-day {
  flex: 1;
  text-align: center;
  cursor: pointer;
  padding: 2px 0;
  border-radius: 7px;
}
.ck-day:hover { background: var(--hover); }
.ck-day .w { font-family: var(--font-mono); font-size: 10px; color: var(--ink-4); }
.ck-day .d { font-family: var(--font-mono); font-size: 12.5px; color: var(--ink-2); margin: 3px 0; }
.ck-day .dot {
  width: 12px;
  height: 12px;
  margin: 0 auto;
  border-radius: 50%;
  border: 1px solid var(--line);
  background: var(--paper);
}
.ck-day .dot.done { background: var(--ink); border-color: var(--ink); }
.ck-day .miss-tag, .cal-cell .miss-tag {
  font-size: 9px;
  line-height: 1;
  color: var(--ink-4);
  letter-spacing: 0.02em;
}
.ck-day .miss-tag { margin-top: 2px; }
.ck-day.missed .d { color: var(--ink-4); }
.ck-day.today .d { color: var(--ink); font-weight: 600; }
.ck-day.today .w::after {
  content: '';
  display: block;
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: var(--ink);
  margin: 2px auto 0;
}
.ck-foot { display: flex; align-items: center; justify-content: space-between; margin-top: 9px; }
.ck-foot .cal-btn {
  border: none;
  background: transparent;
  color: var(--ink-3);
  cursor: pointer;
  font-size: 11px;
  padding: 2px 0;
}
.ck-foot .cal-btn:hover { color: var(--ink); }

/* ---------- 打卡月历 ---------- */
.cal-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px; }
.cal-title { font-family: var(--font-mono); font-size: 14px; font-weight: 600; color: var(--ink); }
.cal-nav { display: flex; gap: 6px; }
.cal-nav button {
  width: 28px;
  height: 28px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-2);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
}
.cal-nav button:hover { border-color: var(--ink-3); }
.cal-grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; }
.cal-wd { text-align: center; font-family: var(--font-mono); font-size: 10px; color: var(--ink-4); padding: 6px 0; }
.cal-cell {
  position: relative;
  aspect-ratio: 1;
  border: 1px solid transparent;
  border-radius: 7px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--ink-2);
  cursor: pointer;
}
.cal-cell:hover { background: var(--hover); }
.cal-cell.out { color: var(--ink-4); opacity: 0.4; }
.cal-cell.today { border-color: var(--ink); }
.cal-cell.done { background: var(--ink); color: var(--paper); }
.cal-cell.done::after {
  content: '';
  position: absolute;
  bottom: 5px;
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: var(--paper);
}
.cal-cell.missed .miss-tag { position: absolute; bottom: 4px; left: 0; right: 0; font-size: 8.5px; }
.cal-cell.missed { color: var(--ink-4); }
.cal-legend {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--line-soft);
  font-size: 11px;
  color: var(--ink-3);
}
.cal-legend span { display: inline-flex; align-items: center; gap: 6px; }
.cal-legend i { width: 10px; height: 10px; border-radius: 50%; border: 1px solid var(--line); display: inline-block; }
.cal-legend i.done { background: var(--ink); border-color: var(--ink); }
.cal-legend i.today { border-color: var(--ink); background: var(--paper); }
.cal-legend i.miss { background: var(--line-soft); border-color: var(--line); opacity: 0.7; }

/* ---------- 提醒设置弹窗 ---------- */
.rm-summary {
  display: flex;
  align-items: stretch;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  overflow: hidden;
  margin-bottom: 20px;
}
.rm-summary .it { flex: 1; padding: 13px 16px; border-right: 1px solid var(--line-soft); }
.rm-summary .it:last-child { border-right: none; }
.rm-summary .v { font-family: var(--font-mono); font-size: 21px; color: var(--ink); line-height: 1.1; }
.rm-summary .k { font-size: 10.5px; color: var(--ink-4); margin-top: 5px; }
.rm-summary .sw-row { display: flex; align-items: center; gap: 10px; }
.rm-summary .sw-row .v { font-family: inherit; font-size: 13px; font-weight: 600; }
.rm-sec-title { display: flex; align-items: center; gap: 8px; font-size: 11px; letter-spacing: 0.06em; color: var(--ink-3); margin: 0 0 9px; }
.rm-sec-title .ln { flex: 1; height: 1px; background: var(--line-soft); }
.rm-add { height: 26px; padding: 0 9px; font-size: 11px; }

.rm-list { border: 1px solid var(--line); border-radius: var(--radius); overflow: visible; }
.rm-row { display: flex; align-items: center; gap: 10px; padding: 11px 13px; border-bottom: 1px solid var(--line-soft); }
.rm-row:last-child { border-bottom: none; }
.rm-row.off :deep(.tw-btn) { opacity: 0.5; }
.rm-idx { font-family: var(--font-mono); font-size: 10px; color: var(--ink-4); width: 15px; flex-shrink: 0; }
.rm-del {
  border: none;
  background: transparent;
  color: var(--ink-4);
  cursor: pointer;
  font-size: 12px;
  padding: 4px 6px;
  border-radius: 5px;
  flex-shrink: 0;
}
.rm-del:hover { background: var(--line-soft); color: var(--ink); }
.rm-empty { padding: 22px 13px; text-align: center; font-size: 12px; color: var(--ink-4); }
/* 目标下拉吃掉中间的空白，开关和删除按钮自然贴到最右侧 */
.rm-row :deep(.sel) { flex: 1; min-width: 0; }
.rm-row :deep(.sel-btn) { width: 100%; min-width: 0; height: 34px; }
.rm-snooze :deep(.sel) { flex: 1; min-width: 0; }
.rm-snooze :deep(.sel-btn) { width: 100%; min-width: 0; height: 34px; }
.rm-row .switch {
  margin-left: auto;
  transform: scale(0.86);
  transform-origin: right center;
}

.switch {
  position: relative;
  width: 38px;
  height: 22px;
  border-radius: 11px;
  background: var(--line);
  border: none;
  cursor: pointer;
  flex-shrink: 0;
}
.switch::after {
  content: '';
  position: absolute;
  top: 3px;
  left: 3px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #fff;
}
.switch.on { background: var(--ink); }
.switch.on::after { transform: translateX(16px); }

.rm-footrow { display: flex; align-items: center; gap: 10px; margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--line-soft); }
.rm-footrow .lbl { font-size: 12px; color: var(--ink-2); white-space: nowrap; }
.rm-footrow .lbl.dim { color: var(--ink-4); }
.rm-snooze { width: 118px; flex-shrink: 0; }
.rm-hint { font-size: 11px; color: var(--ink-4); line-height: 1.65; margin-top: 12px; }

.sd-counts {
  display: flex;
  gap: 26px;
  margin-top: 18px;
  padding: 14px 2px;
  border-top: 1px solid var(--line-soft);
  border-bottom: 1px solid var(--line-soft);
}

.sd-counts .c {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.sd-counts .n {
  font-family: var(--font-mono);
  font-size: 15px;
  color: var(--ink);
}

.sd-counts .l {
  font-size: 11.5px;
  color: var(--ink-3);
}

.cd-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.cd-line .n {
  font-family: var(--font-mono);
  font-size: 26px;
  line-height: 1;
  letter-spacing: -0.03em;
  color: var(--ink);
}

.cd-line .u {
  font-size: 11.5px;
  color: var(--ink-3);
}

.cd-line .p {
  margin-left: 8px;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-4);
}

/* 列表（分组内容 / 检查目录） */
.list {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  overflow: hidden;
}

.list-row {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 13px 18px;
  border-bottom: 1px solid var(--line-soft);
  cursor: pointer;
  transition: background 0.14s;
}

.list-row:last-child {
  border-bottom: none;
}

.list-row:hover {
  background: var(--hover);
}

.list-row .t {
  font-size: 13.5px;
  font-weight: 500;
  min-width: 140px;
  color: var(--ink);
}

.list-row .p {
  flex: 1;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.list-row .go {
  color: var(--ink-4);
  font-size: 13px;
}

/* ---------- 网格 ---------- */
.grid {
  flex: 1;
  overflow: auto;
  padding: 24px 32px 40px;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(228px, 1fr));
  gap: 14px;
  align-content: start;
}

.sg-card {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  cursor: pointer;
  transition: border-color 0.16s;
}

.sg-card:hover {
  border-color: var(--ink-4);
}

.sg-name {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--ink);
  line-height: 1.35;
}

.sg-code {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-4);
  margin-top: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sg-labels {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
  min-height: 16px;
}

.sg-cd {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.sg-cd .n {
  font-family: var(--font-mono);
  font-size: 25px;
  color: var(--ink);
  line-height: 1;
  letter-spacing: -0.03em;
}

.sg-cd .u {
  font-size: 11.5px;
  color: var(--ink-3);
}

.sg-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 11px;
  border-top: 1px solid var(--line-soft);
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-3);
}

/* ---------- 空状态 ---------- */
.empty {
  min-height: 100%;
  padding: 64px 40px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  text-align: center;
}

.empty.full {
  flex: 1;
}

.empty.inline {
  min-height: 0;
  padding: 26px 16px;
  border: 1px dashed var(--line);
  border-radius: var(--radius-sm);
  grid-column: 1 / -1;
}

/* 分组详情里的空状态：与详情其余内容同一套左对齐，不做整块居中 */
.sd-empty {
  align-items: flex-start;
  justify-content: flex-start;
  text-align: left;
}

.sd-empty h3,
.sd-empty p {
  text-align: left;
}

.sd-empty .ebtns {
  justify-content: flex-start;
}

.empty .mk {
  width: 52px;
  height: 52px;
  margin-bottom: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px dashed var(--line);
  border-radius: 50%;
  font-family: var(--font-mono);
  font-size: 26px;
  color: var(--ink-4);
}

.empty h3 {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--ink-2);
}

.empty p {
  max-width: 340px;
  font-size: 12.5px;
  color: var(--ink-3);
  line-height: 1.8;
}

.ebtns {
  display: flex;
  gap: 8px;
  margin-top: 12px;
  flex-wrap: wrap;
  justify-content: center;
}

.ebtns button {
  height: 32px;
  padding: 0 14px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 12.5px;
  cursor: pointer;
  transition: all 0.15s;
}

.ebtns button:hover {
  border-color: var(--ink);
  background: var(--ink);
  color: #fff;
}

.ebtns button.sec {
  color: var(--ink-3);
}

.ebtns button.sec:hover {
  background: var(--paper);
  border-color: var(--ink-3);
  color: var(--ink);
}

.st-empty {
  padding: 26px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--ink-3);
  line-height: 1.9;
}

/* ---------- 弹窗里的零件 ---------- */
.path-field {
  display: flex;
  align-items: center;
  gap: 8px;
}

.path-field .o-input {
  flex: 1;
  min-width: 0;
}

.check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--ink-2);
  cursor: pointer;
}

.check input {
  accent-color: var(--ink);
  cursor: pointer;
}

/* 标签管理：新建表单（名称 + 说明 + 调色盘 + 预览） */
.lb-create {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  padding: 13px 14px;
  margin-bottom: 14px;
  background: var(--hover);
}
.lb-create .lc-top {
  display: flex;
  gap: 8px;
}
.lb-create .lc-name {
  width: 150px;
  flex-shrink: 0;
}
.lb-create .lc-desc {
  flex: 1;
  min-width: 0;
}
.lb-create .lc-bottom {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 11px;
}
.lc-color-label {
  font-size: 11px;
  color: var(--ink-3);
  flex-shrink: 0;
}
.lc-colors {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.lc-preview {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}
.lc-preview .pt {
  font-size: 10.5px;
  color: var(--ink-4);
}
.lc-add {
  flex-shrink: 0;
}
.swatch {
  width: 19px;
  height: 19px;
  padding: 0;
  border-radius: 50%;
  cursor: pointer;
  border: 2px solid var(--paper);
  box-shadow: 0 0 0 1px var(--line);
  transition: transform 0.12s, box-shadow 0.12s;
}
.swatch:hover {
  transform: scale(1.12);
}
.swatch.on {
  box-shadow: 0 0 0 2px var(--ink);
  transform: scale(1.08);
}

.lb-list {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.lb-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 13px;
  border-bottom: 1px solid var(--line-soft);
}
.lb-row:last-child {
  border-bottom: none;
}
.lb-row .sw {
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  border-radius: 3px;
  border: 1px solid rgba(10, 15, 22, 0.08);
}
.lb-row .info {
  min-width: 0;
}
.lb-row .info .nm {
  font-size: 13px;
  font-weight: 500;
  color: var(--ink);
}
.lb-row .info .ds {
  font-size: 11px;
  color: var(--ink-3);
  margin-top: 2px;
}
.lb-row .use {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-4);
  white-space: nowrap;
}
.lb-row .acts {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}
.lb-row .acts .o-btn.danger {
  background: var(--ink);
  color: #fff;
}

.nm-input {
  width: 130px;
  flex-shrink: 0;
  height: 30px;
}
.ds-input {
  flex: 1;
  min-width: 120px;
  height: 30px;
}

/* 行内编辑态 */
.lb-row.editing {
  background: var(--hover);
}
.lb-edit {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  flex-wrap: wrap;
}
.lb-edit .colors {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
}
.lb-edit .acts {
  margin-left: auto;
  display: flex;
  gap: 6px;
}

.batch-bar {
  display: flex;
  gap: 8px;
  margin-bottom: 10px;
}

/* 过滤框吃掉剩余宽度；o-input 默认 width:100%，在 flex 里必须显式收缩 */
.batch-bar .o-input {
  flex: 1;
  min-width: 0;
}

/* 排序下拉：固定宽度，不跟过滤框抢空间 */
.sort-select {
  width: 132px;
  flex-shrink: 0;
}

/* 目录树容器：批量选择与检查目录共用 */
.dir-tree {
  max-height: 300px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  padding: 4px;
}

/* 检查目录里三组各一截，避免一组长到把别的挤出视野 */
.dir-tree.short {
  max-height: 180px;
}

.dir-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px 5px 0;
  border-radius: 5px;
  font-size: 12.5px;
  color: var(--ink-2);
}

.dir-row:hover {
  background: var(--hover);
}

/* 折叠箭头：与目标树同一套视觉语言 */
.dir-row .tw {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--ink-4);
  font-size: 10px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: transform 0.15s;
}

.dir-row .tw.open {
  transform: rotate(90deg);
}

/* 没有子目录的行用等宽占位，保证同一层名称左对齐 */
.dir-row .tw-dot {
  width: 16px;
  flex-shrink: 0;
}

.dir-row .pick {
  display: flex;
  align-items: center;
  gap: 7px;
  flex: 1;
  min-width: 0;
  cursor: pointer;
}

.dir-row .pick input {
  flex-shrink: 0;
  accent-color: var(--ink);
  cursor: pointer;
}

.dir-row .nm {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: var(--ink);
}

/* 行尾动作按钮：靠右，比工具栏按钮小一号 */
.dir-row .o-btn {
  margin-left: auto;
  height: 24px;
  font-size: 11px;
  padding: 0 8px;
}

/* 行尾说明（共用目录被哪些目标指着） */
.dir-row .tag {
  margin-left: auto;
  max-width: 55%;
  font-family: var(--font-mono);
  font-size: 9.5px;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--line-soft);
  color: var(--ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.check-lead {
  font-size: 12.5px;
  color: var(--ink-2);
  line-height: 1.8;
  margin-bottom: 12px;
}

.check-lead .chip {
  font-family: var(--font-mono);
  font-size: 9px;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--line-soft);
  color: var(--ink-3);
  margin-left: 6px;
}

.check-group + .check-group {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--line-soft);
}

.check-group h4 {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
  margin-bottom: 8px;
}

.check-none {
  font-size: 11.5px;
  color: var(--ink-4);
  padding: 2px;
}

/* 删除确认：首行写清删什么，次行单独说明默认行为 */
.del-title {
  font-size: 13.5px;
  line-height: 1.6;
  font-weight: 600;
  color: var(--ink);
  margin-bottom: 6px;
  word-break: break-all;
}

.del-sub {
  font-size: 12.5px;
  line-height: 1.75;
  color: var(--ink-3);
  margin-bottom: 16px;
}

/* 勾选项：加边框，与上面的说明拉开层次 */
.del-opt {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 6px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--ink-2);
  cursor: pointer;
}

.del-opt input {
  margin-top: 2px;
  flex-shrink: 0;
  accent-color: var(--danger-ink);
  cursor: pointer;
}

.del-opt .p {
  display: block;
  margin-top: 3px;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-3);
  word-break: break-all;
}

.del-warn {
  margin-top: 10px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--danger-ink);
}

.err {
  margin-top: 10px;
  font-size: 11.5px;
  color: var(--ink);
  background: var(--line-soft);
  border-radius: 6px;
  padding: 8px 10px;
  line-height: 1.6;
}

/* 窄窗口：树收窄、卡片三列变单列 */
@media (max-width: 1180px) {
  .tree {
    width: 250px;
  }

  .detail {
    padding: 24px 22px 40px;
  }

  .sd-cards {
    grid-template-columns: 1fr;
  }

  .bar {
    padding: 0 12px;
    gap: 6px;
  }

  .bar .cnt {
    display: none;
  }
}

/* 最近笔记（S19/W03）：与工作台同款，用 .recent 限定避免撞到树行的 .row */
.recent {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  overflow: hidden;
}

.recent .row {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 13px 16px;
  border-bottom: 1px solid var(--line-soft);
  cursor: pointer;
  transition: background 0.14s;
}

.recent .row:last-child {
  border-bottom: none;
}

.recent .row:hover {
  background: var(--hover);
}

.recent .row .title {
  font-size: 14px;
  font-weight: 500;
  flex-shrink: 0;
  min-width: 140px;
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recent .row .path {
  flex: 1;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
  letter-spacing: 0.02em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recent .row .time {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
  white-space: nowrap;
}

.recent .row .go {
  color: var(--ink-4);
  font-size: 14px;
  transition: transform 0.15s, color 0.15s;
}

.recent .row:hover .go {
  transform: translateX(3px);
  color: var(--ink);
}
</style>
