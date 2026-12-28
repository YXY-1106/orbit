<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { RepeatRule, StickyNoteFile, Task, TaskList, TasksFile } from '../../../shared/types'

/**
 * 独立桌面置顶便签：#sticky 无边框窗口。
 *
 * 一个工作区只有一张便签：用户从清单里挑选任务放进来，便签只做挑选视图，
 * 任务本身仍在原清单里。任务数据读写同一份 meta/tasks.json，便签状态
 * （标题 / 置顶 / 位置 / 已选任务）读写 meta/sticky.json，主进程广播两边同步。
 */

const DEFAULT_TITLE = '桌面便签'
/** 不透明度下限：不允许完全透明到看不见 */
const MIN_OPACITY = 0.35
const BG_COLORS = [
  { name: '纯白', value: '#ffffff' },
  { name: '暖米', value: '#fbf6ec' },
  { name: '雾灰', value: '#f2f4f7' },
  { name: '浅蓝', value: '#edf4fb' },
  { name: '浅绿', value: '#eef7f0' },
  { name: '浅粉', value: '#fbf0f2' },
  { name: '浅黄', value: '#fdf8e4' },
  { name: '深灰', value: '#262b33' }
]

interface NoteItem {
  task: Task
  list: TaskList
}

const file = ref<TasksFile | null>(null)
const note = ref<StickyNoteFile | null>(null)
const loadError = ref('')
const menuOpen = ref(false)
/** 更多菜单里的「调整透明度」面板是否展开 */
const optsOpen = ref(false)
/** 任务行里展开的子任务（taskId -> 是否展开） */
const openSubs = ref<Record<string, boolean>>({})
const pinned = ref(true)
const headerDragging = ref(false)
/** 交互锁定：等待星尘或星尘消散中 */
const dissolving = ref(false)
/** 鼠标是否悬停在卡片上：简洁模式下用来浮现头部 / 底部 */
const hovered = ref(false)
/** 卡片淡出 + 星尘画布显示 */
const dusting = ref(false)
const toast = ref('')

const editTitleMode = ref(false)
const editNoteTitle = ref('')

const cardEl = ref<HTMLElement | null>(null)
const dustEl = ref<HTMLCanvasElement | null>(null)
const titleInputEl = ref<HTMLInputElement | null>(null)

let offTasksChanged: (() => void) | null = null
let offStickyChanged: (() => void) | null = null
let toastTimer = 0
let dissolveTimer = 0
let dustRAF = 0
let dustStart = 0
let dustParts: Array<{
  px: number; py: number; ang: number; dist: number; life: number
  delay: number; r: number; star: boolean; twist: number; a: number
}> = []
let loadedOnce = false
let prevAllDone = false

const items = computed<NoteItem[]>(() => {
  const f = file.value
  const n = note.value
  if (!f || !n) return []
  const out: NoteItem[] = []
  const seen = new Set<string>()
  for (const id of n.taskIds) {
    if (seen.has(id)) continue
    for (const list of f.lists) {
      const task = list.tasks.find((t) => t.id === id)
      if (!task) continue
      seen.add(id)
      if (!task.archived) out.push({ task, list })
      break
    }
  }
  return out
})

const totalCount = computed(() => items.value.length)
const doneCount = computed(() => items.value.filter((i) => i.task.status === 'done').length)
const pendingCount = computed(() => totalCount.value - doneCount.value)
const progress = computed(() =>
  totalCount.value ? Math.round((doneCount.value / totalCount.value) * 100) : 0
)
const allDone = computed(() => totalCount.value > 0 && doneCount.value === totalCount.value)

const noteTitle = computed(() => note.value?.title?.trim() || DEFAULT_TITLE)
const subtitle = computed(() => {
  const ts = items.value
  if (!ts.length) return '从清单挑选任务'
  const names: string[] = []
  for (const it of ts) {
    if (!names.includes(it.list.name)) names.push(it.list.name)
  }
  const from = names.length === 1 ? names[0] : `${names.length} 个清单`
  return `${ts.length} 项 · ${from}`
})

/** 透明度草稿：拖动滑块时立即预览，停手后再落盘 */
const opacityDraft = ref(1)
let opacitySaveTimer = 0
const opacityPct = computed(() => Math.round(opacityDraft.value * 100))

/** 简洁模式：只显示任务列表，头部与底部隐藏，鼠标悬停时才浮现 */
const compact = computed(() => note.value?.compact === true)
const chromeVisible = computed(() => !compact.value || hovered.value)

async function toggleCompact(): Promise<void> {
  const next = !compact.value
  menuOpen.value = false
  if (note.value) note.value = { ...note.value, compact: next }
  await saveNote({ compact: next })
  showToast(next ? '已开启简洁模式 · 鼠标移开只留任务，悬停再显示头部' : '已关闭简洁模式')
}

function onCardEnter(): void {
  hovered.value = true
}

function onCardLeave(): void {
  // 拖动中指针可能被捕获到窗口外，等松手后再统一判断
  if (drag) return
  hovered.value = false
  if (compact.value) {
    menuOpen.value = false
    optsOpen.value = false
  }
}

watch(
  () => note.value?.opacity,
  (v) => {
    if (typeof v === 'number' && Number.isFinite(v)) opacityDraft.value = v
  },
  { immediate: true }
)

function isDarkHex(hex: string): boolean {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return 0.299 * r + 0.587 * g + 0.114 * b < 140
}

/** 卡片样式：自定义背景色时同时重设文字 / 线条变量，保证深色或彩色底上依然清晰 */
const cardStyle = computed<Record<string, string>>(() => {
  const style: Record<string, string> = {}
  const bg = note.value?.bgColor ?? null
  if (bg) {
    const dark = isDarkHex(bg)
    style['--paper'] = bg
    style['--canvas'] = dark ? 'rgba(255,255,255,.08)' : 'rgba(10,15,22,.045)'
    style['--ink'] = dark ? '#f5f5f5' : '#0a0f16'
    style['--ink-2'] = dark ? '#c2c2c2' : '#4e5a6b'
    style['--ink-3'] = dark ? '#9a9a9a' : '#7e8a9d'
    style['--ink-4'] = dark ? '#6e6e6e' : '#aeb8c4'
    style['--line'] = dark ? 'rgba(255,255,255,.14)' : '#e4e7eb'
    style['--line-soft'] = dark ? 'rgba(255,255,255,.08)' : '#f0f2f5'
    style['--hover'] = dark ? 'rgba(255,255,255,.06)' : '#f7f8fa'
    style['--active'] = dark ? 'rgba(255,255,255,.12)' : '#ebedf0'
    style['--danger-ink'] = dark ? '#ff7b6e' : '#c62828'
  }
  const op = Math.min(1, Math.max(MIN_OPACITY, opacityDraft.value))
  style['--sn-opacity'] = String(op)
  return style
})

