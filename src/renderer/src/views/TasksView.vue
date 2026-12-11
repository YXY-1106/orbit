<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import DatePicker from '../components/DatePicker.vue'
import Select from '../components/Select.vue'
import type { SelectOption } from '../components/Select.vue'
import { allGoals, loadGoals } from '../stores/goals'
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
import type { Task, TaskPriority, TaskStatus, TasksFile } from '../../../shared/types'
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
  { value: '', label: '—' },
  { value: 'high', label: 'P1' },
  { value: 'medium', label: 'P2' },
  { value: 'low', label: 'P3' }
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
        showToast(`清单「${res.list.name}」已移至回收目录`, async () => {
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
      showToast(`任务「${res.task.title}」已移至回收目录`, async () => {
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
    listModal.value = false
    showToast(`已新建清单「${name}」${group ? `，归入「${group}」` : ''}`)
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
    showToast(`清单「${res.list.name}」已移至回收目录`, async () => {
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

async function addTask(): Promise<void> {
  const raw = addText.value.trim()
  if (!raw) return
  const created = await T.addTask(raw)
  if (!created) {
    showToast('先写任务标题')
    return
  }
  addText.value = ''
  showToast(`已添加到「${T.targetList().name}」`)
}

function metaOf(task: Task): string[] {
  const out: string[] = []
  const today = T.todayISO()
  if (task.due) {
    const over = task.due < today && task.status !== 'done'
    out.push(`${over ? '逾期' : '截止'} ${T.shortDate(task.due)}`)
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
  await T.toggleTask(task.id)
  if (!wasDone) {
    showToast(`已完成「${task.title}」`, async () => {
      await updateTask(task.id, { status: prev }, true)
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

function onDragEnd(): void {
  dragId.value = null
  dropTarget.value = null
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
  const overdue = all.filter((i) => i.task.due && i.task.due < today && i.task.status !== 'done')
  if (overdue.length) cols.push({ key: 'over', label: '逾期', sub: `${overdue.length} 项`, items: overdue, past: true })
  for (let n = 0; n < 12; n++) {
    const iso = T.shiftISO(n)
    const d = new Date()
    d.setDate(d.getDate() + n)
    cols.push({
      key: iso,
      label: T.shortDate(iso),
      sub: n === 0 ? '今天' : WEEK[d.getDay()],
      items: all.filter((i) => i.task.due === iso),
      today: n === 0
    })
  }
  const later = all.filter((i) => i.task.due && i.task.due > last)
  if (later.length) cols.push({ key: 'later', label: '更晚', sub: `${later.length} 项`, items: later })
  const nodate = all.filter((i) => !i.task.due)
  if (nodate.length) cols.push({ key: 'none', label: '无日期', sub: `${nodate.length} 项`, items: nodate })
  return cols
})

/* ------------------------------------------------------------------
   详情面板
   ------------------------------------------------------------------ */

const detailTask = computed(() => selected.value?.task ?? null)
const detailList = computed(() => selected.value?.list ?? null)
const subDraft = ref('')
const addingSub = ref(false)

async function setStatus(status: TaskStatus): Promise<void> {
  if (!detailTask.value) return
  await updateTask(detailTask.value.id, { status }, true)
}

function onTitleInput(e: Event): void {
  if (!detailTask.value) return
  detailTask.value.title = (e.target as HTMLInputElement).value
  schedulePersist()
}

function onNoteInput(e: Event): void {
  if (!detailTask.value) return
  detailTask.value.note = (e.target as HTMLTextAreaElement).value
  schedulePersist()
}

function onTagsChange(e: Event): void {
  if (!detailTask.value) return
  const value = (e.target as HTMLInputElement).value
  detailTask.value.tags = value
    .split(/[\s,，]+/)
    .map((s) => s.replace(/^#/, ''))
    .filter(Boolean)
  void persist()
}

async function addSubtask(): Promise<void> {
  if (!detailTask.value) return
  const title = subDraft.value.trim()
  if (!title) {
    addingSub.value = false
    return
  }
  await T.addSubtask(detailTask.value.id, title)
  subDraft.value = ''
  addingSub.value = false
}

async function removeSubtask(id: string): Promise<void> {
  if (!detailTask.value) return
  await T.removeSubtask(detailTask.value.id, id)
}

async function deleteSelectedTask(): Promise<void> {
  if (!detailTask.value) return
  const res = await T.removeTask(detailTask.value.id)
  if (res) {
    showToast(`任务「${res.task.title}」已移至回收目录`, async () => {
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

/* ------------------------------------------------------------------
   生命周期
   ------------------------------------------------------------------ */

let offTasks: (() => void) | null = null

onMounted(async () => {
  void loadTasks()
  void loadGoals()
  offTasks = window.orbit.tasks.onChanged((file: TasksFile) => {
    // 别的窗口改了同一份数据：强制重读，别把本地旧内存写回去覆盖
    if (file) void loadTasks(true)
  })
  document.addEventListener('click', closeCtx)
  window.addEventListener('beforeunload', onBeforeUnload)
})

onUnmounted(() => {
  offTasks?.()
  document.removeEventListener('click', closeCtx)
  window.removeEventListener('beforeunload', onBeforeUnload)
  window.clearTimeout(toastTimer)
  void flushPersist()
})

function onBeforeUnload(): void {
  void flushPersist()
}

watch(
  () => tasks.selectedId,
  () => {
    addingSub.value = false
    subDraft.value = ''
  }
)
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
      </div>
    </aside>

    <!-- 中：任务区 -->
    <div class="tk-main">
      <div class="tk-bar">
        <h2>{{ title }}</h2>
        <span class="cnt">{{ count }} 项</span>
        <div class="right">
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
        <button v-if="hasFilter" class="tk-fbtn" @click="T.clearFilters()">清除筛选</button>
        <span v-if="manualDrag" class="tk-dragtip">拖动行可调整顺序</span>
      </div>

      <div class="tk-addbar">
        <div class="tk-add">
          <input
            ref="addInput"
            v-model="addText"
            type="text"
            placeholder="添加任务，回车创建…"
            @keydown.enter="addTask"
          />
          <span class="hint">#标签 · !高 · 10m · @11-25</span>
        </div>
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
                @dragend="onDragEnd"
              >
                <div
                  class="tk-cb"
                  :class="{ on: item.task.status === 'done', half: isHalf(item.task) }"
                  @click.stop="toggleDone(item.task)"
                ></div>
                <div class="tk-c">
                  <div class="tk-title">{{ item.task.title }}</div>
                  <div class="tk-meta">
                    <template v-for="(m, idx) in metaOf(item.task)" :key="idx">
                      <span :class="{ over: m.startsWith('逾期'), pr: m.startsWith('P'), tag: m.startsWith('#') }">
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
              </div>
            </div>
          </template>
          <div v-else class="tk-empty">
            <span class="mk">— —</span>这里还没有任务<br />在上面输入框敲一行，回车就建好了
          </div>
        </template>

        <!-- 看板 -->
        <div v-else-if="tasks.mode === 'board'" class="tk-board">
          <div
            v-for="col in [
              { key: 'todo', label: '未开始' },
              { key: 'doing', label: '进行中' },
              { key: 'done', label: '已完成' }
            ]"
            :key="col.key"
            class="tk-col"
            :class="{ dragover: boardOver === col.key }"
            @dragover.prevent="boardOver = col.key"
            @dragleave="boardOver = null"
            @drop="onBoardDrop($event, col.key as TaskStatus)"
          >
            <div class="tk-col-h">
              {{ col.label }}<span class="n">{{ boardItems.filter((i) => i.task.status === col.key).length }}</span>
            </div>
            <div class="tk-col-body">
              <template v-if="boardItems.filter((i) => i.task.status === col.key).length">
                <div
                  v-for="item in boardItems.filter((i) => i.task.status === col.key)"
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
                      <span :class="{ over: m.startsWith('逾期'), pr: m.startsWith('P'), tag: m.startsWith('#') }">
                        {{ m }}
                      </span>
                    </template>
                  </div>
                </div>
              </template>
              <div v-else class="tk-col-empty">拖动卡片到这里</div>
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
                  {{ item.list.name }}{{ item.task.priority ? ` · ${T.PRIO_LABEL[item.task.priority]}` : '' }}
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
        <span class="nm">{{ detailList?.name }}</span>
        <Select
          class="tk-prio"
          :class="detailTask.priority ? `p${detailTask.priority === 'high' ? 1 : detailTask.priority === 'medium' ? 2 : 3}` : ''"
          :model-value="detailTask.priority ?? ''"
          :options="detailPrioOptions"
          data-tip="优先级：P1 高 / P2 中 / P3 低"
          @update:model-value="updateTask(detailTask.id, { priority: ($event || null) as TaskPriority | null }, true)"
        />
        <button class="tk-x" data-tip="关闭详情" @click="tasks.selectedId = null">✕</button>
      </div>
      <div class="tk-d-body">
        <div class="tk-f tk-f-title">
          <input type="text" :value="detailTask.title" placeholder="任务标题" @input="onTitleInput" />
        </div>
        <div class="tk-f">
          <textarea
            class="tk-note"
            :value="detailTask.note"
            placeholder="写任务内容、资料、思路…"
            @input="onNoteInput"
          ></textarea>
        </div>
        <div class="tk-f">
          <label>状态</label>
          <div class="seg">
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
        <div class="tk-f">
          <label>截止日期</label>
          <DatePicker
            :model-value="detailTask.due"
            size="sm"
            @update:model-value="updateTask(detailTask.id, { due: $event || null }, true)"
          />
        </div>
        <div class="tk-f">
          <label>开始日期</label>
          <DatePicker
            :model-value="detailTask.start"
            size="sm"
            @update:model-value="updateTask(detailTask.id, { start: $event || null }, true)"
          />
        </div>
        <div class="tk-f">
          <label>计划日期</label>
          <DatePicker
            :model-value="detailTask.scheduled"
            size="sm"
            @update:model-value="updateTask(detailTask.id, { scheduled: $event || null }, true)"
          />
        </div>
        <div class="tk-f">
          <label>标签</label>
          <input
            type="text"
            :value="detailTask.tags.map((g) => `#${g}`).join(' ')"
            placeholder="#高数 #复习"
            @change="onTagsChange"
          />
        </div>
        <div class="tk-f">
          <label>子任务</label>
          <div id="tkFSubs">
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
                <button class="tk-x" style="width: 20px; height: 20px; font-size: 12px" @click="removeSubtask(sub.id)">
                  ×
                </button>
              </div>
            </div>
            <div v-else style="font-size: 11.5px; color: var(--ink-4); padding: 4px 0">没有子任务</div>
          </div>
          <input
            v-if="addingSub"
            v-model="subDraft"
            class="tk-rname"
            style="margin-top: 6px"
            placeholder="子任务名称，回车确认"
            @keydown.enter.prevent="addSubtask"
            @blur="addSubtask"
          />
          <button v-else class="tk-mini" @click="addingSub = true">＋ 添加子任务</button>
        </div>
        <div class="tk-f">
          <label>所属目标</label>
          <Select
            class="tk-goal-sel"
            :model-value="detailTask.goal ?? ''"
            :options="goalSelectOptions"
            @update:model-value="updateTask(detailTask.id, { goal: $event || null }, true)"
          />
        </div>
        <button class="sbtn danger tk-del-task" @click="deleteSelectedTask">删除任务</button>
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
      <div class="tk-ctx-item danger" @click="ctxAct('dellist')">删除清单（移至回收目录）</div>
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

  <!-- 撤销提示 -->
  <div class="tk-toast" :class="{ show: !!toastText }">
    <span>{{ toastText }}</span>
    <b v-if="undoAction" @click="doUndo">撤销</b>
  </div>
</template>
