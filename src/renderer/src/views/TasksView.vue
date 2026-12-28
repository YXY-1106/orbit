<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import DatePicker from '../components/DatePicker.vue'
import Select from '../components/Select.vue'
import type { SelectOption } from '../components/Select.vue'
import { allGoals, loadGoals } from '../stores/goals'
import * as P from '../stores/pomodoro'
import * as T from '../stores/tasks'
import { tasks } from '../stores/tasks'
import {
  loadTasks,
  persist,
  schedulePersist,
  flushPersist,
  toggleSubOpen,
  updateTask
} from '../stores/tasks'
import type { RepeatRule, StickyNoteFile, Task, TaskPriority, TaskStatus, TaskTrashEntry } from '../../../shared/types'
import { useKeyCommand } from '../composables/useKeymap'

/**
 * 清单（v3.0）：左栏分组/清单，中栏列表/看板/时间线，右栏任务详情。
 * 页面结构与类名严格对齐 ui.html，样式在 styles/tasks.css。
 */

const emit = defineEmits<{ (e: 'navigate', key: string): void }>()

/* ------------------------------------------------------------------
   渲染数据
   ------------------------------------------------------------------ */

const items = computed(() => T.visibleItems(false))
const boardItems = computed(() => T.visibleItems(true))
const buckets = computed(() => T.groupBuckets())
const grouped = computed(() => T.groupedItems(items.value))
const selected = computed(() => T.findTask(tasks.selectedId))
const tagOptions = computed(() => T.allTags())
const goalOptions = computed(() => allGoals())

/** 某任务累计专注（按 taskId 统计番茄钟记录；旧记录没有 taskId 不计入） */
function focusStats(taskId: string): { count: number; minutes: number } {
  let count = 0
  let minutes = 0
  for (const r of P.pm.records) {
    if (r.taskId === taskId) {
      count += 1
      minutes += r.minutes
    }
  }
  return { count, minutes }
}

const detailFocus = computed(() => (detailTask.value ? focusStats(detailTask.value.id) : null))

/** 从任务详情直接开始专注：绑定任务、跳到番茄钟并计时 */
function startFocus(task: Task): void {
  P.selectTask(task.id)
  emit('navigate', 'pomodoro')
  if (P.pm.state.mode === 'focus') {
    if (!P.pm.state.running) P.start()
  } else {
    P.setMode('focus', true)
  }
}

/* ------------------------------------------------------------------
   多选与批量操作
   ------------------------------------------------------------------ */

const checkedIds = ref<string[]>([])
let lastCheckedId: string | null = null

function isChecked(id: string): boolean {
  return checkedIds.value.includes(id)
}

function toggleChecked(id: string, e?: MouseEvent): void {
  const ids = items.value.map((i) => i.task.id)
  if (e?.shiftKey && lastCheckedId) {
    const a = ids.indexOf(lastCheckedId)
    const b = ids.indexOf(id)
    if (a >= 0 && b >= 0) {
      const [lo, hi] = a < b ? [a, b] : [b, a]
      checkedIds.value = [...new Set([...checkedIds.value, ...ids.slice(lo, hi + 1)])]
      lastCheckedId = id
      return
    }
  }
  if (checkedIds.value.includes(id)) checkedIds.value = checkedIds.value.filter((x) => x !== id)
  else checkedIds.value = [...checkedIds.value, id]
  lastCheckedId = id
}

function checkAll(): void {
  checkedIds.value = items.value.map((i) => i.task.id)
}

function clearChecked(): void {
  checkedIds.value = []
  lastCheckedId = null
}

const moveTargetOptions = computed<SelectOption[]>(() => [
  { value: '', label: '移动到清单…' },
  ...tasks.lists.map((l) => ({ value: l.id, label: l.name }))
])

async function batchStatus(status: TaskStatus): Promise<void> {
  const n = await T.batchSetStatus(checkedIds.value, status)
  showToast(status === 'done' ? `已完成 ${n} 项` : `已设为未开始 ${n} 项`)
  clearChecked()
}

async function batchDue(offset: number): Promise<void> {
  const due = T.shiftISO(offset)
  const n = await T.batchSetDue(checkedIds.value, due)
  showToast(offset === 0 ? `已把 ${n} 项设为今天` : `已把 ${n} 项顺延到 ${T.shortDate(due)}`)
  clearChecked()
}

async function batchMove(listId: string): Promise<void> {
  if (!listId) return
  const n = await T.batchMoveToList(checkedIds.value, listId)
  showToast(`已移动 ${n} 项`)
  clearChecked()
}

async function batchDelete(): Promise<void> {
  const n = await T.batchRemove(checkedIds.value)
  showToast(`已删除 ${n} 项，可在回收站找回`)
  clearChecked()
}

/* ------------------------------------------------------------------
   今日规划：待安排（无日期任务）
   ------------------------------------------------------------------ */

const unscheduled = computed(() => {
  if (tasks.view !== 'today' || tasks.mode !== 'list') return []
  return T.allItems()
    .filter(
      (i) =>
        i.task.status !== 'done' && !i.task.archived && !i.task.due && !i.task.scheduled
    )
    .slice(0, 40)
})

async function planTask(id: string, offset: number): Promise<void> {
  await updateTask(id, { due: T.shiftISO(offset) }, true)
  showToast(offset === 0 ? '已安排到今天' : '已安排到明天')
}

/* ------------------------------------------------------------------
   归档 / 依赖 / 清单模板
   ------------------------------------------------------------------ */

async function archiveOld(): Promise<void> {
  const n = await T.archiveCompletedBefore(30)
  showToast(n ? `已归档 ${n} 条 30 天前完成的任务` : '没有 30 天前完成的任务')
}

const blockerOptions = computed<SelectOption[]>(() => {
  const selfId = detailTask.value?.id
  return [
    { value: '', label: '无前置任务' },
    ...T.allItems()
      .filter(
        (i) =>
          i.task.id !== selfId &&
          i.task.status !== 'done' &&
          !i.task.archived
      )
      .map((i) => ({ value: i.task.id, label: `${i.list.name} · ${i.task.title}` }))
  ]
})

const listTemplate = ref<T.ListTemplate>('blank')

function onTemplatePick(v: string): void {
  listTemplate.value = v as T.ListTemplate
}

/* ------------------------------------------------------------------
   统计复盘
   ------------------------------------------------------------------ */

const statsModal = ref(false)

function openStats(): void {
  statsModal.value = true
}

const stats = computed(() => {
  const all = T.allItems()
  const active = all.filter((i) => i.task.status !== 'done' && !i.task.archived)
  const done = all.filter((i) => i.task.status === 'done' && !i.task.archived)
  const overdue = active.filter((i) => !!i.task.due && i.task.due < T.todayISO())
  const days: { key: string; label: string; count: number }[] = []
  for (let n = 13; n >= 0; n--) {
    const key = T.shiftISO(-n)
    days.push({
      key,
      label: key.slice(5),
      count: done.filter((i) => i.task.doneAt === key).length
    })
  }
  const maxDay = Math.max(1, ...days.map((d) => d.count))
  const lists = tasks.lists
    .map((l) => {
      const total = l.tasks.filter((t) => !t.archived).length
      const d = l.tasks.filter((t) => t.status === 'done' && !t.archived).length
      return {
        id: l.id,
        name: l.name,
        total,
        done: d,
        active: total - d,
        rate: total ? Math.round((d / total) * 100) : 0
      }
    })
    .filter((x) => x.total > 0)
    .sort((a, b) => b.total - a.total)
  const taskIds = new Set(all.map((i) => i.task.id))
  let focusMin = 0
  let focusCount = 0
  for (const r of P.pm.records) {
    if (r.taskId && taskIds.has(r.taskId)) {
      focusMin += r.minutes
      focusCount += 1
    }
  }
  const estimateMin = all
    .filter((i) => !i.task.archived && i.task.estimate)
    .reduce((sum, i) => sum + (i.task.estimate || 0), 0)
  const total = active.length + done.length
  const doneRate = total ? Math.round((done.length / total) * 100) : 0
  return {
    active: active.length,
    done: done.length,
    overdue: overdue.length,
    days,
    maxDay,
    lists,
    focusMin,
    focusCount,
    estimateMin,
    doneRate
  }
})