/* ---------------- 日期与展示小工具 ---------------- */

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function todayISO(): string {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function shiftISO(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function shortDate(iso: string | null): string {
  if (!iso) return ''
  const parts = iso.split('-')
  return parts.length >= 3 ? `${parts[1]}-${parts[2]}` : iso
}

function fmtRemind(value: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value ?? '')
  if (!m) return ''
  const day = `${m[1]}-${m[2]}-${m[3]}`
  const today = todayISO()
  const prefix =
    day === today ? '今天' : day === shiftISO(1) ? '明天' : day === shiftISO(-1) ? '昨天' : shortDate(day)
  return `${prefix} ${m[4]}:${m[5]}`
}

function metaLine(item: NoteItem): string {
  const t = item.task
  const parts: string[] = [item.list.name]
  const today = todayISO()
  if (t.status === 'done') {
    if (t.doneAt) parts.push(`完成 ${shortDate(t.doneAt)}`)
    return parts.join(' · ')
  }
  if (t.due) parts.push(`${t.due < today ? '逾期' : '截止'} ${shortDate(t.due)}`)
  if (t.remindAt) parts.push(`提醒 ${fmtRemind(t.remindAt)}`)
  if (t.scheduled && t.scheduled !== t.due) parts.push(`计划 ${shortDate(t.scheduled)}`)
  return parts.join(' · ')
}

function nextRepeatDate(fromISO: string, rule: RepeatRule): string {
  const [y, m, d] = fromISO.split('-').map(Number)
  const date = new Date(y, m - 1, d)
  const fmt = (v: Date): string =>
    `${v.getFullYear()}-${pad2(v.getMonth() + 1)}-${pad2(v.getDate())}`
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
  const day = date.getDate()
  const target = new Date(date.getFullYear(), date.getMonth() + 1, 1)
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate()
  target.setDate(Math.min(day, lastDay))
  return fmt(target)
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

/* ---------------- 任务数据读写 ---------------- */

function plainTasks(): TasksFile | null {
  return file.value ? (JSON.parse(JSON.stringify(file.value)) as TasksFile) : null
}

async function commitTasks(next: TasksFile): Promise<void> {
  const saved = await window.orbit.tasks.save(next)
  file.value = saved
}

async function mutateTask(id: string, fn: (task: Task, list: TaskList) => void): Promise<void> {
  const copy = plainTasks()
  if (!copy) return
  for (const list of copy.lists) {
    const target = list.tasks.find((t) => t.id === id)
    if (!target) continue
    fn(target, list)
    await commitTasks(copy)
    return
  }
}

function findTaskInFile(id: string): Task | null {
  const f = file.value
  if (!f) return null
  for (const list of f.lists) {
    const task = list.tasks.find((t) => t.id === id)
    if (task) return task
  }
  return null
}

function spawnNextRepeat(task: Task, list: TaskList): void {
  if (!task.repeat) return
  const today = todayISO()
  const base = task.due || task.scheduled || today
  const nextDue = nextRepeatDate(base >= today ? base : today, task.repeat)
  const next: Task = {
    ...(JSON.parse(JSON.stringify(task)) as Task),
    id: newId('t'),
    status: 'todo',
    doneAt: null,
    createdAt: today,
    sticky: null,
    subtasks: task.subtasks.map((s) => ({ ...s, id: newId('s'), done: false }))
  }
  if (task.due) next.due = nextDue
  else next.scheduled = nextDue
  if (task.remindAt) next.remindAt = `${nextDue}T${task.remindAt.slice(11)}`
  const index = list.tasks.findIndex((x) => x.id === task.id)
  list.tasks.splice(index + 1, 0, next)
}

/* ---------------- 便签状态读写 ---------------- */

async function saveNote(patch: Partial<StickyNoteFile>): Promise<StickyNoteFile | null> {
  try {
    const saved = await window.orbit.sticky.update(patch)
    note.value = saved
    pinned.value = saved.pinned
    return saved
  } catch {
    return null
  }
}

async function setBgColor(value: string | null): Promise<void> {
  // 乐观更新：色块点下去立刻变色，不等 IPC 回包
  if (note.value && note.value.bgColor !== value) note.value = { ...note.value, bgColor: value }
  await saveNote({ bgColor: value })
}

function onOpacityInput(e: Event): void {
  const raw = Number((e.target as HTMLInputElement).value)
  if (!Number.isFinite(raw)) return
  const next = Math.min(100, Math.max(MIN_OPACITY * 100, raw)) / 100
  opacityDraft.value = next
  window.clearTimeout(opacitySaveTimer)
  opacitySaveTimer = window.setTimeout(() => {
    void saveNote({ opacity: next })
  }, 180)
}

function showToast(text: string): void {
  toast.value = text
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (toast.value = ''), 2200)
}

async function reload(): Promise<void> {
  const res = await window.orbit.tasks.load()
  if (res) file.value = res.file
  else loadError.value = '还没有打开工作区'
  try {
    const s = await window.orbit.sticky.load()
    note.value = s
    pinned.value = s.pinned
  } catch {
    // 主进程还没设置工作区时忽略，稍后 sticky:changed 会补上
  }
  await nextTick()
  prevAllDone = allDone.value
  loadedOnce = true
}

/* ---------------- 星尘消散 ---------------- */

function sizeCanvas(): void {
  const canvas = dustEl.value
  if (!canvas) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const w = window.innerWidth
  const h = window.innerHeight
  canvas.width = Math.round(w * dpr)
  canvas.height = Math.round(h * dpr)
  canvas.style.width = `${w}px`
  canvas.style.height = `${h}px`
  const ctx = canvas.getContext('2d')
  ctx?.setTransform(dpr, 0, 0, dpr, 0, 0)
}

function burstDust(x0: number, y0: number, w: number, h: number): void {
  sizeCanvas()
  const ANG = (-22 * Math.PI) / 180
  const N = Math.round(Math.min(260, Math.max(150, (w * h) / 620)))
  const parts = []
  for (let i = 0; i < N; i++) {
    parts.push({
      px: x0 + (Math.random() * 0.72 + Math.random() * 0.28) * w,
      py: y0 + Math.random() * h,
      ang: ANG + (Math.random() - 0.5) * 0.34,
      dist: 70 + Math.pow(Math.random(), 0.75) * (250 + w * 0.55),
      life: 520 + Math.random() * 840,
      delay: Math.random() * 420,
      r: 0.7 + Math.pow(Math.random(), 1.6) * 2.1,
      star: Math.random() < 0.16,
      twist: (Math.random() - 0.5) * 28,
      a: 0.42 + Math.random() * 0.5
    })
  }
  dustParts = parts
  dustStart = performance.now()
  if (!dustRAF) dustRAF = requestAnimationFrame(stepDust)
}

function stepDust(now: number): void {
  const canvas = dustEl.value
  const ctx = canvas?.getContext('2d')
  if (!ctx) return
  const w = window.innerWidth
  const h = window.innerHeight
  ctx.clearRect(0, 0, w, h)
  const bg = note.value?.bgColor ?? null
  const dark = bg ? isDarkHex(bg) : document.documentElement.getAttribute('data-theme') === 'dark'
  const ink = dark ? '255,255,255' : '12,18,28'
  let alive = 0
  for (const p of dustParts) {
    const t = now - dustStart - p.delay
    if (t < 0) { alive++; continue }
    const k = t / p.life
    if (k >= 1) continue
    alive++
    const e = 1 - Math.pow(1 - k, 3)
    const x = p.px + Math.cos(p.ang) * p.dist * e
    const y = p.py + Math.sin(p.ang) * p.dist * e - p.twist * Math.sin(k * Math.PI) * e
    const tw = 0.55 + 0.45 * Math.sin(k * Math.PI)
    const alpha = (1 - k) * p.a * tw
    if (p.star) {
      const L = p.r * 3.6
      ctx.strokeStyle = `rgba(${ink},${(alpha * 0.9).toFixed(3)})`
      ctx.lineWidth = Math.max(0.7, p.r * 0.55)
      ctx.beginPath()
      ctx.moveTo(x - L, y); ctx.lineTo(x + L, y)
      ctx.moveTo(x, y - L); ctx.lineTo(x, y + L)
      ctx.stroke()
      ctx.fillStyle = `rgba(${ink},${alpha.toFixed(3)})`
      ctx.beginPath(); ctx.arc(x, y, p.r * 0.65, 0, Math.PI * 2); ctx.fill()
    } else {
      ctx.fillStyle = `rgba(${ink},${alpha.toFixed(3)})`
      ctx.beginPath(); ctx.arc(x, y, p.r, 0, Math.PI * 2); ctx.fill()
    }
  }
  if (alive > 0) {
    dustRAF = requestAnimationFrame(stepDust)
  } else {
    dustRAF = 0
    dustParts = []
    ctx.clearRect(0, 0, w, h)
  }
}

function cancelDissolve(): void {
  window.clearTimeout(dissolveTimer)
  dissolveTimer = 0
  dissolving.value = false
  dusting.value = false
  if (dustRAF) cancelAnimationFrame(dustRAF)
  dustRAF = 0
  dustParts = []
}

/** 便签里的任务全部完成：先等 560ms（期间可撤销），再沿 22° 化作星尘收起 */
function scheduleDissolve(): void {
  if (dissolving.value || !allDone.value || totalCount.value === 0) return
  dissolving.value = true
  menuOpen.value = false
  dissolveTimer = window.setTimeout(() => {
    if (!allDone.value || totalCount.value === 0) {
      cancelDissolve()
      return
    }
    startDust()
  }, 560)
}

function startDust(): void {
  const n = totalCount.value
  menuOpen.value = false
  dusting.value = true
  // 画布是 v-if 渲染的：等 DOM 挂上再取 ref 并绘制星尘
  void nextTick(() => {
    const r = cardEl.value?.getBoundingClientRect()
    if (r) burstDust(r.left, r.top, r.width, r.height)
  })
  dissolveTimer = window.setTimeout(() => {
    window.orbit.sticky.dissolved(n)
  }, 980)
}

function onRootDown(e: PointerEvent): void {
  if (!menuOpen.value) return
  const el = e.target as HTMLElement
  if (el.closest('.sn-menu') || el.closest('.sn-btn[aria-haspopup]')) return
  menuOpen.value = false
}

/** 菜单收起时同时收起透明度面板，下次打开回到干净列表 */
watch(menuOpen, (open) => {
  if (!open) optsOpen.value = false
})

function toggleSub(taskId: string): void {
  openSubs.value = { ...openSubs.value, [taskId]: !openSubs.value[taskId] }
}

function subDone(task: Task): number {
  return task.subtasks.filter((s) => s.done).length
}

async function toggleSubDone(taskId: string, subId: string): Promise<void> {
  await mutateTask(taskId, (task) => {
    const sub = task.subtasks.find((s) => s.id === subId)
    if (sub) sub.done = !sub.done
  })
}

/* ---------------- 勾选 / 移出 / 菜单操作 ---------------- */

async function toggleDone(item: NoteItem): Promise<void> {
  if (dissolving.value) cancelDissolve()
  const t = item.task
  const wasDone = t.status === 'done'
  if (!wasDone && t.blockedBy) {
    const blocker = findTaskInFile(t.blockedBy)
    if (blocker && blocker.status !== 'done') {
      showToast(`先完成前置任务「${blocker.title}」`)
      return
    }
  }
  await mutateTask(t.id, (task, list) => {
    if (wasDone) {
      task.status = 'todo'
      task.doneAt = null
    } else {
      task.status = 'done'
      task.doneAt = todayISO()
      spawnNextRepeat(task, list)
    }
  })
}

async function removeFromNote(item: NoteItem): Promise<void> {
  if (dissolving.value) cancelDissolve()
  const cur = note.value
  if (!cur) return
  await saveNote({ taskIds: cur.taskIds.filter((id) => id !== item.task.id) })
  showToast(`已从便签移出「${item.task.title}」`)
}

async function clearCompleted(): Promise<void> {
  menuOpen.value = false
  if (dissolving.value) cancelDissolve()
  const n = doneCount.value
  if (!n) return
  const doneIds = new Set(items.value.filter((i) => i.task.status === 'done').map((i) => i.task.id))
  const taskIds = (note.value?.taskIds ?? []).filter((id) => !doneIds.has(id))
  await saveNote({ taskIds })
  showToast(`已从便签清除 ${n} 项已完成任务 · 清单中仍保留`)
}

async function clearAll(): Promise<void> {
  menuOpen.value = false
  if (dissolving.value) cancelDissolve()
  if (!items.value.length) return
  await saveNote({ taskIds: [] })
  showToast('已清空便签 · 任务仍保留在清单中')
}

async function copyPending(): Promise<void> {
  menuOpen.value = false
  const lines = items.value.filter((i) => i.task.status !== 'done')
  if (!lines.length) {
    showToast('没有未完成项')
    return
  }
  const text =
    `【${noteTitle.value}】未完成（${lines.length}）\n` +
    lines.map((it, i) => `${i + 1}. ${it.task.title}（${it.list.name}）`).join('\n')
  await window.orbit.clipboard.writeText(text)
  showToast(`已复制 ${lines.length} 条未完成项到剪贴板`)
}

function viewInList(): void {
  menuOpen.value = false
  if (!items.value.length) return
  window.orbit.sticky.locateMany(items.value.map((i) => i.task.id))
}

function locateTask(item: NoteItem): void {
  menuOpen.value = false
  window.orbit.sticky.locate(item.task.id)
}

function pickInList(): void {
  menuOpen.value = false
  window.orbit.sticky.pickInList()
}

/* ---------------- 标题重命名 / 置顶 / 收起 ---------------- */

function startEditTitle(): void {
  if (dissolving.value || editTitleMode.value) return
  menuOpen.value = false
  editNoteTitle.value = noteTitle.value
  editTitleMode.value = true
  void nextTick(() => {
    titleInputEl.value?.focus()
    titleInputEl.value?.select()
  })
}

async function saveTitle(): Promise<void> {
  if (!editTitleMode.value) return
  editTitleMode.value = false
  const next = editNoteTitle.value.trim().slice(0, 20)
  if (!next || next === noteTitle.value) return
  await saveNote({ title: next })
  showToast(`已重命名为「${next}」`)
}

function cancelTitle(): void {
  editTitleMode.value = false
}

async function togglePinned(): Promise<void> {
  if (dissolving.value) return
  const next = !pinned.value
  pinned.value = next
  menuOpen.value = false
  await window.orbit.sticky.setPinned(next)
  showToast(next ? '已置顶在桌面' : '已取消置顶 · 便签会被其他窗口遮挡')
}

function closeNote(): void {
  if (dissolving.value) return
  menuOpen.value = false
  window.orbit.sticky.close()
  window.orbit.sticky.focusMain()
}

/* ---------------- 拖动便签：只移动位置，不改变尺寸 ---------------- */

interface DragState {
  id: number
  sx: number
  sy: number
  started: boolean
  el: HTMLElement
}

let drag: DragState | null = null

function onHeadDown(e: PointerEvent): void {
  if (e.button !== 0 || dissolving.value) return
  const el = e.target as HTMLElement
  if (el.closest('button, input')) return
  const head = e.currentTarget as HTMLElement
  // 捕获指针：拖出小窗边界后仍能持续收到 pointermove，不会拖一半卡住
  try { head.setPointerCapture(e.pointerId) } catch { /* 忽略 */ }
  drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, started: false, el: head }
}

function onWinPointerMove(e: PointerEvent): void {
  if (!drag || e.pointerId !== drag.id) return
  if (!drag.started) {
    const dx = e.clientX - drag.sx
    const dy = e.clientY - drag.sy
    if (dx * dx + dy * dy < 9) return
    drag.started = true
    headerDragging.value = true
    menuOpen.value = false
    void window.orbit.sticky.moveBegin()
  }
  void window.orbit.sticky.moveTick()
}

function endDrag(e?: PointerEvent): void {
  if (!drag) return
  if (e && e.pointerId !== undefined && e.pointerId !== drag.id) return
  const current = drag
  drag = null
  try {
    if (current.el.hasPointerCapture?.(current.id)) current.el.releasePointerCapture(current.id)
  } catch { /* 忽略 */ }
  if (!current.started) return
  headerDragging.value = false
  void window.orbit.sticky.moveEnd()
  // 拖动中指针可能已经离开窗口：松手后补一次悬停判断，简洁模式该收起就收起
  if (compact.value && cardEl.value && !cardEl.value.matches(':hover')) onCardLeave()
}

function onWinPointerUp(e: PointerEvent): void {
  endDrag(e)
}

function onWinBlur(): void {
  endDrag()
}

/* ---------------- 高度跟随内容 ---------------- */