function fmtMinutes(min: number): string {
  if (!min) return '0 分钟'
  if (min < 60) return `${min} 分钟`
  const h = Math.floor(min / 60)
  const m = min % 60
  return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`
}

async function exportIcs(range: '30d' | 'all'): Promise<void> {
  const res = await window.orbit.tasks.exportIcs(range)
  if (res.canceled) return
  if (res.ok) showToast(`已导出日历：${res.path}`)
  else showToast(res.error || '导出失败')
}

/* ------------------------------------------------------------------
   每日提醒设置
   ------------------------------------------------------------------ */

const reminderModal = ref(false)
const reminderEnabled = ref(false)
const reminderTime = ref('09:00')

const reminderTimeOptions = computed<SelectOption[]>(() => {
  const base = ['07:00', '08:00', '09:00', '10:00', '12:00', '14:00', '18:00', '20:00', '21:00', '22:00']
  const all = base.includes(reminderTime.value) ? base : [...base, reminderTime.value].sort()
  return all.map((t) => ({ value: t, label: t }))
})

async function openReminder(): Promise<void> {
  try {
    const s = await window.orbit.settings.get()
    reminderEnabled.value = s.taskReminder?.enabled === true
    reminderTime.value = s.taskReminder?.time || '09:00'
  } catch {
    reminderEnabled.value = false
    reminderTime.value = '09:00'
  }
  reminderModal.value = true
}

async function saveReminder(): Promise<void> {
  try {
    await window.orbit.settings.set({
      taskReminder: { enabled: reminderEnabled.value, time: reminderTime.value }
    })
    reminderModal.value = false
    showToast(reminderEnabled.value ? `已开启每日 ${reminderTime.value} 清单提醒` : '已关闭每日清单提醒')
  } catch {
    showToast('保存提醒设置失败')
  }
}

/** 下拉框统一走全站 Select 组件，选项在这里一次性整理成 { value, label } */
const groupByOptions: SelectOption[] = [
  { value: 'list', label: '按清单' },
  { value: 'date', label: '按日期' },
  { value: 'priority', label: '按优先级' },
  { value: 'tag', label: '按标签' }
]
const sortOptions: SelectOption[] = [
  { value: 'due', label: '按截止' },
  { value: 'priority', label: '按优先级' },
  { value: 'title', label: '按标题' },
  { value: 'manual', label: '手动排序' }
]
const tagSelectOptions = computed<SelectOption[]>(() => [
  { value: '', label: '全部标签' },
  ...tagOptions.value.map((tag) => ({ value: tag, label: `#${tag}` }))
])
const prioFilterOptions: SelectOption[] = [
  { value: '', label: '全部优先级' },
  { value: 'high', label: 'P1 高' },
  { value: 'medium', label: 'P2 中' },
  { value: 'low', label: 'P3 低' }
]
const detailPrioOptions: SelectOption[] = [
  { value: '', label: '无优先级' },
  { value: 'high', label: 'P1 高' },
  { value: 'medium', label: 'P2 中' },
  { value: 'low', label: 'P3 低' }
]
const repeatOptions: SelectOption[] = [
  { value: '', label: '不重复' },
  { value: 'daily', label: '每天' },
  { value: 'weekdays', label: '工作日' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' }
]
const templateOptions: SelectOption[] = [
  { value: 'blank', label: '空白清单' },
  { value: 'exam', label: '考试周计划' },
  { value: 'habit', label: '每日习惯' },
  { value: 'chapter', label: '章节刷题' }
]

const goalSelectOptions = computed<SelectOption[]>(() => [
  { value: '', label: '未关联' },
  ...goalOptions.value.map((goal) => ({ value: goal.id, label: goal.name }))
])
const listGroupOptions = computed<SelectOption[]>(() => [
  { value: '', label: '未分组' },
  ...T.groupNames().map((g) => ({ value: g, label: g })),
  { value: '__new__', label: '＋ 新建分组…' }
])
const manageGroupOptions = computed<SelectOption[]>(() => [
  { value: '', label: '未分组' },
  ...T.groupNames().map((g) => ({ value: g, label: g }))
])
const title = computed(() => T.viewTitle())
const count = computed(() => items.value.length)
const hasFilter = computed(
  () => !!(tasks.q || tasks.filterTag || tasks.filterPrio || tasks.onlyOverdue)
)
const manualDrag = computed(() => tasks.sort === 'manual' && tasks.mode === 'list')

/** 左栏搜索：过滤清单，同时把没有命中的分组收起 */
const leftBuckets = computed(() => {
  const q = tasks.leftQ.trim().toLowerCase()
  return buckets.value
    .map((b) => ({
      ...b,
      lists: q ? b.lists.filter((l) => l.name.toLowerCase().includes(q)) : b.lists
    }))
    .filter((b) => (b.group ? (!q || b.lists.length > 0) : b.lists.length > 0))
})

function collapsedKey(group: string): string {
  return group || '__none'
}

/* ------------------------------------------------------------------
   提示 / 撤销
   ------------------------------------------------------------------ */

const toastText = ref('')
const undoAction = ref<(() => void) | null>(null)
let toastTimer = 0

function showToast(message: string, undo?: () => void): void {
  toastText.value = message
  undoAction.value = undo ?? null
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    toastText.value = ''
    undoAction.value = null
  }, undo ? 3200 : 2200)
}

function doUndo(): void {
  const fn = undoAction.value
  if (!fn) return
  fn()
  toastText.value = ''
  undoAction.value = null
  window.clearTimeout(toastTimer)
}

/* ------------------------------------------------------------------
   右键菜单
   ------------------------------------------------------------------ */

type CtxKind = 'add' | 'group' | 'list' | 'task'
interface CtxState {
  show: boolean
  x: number
  y: number
  kind: CtxKind
  id: string
  name: string
}
const ctx = ref<CtxState>({ show: false, x: 0, y: 0, kind: 'add', id: '', name: '' })

function openCtx(e: MouseEvent, kind: CtxKind, id = '', name = ''): void {
  e.preventDefault()
  e.stopPropagation()
  ctx.value = {
    show: true,
    x: Math.min(Math.max(8, e.clientX), window.innerWidth - 200),
    y: Math.min(e.clientY, window.innerHeight - 280),
    kind,
    id,
    name
  }
}

function closeCtx(): void {
  ctx.value.show = false
}

async function ctxAct(action: string): Promise<void> {
  const { kind, id, name } = ctx.value
  closeCtx()

  if (kind === 'add') {
    if (action === 'addlist') openListModal()
    if (action === 'addgroup') openGroupModal()
    return
  }
  if (kind === 'group') {
    if (action === 'newlist') openListModal({ group: name })
    else if (action === 'renamegroup') openGroupModal(name)
    else if (action === 'delgroup') {
      const res = await T.removeGroup(name)
      if (res) {
        showToast(
          `分组「${name || '未分组'}」已删除${res.affected.length ? `，${res.affected.length} 条清单移到未分组` : ''}`,
          async () => {
            await T.restoreGroup(name, res.affected)
          }
        )
      }
    }
    return
  }
  if (kind === 'list') {
    const list = T.findList(id)
    if (!list) return
    if (action === 'newlist') openListModal({ group: list.group })
    else if (action === 'pin') {
      await T.pinList(id, !list.pinned)
      showToast(list.pinned ? `「${list.name}」已置顶` : `「${list.name}」已取消置顶`)
    } else if (action === 'rename') startRename(id)
    else if (action === 'group') openListModal({ id })
    else if (action === 'manage') manageModal.value = true
    else if (action === 'dellist') {
      const res = await T.removeList(id)
      if (res) {
        showToast(`清单「${res.list.name}」已移至回收站`, async () => {
          await T.restoreList(res.list, res.index)
        })
      }
    }
    return
  }

  const found = T.findTask(id)
  if (!found) return
  if (action === 'open') tasks.selectedId = id
  else if (action === 'doing') await T.setTaskStatus(id, 'doing')
  else if (action === 'todo') await T.setTaskStatus(id, 'todo')
  else if (action === 'deltask') {
    const res = await T.removeTask(id)
    if (res) {
      showToast(`任务「${res.task.title}」已移至回收站`, async () => {
        await T.restoreTask(res)
      })
    }
  }
}

/* ------------------------------------------------------------------
   左栏交互
   ------------------------------------------------------------------ */

async function selectView(view: string): Promise<void> {
  T.setView(view)
}

function quickAddTo(listId: string): void {
  T.setView(`list:${listId}`)
  tasks.selectedId = null
  nextTick(() => addInput.value?.focus())
}

async function startRename(id: string): Promise<void> {
  const list = T.findList(id)
  if (!list) return
  delete tasks.collapsed[list.group || '__none']
  tasks.leftQ = ''
  tasks.renaming = id
  await nextTick()
  const input = document.querySelector<HTMLInputElement>('.tk-rname')
  input?.focus()
  input?.select()
}

async function finishRename(id: string, value: string, save: boolean): Promise<void> {
  if (tasks.renaming !== id) return
  tasks.renaming = null
  if (save && value.trim()) await T.renameList(id, value)
}

/* ------------------------------------------------------------------
   新建 / 换分组 弹窗
   ------------------------------------------------------------------ */

const listModal = ref(false)
const listEditId = ref<string | null>(null)
const listName = ref('')
const listGroup = ref('')
const listGroupNew = ref('')

function openListModal(opts: { id?: string; group?: string } = {}): void {
  listModal.value = true
  listEditId.value = opts.id ?? null
  const list = opts.id ? T.findList(opts.id) : null
  listName.value = list?.name ?? ''
  const names = T.groupNames()
  listGroup.value = opts.group !== undefined ? opts.group : (list?.group ?? '')
  if (listGroup.value && !names.includes(listGroup.value) && !list) {
    // 预置分组还没登记时也允许显示，保存时会自动补进名册
  }
  listGroupNew.value = ''
  if (!list) listTemplate.value = 'blank'
  void nextTick(() => {
    if (!list) nameInput.value?.focus()
  })
}

const nameInput = ref<HTMLInputElement | null>(null)

const isNewGroupOption = computed(() => listGroup.value === '__new__')

async function saveList(): Promise<void> {
  const group = isNewGroupOption.value ? listGroupNew.value.trim() : listGroup.value
  if (isNewGroupOption.value && !group) {
    showToast('先写新分组名称')
    return
  }
  if (listEditId.value) {
    const ok = await T.moveListToGroup(listEditId.value, group)
    if (ok) {
      listModal.value = false
      showToast(`已移到${group ? `「${group}」` : '未分组'}`)
    }
    return
  }
  const name = listName.value.trim()
  if (!name) {
    showToast('先写清单名称')
    nameInput.value?.focus()
    return
  }
  const created = await T.createList(name, group)
  if (created) {
    const tpl = listTemplate.value
    const added = await T.applyListTemplate(created.id, tpl)
    listTemplate.value = 'blank'
    listModal.value = false
    showToast(
      `已新建清单「${name}」${group ? `，归入「${group}」` : ''}${added ? `，预置 ${added} 条模板任务` : ''}`
    )
  }
}

/* ------------------------------------------------------------------
   新建 / 重命名分组弹窗
   ------------------------------------------------------------------ */

const groupModal = ref(false)
const groupEditName = ref<string | null>(null)
const groupName = ref('')

function openGroupModal(name?: string): void {
  groupModal.value = true
  groupEditName.value = name ?? null
  groupName.value = name ?? ''
  void nextTick(() => groupNameInput.value?.focus())
}
const groupNameInput = ref<HTMLInputElement | null>(null)

async function saveGroup(): Promise<void> {
  const value = groupName.value.trim()
  if (!value) {
    showToast('先写分组名称')
    return
  }
  if (value === '未分组') {
    showToast('「未分组」是保留名，换个名字吧')
    return
  }
  if (groupEditName.value != null) {
    const ok = await T.renameGroup(groupEditName.value, value)
    if (!ok) {
      showToast('分组已存在或名称无效')
      return
    }
    showToast(`分组已改名为「${value}」`)
  } else {
    const ok = await T.createGroup(value)
    if (!ok) {
      showToast('分组已存在')
      return
    }
    showToast(`已新建分组「${value}」`)
  }
  groupModal.value = false
}