function syncHeight(): void {
  const el = cardEl.value
  if (!el) return
  const cardRect = el.getBoundingClientRect()
  let h = Math.ceil(cardRect.height)
  // 菜单是绝对定位、会超出卡片底部：把菜单算进窗口高度，避免被透明窗裁掉。
  // 用 offsetTop/offsetHeight（不受入场缩放动画影响）而不是 getBoundingClientRect。
  const menu = el.querySelector('.sn-menu') as HTMLElement | null
  if (menu && menu.offsetHeight > 0) {
    h = Math.max(h, menu.offsetTop + menu.offsetHeight + 10)
  }
  if (h > 0) window.orbit.sticky.resize(h)
}

watch(
  [
    () => items.value.length,
    () =>
      items.value
        .map(
          (i) =>
            `${i.task.title}|${i.task.status}|${metaLine(i)}|${i.task.subtasks
              .map((s) => `${s.id}:${s.done}`)
              .join(',')}`
        )
        .join('\n'),
    () => JSON.stringify(openSubs.value),
    doneCount,
    editTitleMode,
    menuOpen,
    optsOpen,
    compact,
    hovered,
    loadError,
    toast
  ],
  () => void nextTick(syncHeight)
)

watch([allDone, () => items.value.length], ([done, len]) => {
  if (!loadedOnce) {
    prevAllDone = done
    return
  }
  if (done && len > 0 && !prevAllDone) scheduleDissolve()
  else if (!done && dissolving.value) cancelDissolve()
  prevAllDone = done
})

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || e.isComposing) return
  if (menuOpen.value) {
    if (optsOpen.value) optsOpen.value = false
    else menuOpen.value = false
    return
  }
  if (editTitleMode.value) { cancelTitle(); return }
  closeNote()
}

onMounted(async () => {
  await reload()
  offTasksChanged = window.orbit.tasks.onChanged((f) => {
    if (f) file.value = f
  })
  offStickyChanged = window.orbit.sticky.onChanged((s) => {
    note.value = s
    pinned.value = s.pinned
  })
  await nextTick(syncHeight)
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('pointermove', onWinPointerMove)
  window.addEventListener('pointerup', onWinPointerUp)
  window.addEventListener('pointercancel', onWinPointerUp)
  window.addEventListener('blur', onWinBlur)
})

onBeforeUnmount(() => {
  offTasksChanged?.()
  offStickyChanged?.()
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('pointermove', onWinPointerMove)
  window.removeEventListener('pointerup', onWinPointerUp)
  window.removeEventListener('pointercancel', onWinPointerUp)
  window.removeEventListener('blur', onWinBlur)
  window.clearTimeout(toastTimer)
  window.clearTimeout(dissolveTimer)
  window.clearTimeout(opacitySaveTimer)
  if (dustRAF) cancelAnimationFrame(dustRAF)
})
</script>

<template>
  <div class="sn-root" @pointerdown="onRootDown">
    <canvas v-if="dusting" ref="dustEl" class="sn-dust" aria-hidden="true" />
    <div v-if="loadError" class="sn-card sn-error">{{ loadError }}</div>
    <div
      v-else
      ref="cardEl"
      class="sn-card"
      :class="{ dissolving: dusting, dragging: headerDragging, unpinned: !pinned, compact, peek: compact && hovered }"
      :style="cardStyle"
      :aria-label="`桌面便签：${noteTitle}`"
      @pointerenter="onCardEnter"
      @pointerleave="onCardLeave"
    >
      <header v-if="chromeVisible" class="sn-head" @pointerdown="onHeadDown" @dblclick="startEditTitle">
        <span class="sn-grip" aria-hidden="true"><i /><i /><i /><i /><i /><i /></span>
        <div class="sn-titlewrap">
          <input
            v-if="editTitleMode"
            ref="titleInputEl"
            v-model="editNoteTitle"
            class="sn-input sn-title-input"
            maxlength="20"
            aria-label="重命名便签"
            @keydown.enter.prevent="saveTitle"
            @keydown.esc.prevent="cancelTitle"
            @blur="saveTitle"
            @pointerdown.stop
          />
          <div v-else class="sn-title" data-tip="双击重命名便签">{{ noteTitle }}</div>
          <div class="sn-sub">{{ subtitle }}</div>
        </div>
        <div class="sn-acts" data-no-drag @dblclick.stop>
          <button
            class="sn-btn pinbtn"
            :class="{ on: pinned }"
            :data-tip="pinned ? '取消置顶：不再固定在其他窗口之上' : '置顶：始终显示在其他窗口之上'"
            :aria-label="pinned ? '取消置顶' : '置顶'"
            :aria-pressed="pinned"
            @click.stop="togglePinned"
          >
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M9.3 3h5.4c.6 0 1 .4 1 1 0 .3-.1.6-.3.8l-1.3 1.3v4.2l2.5 2.5c.4.4.4 1 0 1.4-.2.2-.5.3-.7.3h-3.6v5.3c0 .6-.4 1-1 1s-1-.4-1-1v-5.3H6.7c-.6 0-1-.4-1-1 0-.3.1-.5.3-.7l2.5-2.5V6.1L7.2 4.8c-.2-.2-.3-.5-.3-.8 0-.6.4-1 1-1h1.4z" />
              <line class="pin-slash" x1="4.5" y1="4.5" x2="19.5" y2="19.5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" />
            </svg>
          </button>
          <button
            class="sn-btn"
            :class="{ on: menuOpen }"
            :data-tip="menuOpen ? '收起菜单' : '更多操作'"
            aria-label="更多操作"
            aria-haspopup="menu"
            :aria-expanded="menuOpen"
            @click.stop="menuOpen = !menuOpen"
          >
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <circle cx="5.5" cy="12" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="18.5" cy="12" r="1.7" />
            </svg>
          </button>
          <button
            class="sn-btn close"
            data-tip="收起便签 · 保留已选任务"
            aria-label="收起便签"
            @click.stop="closeNote"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
      </header>

      <div v-if="menuOpen" class="sn-menu" role="menu" @pointerdown.stop>
        <button role="menuitem" :disabled="!items.length" @click="viewInList">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true">
            <circle cx="12" cy="12" r="6.5" /><path d="M12 2.8v3.2M12 18v3.2M2.8 12h3.2M18 12h3.2" />
          </svg>
          在清单中查看
        </button>
        <button
          role="menuitemcheckbox"
          :aria-checked="compact"
          @click="toggleCompact"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="4" y="4.5" width="16" height="15" rx="3" />
            <path d="M8 10h8M8 13.5h8" />
          </svg>
          简洁模式
          <svg v-if="compact" class="sn-check" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M3.2 8.4 6.4 11.6 12.8 4.8" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
        <button role="menuitem" :disabled="!pendingCount" @click="copyPending">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="10.5" height="10.5" rx="2.2" /><path d="M5 15V6.2A2.2 2.2 0 0 1 7.2 4H15" />
          </svg>
          复制未完成项
          <span v-if="pendingCount" class="sn-k">{{ pendingCount }}</span>
        </button>
        <button role="menuitem" :disabled="!doneCount" @click="clearCompleted">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M5 7h14M10 7V5h4v2M7.2 7l.9 12h7.8l.9-12" />
          </svg>
          清除已完成
          <span v-if="doneCount" class="sn-k">{{ doneCount }}</span>
        </button>
        <button
          role="menuitem"
          class="sn-opt-toggle"
          :class="{ open: optsOpen }"
          aria-haspopup="true"
          :aria-expanded="optsOpen"
          @click="optsOpen = !optsOpen"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 3.5a8.5 8.5 0 1 0 0 17c1.3 0 2-.8 2-1.8 0-.6-.2-1-.5-1.4-.3-.4-.5-.8-.5-1.3 0-1 .8-1.8 1.8-1.8h1.7a3.9 3.9 0 0 0 3.9-3.9c0-3.8-3.7-6.8-8.4-6.8Z" />
            <circle cx="8" cy="11" r="1" fill="currentColor" stroke="none" />
            <circle cx="11" cy="7.6" r="1" fill="currentColor" stroke="none" />
            <circle cx="15.2" cy="9.2" r="1" fill="currentColor" stroke="none" />
          </svg>
          调整透明度
          <span class="sn-k">{{ opacityPct }}%</span>
        </button>
        <div v-if="optsOpen" class="sn-opts" @pointerdown.stop>
          <div class="sn-opts-h">背景颜色</div>
          <div class="sn-swatches">
            <button
              class="sn-swatch auto"
              :class="{ on: !note?.bgColor }"
              data-tip="跟随主题"
              aria-label="跟随主题"
              @click="setBgColor(null)"
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M8 2.2a5.8 5.8 0 1 0 0 11.6c.9 0 1.4-.5 1.4-1.2 0-.4-.2-.7-.4-1-.2-.3-.3-.5-.3-.9 0-.7.5-1.2 1.2-1.2h1.2A2.7 2.7 0 0 0 13.8 6.8C13.8 4.2 11.2 2.2 8 2.2Z" stroke="currentColor" stroke-width="1.1" />
              </svg>
            </button>
            <button
              v-for="c in BG_COLORS"
              :key="c.value"
              class="sn-swatch"
              :class="{ on: note?.bgColor === c.value }"
              :style="{ background: c.value }"
              :data-tip="c.name"
              :aria-label="c.name"
              :aria-pressed="note?.bgColor === c.value"
              @click="setBgColor(c.value)"
            />
          </div>
          <div class="sn-opts-h">
            整体透明度<b>{{ opacityPct }}%</b>
          </div>
          <input
            class="sn-range"
            type="range"
            :min="Math.round(MIN_OPACITY * 100)"
            max="100"
            step="1"
            :value="opacityPct"
            aria-label="整体不透明度"
            @input="onOpacityInput"
          />
          <div class="sn-opts-tip">最低 {{ Math.round(MIN_OPACITY * 100) }}%，不会完全透明</div>
        </div>
        <div class="sn-sep" role="separator" />
        <button class="danger" role="menuitem" :disabled="!items.length" @click="clearAll">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="4" y="4" width="16" height="16" rx="3.2" /><path d="M9 9l6 6M15 9l-6 6" />
          </svg>
          清空便签
        </button>
      </div>

      <div v-if="chromeVisible && totalCount" class="sn-prog">
        <div class="sn-prog-meta">
          <span><b>{{ doneCount }} / {{ totalCount }}</b> 已完成</span>
          <span>{{ progress }}%</span>
        </div>
        <div class="sn-bar"><i :style="{ width: progress + '%' }" /></div>
      </div>

      <ul v-if="items.length" class="sn-list">
        <li
          v-for="item in items"
          :key="item.task.id"
          class="sn-row"
          :class="{ done: item.task.status === 'done' }"
        >
          <button
            class="sn-cb"
            :class="{ on: item.task.status === 'done' }"
            :data-tip="item.task.status === 'done' ? '取消完成' : '标记完成'"
            :aria-label="item.task.status === 'done' ? '取消完成' : '标记完成'"
            :aria-pressed="item.task.status === 'done'"
            @click="toggleDone(item)"
          >
            <svg v-if="item.task.status === 'done'" viewBox="0 0 12 12" width="10" height="10" fill="none">
              <path d="M2 6.2 4.7 9 10 3.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
          <div class="sn-row-c">
            <span class="sn-row-t">{{ item.task.title }}</span>
            <span class="sn-row-m">{{ metaLine(item) }}</span>
            <template v-if="item.task.subtasks.length">
              <button
                class="sn-subtog"
                :class="{ open: !!openSubs[item.task.id] }"
                :aria-expanded="!!openSubs[item.task.id]"
                :aria-label="`${openSubs[item.task.id] ? '收起' : '展开'}子任务`"
                @click.stop="toggleSub(item.task.id)"
              >
                <svg class="ar" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M4.2 2.6 7.8 6l-3.6 3.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
                子任务 {{ subDone(item.task) }}/{{ item.task.subtasks.length }}
              </button>
              <div v-if="openSubs[item.task.id]" class="sn-sublist">
                <div
                  v-for="sub in item.task.subtasks"
                  :key="sub.id"
                  class="sn-subrow"
                  :class="{ done: sub.done }"
                  role="checkbox"
                  :aria-checked="sub.done"
                  tabindex="0"
                  @click.stop="toggleSubDone(item.task.id, sub.id)"
                  @keydown.space.prevent="toggleSubDone(item.task.id, sub.id)"
                >
                  <span class="sn-subcb" :class="{ on: sub.done }">
                    <svg v-if="sub.done" viewBox="0 0 12 12" width="9" height="9" fill="none" aria-hidden="true">
                      <path d="M2 6.2 4.7 9 10 3.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  </span>
                  <span class="sn-subt">{{ sub.title }}</span>
                </div>
              </div>
            </template>
          </div>
          <span class="sn-row-acts">
            <button
              class="sn-row-btn"
              data-tip="在清单中定位"
              :aria-label="`在清单中定位：${item.task.title}`"
              @click="locateTask(item)"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true">
                <circle cx="12" cy="12" r="6.5" /><path d="M12 2.8v3.2M12 18v3.2M2.8 12h3.2M18 12h3.2" />
              </svg>
            </button>
            <button
              class="sn-row-btn"
              data-tip="从便签移出"
              :aria-label="`从便签移出：${item.task.title}`"
              @click="removeFromNote(item)"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </span>
        </li>
      </ul>
      <div v-else class="sn-empty">
        <div class="sn-empty-ic">
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.2" />
            <path d="M5 6h6M5 8.5h6M5 11h3.5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" />
          </svg>
        </div>
        <b>便签里还没有任务</b>
        <span>在清单里点击任务右侧的便签图标，<br />把要盯的任务放进来</span>
      </div>

      <div v-if="chromeVisible" class="sn-foot">
        <span class="sn-foot-hint">点清单里任务右侧的便签图标增减</span>
        <button class="sn-pick" @click="pickInList">去清单选择</button>
      </div>

      <div v-if="toast" class="sn-toast">{{ toast }}</div>
    </div>
  </div>