/* ------------------------------------------------------------------
   管理清单弹窗
   ------------------------------------------------------------------ */

const manageModal = ref(false)
const manageBuckets = computed(() => T.groupBuckets().filter((b) => b.group || b.lists.length))

async function manageRename(id: string, e: Event): Promise<void> {
  const input = e.target as HTMLInputElement
  const list = T.findList(id)
  if (!list) return
  const value = input.value.trim()
  if (!value) {
    input.value = list.name
    return
  }
  if (value !== list.name) await T.renameList(id, value)
}

async function manageGroupChange(id: string, value: string): Promise<void> {
  await T.moveListToGroup(id, value)
}

async function manageDelete(id: string): Promise<void> {
  const res = await T.removeList(id)
  if (res) {
    showToast(`清单「${res.list.name}」已移至回收站`, async () => {
      await T.restoreList(res.list, res.index)
    })
  }
}

async function manageRenameGroup(oldName: string, e: Event): Promise<void> {
  const input = e.target as HTMLInputElement
  const value = input.value.trim()
  if (value === oldName) return
  if (!value || value === '未分组') {
    input.value = oldName
    showToast('「未分组」是保留名，换个名字吧')
    return
  }
  const ok = await T.renameGroup(oldName, value)
  if (!ok) input.value = oldName
  else showToast(value ? `分组已改为「${value}」` : '该分组已改为「未分组」')
}

/* ------------------------------------------------------------------
   任务列表 / 看板 / 时间线
   ------------------------------------------------------------------ */

const addText = ref('')
const addInput = ref<HTMLInputElement | null>(null)
const searchInput = ref<HTMLInputElement | null>(null)
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

const addPreview = computed(() => {
  const raw = addText.value.trim()
  if (!raw) return null
  const p = T.parseQuickInput(raw)
  const parts: string[] = []
  if (p.title !== raw) parts.push(`标题「${p.title}」`)
  if (p.priority) parts.push(T.PRIO_TEXT[p.priority])
  if (p.estimate) parts.push(`${p.estimate} 分钟`)
  if (p.remindAt) parts.push(`提醒 ${T.fmtRemind(p.remindAt)}`)
  if (p.due) parts.push(`截止 ${T.shortDate(p.due)}`)
  for (const tag of p.tags) parts.push(`#${tag}`)
  return parts.length ? parts.join(' · ') : null
})

async function addTask(): Promise<void> {
  const raw = addText.value.trim()
  if (!raw) return
  if (tasks.view === 'done') return
  const parsed = T.parseQuickInput(raw)
  const created = await T.addTask(raw)
  if (!created) {
    showToast('先写任务标题')
    return
  }
  addText.value = ''
  const autoDue = (tasks.view === 'today' || tasks.view === 'week') && !parsed.due
  const remindTip = parsed.remindAt ? `，提醒 ${T.fmtRemind(parsed.remindAt)}` : ''
  showToast(`已添加到「${T.targetList().name}」${autoDue ? '，截止今天' : ''}${remindTip}`)
}

function metaOf(task: Task): string[] {
  // 读一下 clockTick：到点后靠它触发的重渲染把「已到点」刷出来，否则要等别的交互才更新
  void clockTick.value
  const out: string[] = []
  const today = T.todayISO()
  if (task.due) {
    const over = task.due < today && task.status !== 'done'
    out.push(`${over ? '逾期' : '截止'} ${T.shortDate(task.due)}`)
  }
  if (task.remindAt && task.status !== 'done') {
    out.push(`提醒 ${T.fmtRemind(task.remindAt)}${T.isRemindPassed(task) ? ' 已到点' : ''}`)
  }
  if (task.scheduled && task.scheduled !== task.due) out.push(`计划 ${T.shortDate(task.scheduled)}`)
  if (task.priority) out.push(T.PRIO_LABEL[task.priority])
  if (task.estimate) {
    out.push(task.estimate >= 60 ? `${(task.estimate / 60).toFixed(1).replace('.0', '')}h` : `${task.estimate}m`)
  }
  if (task.tags.length) out.push(...task.tags.map((g) => `#${g}`))
  if (task.subtasks.length) {
    out.push(`子任务 ${task.subtasks.filter((s) => s.done).length}/${task.subtasks.length}`)
  }
  if (task.repeat) out.push(T.REPEAT_LABEL[task.repeat])
  if (task.blockedBy) {
    const blocker = T.findTask(task.blockedBy)
    if (blocker && blocker.task.status !== 'done') out.push(`等待「${blocker.task.title}」`)
  }
  if (task.archived) out.push('已归档')
  if (task.status === 'doing') out.push('进行中')
  if (task.status === 'done' && task.doneAt) out.push(`完成 ${T.shortDate(task.doneAt)}`)
  return out
}

function isHalf(task: Task): boolean {
  return (
    task.status !== 'done' &&
    task.subtasks.length > 0 &&
    task.subtasks.some((s) => s.done)
  )
}

async function toggleDone(task: Task): Promise<void> {
  const wasDone = task.status === 'done'
  const prev = task.status
  if (!wasDone) {
    const blocker = T.blockerOf(task)
    if (blocker) {
      showToast(`先完成前置任务「${blocker.title}」`)
      return
    }
  }
  const ok = await T.toggleTask(task.id)
  if (!ok) return
  if (!wasDone) {
    showToast(`已完成「${task.title}」`, async () => {
      await updateTask(task.id, { status: prev }, true)
      // 周期任务完成时自动生成了下一次：撤销完成要把它一并收回
      await T.undoSpawnedNext(task.id)
    })
  }
}

/* ---------- 手动拖拽排序 ---------- */

const dragId = ref<string | null>(null)
const dropTarget = ref<{ id: string; after: boolean } | null>(null)

function onDragStart(e: DragEvent, id: string): void {
  dragId.value = id
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', id)
  }
}

function onDragOver(e: DragEvent, id: string): void {
  if (!dragId.value || dragId.value === id) return
  e.preventDefault()
  const row = e.currentTarget as HTMLElement
  const rect = row.getBoundingClientRect()
  dropTarget.value = { id, after: e.clientY > rect.top + rect.height / 2 }
}

function onDrop(e: DragEvent, id: string): void {
  e.preventDefault()
  const from = dragId.value
  if (!from || from === id) return
  const after = dropTarget.value?.after ?? false
  void T.moveTask(from, id, after)
  dragId.value = null
  dropTarget.value = null
}

function onDragEnd(_e?: DragEvent): void {
  dragId.value = null
  dropTarget.value = null
}

/* ---------- 桌面置顶便签（独立便签，从清单挑选任务放进去） ---------- */

const noteFile = ref<StickyNoteFile | null>(null)
const noteOpen = ref(false)
const locateIds = ref<string[]>([])
/** 单条定位（高亮脉冲）还是多条定位（柔和底色，不画粗框） */
const locateOne = ref(false)
const notePulse = ref(false)
let locateTimer = 0
let pulseTimer = 0

const noteIds = computed(() => new Set(noteFile.value?.taskIds ?? []))
/** 已选任务里仍然存在的数量（任务被删 / 归档后不计数） */
const noteTaskCount = computed(() => {
  let n = 0
  for (const id of noteIds.value) {
    const found = T.findTask(id)
    if (found && !found.task.archived) n += 1
  }
  return n
})

function isInNote(id: string): boolean {
  return noteIds.value.has(id)
}

async function loadStickyState(): Promise<void> {
  try {
    const file = await window.orbit.sticky.load()
    noteFile.value = file
    noteOpen.value = await window.orbit.sticky.isOpen()
  } catch {
    // 工作区未打开时忽略，清单页本身会显示空状态
  }
}

async function toggleStickyWindow(): Promise<void> {
  if (noteOpen.value) {
    window.orbit.sticky.close()
    noteOpen.value = false
    return
  }
  const ok = await window.orbit.sticky.open()
  if (ok) noteOpen.value = true
}

/** 清单行尾的便签开关：把任务加入 / 移出桌面便签 */
async function toggleNoteTask(task: Task): Promise<void> {
  const cur = noteFile.value
  if (!cur) return
  const has = cur.taskIds.includes(task.id)
  const taskIds = has ? cur.taskIds.filter((x) => x !== task.id) : [...cur.taskIds, task.id]
  const saved = await window.orbit.sticky.update({ taskIds })
  noteFile.value = saved
  if (has) {
    showToast(`已从便签移出「${task.title}」`)
  } else {
    showToast(`「${task.title}」已加入桌面便签`)
    if (!noteOpen.value) {
      const ok = await window.orbit.sticky.open()
      if (ok) noteOpen.value = true
    }
  }
}

function applyLocate(ids: string[]): void {
  const valid = ids.filter((id) => !!T.findTask(id))
  if (!valid.length) return
  T.setMode('list')
  if (valid.length === 1) {
    const item = T.findTask(valid[0])!
    T.setView(`list:${item.list.id}`)
    tasks.selectedId = item.task.id
    showToast(`已在清单中定位到「${item.task.title}」`)
  } else {
    tasks.q = ''
    tasks.filterTag = ''
    tasks.filterPrio = ''
    tasks.onlyOverdue = false
    T.setView('all')
    showToast(`已在清单中高亮 ${valid.length} 项便签任务`)
  }
  locateIds.value = valid
  locateOne.value = valid.length === 1
  window.clearTimeout(locateTimer)
  locateTimer = window.setTimeout(() => {
    locateIds.value = []
    locateOne.value = false
  }, 1600)
}

function pulsePickButtons(): void {
  notePulse.value = true
  window.clearTimeout(pulseTimer)
  pulseTimer = window.setTimeout(() => (notePulse.value = false), 2100)
  showToast('在清单里点任务右侧的便签图标，加入 / 移出桌面便签')
}

/* ---------- 看板拖拽改状态 ---------- */