</template>

<style scoped>
.sn-root {
  width: 100%;
  height: 100%;
  position: relative;
  background: transparent;
  /* 透明窗四周留 18px 给卡片阴影：圆角外是真正透明的，不会露出方形底色 */
  padding: 18px;
  overflow: hidden;
}
.sn-dust {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 30;
}
.sn-card {
  position: relative;
  display: flex;
  flex-direction: column;
  background: var(--paper);
  color: var(--ink);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  /* 整体透明度：由「更多 → 调整透明度」控制，下限 35% */
  opacity: var(--sn-opacity, 1);
  box-shadow: 0 6px 16px -5px rgba(10, 15, 22, 0.30), 0 2px 6px -2px rgba(10, 15, 22, 0.12);
}
:global(:root[data-theme='dark']) .sn-card {
  box-shadow: 0 6px 16px -5px rgba(0, 0, 0, 0.62), 0 2px 6px -2px rgba(0, 0, 0, 0.42);
}
/* 拖动中不做任何缩放：窗口尺寸保持不变 */
.sn-card.dragging {
  transition: none;
}
.sn-card.dissolving {
  opacity: 0;
  filter: blur(5px);
  transform: translate(22px, -9px) scale(1.015);
  pointer-events: none;
  transition: opacity 0.45s ease, filter 0.45s ease, transform 0.45s ease;
}
.sn-error { padding: 20px; font-size: 13px; color: var(--ink-3); }
/* 简洁模式：未悬停时只剩任务列表，上下留白收紧一点 */
.sn-card.compact:not(.peek) .sn-list { padding: 8px 8px; }
.sn-head, .sn-prog, .sn-foot { animation: snChromeIn 0.16s ease-out; }
@keyframes snChromeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}