const boardDragId = ref<string | null>(null)
const boardOver = ref<string | null>(null)

function onBoardDragStart(e: DragEvent, id: string): void {
  boardDragId.value = id
  e.dataTransfer?.setData('text/plain', id)
}
async function onBoardDrop(e: DragEvent, status: TaskStatus): Promise<void> {
  e.preventDefault()
  boardOver.value = null
  const id = boardDragId.value
  if (!id) return
  await T.setTaskStatusByDrop(id, status)
  boardDragId.value = null
}

/* ---------- 时间线 ---------- */

interface TimelineCol {
  key: string
  label: string
  sub: string
  items: T.TaskItem[]
  today?: boolean
  past?: boolean
}
const timeline = computed<TimelineCol[]>(() => {
  const all = boardItems.value
  const today = T.todayISO()
  const last = T.shiftISO(11)
  const cols: TimelineCol[] = []
  // 时间线落点：有截止看截止，没有截止看计划日期
  const when = (t: Task): string | null => t.due || t.scheduled
  const overdue = all.filter((i) => {
    const d = when(i.task)
    return d && d < today && i.task.status !== 'done'
  })
  if (overdue.length) cols.push({ key: 'over', label: '逾期', sub: `${overdue.length} 项`, items: overdue, past: true })
  for (let n = 0; n < 12; n++) {
    const iso = T.shiftISO(n)
    const d = new Date()
    d.setDate(d.getDate() + n)
    cols.push({
      key: iso,
      label: T.shortDate(iso),
      sub: n === 0 ? '今天' : WEEK[d.getDay()],
      items: all.filter((i) => when(i.task) === iso),
      today: n === 0
    })
  }
  const later = all.filter((i) => {
    const d = when(i.task)
    return !!d && d > last
  })
  if (later.length) cols.push({ key: 'later', label: '更晚', sub: `${later.length} 项`, items: later })
  const nodate = all.filter((i) => !when(i.task))
  if (nodate.length) cols.push({ key: 'none', label: '无日期', sub: `${nodate.length} 项`, items: nodate })
  return cols
})

/* ---------- 看板：已完成列默认只显示近 7 天，避免长期使用后无限膨胀 ---------- */

const showAllDone = ref(false)
const DONE_RECENT_DAYS = 7

const boardColumns = computed(() => {
  const all = boardItems.value
  const doneAll = all.filter((i) => i.task.status === 'done')
  const cutoff = T.shiftISO(-(DONE_RECENT_DAYS - 1))
  const doneRecent = doneAll.filter((i) => (i.task.doneAt || '') >= cutoff)
  return [
    {
      key: 'todo' as TaskStatus,
      label: '未开始',
      items: all.filter((i) => i.task.status === 'todo'),
      total: 0
    },
    {
      key: 'doing' as TaskStatus,
      label: '进行中',
      items: all.filter((i) => i.task.status === 'doing'),
      total: 0
    },
    {
      key: 'done' as TaskStatus,
      label: '已完成',
      items: showAllDone.value ? doneAll : doneRecent,
      total: doneAll.length
    }
  ]
})

/* ------------------------------------------------------------------
   回收站
   ------------------------------------------------------------------ */

const trashModal = ref(false)

function openTrash(): void {
  trashModal.value = true
  void T.loadTrash(true)
}

async function restoreTrashEntry(entry: TaskTrashEntry): Promise<void> {
  const ok = await T.restoreFromTrash(entry)
  if (ok) showToast(`已恢复「${entry.label}」`)
}

async function clearTrash(): Promise<void> {
  await T.clearTaskTrash()
  showToast('回收站已清空')
}