.sn-head {
  flex-shrink: 0;
  display: flex; align-items: flex-start; gap: 9px;
  padding: 13px 11px 8px 14px;
  cursor: grab; touch-action: none; user-select: none;
}
.sn-card.dragging .sn-head { cursor: grabbing; }
.sn-grip {
  flex-shrink: 0; width: 10px; margin-top: 6px;
  display: grid; grid-template-columns: 1fr 1fr; gap: 2.6px; opacity: 0.5;
}
.sn-grip i { display: block; width: 3px; height: 3px; border-radius: 50%; background: var(--ink-2); }
.sn-titlewrap { flex: 1; min-width: 0; }
.sn-title {
  font-size: 14px; font-weight: 650; letter-spacing: -0.01em; line-height: 1.35;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: default;
}
.sn-sub {
  font-size: 10.5px; color: var(--ink-3); margin-top: 3px; line-height: 1.4;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sn-acts { display: flex; align-items: center; gap: 2px; flex-shrink: 0; margin: -2px -4px 0 0; }
.sn-btn {
  width: 28px; height: 28px;
  display: grid; place-items: center;
  border-radius: 7px; color: var(--ink-3); border: 0; background: transparent;
  cursor: pointer; outline: none;
  transition: background 0.14s, color 0.14s;
}
.sn-btn svg { width: 15px; height: 15px; display: block; }
.sn-btn:hover { background: var(--hover); color: var(--ink); }
.sn-btn:focus-visible, .sn-menu button:focus-visible, .sn-cb:focus-visible, .sn-row-btn:focus-visible, .sn-pick:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--ink) 35%, transparent); outline-offset: 1px;
}
.sn-btn.on, .sn-btn[aria-expanded='true'] { background: var(--canvas); color: var(--ink); }
.sn-btn.close:hover { background: var(--danger); color: #fff; }
.pin-slash { opacity: 0; transition: opacity 0.15s; }
.pinbtn:not(.on) .pin-slash { opacity: 1; }

.sn-input {
  width: 100%; height: 24px; padding: 0 5px; margin-left: -5px;
  border: 1px solid var(--ink-3); border-radius: 6px;
  background: var(--paper); color: var(--ink);
  font-family: var(--font-sans); font-size: 14px; font-weight: 650; outline: none;
}
.sn-input:focus { border-color: var(--ink); }

.sn-prog { flex-shrink: 0; padding: 2px 16px 9px; }
.sn-prog-meta {
  display: flex; justify-content: space-between; align-items: baseline;
  font-size: 11px; color: var(--ink-3); margin-bottom: 6px;
}
.sn-prog-meta b { color: var(--ink); font-weight: 600; font-size: 11.5px; }
.sn-bar { height: 3px; border-radius: 3px; background: var(--line-soft); overflow: hidden; }
.sn-bar i { display: block; height: 100%; border-radius: 3px; background: var(--ink); transition: width 0.45s cubic-bezier(0.22, 1, 0.36, 1); }

.sn-list { list-style: none; margin: 0; padding: 2px 8px 6px; max-height: 360px; overflow: auto; }
.sn-list::-webkit-scrollbar { width: 6px; }
.sn-list::-webkit-scrollbar-thumb { background: var(--line); border-radius: 6px; }
.sn-row {
  display: flex; align-items: flex-start; gap: 9px;
  padding: 8px 8px; border-radius: 9px; transition: background 0.14s;
}
.sn-row:hover { background: var(--hover); }
.sn-cb {
  flex-shrink: 0; width: 17px; height: 17px; margin-top: 1px;
  display: grid; place-items: center;
  border-radius: 50%; border: 1.5px solid var(--ink-4); background: transparent; color: var(--paper);
  cursor: pointer; transition: background 0.15s, border-color 0.15s;
}
.sn-cb:hover { border-color: var(--ink-2); }
.sn-cb.on { background: var(--ink); border-color: var(--ink); }
.sn-row-c { flex: 1; min-width: 0; }
.sn-row-t { display: block; font-size: 13px; color: var(--ink); line-height: 1.45; word-break: break-word; }
.sn-row-m {
  display: block; font-size: 10.5px; color: var(--ink-3); margin-top: 2px; line-height: 1.4;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sn-row.done .sn-row-t { color: var(--ink-4); text-decoration: line-through; text-decoration-color: var(--ink-4); }
.sn-row.done .sn-row-m { opacity: 0.6; }

/* 子任务：便签行内可展开，点标题前的圆点勾选 */
.sn-subtog {
  display: inline-flex; align-items: center; gap: 3px;
  margin-top: 5px; padding: 0 6px 0 2px; height: 20px;
  border: 0; border-radius: 5px; background: transparent;
  font-family: var(--font-sans); font-size: 10.5px; color: var(--ink-3);
  cursor: pointer; transition: background 0.12s, color 0.12s;
}
.sn-subtog:hover { background: var(--active); color: var(--ink-2); }
.sn-subtog .ar { width: 10px; height: 10px; display: block; transition: transform 0.16s ease; }
.sn-subtog.open .ar { transform: rotate(90deg); }
.sn-subtog.open { color: var(--ink-2); }
.sn-sublist {
  margin-top: 4px; padding: 2px 0 2px 2px;
  border-left: 1px solid var(--line);
  display: flex; flex-direction: column; gap: 1px;
}
.sn-subrow {
  display: flex; align-items: flex-start; gap: 7px;
  padding: 3px 4px; border-radius: 6px;
  cursor: pointer; transition: background 0.12s;
}
.sn-subrow:hover { background: var(--hover); }
.sn-subrow:focus-visible { outline: 2px solid color-mix(in srgb, var(--ink) 35%, transparent); outline-offset: -2px; }
.sn-subcb {
  flex-shrink: 0; width: 13px; height: 13px; margin-top: 2px;
  display: grid; place-items: center;
  border-radius: 50%; border: 1.4px solid var(--ink-4); background: transparent; color: var(--paper);
  transition: background 0.14s, border-color 0.14s;
}
.sn-subrow:hover .sn-subcb { border-color: var(--ink-2); }
.sn-subcb.on { background: var(--ink); border-color: var(--ink); }
.sn-subt { flex: 1; min-width: 0; font-size: 11.5px; color: var(--ink-2); line-height: 1.5; word-break: break-word; }
.sn-subrow.done .sn-subt { color: var(--ink-4); text-decoration: line-through; text-decoration-color: var(--ink-4); }
.sn-row-acts { display: flex; align-items: center; gap: 1px; flex-shrink: 0; opacity: 0; transition: opacity 0.12s; }
.sn-row:hover .sn-row-acts, .sn-row:focus-within .sn-row-acts { opacity: 1; }
@media (hover: none) { .sn-row-acts { opacity: 0.55; } }
.sn-row-btn {
  width: 24px; height: 24px; display: grid; place-items: center;
  border-radius: 6px; color: var(--ink-3); border: 0; background: transparent;
  cursor: pointer; transition: background 0.12s, color 0.12s;
}
.sn-row-btn svg { width: 13px; height: 13px; display: block; }
.sn-row-btn:hover { background: var(--active); color: var(--ink); }

.sn-empty { padding: 20px 22px 22px; text-align: center; }
.sn-empty-ic {
  width: 34px; height: 34px; margin: 0 auto 10px;
  border-radius: 10px; background: var(--canvas);
  display: grid; place-items: center; color: var(--ink-3);
}
.sn-empty-ic svg { width: 18px; height: 18px; display: block; }
.sn-empty b { display: block; font-size: 12.5px; font-weight: 600; color: var(--ink-2); }
.sn-empty span { display: block; margin-top: 5px; font-size: 11.5px; color: var(--ink-3); line-height: 1.6; }

.sn-foot {
  flex-shrink: 0; margin-top: 2px;
  padding: 7px 10px 8px 14px;
  border-top: 1px solid var(--line-soft);
  display: flex; align-items: center; gap: 8px;
}
.sn-foot-hint {
  flex: 1; min-width: 0; font-size: 11px; color: var(--ink-3); line-height: 1.4;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sn-pick {
  flex-shrink: 0; height: 24px; padding: 0 8px;
  border: 1px solid var(--line); border-radius: 6px;
  background: var(--paper); color: var(--ink-3);
  font-family: var(--font-sans); font-size: 11px; cursor: pointer;
  transition: border-color 0.14s, color 0.14s, background 0.14s;
}
.sn-pick:hover { border-color: var(--ink-3); color: var(--ink); background: var(--hover); }

.sn-menu {
  position: absolute; top: 46px; right: 10px; z-index: 20;
  width: 196px; padding: 5px;
  border-radius: 12px; border: 1px solid var(--line);
  background: var(--paper);
  box-shadow: 0 20px 44px -16px rgba(10, 15, 22, 0.38), 0 6px 14px -8px rgba(10, 15, 22, 0.20);
  transform-origin: top right;
  animation: snPmIn 0.14s ease-out;
}
@keyframes snPmIn {
  from { opacity: 0; transform: scale(0.95) translateY(-4px); }
  to { opacity: 1; transform: none; }
}
:global(:root[data-theme='dark']) .sn-menu {
  box-shadow: 0 20px 44px -14px rgba(0, 0, 0, 0.72), 0 6px 14px -8px rgba(0, 0, 0, 0.5);
}
/* 菜单项：干净列表项，显式去掉按钮默认边框与外观，避免出现逐项描边 */
.sn-menu button {
  display: flex; align-items: center; gap: 9px;
  width: 100%; height: 32px; padding: 0 9px;
  border: 0; outline: 0;
  -webkit-appearance: none; appearance: none;
  border-radius: 8px; background: transparent; box-shadow: none;
  font-family: var(--font-sans); font-size: 12.5px; color: var(--ink);
  text-align: left; cursor: pointer;
  transition: background 0.12s, color 0.12s;
}
.sn-menu button svg { width: 14px; height: 14px; flex-shrink: 0; color: var(--ink-3); }
.sn-menu button svg.sn-check { margin-left: auto; width: 13px; height: 13px; color: var(--ink); }
.sn-menu button:hover:not(:disabled) { background: var(--hover); }
.sn-menu button:active:not(:disabled) { background: var(--active); }
.sn-menu button:disabled { opacity: 0.36; cursor: default; }
.sn-menu button.danger { color: var(--danger-ink); }
.sn-menu button.danger svg { color: var(--danger-ink); }
.sn-menu .sn-opt-toggle.open { background: var(--hover); }
.sn-k {
  margin-left: auto;
  font-family: var(--font-mono); font-size: 10.5px; color: var(--ink-4);
  font-variant-numeric: tabular-nums;
}
.sn-sep { height: 1px; margin: 4px 8px; background: var(--line-soft); }

/* 更多 → 调整透明度：背景色板 + 整体不透明度滑块 */
.sn-opts {
  margin: 2px 4px 4px; padding: 8px 8px 9px;
  border-radius: 9px;
  background: var(--canvas);
  border: 1px solid var(--line-soft);
}
.sn-opts-h {
  display: flex; align-items: baseline; justify-content: space-between;
  font-size: 10.5px; color: var(--ink-3); margin-bottom: 6px;
}
.sn-opts-h b {
  font-family: var(--font-mono); font-size: 10.5px; font-weight: 500;
  color: var(--ink-2); font-variant-numeric: tabular-nums;
}
.sn-swatches {
  display: grid; grid-template-columns: repeat(5, 24px); gap: 6px;
  margin-bottom: 10px;
}
.sn-menu .sn-swatch {
  width: 24px; height: 24px; padding: 0; gap: 0;
  display: grid; place-items: center;
  border-radius: 7px; border: 1px solid var(--line);
  background: var(--paper);
  cursor: pointer;
  transition: transform 0.12s ease, box-shadow 0.12s ease;
}
.sn-menu .sn-swatch:hover:not(:disabled) { transform: scale(1.08); }
.sn-menu .sn-swatch.on {
  box-shadow: 0 0 0 1.5px var(--paper), 0 0 0 3px var(--ink);
}
.sn-menu .sn-swatch svg { width: 14px; height: 14px; color: var(--ink-3); }
.sn-range {
  -webkit-appearance: none; appearance: none;
  display: block; width: 100%; height: 18px; margin: 0 0 4px;
  background: transparent; cursor: pointer;
}
.sn-range::-webkit-slider-runnable-track {
  height: 3px; border-radius: 3px;
  background: color-mix(in srgb, var(--ink) 18%, transparent);
}
.sn-range::-webkit-slider-thumb {
  -webkit-appearance: none; appearance: none;
  width: 13px; height: 13px; margin-top: -5px;
  border-radius: 50%; border: 0;
  background: var(--ink);
  box-shadow: 0 1px 3px rgba(10, 15, 22, 0.35);
  cursor: pointer;
}
.sn-range:focus-visible { outline: 2px solid color-mix(in srgb, var(--ink) 35%, transparent); outline-offset: 2px; border-radius: 4px; }
.sn-opts-tip { font-size: 10px; color: var(--ink-4); line-height: 1.4; }

.sn-toast {
  position: absolute; left: 50%; bottom: 46px; transform: translateX(-50%);
  z-index: 25; max-width: calc(100% - 24px);
  padding: 7px 12px; border-radius: 999px;
  background: var(--ink); color: var(--paper);
  font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  pointer-events: none;
  box-shadow: 0 10px 24px -10px rgba(10, 15, 22, 0.55);
}
</style>