function trashTime(ts: number): string {
  const d = new Date(ts)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

/* ------------------------------------------------------------------
   详情面板
   ------------------------------------------------------------------ */

const detailTask = computed(() => selected.value?.task ?? null)
const detailList = computed(() => selected.value?.list ?? null)
const subDraft = ref('')
const noteEl = ref<HTMLTextAreaElement | null>(null)

/** 备注随内容长高：空的时候只占一小块，长文自动撑开 */
function growNote(): void {
  const el = noteEl.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.max(64, el.scrollHeight + 2)}px`
}

async function setStatus(status: TaskStatus): Promise<void> {
  if (!detailTask.value) return
  if (status === 'done' && detailTask.value.status !== 'done') {
    const blocker = T.blockerOf(detailTask.value)
    if (blocker) {
      showToast(`先完成前置任务「${blocker.title}」`)
      return
    }
  }
  await updateTask(detailTask.value.id, { status }, true)
}

function onTitleInput(e: Event): void {
  if (!detailTask.value) return
  // 标题清空时只改内存、不落盘；失焦 / 切换任务时恢复最后一条有效标题
  T.setTaskTitle(detailTask.value.id, (e.target as HTMLInputElement).value)
}

function onTitleBlur(): void {
  if (!detailTask.value) return
  void T.finalizeTitle(detailTask.value.id)
}

function onNoteInput(e: Event): void {
  if (!detailTask.value) return
  detailTask.value.note = (e.target as HTMLTextAreaElement).value
  schedulePersist()
  growNote()
}

/** 标签输入框：回车/失焦把新标签追加进去（已存在的自动去重），chip 上的 × 直接移除 */
function onTagsChange(e: Event): void {
  if (!detailTask.value) return
  const input = e.target as HTMLInputElement
  const add = input.value
    .split(/[\s,，]+/)
    .map((s) => s.replace(/^#/, ''))
    .filter(Boolean)
  input.value = ''
  if (!add.length) return
  detailTask.value.tags = [...new Set([...detailTask.value.tags, ...add])]
  void persist()
}

function removeTag(tag: string): void {
  if (!detailTask.value) return
  detailTask.value.tags = detailTask.value.tags.filter((x) => x !== tag)
  void persist()
}

/** 详情面板改提醒时刻：空值 = 取消提醒；datetime-local 的值就是 YYYY-MM-DDTHH:mm */
function onRemindChange(e: Event): void {
  if (!detailTask.value) return
  const raw = (e.target as HTMLInputElement).value
  const next = raw && T.parseStamp(raw) ? raw.slice(0, 16) : null
  void updateTask(detailTask.value.id, { remindAt: next }, true)
}

async function addSubtask(): Promise<void> {
  if (!detailTask.value) return
  const title = subDraft.value.trim()
  if (!title) return
  await T.addSubtask(detailTask.value.id, title)
  subDraft.value = ''
}

async function removeSubtask(id: string): Promise<void> {
  if (!detailTask.value) return
  await T.removeSubtask(detailTask.value.id, id)
}

async function deleteSelectedTask(): Promise<void> {
  if (!detailTask.value) return
  const res = await T.removeTask(detailTask.value.id)
  if (res) {
    showToast(`任务「${res.task.title}」已移至回收站`, async () => {
      await T.restoreTask(res)
    })
  }
}

/** 详情面板左边缘拖拽调宽度 */
function startResize(e: MouseEvent): void {
  e.preventDefault()
  const startX = e.clientX
  const startW = tasks.detailWidth
  const move = (ev: MouseEvent): void => {
    T.setDetailWidth(Math.max(300, Math.min(720, startW + (startX - ev.clientX))))
  }
  const up = (): void => {
    document.removeEventListener('mousemove', move)
    document.removeEventListener('mouseup', up)
    document.body.classList.remove('tk-resizing')
  }
  document.body.classList.add('tk-resizing')
  document.addEventListener('mousemove', move)
  document.addEventListener('mouseup', up)
}

/* ------------------------------------------------------------------
   快捷键
   键位可在设置里改；这里只声明行为。
   ------------------------------------------------------------------ */
useKeyCommand('app.new', () => {
  // 已完成视图不显示添加栏：先回到全部任务再聚焦输入框
  if (tasks.view === 'done') T.setView('all')
  // 看板 / 时间线没有底部输入框，退回「新建任务」按钮所在的位置
  if (!addInput.value) {
    T.setMode('list')
    nextTick(() => addInput.value?.focus())
    return true
  }
  addInput.value.focus()
  return true
})

useKeyCommand('app.search', () => focusSearch())
useKeyCommand('tasks.search', () => focusSearch())

function focusSearch(): boolean {
  if (!searchInput.value) return false
  searchInput.value.focus()
  searchInput.value.select()
  return true
}

useKeyCommand('tasks.new-list', () => {
  openListModal()
  return true
})

useKeyCommand('tasks.rename', () => {
  if (!tasks.view.startsWith('list:')) return false
  void startRename(tasks.view.slice(5))
  return true
})

useKeyCommand('tasks.complete', () => {
  const found = T.findTask(tasks.selectedId)
  if (!found) return false
  void toggleDone(found.task)
  return true
})

useKeyCommand('tasks.delete', () => {
  if (!detailTask.value) return false
  void deleteSelectedTask()
  return true
})

useKeyCommand('tasks.close-detail', () => {
  if (!tasks.selectedId) return false
  tasks.selectedId = null
  return true
})

/* ------------------------------------------------------------------
   生命周期
   ------------------------------------------------------------------ */

let offTasks: (() => void) | null = null
let offOpenView: (() => void) | null = null
let offStickyChanged: (() => void) | null = null
let offStickyAllDone: (() => void) | null = null
/** 每 20 秒推一次的时钟 tick：让列表中「提醒已到点」这类依赖当前时间的文案自动刷新 */
const clockTick = ref(0)
let clockTimer = 0

onMounted(async () => {
  void loadTasks()
  void loadGoals()
  void T.loadTrash()
  clockTimer = window.setInterval(() => {
    clockTick.value++
  }, 20_000)
  offTasks = window.orbit.tasks.onChanged((file) => {
    // 别的窗口改了同一份数据：没有未落盘输入就直接应用，正在输入时等落盘后再重读
    if (file) T.applyRemote(file)
  })
  // 点每日提醒通知：主进程让切到「今天」视图
  offOpenView = window.orbit.tasks.onOpenView((view) => {
    T.setMode('list')
    T.setView(view)
  })
  offStickyChanged = window.orbit.sticky.onChanged((file) => {
    noteFile.value = file
    noteOpen.value = file.open
  })
  offStickyAllDone = window.orbit.sticky.onAllDone((n) => {
    showToast(n > 0 ? `便签里的 ${n} 项任务全部完成` : '便签里的任务已全部完成')
  })
  void loadStickyState()
  // 切到清单页之前到达的定位 / 去选择请求，挂载后补做
  if (tasks.locateIds.length) {
    const ids = [...tasks.locateIds]
    tasks.locateIds = []
    applyLocate(ids)
  }
  if (tasks.pickPulseAt) {
    tasks.pickPulseAt = 0
    pulsePickButtons()
  }
  document.addEventListener('click', closeCtx)
  window.addEventListener('beforeunload', onBeforeUnload)
})

onUnmounted(() => {
  offTasks?.()
  offOpenView?.()
  offStickyChanged?.()
  offStickyAllDone?.()
  window.clearTimeout(locateTimer)
  window.clearTimeout(pulseTimer)
  document.removeEventListener('click', closeCtx)
  window.removeEventListener('beforeunload', onBeforeUnload)
  window.clearTimeout(toastTimer)
  window.clearInterval(clockTimer)
  void flushPersist()
})

function onBeforeUnload(): void {
  void flushPersist()
}

watch(
  () => tasks.view,
  () => clearChecked()
)

watch(
  () => tasks.selectedId,
  (_id, prev) => {
    // 切走前把空标题收尾，避免留下一个空标题任务停留在内存里
    if (prev) void T.finalizeTitle(prev)
    subDraft.value = ''
    void nextTick(growNote)
  }
)

watch(
  () => tasks.locateAt,
  () => {
    if (!tasks.locateIds.length) return
    const ids = [...tasks.locateIds]
    tasks.locateIds = []
    applyLocate(ids)
  }
)

watch(
  () => tasks.pickPulseAt,
  (at) => {
    if (!at) return
    tasks.pickPulseAt = 0
    pulsePickButtons()
  }
)

// 工作区切换后清单数据重新加载：便签状态跟着重读
watch(
  () => tasks.loaded,
  (loaded) => {
    if (loaded) void loadStickyState()
  }
)

/** 文件损坏只读时：用户修好文件后点按钮重新读取（读成功即解除只读） */
async function reloadAfterFix(): Promise<void> {
  tasks.notice = ''
  await loadTasks(true)
}
</script>

<template>
  <div class="tk tk-root">
    <!-- 左：清单列表 -->
    <aside class="tk-lists">
      <div class="tk-lsearch">
        <input v-model="tasks.leftQ" type="text" placeholder="过滤清单…" />
      </div>
      <div class="tk-lbody">
        <div class="tk-grp"><span class="car ghost"></span><span class="gname">视图</span></div>
        <div
          v-for="opt in [
            { key: 'all', label: '全部任务' },
            { key: 'today', label: '今天' },
            { key: 'week', label: '近 7 天' },
            { key: 'overdue', label: '逾期' },
            { key: 'done', label: '已完成' }
          ]"
          :key="opt.key"
          class="tk-li"
          :class="{ sel: tasks.view === opt.key }"
          @click="selectView(opt.key)"
        >
          <span class="nm">{{ opt.label }}</span>
          <span class="n">{{ T.countFor(opt.key) }}</span>
        </div>

        <div class="tk-lbar">
          <span class="ln short"></span>
          <span class="lb">清单</span>
          <span class="ln"></span>
          <button class="tk-laddbtn" data-tip="添加清单 / 添加分组" @click.stop="openCtx($event, 'add')">
            ＋
          </button>
        </div>

        <template v-for="bucket in leftBuckets" :key="bucket.group || '__none'">
          <div
            v-if="bucket.group || bucket.lists.length"
            class="tk-grp"
            :class="{ collapsed: !!tasks.collapsed[collapsedKey(bucket.group)] }"
            :data-fold="collapsedKey(bucket.group)"
            @click="T.toggleCollapsed(collapsedKey(bucket.group))"
            @contextmenu="bucket.group && openCtx($event, 'group', '', bucket.group)"
          >
            <span class="car"></span>
            <span class="gname">{{ bucket.group || '未分组' }}</span>
            <span class="n">{{ bucket.lists.length }}</span>
            <button
              v-if="bucket.group"
              class="tk-gadd"
              data-tip="在此分组新建清单"
              @click.stop="openListModal({ group: bucket.group })"
            >
              ＋
            </button>
          </div>
          <template v-if="!tasks.collapsed[collapsedKey(bucket.group)] || tasks.leftQ">
            <div
              v-for="list in bucket.lists"
              :key="list.id"
              class="tk-li"
              :class="{ sel: tasks.view === `list:${list.id}`, editing: tasks.renaming === list.id }"
              @click="tasks.renaming !== list.id && selectView(`list:${list.id}`)"
              @contextmenu="openCtx($event, 'list', list.id, list.name)"
            >
              <template v-if="tasks.renaming === list.id">
                <input
                  class="tk-rname"
                  :value="list.name"
                  @keydown.enter.prevent="finishRename(list.id, ($event.target as HTMLInputElement).value, true)"
                  @keydown.esc.prevent="finishRename(list.id, '', false)"
                  @blur="finishRename(list.id, ($event.target as HTMLInputElement).value, true)"
                  @click.stop
                />
              </template>
              <template v-else>
                <span class="nm">{{ list.name }}</span>
                <span class="n">{{ T.activeCount(list) }}</span>
                <button
                  class="tk-ladd"
                  data-tip="在此清单中添加任务"
                  @click.stop="quickAddTo(list.id)"
                >
                  ＋
                </button>
              </template>
            </div>
          </template>
        </template>
      </div>
      <div class="tk-lfoot">
        <button class="tk-newlist" @click="openListModal()">＋ 新建清单</button>
        <button class="tk-manage" data-tip="重命名、换分组、排序、删除清单" @click="manageModal = true">
          管理
        </button>
        <button class="tk-manage" data-tip="找回删除的清单与任务" @click="openTrash">
          回收站{{ tasks.trash.length ? ` ${tasks.trash.length}` : '' }}
        </button>
      </div>
    </aside>

    <!-- 中：任务区 -->
    <div class="tk-main">
      <div v-if="tasks.readOnly" class="tk-banner danger">
        <div class="tk-banner-txt">
          <b>{{ tasks.corruptError || '清单数据文件损坏' }}</b>
          <span>当前处于只读保护，所有改动都不会保存。</span>
          <span v-if="tasks.backupPath">原文件已备份到 {{ tasks.backupPath }}，可修复后重新加载。</span>
        </div>
        <button class="sbtn" @click="reloadAfterFix">已修复，重新加载</button>
      </div>
      <div v-else-if="tasks.notice" class="tk-banner">
        <div class="tk-banner-txt">{{ tasks.notice }}</div>
        <button class="sbtn" @click="tasks.notice = ''">知道了</button>
      </div>
      <div class="tk-bar">
        <h2>{{ title }}</h2>
        <span class="cnt">{{ count }} 项</span>
        <div class="right">
          <button
            class="tk-tool tk-note-tool"
            :class="{ on: noteOpen }"
            :aria-pressed="noteOpen"
            :data-tip="noteOpen ? '收起桌面便签' : '打开桌面便签'"
            @click="toggleStickyWindow"
          >
            <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.2" />
              <path d="M5 6h6M5 8.5h6M5 11h3.5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" />
            </svg>
            桌面便签
            <span v-if="noteTaskCount" class="tk-note-count">{{ noteTaskCount }}</span>
          </button>
          <button class="tk-tool" data-tip="每日清单提醒（今日待办 / 逾期摘要）" @click="openReminder">提醒</button>
          <button class="tk-tool" data-tip="完成趋势、清单完成率与专注统计" @click="openStats">统计</button>
          <input ref="searchInput" v-model="tasks.q" class="tk-search" type="text" placeholder="搜索任务…" />
          <div class="seg" id="tkMode">
            <button
              v-for="mode in [
                { key: 'list', label: '列表' },
                { key: 'board', label: '看板' },
                { key: 'timeline', label: '时间线' }
              ]"
              :key="mode.key"
              :class="{ on: tasks.mode === mode.key }"
              @click="T.setMode(mode.key as 'list' | 'board' | 'timeline')"
            >
              {{ mode.label }}
            </button>
          </div>
        </div>
      </div>

      <div class="tk-filters">
        <Select
          class="tk-fsel-group"
          :model-value="tasks.groupBy"
          :options="groupByOptions"
          :disabled="tasks.mode !== 'list'"
          @update:model-value="T.setGroupBy($event as 'list' | 'date' | 'priority' | 'tag')"
        />
        <Select
          class="tk-fsel-sort"
          :model-value="tasks.sort"
          :options="sortOptions"
          :disabled="tasks.mode !== 'list'"
          @update:model-value="T.setSort($event as 'due' | 'priority' | 'title' | 'manual')"
        />
        <Select
          class="tk-fsel-tag"
          :model-value="tasks.filterTag"
          :options="tagSelectOptions"
          @update:model-value="tasks.filterTag = $event"
        />
        <Select
          class="tk-fsel-prio"
          :model-value="tasks.filterPrio"
          :options="prioFilterOptions"
          @update:model-value="tasks.filterPrio = $event as TaskPriority | ''"
        />
        <button
          class="tk-fbtn"
          :class="{ on: tasks.onlyOverdue }"
          @click="tasks.onlyOverdue = !tasks.onlyOverdue"
        >
          只看逾期
        </button>
        <template v-if="tasks.view === 'done'">
          <button class="tk-fbtn" data-tip="把 30 天前完成的任务收起来，仍可打开「显示已归档」查看" @click="archiveOld">
            归档 30 天前
          </button>
          <button class="tk-fbtn" :class="{ on: tasks.showArchived }" @click="tasks.showArchived = !tasks.showArchived">
            显示已归档
          </button>
        </template>
        <button v-if="hasFilter" class="tk-fbtn" @click="T.clearFilters()">清除筛选</button>
        <span v-if="manualDrag" class="tk-dragtip">拖动行可调整顺序</span>
      </div>

      <div v-if="checkedIds.length" class="tk-batch">
        <span class="tk-batch-n">已选 {{ checkedIds.length }} 项</span>
        <button class="tk-fbtn" @click="batchStatus('done')">完成</button>
        <button class="tk-fbtn" @click="batchStatus('todo')">未开始</button>
        <button class="tk-fbtn" @click="batchDue(0)">今天</button>
        <button class="tk-fbtn" @click="batchDue(1)">明天</button>
        <Select
          class="tk-batch-move"
          :model-value="''"
          :options="moveTargetOptions"
          @update:model-value="batchMove"
        />
        <button class="tk-fbtn danger" @click="batchDelete">删除</button>
        <button class="tk-fbtn" @click="checkAll">全选</button>
        <button class="tk-fbtn" @click="clearChecked">取消</button>
      </div>

      <div v-if="tasks.view !== 'done'" class="tk-addbar">
        <div class="tk-add">
          <input
            ref="addInput"
            v-model="addText"
            type="text"
            :placeholder="tasks.view === 'today' || tasks.view === 'week' ? '添加任务（默认截止今天），回车创建…' : '添加任务，回车创建…'"
            @keydown.enter="addTask"
          />
          <span class="hint" :class="{ preview: !!addPreview }">
            {{ addPreview || '#标签 · !高 · 10m · @明天 · 半小时后' }}
          </span>
        </div>
      </div>
      <div v-else class="tk-addbar tk-addbar-off">
        <span class="tk-addbar-hint">已完成视图只读；回到其他视图可继续添加任务。</span>
      </div>

      <div class="tk-body" :class="{ flush: tasks.mode !== 'list' }">
        <!-- 列表 -->
        <template v-if="tasks.mode === 'list'">
          <template v-if="items.length">
            <div v-for="group in grouped" :key="group.key">
              <div class="tk-gh">
                {{ group.key }}<span class="n">{{ group.items.length }}</span>
              </div>
              <div
                v-for="item in group.items"
                :key="item.task.id"
                class="tk-row"
                :class="{
                  done: item.task.status === 'done',
                  sel: tasks.selectedId === item.task.id,
                  locate: locateIds.includes(item.task.id),
                  locateOne: locateOne && locateIds.includes(item.task.id),
                  dragging: dragId === item.task.id,
                  dropbefore: dropTarget?.id === item.task.id && !dropTarget.after,
                  dropafter: dropTarget?.id === item.task.id && dropTarget.after
                }"
                :draggable="manualDrag"
                @click="tasks.selectedId = item.task.id"
                @contextmenu="openCtx($event, 'task', item.task.id)"
                @dragstart="onDragStart($event, item.task.id)"
                @dragover="onDragOver($event, item.task.id)"
                @drop="onDrop($event, item.task.id)"
                @dragend="onDragEnd($event)"
              >
                <button
                  class="tk-sel"
                  :class="{ on: isChecked(item.task.id) }"
                  data-tip="选择（Shift 连选）"
                  @click.stop="toggleChecked(item.task.id, $event)"
                >{{ isChecked(item.task.id) ? '✓' : '' }}</button>
                <div
                  class="tk-cb"
                  :class="{ on: item.task.status === 'done', half: isHalf(item.task) }"
                  @click.stop="toggleDone(item.task)"
                ></div>
                <div class="tk-c">
                  <div class="tk-title">{{ item.task.title }}</div>
                  <div class="tk-meta">
                    <template v-for="(m, idx) in metaOf(item.task)" :key="idx">
                      <span :class="{ over: m.startsWith('逾期'), pr: m.startsWith('P'), tag: m.startsWith('#'), rem: m.startsWith('提醒') }">
                        {{ m }}
                      </span>
                    </template>
                  </div>
                  <template v-if="item.task.subtasks.length">
                    <button
                      class="tk-subtoggle"
                      :class="{ open: !!tasks.openSubs[item.task.id] }"
                      @click.stop="toggleSubOpen(item.task.id)"
                    >
                      <span class="ar">›</span>子任务
                      {{ item.task.subtasks.filter((s) => s.done).length }}/{{ item.task.subtasks.length }}
                    </button>
                    <div v-if="tasks.openSubs[item.task.id]" class="tk-sublist">
                      <div
                        v-for="sub in item.task.subtasks"
                        :key="sub.id"
                        class="tk-subrow"
                        :class="{ done: sub.done }"
                      >
                        <div
                          class="tk-cb"
                          :class="{ on: sub.done }"
                          @click.stop="T.toggleSubtask(item.task.id, sub.id)"
                        ></div>
                        <span class="tx">{{ sub.title }}</span>
                      </div>
                    </div>
                  </template>
                </div>
                <button
                  class="tk-sticky-btn"
                  :class="{ on: isInNote(item.task.id), pulse: notePulse }"
                  :data-tip="isInNote(item.task.id) ? '从便签移出' : '加入桌面便签'"
                  :aria-label="isInNote(item.task.id) ? '从桌面便签移出' : '加入桌面便签'"
                  :aria-pressed="isInNote(item.task.id)"
                  @click.stop="toggleNoteTask(item.task)"
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
                    <rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.2" />
                    <path d="M5 6h6M5 8.5h6M5 11h3.5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" />
                  </svg>
                </button>
              </div>
            </div>
          </template>
          <div v-else class="tk-empty">
            <span class="mk">— —</span>这里还没有任务<br />在上面输入框敲一行，回车就建好了
          </div>
          <!-- 今日规划：把没有日期的任务一键安排到今天 / 明天 -->
          <div v-if="unscheduled.length" class="tk-plan">
            <div class="tk-plan-h">
              待安排<span class="n">{{ unscheduled.length }}</span>
              <span class="tk-plan-tip">没有日期的任务，点一下安排到今天或明天</span>
            </div>
            <div v-for="item in unscheduled" :key="`plan-${item.task.id}`" class="tk-plan-row">
              <span class="tk-plan-title" @click="tasks.selectedId = item.task.id">{{ item.task.title }}</span>
              <span class="tk-plan-list">{{ item.list.name }}</span>
              <button class="tk-mini" @click="planTask(item.task.id, 0)">今天</button>
              <button class="tk-mini" @click="planTask(item.task.id, 1)">明天</button>
            </div>
          </div>
        </template>

        <!-- 看板 -->
        <div v-else-if="tasks.mode === 'board'" class="tk-board">
          <div
            v-for="col in boardColumns"
            :key="col.key"
            class="tk-col"
            :class="{ dragover: boardOver === col.key }"
            @dragover.prevent="boardOver = col.key"
            @dragleave="boardOver = null"
            @drop="onBoardDrop($event, col.key)"
          >
            <div class="tk-col-h">
              {{ col.label }}<span class="n">{{ col.items.length }}<template v-if="col.total > col.items.length">/{{ col.total }}</template></span>
            </div>
            <div class="tk-col-body">
              <template v-if="col.items.length">
                <div
                  v-for="item in col.items"
                  :key="item.task.id"
                  class="tk-card"
                  :class="{ dragging: boardDragId === item.task.id }"
                  draggable="true"
                  @dragstart="onBoardDragStart($event, item.task.id)"
                  @dragend="boardDragId = null"
                  @click="tasks.selectedId = item.task.id"
                >
                  <div class="tk-title">{{ item.task.title }}</div>
                  <div class="tk-meta">
                    <template v-for="(m, idx) in metaOf(item.task)" :key="idx">
                      <span :class="{ over: m.startsWith('逾期'), pr: m.startsWith('P'), tag: m.startsWith('#'), rem: m.startsWith('提醒') }">
                        {{ m }}
                      </span>
                    </template>
                  </div>
                </div>
              </template>
              <div v-else class="tk-col-empty">拖动卡片到这里</div>
              <button
                v-if="col.key === 'done' && col.total > DONE_RECENT_DAYS"
                class="tk-done-more"
                @click="showAllDone = !showAllDone"
              >
                {{ showAllDone ? `只看最近 ${DONE_RECENT_DAYS} 天` : `显示全部 ${col.total} 条已完成` }}
              </button>
            </div>
          </div>
        </div>

        <!-- 时间线 -->
        <div v-else class="tk-tl">
          <div v-for="col in timeline" :key="col.key" class="tk-tl-col">
            <div class="tk-tl-h" :class="{ today: col.today, past: col.past }">
              {{ col.label }}<span class="w">{{ col.sub }}</span>
            </div>
            <div class="tk-tl-body">
              <div
                v-for="item in col.items"
                :key="item.task.id"
                class="tk-chip"
                :class="{ done: item.task.status === 'done' }"
                @click="tasks.selectedId = item.task.id"
              >
                {{ item.task.title }}
                <span class="d">
                  {{ item.task.due ? '' : '计划 · ' }}{{ item.list.name }}{{ item.task.priority ? ` · ${T.PRIO_LABEL[item.task.priority]}` : '' }}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 右：任务详情 -->
    <aside
      v-if="detailTask"
      class="tk-detail"
      :style="{ width: `${tasks.detailWidth}px` }"
    >
      <div class="tk-resize" data-tip="拖动调整宽度" @mousedown="startResize"></div>
      <div class="tk-d-head">
        <span class="tk-d-crumb">清单</span>
        <span class="tk-d-sep">›</span>
        <span class="nm">{{ detailList?.name }}</span>
        <button class="tk-x" data-tip="关闭详情" @click="tasks.selectedId = null">✕</button>
      </div>
      <div class="tk-d-body">
        <div class="tk-d-titlerow">
          <div
            class="tk-cb"
            :class="{ on: detailTask.status === 'done' }"
            data-tip="标记完成"
            @click="setStatus(detailTask.status === 'done' ? 'todo' : 'done')"
          ></div>
          <input
            id="tkFTitle"
            type="text"
            :class="{ done: detailTask.status === 'done' }"
            :value="detailTask.title"
            placeholder="任务标题"
            @input="onTitleInput"
            @blur="onTitleBlur"
            @keydown.enter="($event.target as HTMLInputElement).blur()"
          />
        </div>

        <textarea
          ref="noteEl"
          class="tk-note"
          :value="detailTask.note"
          placeholder="写任务内容、资料、思路…"
          @input="onNoteInput"
        ></textarea>

        <div class="tk-d-sec">
          <div class="tk-d-row">
            <label>状态</label>
            <div class="tk-d-status">
              <button
                v-for="s in [
                  { key: 'todo', label: '未开始' },
                  { key: 'doing', label: '进行中' },
                  { key: 'done', label: '已完成' }
                ]"
                :key="s.key"
                :class="{ on: detailTask.status === s.key }"
                @click="setStatus(s.key as TaskStatus)"
              >
                {{ s.label }}
              </button>
            </div>
          </div>

          <div class="tk-d-row">
            <label>优先级</label>
            <Select
              class="tk-prio"
              :class="detailTask.priority ? `p${detailTask.priority === 'high' ? 1 : detailTask.priority === 'medium' ? 2 : 3}` : ''"
              :model-value="detailTask.priority ?? ''"
              :options="detailPrioOptions"
              data-tip="优先级：P1 高 / P2 中 / P3 低"
              @update:model-value="updateTask(detailTask.id, { priority: ($event || null) as TaskPriority | null }, true)"
            />
          </div>

          <div class="tk-d-row dates">
            <label data-tip="开始 = 最早可做 · 计划 = 打算做的日子 · 截止 = 必须完成；设了提醒的任务到点会在右下角弹出轻提醒">日期</label>
            <div class="tk-d-dategrid">
              <div class="tk-d-date">
                <span>截止</span>
                <DatePicker
                  :model-value="detailTask.due"
                  size="sm"
                  @update:model-value="updateTask(detailTask.id, { due: $event || null }, true)"
                />
              </div>
              <div class="tk-d-date">
                <span>开始</span>
                <DatePicker
                  :model-value="detailTask.start"
                  size="sm"
                  @update:model-value="updateTask(detailTask.id, { start: $event || null }, true)"
                />
              </div>
              <div class="tk-d-date">
                <span>计划</span>
                <DatePicker
                  :model-value="detailTask.scheduled"
                  size="sm"
                  @update:model-value="updateTask(detailTask.id, { scheduled: $event || null }, true)"
                />
              </div>
            </div>
          </div>

          <div class="tk-d-row">
            <label>提醒</label>
            <div class="tk-remind-row">
              <input
                class="tk-remind"
                type="datetime-local"
                :value="detailTask.remindAt ?? ''"
                @change="onRemindChange"
              />
              <button
                v-if="detailTask.remindAt"
                class="tk-row-btn"
                data-tip="取消这条任务的到点提醒"
                @click="updateTask(detailTask.id, { remindAt: null }, true)"
              >
                清除
              </button>
            </div>
          </div>

          <div class="tk-d-row">
            <label>标签</label>
            <div class="tk-d-tags">
              <span v-for="g in detailTask.tags" :key="g" class="tk-tag">
                #{{ g }}
                <button type="button" data-tip="移除标签" @click="removeTag(g)">×</button>
              </span>
              <input
                type="text"
                :value="''"
                :placeholder="detailTask.tags.length ? '添加标签…' : '添加标签，回车确认'"
                @change="onTagsChange"
                @keydown.enter="($event.target as HTMLInputElement).blur()"
              />
            </div>
          </div>
        </div>

        <div class="tk-d-sec">
          <div class="tk-d-sechead">
            <label>子任务</label>
            <span v-if="detailTask.subtasks.length" class="cnt">
              {{ detailTask.subtasks.filter((s) => s.done).length }}/{{ detailTask.subtasks.length }}
            </span>
          </div>
          <div v-if="detailTask.subtasks.length">
            <div
              v-for="sub in detailTask.subtasks"
              :key="sub.id"
              class="tk-sub"
              :class="{ done: sub.done }"
            >
              <div
                class="tk-cb"
                :class="{ on: sub.done }"
                @click="T.toggleSubtask(detailTask.id, sub.id)"
              ></div>
              <span class="tx">{{ sub.title }}</span>
              <button class="tk-x" data-tip="删除子任务" @click="removeSubtask(sub.id)">×</button>
            </div>
          </div>
          <div class="tk-sub-add">
            <span class="plus">＋</span>
            <input
              v-model="subDraft"
              type="text"
              placeholder="添加子任务，回车确认"
              @keydown.enter.prevent="addSubtask"
              @blur="addSubtask"
            />
          </div>
        </div>

        <div class="tk-d-sec">
          <div class="tk-d-row">
            <label>重复</label>
            <Select
              class="tk-repeat-sel"
              :model-value="detailTask.repeat ?? ''"
              :options="repeatOptions"
              data-tip="完成后自动生成下一次；子任务会重置为未完成"
              @update:model-value="updateTask(detailTask.id, { repeat: ($event || null) as RepeatRule | null }, true)"
            />
          </div>
          <div class="tk-d-row">
            <label>前置任务</label>
            <Select
              class="tk-block-sel"
              :model-value="detailTask.blockedBy ?? ''"
              :options="blockerOptions"
              data-tip="前置任务完成前，这条任务不能勾选完成"
              @update:model-value="updateTask(detailTask.id, { blockedBy: $event || null }, true)"
            />
          </div>
          <div class="tk-d-row">
            <label>所属目标</label>
            <Select
              class="tk-goal-sel"
              :model-value="detailTask.goal ?? ''"
              :options="goalSelectOptions"
              @update:model-value="updateTask(detailTask.id, { goal: $event || null }, true)"
            />
          </div>
          <div class="tk-d-row">
            <label>专注记录</label>
            <div class="tk-focus-row">
              <span v-if="detailFocus && detailFocus.count" class="tk-focus-txt">
                已专注 {{ detailFocus.count }} 个番茄 · {{ detailFocus.minutes }} 分钟
              </span>
              <span v-else class="tk-focus-txt muted">还没有专注记录</span>
              <button class="tk-row-btn" @click="startFocus(detailTask)">开始专注</button>
            </div>
          </div>
        </div>

        <div class="tk-d-foot">
          <button
            v-if="detailTask.archived"
            class="tk-row-btn"
            @click="T.setArchived(detailTask.id, false)"
          >
            取消归档
          </button>
          <button class="tk-del-link" @click="deleteSelectedTask">删除任务</button>
        </div>
      </div>
    </aside>
    <aside v-else class="tk-detail hide"></aside>
  </div>

  <!-- 右键菜单 -->
  <div class="tk-ctx" :class="{ show: ctx.show }" :style="{ left: `${ctx.x}px`, top: `${ctx.y}px` }">
    <template v-if="ctx.kind === 'add'">
      <div class="tk-ctx-item" @click="ctxAct('addlist')">添加清单</div>
      <div class="tk-ctx-item" @click="ctxAct('addgroup')">添加分组</div>
    </template>
    <template v-else-if="ctx.kind === 'group'">
      <div class="tk-ctx-item" @click="ctxAct('newlist')">在此分组新建清单</div>
      <div class="tk-ctx-sep"></div>
      <div class="tk-ctx-item" @click="ctxAct('renamegroup')">重命名分组…</div>
      <div class="tk-ctx-item danger" @click="ctxAct('delgroup')">删除分组</div>
    </template>
    <template v-else-if="ctx.kind === 'list'">
      <div class="tk-ctx-item" @click="ctxAct('newlist')">在此分组新建清单</div>
      <div class="tk-ctx-sep"></div>
      <div class="tk-ctx-item" @click="ctxAct('pin')">
        {{ T.findList(ctx.id)?.pinned ? '取消置顶' : '置顶' }}
      </div>
      <div class="tk-ctx-item" @click="ctxAct('rename')">
        重命名<span class="hk">F2</span>
      </div>
      <div class="tk-ctx-item" @click="ctxAct('group')">换分组…</div>
      <div class="tk-ctx-sep"></div>
      <div class="tk-ctx-item" @click="ctxAct('manage')">管理全部清单…</div>
      <div class="tk-ctx-sep"></div>
      <div class="tk-ctx-item danger" @click="ctxAct('dellist')">删除清单（移至回收站）</div>
    </template>
    <template v-else>
      <div class="tk-ctx-item" @click="ctxAct('open')">打开详情</div>
      <div class="tk-ctx-item" @click="ctxAct('doing')">标记为进行中</div>
      <div class="tk-ctx-item" @click="ctxAct('todo')">标记为未开始</div>
      <div class="tk-ctx-sep"></div>
      <div class="tk-ctx-item danger" @click="ctxAct('deltask')">删除任务</div>
    </template>
  </div>

  <!-- 新建 / 换分组清单 -->
  <div v-if="listModal" class="tk-modal" :class="{ box2: manageModal }" @click.self="listModal = false">
    <div class="tk-modal-box" style="width: 420px">
      <div class="tk-modal-head">
        <h3>{{ listEditId ? '换分组' : '新建清单' }}</h3>
        <button class="mx" @click="listModal = false">✕</button>
      </div>
      <div class="tk-modal-body">
        <div v-if="!listEditId" class="tk-mrow">
          <div class="k">名称</div>
          <div class="v"><input ref="nameInput" v-model="listName" class="input" placeholder="例如 读书清单" /></div>
        </div>
        <div v-if="!listEditId" class="tk-mrow">
          <div class="k">模板</div>
          <div class="v">
            <Select
              class="tk-modal-sel"
              :model-value="listTemplate"
              :options="templateOptions"
              @update:model-value="onTemplatePick"
            />
            <div class="tk-mhint">选模板会在新清单里预置一组示例任务（考试周计划 / 每日习惯 / 章节刷题），之后可随意改删。</div>
          </div>
        </div>
        <div class="tk-mrow">
          <div class="k">分组</div>
          <div class="v">
            <Select
              class="tk-modal-sel"
              :model-value="listGroup"
              :options="listGroupOptions"
              @update:model-value="listGroup = $event"
            />
            <input
              v-if="isNewGroupOption"
              v-model="listGroupNew"
              class="input"
              placeholder="新分组名称"
              style="margin-top: 8px"
            />
            <div class="tk-mhint">分组只用于左栏归类，留空即「未分组」。</div>
          </div>
        </div>
      </div>
      <div class="tk-modal-foot">
        <button class="sbtn" @click="listModal = false">取消</button>
        <button class="sbtn dark" @click="saveList">{{ listEditId ? '移动' : '创建' }}</button>
      </div>
    </div>
  </div>

  <!-- 新建 / 重命名分组 -->
  <div v-if="groupModal" class="tk-modal box3" @click.self="groupModal = false">
    <div class="tk-modal-box" style="width: 380px">
      <div class="tk-modal-head">
        <h3>{{ groupEditName != null ? '重命名分组' : '新建分组' }}</h3>
        <button class="mx" @click="groupModal = false">✕</button>
      </div>
      <div class="tk-modal-body">
        <div class="tk-mrow">
          <div class="k">名称</div>
          <div class="v">
            <input ref="groupNameInput" v-model="groupName" class="input" placeholder="例如 考试" />
            <div class="tk-mhint">空分组也会留在左栏，之后可以往里加清单。</div>
          </div>
        </div>
      </div>
      <div class="tk-modal-foot">
        <button class="sbtn" @click="groupModal = false">取消</button>
        <button class="sbtn dark" @click="saveGroup">{{ groupEditName != null ? '保存' : '创建' }}</button>
      </div>
    </div>
  </div>

  <!-- 管理清单 -->
  <div v-if="manageModal" class="tk-modal" @click.self="manageModal = false">
    <div class="tk-modal-box" style="width: 600px">
      <div class="tk-modal-head">
        <h3>管理清单</h3>
        <button class="mx" @click="manageModal = false">✕</button>
      </div>
      <div class="tk-modal-body">
        <div style="display: flex; align-items: center; gap: 12px; margin-bottom: 2px">
          <button class="tk-newlist" style="flex: 0 0 auto; width: auto; padding: 0 14px" @click="openListModal()">
            ＋ 新建清单
          </button>
          <div class="tk-mhint" style="margin: 0">
            名称和分组名都能直接改；↑↓ 调整同组内顺序，改动即时生效。
          </div>
        </div>
        <div class="tk-mgr-body">
          <div v-if="!manageBuckets.length" class="tk-mgr-empty">
            还没有清单，点上面的「＋ 新建清单」开始。
          </div>
          <div v-for="bucket in manageBuckets" :key="bucket.group || '__none'" class="tk-mgr-grp">
            <div class="tk-mgr-gh">
              <input
                class="tk-mgr-gname"
                :value="bucket.group"
                :placeholder="bucket.group ? '' : '未分组'"
                :data-tip="bucket.group ? '改分组名会同步到该分组下的所有清单' : ''"
                :disabled="!bucket.group"
                @change="bucket.group && manageRenameGroup(bucket.group, $event)"
                @keydown.enter="($event.target as HTMLInputElement).blur()"
              />
              <span class="n">{{ bucket.lists.length }} 条</span>
            </div>
            <div v-for="(list, i) in bucket.lists" :key="list.id" class="tk-mgr-row">
              <input
                class="input tk-mgr-name"
                :value="list.name"
                placeholder="清单名称"
                @blur="manageRename(list.id, $event)"
                @keydown.enter="($event.target as HTMLInputElement).blur()"
              />
              <Select
                class="tk-mgr-gsel"
                :model-value="list.group"
                :options="manageGroupOptions"
                @update:model-value="manageGroupChange(list.id, $event)"
              />
              <button class="tk-mgr-ib" :disabled="i === 0" data-tip="上移" @click="T.moveList(list.id, -1)">↑</button>
              <button
                class="tk-mgr-ib"
                :disabled="i === bucket.lists.length - 1"
                data-tip="下移"
                @click="T.moveList(list.id, 1)"
              >
                ↓
              </button>
              <button class="tk-mgr-ib danger" data-tip="删除清单" @click="manageDelete(list.id)">✕</button>
            </div>
            <div v-if="!bucket.lists.length" class="tk-mgr-none">
              这个分组还是空的，可在左栏用「＋」往里加清单
            </div>
          </div>
        </div>
      </div>
      <div class="tk-modal-foot">
        <button class="sbtn dark" @click="manageModal = false">完成</button>
      </div>
    </div>
  </div>

  <!-- 每日提醒设置 -->
  <div v-if="reminderModal" class="tk-modal" @click.self="reminderModal = false">
    <div class="tk-modal-box" style="width: 420px">
      <div class="tk-modal-head">
        <h3>每日清单提醒</h3>
        <button class="mx" @click="reminderModal = false">✕</button>
      </div>
      <div class="tk-modal-body">
        <div class="tk-mrow">
          <div class="k">开关</div>
          <div class="v">
            <button
              class="tk-switch"
              :class="{ on: reminderEnabled }"
              type="button"
              :aria-pressed="reminderEnabled"
              @click="reminderEnabled = !reminderEnabled"
            >
              <span class="dot"></span>{{ reminderEnabled ? '已开启' : '已关闭' }}
            </button>
          </div>
        </div>
        <div class="tk-mrow">
          <div class="k">提醒时间</div>
          <div class="v">
            <Select
              class="tk-modal-sel"
              :model-value="reminderTime"
              :options="reminderTimeOptions"
              :disabled="!reminderEnabled"
              @update:model-value="reminderTime = $event"
            />
            <div class="tk-mhint">
              每天到点发一条系统通知，汇总「今日待办 / 已逾期」和最近 3 条任务；当天没有待办也没有逾期就不打扰。应用收进托盘时也能收到。
            </div>
          </div>
        </div>
      </div>
      <div class="tk-modal-foot">
        <button class="sbtn" @click="reminderModal = false">取消</button>
        <button class="sbtn dark" @click="saveReminder">保存</button>
      </div>
    </div>
  </div>

  <!-- 统计复盘 -->
  <div v-if="statsModal" class="tk-modal" @click.self="statsModal = false">
    <div class="tk-modal-box" style="width: 620px">
      <div class="tk-modal-head">
        <h3>清单统计</h3>
        <button class="mx" @click="statsModal = false">✕</button>
      </div>
      <div class="tk-modal-body">
        <div class="tk-stats-cards">
          <div class="tk-stats-card"><div class="n">{{ stats.active }}</div><div class="l">未完成</div></div>
          <div class="tk-stats-card"><div class="n">{{ stats.done }}</div><div class="l">已完成</div></div>
          <div class="tk-stats-card"><div class="n">{{ stats.doneRate }}%</div><div class="l">完成率</div></div>
          <div class="tk-stats-card"><div class="n">{{ stats.overdue }}</div><div class="l">已逾期</div></div>
        </div>

        <div class="tk-stats-sec">
          <h4>近 14 天完成趋势</h4>
          <div class="tk-trend">
            <div v-for="d in stats.days" :key="d.key" class="tk-trend-col" :data-tip="`${d.key}：完成 ${d.count} 项`">
              <div class="tk-trend-track">
                <div class="tk-trend-bar" :style="{ height: `${d.count ? Math.max(4, (d.count / stats.maxDay) * 64) : 2}px` }"></div>
              </div>
              <span>{{ d.label.slice(3) }}</span>
            </div>
          </div>
        </div>

        <div class="tk-stats-sec">
          <h4>各清单完成率</h4>
          <div v-if="stats.lists.length" class="tk-liststats">
            <div v-for="l in stats.lists" :key="l.id" class="tk-liststat-row">
              <span class="tk-liststat-name">{{ l.name }}</span>
              <div class="tk-liststat-bar"><i :style="{ width: `${l.rate}%` }"></i></div>
              <span class="tk-liststat-num">{{ l.done }}/{{ l.total }} · {{ l.rate }}%</span>
            </div>
          </div>
          <div v-else class="tk-mhint">还没有任务。</div>
        </div>

        <div class="tk-stats-sec">
          <h4>预估 vs 专注</h4>
          <div class="tk-est">
            <span>任务预估合计 <b>{{ fmtMinutes(stats.estimateMin) }}</b></span>
            <span>已记录专注 <b>{{ fmtMinutes(stats.focusMin) }}</b>（{{ stats.focusCount }} 个番茄，仅统计绑定任务的专注）</span>
          </div>
        </div>
      </div>
      <div class="tk-modal-foot">
        <button class="sbtn" @click="exportIcs('30d')">导出近 30 天日历 (.ics)</button>
        <button class="sbtn" @click="exportIcs('all')">导出全部日历 (.ics)</button>
        <button class="sbtn dark" @click="statsModal = false">关闭</button>
      </div>
    </div>
  </div>

  <!-- 回收站 -->
  <div v-if="trashModal" class="tk-modal" @click.self="trashModal = false">
    <div class="tk-modal-box" style="width: 520px">
      <div class="tk-modal-head">
        <h3>回收站</h3>
        <button class="mx" @click="trashModal = false">✕</button>
      </div>
      <div class="tk-modal-body">
        <div class="tk-mhint" style="margin: 0 0 8px">
          删除的清单与任务会留在这里，可随时恢复；最多保留最近 200 条。
        </div>
        <div class="tk-trash-list">
          <div v-if="!tasks.trash.length" class="tk-mgr-empty">回收站是空的。</div>
          <div v-for="entry in tasks.trash" :key="entry.id" class="tk-trash-row">
            <span class="tk-trash-kind">{{ entry.kind === 'list' ? '清单' : '任务' }}</span>
            <span class="tk-trash-name">{{ entry.label }}</span>
            <span class="tk-trash-sub">{{ entry.kind === 'task' ? `${entry.listName} · ` : '' }}{{ trashTime(entry.deletedAt) }}</span>
            <button class="sbtn" @click="restoreTrashEntry(entry)">恢复</button>
          </div>
        </div>
      </div>
      <div class="tk-modal-foot">
        <button v-if="tasks.trash.length" class="sbtn" @click="clearTrash">清空回收站</button>
        <button class="sbtn dark" @click="trashModal = false">关闭</button>
      </div>
    </div>
  </div>

  <!-- 撤销提示 -->
  <div class="tk-toast" :class="{ show: !!toastText }">
    <span>{{ toastText }}</span>
    <b v-if="undoAction" @click="doUndo">撤销</b>
  </div>
</template>
