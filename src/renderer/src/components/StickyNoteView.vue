<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Subtask, Task, TasksFile } from '../../../shared/types'

/**
 * 桌面置顶便签：#sticky=<taskId> 独立无边框窗口。
 *
 * 与主清单共用同一份 meta/tasks.json，任何一端改动都由主进程广播 tasks:changed，
 * 另一端即时同步；不维护便签自己的数据副本。
 */
const props = defineProps<{ taskId: string }>()

const file = ref<TasksFile | null>(null)
const loadError = ref('')
const menuOpen = ref(false)
const pinned = ref(true)
const headerDragging = ref(false)
const dissolving = ref(false)
const toast = ref('')

const newTitle = ref('')
const editSubId = ref<string | null>(null)
const editSubTitle = ref('')
const editTitleMode = ref(false)
const editTaskTitle = ref('')

const cardEl = ref<HTMLElement | null>(null)
const dustEl = ref<HTMLCanvasElement | null>(null)
const footInputEl = ref<HTMLInputElement | null>(null)
const editInputEl = ref<HTMLInputElement | null>(null)
const titleInputEl = ref<HTMLInputElement | null>(null)

let offChanged: (() => void) | null = null
let toastTimer = 0
let dissolveTimer = 0
let dustRAF = 0
let dustStart = 0
let dustParts: Array<{
  px: number; py: number; ang: number; dist: number; life: number
  delay: number; r: number; star: boolean; twist: number; a: number
}> = []
let dirtyWhileDissolving = false

const found = computed(() => {
  if (!file.value) return null
  for (const list of file.value.lists) {
    const task = list.tasks.find((t) => t.id === props.taskId)
    if (task) return { list, task }
  }
  return null
})
const task = computed<Task | null>(() => found.value?.task ?? null)
const listName = computed(() => found.value?.list.name ?? '收集箱')
const subtasks = computed<Subtask[]>(() => task.value?.subtasks ?? [])
const doneCount = computed(() => subtasks.value.filter((s) => s.done).length)
const totalCount = computed(() => subtasks.value.length)
const pendingCount = computed(() => totalCount.value - doneCount.value)
const progress = computed(() =>
  totalCount.value ? Math.round((doneCount.value / totalCount.value) * 100) : 0
)
const allDone = computed(() => totalCount.value > 0 && doneCount.value === totalCount.value)

/** 从响应式 Proxy 拆成普通 JSON 再交给 IPC，避免结构化克隆失败 */
function plainFile(): TasksFile | null {
  return file.value ? (JSON.parse(JSON.stringify(file.value)) as TasksFile) : null
}

async function commit(next: TasksFile): Promise<void> {
  const saved = await window.orbit.tasks.save(next)
  file.value = saved
}

async function mutate(fn: (t: Task) => void): Promise<void> {
  const copy = plainFile()
  if (!copy) return
  for (const list of copy.lists) {
    const target = list.tasks.find((t) => t.id === props.taskId)
    if (!target) return
    fn(target)
    await commit(copy)
    return
  }
}

function showToast(text: string): void {
  toast.value = text
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (toast.value = ''), 2200)
}

async function reload(): Promise<void> {
  const res = await window.orbit.tasks.load()
  if (res) {
    file.value = res.file
    pinned.value = task.value?.sticky?.pinned !== false
  } else {
    loadError.value = '还没有打开工作区'
  }
}

/* ---------------- 星尘消散 + 22° 归档 ---------------- */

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
  const dark = document.documentElement.getAttribute('data-theme') === 'dark'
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
  dirtyWhileDissolving = false
  if (dustRAF) cancelAnimationFrame(dustRAF)
  dustRAF = 0
  dustParts = []
}

function startDissolve(): void {
  if (dissolving.value) return
  dissolving.value = true
  menuOpen.value = false
  const r = cardEl.value?.getBoundingClientRect()
  if (r) burstDust(r.left, r.top, r.width, r.height)
  dissolveTimer = window.setTimeout(async () => {
    if (dirtyWhileDissolving) {
      cancelDissolve()
      return
    }
    const title = task.value?.title ?? '任务'
    await archiveCurrent(true)
    showToast(`「${title}」已归档`)
    window.setTimeout(() => window.orbit.sticky.archive(props.taskId), 850)
  }, 1000)
}

/* ---------------- 数据操作 ---------------- */

async function archiveCurrent(fromDust = false): Promise<void> {
  await mutate((t) => {
    t.archived = true
    t.status = 'done'
    t.doneAt = new Date().toISOString().slice(0, 10)
    t.sticky = null
  })
  if (!fromDust) {
    window.orbit.sticky.archive(props.taskId)
  }
}

async function toggleSub(sub: Subtask): Promise<void> {
  if (dissolving.value) return
  const willAllDone = totalCount.value === doneCount.value + (sub.done ? -1 : 1)
  await mutate((t) => {
    const s = t.subtasks.find((x) => x.id === sub.id)
    if (s) s.done = !s.done
  })
  if (willAllDone && totalCount.value > 0) startDissolve()
}

/** 标题左侧的总复选框：一键全完成 / 全部取消 */
async function toggleAll(): Promise<void> {
  if (dissolving.value || totalCount.value === 0) return
  const next = !allDone.value
  await mutate((t) => {
    t.subtasks.forEach((s) => (s.done = next))
  })
  if (next) startDissolve()
}

async function addSub(): Promise<void> {
  const title = newTitle.value.trim()
  if (!title) return
  if (dissolving.value) {
    // 星尘还没真正归档时新增子任务 → 撤销归档
    dirtyWhileDissolving = true
    cancelDissolve()
  }
  newTitle.value = ''
  await mutate((t) => {
    t.subtasks.push({ id: `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, title, done: false })
  })
  await nextTick()
  footInputEl.value?.focus()
}

function startEditSub(sub: Subtask): void {
  if (dissolving.value) return
  editSubId.value = sub.id
  editSubTitle.value = sub.title
  void nextTick(() => editInputEl.value?.focus())
}

async function saveEditSub(): Promise<void> {
  const id = editSubId.value
  const title = editSubTitle.value.trim()
  editSubId.value = null
  if (!id || !title) return
  await mutate((t) => {
    const s = t.subtasks.find((x) => x.id === id)
    if (s) s.title = title
  })
}

function cancelEditSub(): void {
  editSubId.value = null
}

async function removeSub(id: string): Promise<void> {
  if (dissolving.value) return
  await mutate((t) => {
    t.subtasks = t.subtasks.filter((x) => x.id !== id)
  })
}

async function clearCompleted(): Promise<void> {
  const n = doneCount.value
  if (!n) return
  menuOpen.value = false
  await mutate((t) => {
    t.subtasks = t.subtasks.filter((s) => !s.done)
  })
  showToast(`已清除 ${n} 项已完成子任务`)
}

async function copyPending(): Promise<void> {
  menuOpen.value = false
  const lines = subtasks.value.filter((s) => !s.done).map((s, i) => `${i + 1}. ${s.title}`)
  if (!lines.length) {
    showToast('没有未完成项')
    return
  }
  await window.orbit.clipboard.writeText(`${task.value?.title ?? ''}\n${lines.join('\n')}`)
  showToast(`已复制 ${lines.length} 项未完成子任务`)
}

function locateInList(): void {
  menuOpen.value = false
  window.orbit.sticky.locate(props.taskId)
}

function startEditTitle(): void {
  if (dissolving.value || !task.value) return
  editTaskTitle.value = task.value.title
  editTitleMode.value = true
  void nextTick(() => titleInputEl.value?.focus())
}

async function saveTitle(): Promise<void> {
  const title = editTaskTitle.value.trim()
  editTitleMode.value = false
  if (!title || title === task.value?.title) return
  await mutate((t) => (t.title = title))
}

function cancelTitle(): void {
  editTitleMode.value = false
}

async function togglePinned(): Promise<void> {
  const next = !pinned.value
  pinned.value = next
  await window.orbit.sticky.setPinned(props.taskId, next)
  showToast(next ? '已置顶在桌面' : '已取消置顶 · 会被其他窗口遮挡')
}

function closeNote(): void {
  menuOpen.value = false
  window.orbit.sticky.close(props.taskId)
  window.orbit.sticky.focusMain()
}

/* ---------------- 拖动便签 ---------------- */

function onRootDown(e: PointerEvent): void {
  const el = e.target as HTMLElement
  if (el.closest('.sn-menu, .sn-acts')) return
  menuOpen.value = false
}

function onHeadDown(e: PointerEvent): void {
  if (e.button !== 0) return
  const el = e.target as HTMLElement
  if (el.closest('button, input, [data-no-drag]')) return
  if (editTitleMode.value) return
  const head = el.closest('.sn-head') as HTMLElement | null
  if (!head) return
  e.preventDefault()
  headerDragging.value = true
  head.setPointerCapture(e.pointerId)
  void window.orbit.sticky.moveBegin(props.taskId)
}

function onHeadMove(): void {
  if (!headerDragging.value) return
  void window.orbit.sticky.moveTick(props.taskId)
}

function onHeadUp(e: PointerEvent): void {
  if (!headerDragging.value) return
  headerDragging.value = false
  const head = (e.currentTarget as HTMLElement)?.querySelector?.('.sn-head')
  if (head && (head as HTMLElement).hasPointerCapture?.(e.pointerId)) {
    ;(head as HTMLElement).releasePointerCapture(e.pointerId)
  }
  void window.orbit.sticky.moveEnd(props.taskId)
}

/** 跟随内容伸缩便签高度 */
function syncHeight(): void {
  const el = cardEl.value
  if (!el) return
  window.orbit.sticky.resize(el.offsetHeight)
}

watch([totalCount, editSubId, editTitleMode, toast], () => void nextTick(syncHeight))
watch(task, (t, prev) => {
  if (!t && prev) {
    // 任务在别处被删除或归档：收掉便签窗
    window.orbit.sticky.close(props.taskId)
  } else if (t) {
    pinned.value = t.sticky?.pinned !== false
  }
})

onMounted(async () => {
  await reload()
  offChanged = window.orbit.tasks.onChanged((f) => {
    if (f) {
      file.value = f
      pinned.value = task.value?.sticky?.pinned !== false
    }
  })
  await nextTick(syncHeight)
  window.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  offChanged?.()
  window.removeEventListener('keydown', onKeydown)
  window.clearTimeout(toastTimer)
  window.clearTimeout(dissolveTimer)
  if (dustRAF) cancelAnimationFrame(dustRAF)
})

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    if (menuOpen.value) { menuOpen.value = false; return }
    if (editSubId.value || editTitleMode.value) return
    closeNote()
  }
}
</script>

<template>
  <div class="sn-root" @pointerdown="onRootDown">
    <canvas v-if="dissolving" ref="dustEl" class="sn-dust" aria-hidden="true" />
    <div v-if="loadError" class="sn-card sn-error">{{ loadError }}</div>
    <div
      v-else-if="task"
      ref="cardEl"
      class="sn-card"
      :class="{ dissolving, dragging: headerDragging, unpinned: !pinned }"
      @pointermove="onHeadMove"
      @pointerup="onHeadUp"
      @pointercancel="onHeadUp"
    >
      <div class="sn-head" @pointerdown="onHeadDown" @dblclick="startEditTitle">
        <span class="sn-grip" aria-hidden="true"><i /><i /><i /><i /><i /><i /></span>
        <button
          class="sn-allcb"
          :class="{ on: allDone }"
          :disabled="totalCount === 0 || dissolving"
          :data-tip="allDone ? '取消全部子任务' : '一键完成全部子任务'"
          aria-label="全部完成"
          @click.stop="toggleAll"
        >
          <svg v-if="allDone" viewBox="0 0 12 12" width="10" height="10" fill="none">
            <path d="M2 6.2 4.7 9 10 3.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
        <div class="sn-titlewrap" data-no-drag>
          <input
            v-if="editTitleMode"
            ref="titleInputEl"
            v-model="editTaskTitle"
            class="sn-input sn-title-input"
            @keydown.enter.prevent="saveTitle"
            @keydown.esc.prevent="cancelTitle"
            @blur="saveTitle"
            @pointerdown.stop
          />
          <div v-else class="sn-title" :data-tip="task.archived ? '已归档' : '双击重命名项目'">
            {{ task.title }}
          </div>
          <div class="sn-sub">
            来自「{{ listName }}」· {{ pinned ? '已置顶在桌面' : '未置顶 · 会被其他窗口遮挡' }}
          </div>
        </div>
        <div class="sn-acts" data-no-drag>
          <button
            class="sn-btn"
            :class="{ on: pinned }"
            :data-tip="pinned ? '取消置顶：便签留在桌面，但会被其他窗口遮挡' : '重新置顶到最上层'"
            :aria-label="pinned ? '取消置顶' : '置顶'"
            :aria-pressed="pinned"
            @click.stop="togglePinned"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
              <path d="M9.6 2.2 13.8 6.4l-2.1.5-2.3 2.3.4 2.5-1 1-2.4-2.4L3.2 12l1-1 2.3-2.3L4.1 6.3l1-1 2.5.4 2.3-2.3.7-1.2Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />
              <path v-if="!pinned" class="sn-slash" d="M2.6 2.6 13.4 13.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
            </svg>
          </button>
          <button
            class="sn-btn"
            :class="{ on: menuOpen }"
            :data-tip="menuOpen ? '收起菜单' : '更多操作'"
            aria-label="更多操作"
            :aria-expanded="menuOpen"
            @click.stop="menuOpen = !menuOpen"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor">
              <circle cx="3.2" cy="8" r="1.25" /><circle cx="8" cy="8" r="1.25" /><circle cx="12.8" cy="8" r="1.25" />
            </svg>
          </button>
          <button
            class="sn-btn close"
            data-tip="收起便签（保留进度，可再次拖出）· Esc"
            aria-label="收起便签"
            @click.stop="closeNote"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
              <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
            </svg>
          </button>
        </div>
      </div>

      <div class="sn-prog">
        <div class="sn-prog-meta">
          <span>{{ doneCount }}/{{ totalCount }} 已完成</span>
          <b>{{ progress }}%</b>
        </div>
        <div class="sn-bar"><i :style="{ width: progress + '%' }" /></div>
      </div>

      <ul v-if="totalCount" class="sn-list">
        <li v-for="sub in subtasks" :key="sub.id" class="sn-row" :class="{ done: sub.done, editing: editSubId === sub.id }">
          <button
            class="sn-cb"
            :class="{ on: sub.done }"
            :data-tip="sub.done ? '取消完成' : '标记完成'"
            :aria-label="sub.done ? '取消完成' : '标记完成'"
            @click="toggleSub(sub)"
          >
            <svg v-if="sub.done" viewBox="0 0 12 12" width="10" height="10" fill="none">
              <path d="M2 6.2 4.7 9 10 3.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
          <input
            v-if="editSubId === sub.id"
            ref="editInputEl"
            v-model="editSubTitle"
            class="sn-input sn-sub-input"
            @keydown.enter.prevent="saveEditSub"
            @keydown.esc.prevent="cancelEditSub"
            @blur="saveEditSub"
          />
          <span v-else class="sn-row-t" @dblclick="startEditSub(sub)">{{ sub.title }}</span>
          <div class="sn-row-acts">
            <button
              class="sn-row-btn"
              data-tip="编辑这一项"
              aria-label="编辑"
              @click="startEditSub(sub)"
            >
              <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
                <path d="M10.6 3.1 12.9 5.4 5.9 12.4 3 13l.6-2.9 7-7Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" />
              </svg>
            </button>
            <button
              class="sn-row-btn"
              data-tip="删除这一项"
              aria-label="删除"
              @click="removeSub(sub.id)"
            >
              <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
                <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
              </svg>
            </button>
          </div>
        </li>
      </ul>
      <div v-else class="sn-empty">还没有子任务 · 在下方添加一条</div>

      <div class="sn-foot">
        <input
          ref="footInputEl"
          v-model="newTitle"
          class="sn-add-input"
          placeholder="添加子任务…"
          @keydown.enter.prevent="addSub"
        />
        <button
          class="sn-add-btn"
          :disabled="!newTitle.trim() || dissolving"
          data-tip="添加子任务（回车同效）"
          aria-label="添加子任务"
          @click="addSub"
        >
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
            <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
          </svg>
        </button>
      </div>

      <div v-if="menuOpen" class="sn-menu" @pointerdown.stop>
        <button @click="locateInList">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none"><circle cx="7" cy="7" r="4.2" stroke="currentColor" stroke-width="1.3" /><path d="M10.2 10.2 13.5 13.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" /></svg>
          在清单中定位
        </button>
        <button @click="copyPending">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none"><rect x="5" y="5" width="8" height="8.5" rx="1.4" stroke="currentColor" stroke-width="1.2" /><path d="M10.8 5V4a1.4 1.4 0 0 0-1.4-1.4H4A1.4 1.4 0 0 0 2.6 4v6.4A1.4 1.4 0 0 0 4 11.8h1" stroke="currentColor" stroke-width="1.2" /></svg>
          复制未完成项<span v-if="pendingCount" class="sn-badge">{{ pendingCount }}</span>
        </button>
        <button :disabled="!doneCount" @click="clearCompleted">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none"><path d="M3 5h10M6 5V3.6h4V5M4.4 5l.5 8h6.2l.5-8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" /></svg>
          清除已完成<span v-if="doneCount" class="sn-badge">{{ doneCount }}</span>
        </button>
        <div class="sn-sep" />
        <button class="danger" @click="archiveCurrent(false)">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none"><rect x="2.6" y="3.2" width="10.8" height="3" rx="1" stroke="currentColor" stroke-width="1.2" /><path d="M4 6.2v6.2h8V6.2M6.4 9h3.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" /></svg>
          归档项目
        </button>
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
  overflow: visible;
}
.sn-dust {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 30;
}
.sn-card {
  position: absolute;
  inset: 0;
  background: var(--paper);
  color: var(--ink);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  /* 外阴影由 BrowserWindow 的 hasShadow 原生绘制，与 Orbit 其它窗口一致 */
  transition: opacity 0.45s ease, filter 0.45s ease, transform 0.45s ease;
}
.sn-card.dissolving {
  opacity: 0;
  filter: blur(5px);
  transform: translate(22px, -9px) scale(1.015);
  pointer-events: none;
}
.sn-error { padding: 20px; font-size: 13px; color: var(--ink-3); }

.sn-head {
  display: flex; align-items: flex-start; gap: 7px;
  padding: 13px 11px 8px 12px;
  cursor: grab; touch-action: none;
}
.sn-card.dragging .sn-head { cursor: grabbing; }
.sn-grip {
  flex-shrink: 0; width: 9px; margin-top: 6px;
  display: grid; grid-template-columns: 1fr 1fr; gap: 2.5px; opacity: 0.45;
}
.sn-grip i { display: block; width: 3px; height: 3px; border-radius: 50%; background: var(--ink-2); }
.sn-allcb {
  flex-shrink: 0; width: 18px; height: 18px; margin-top: 2px;
  border-radius: 50%; border: 1.5px solid var(--ink-4);
  background: transparent; color: var(--paper);
  display: grid; place-items: center; cursor: pointer;
}
.sn-allcb.on { background: var(--ink); border-color: var(--ink); }
.sn-allcb:disabled { opacity: 0.4; cursor: default; }
.sn-titlewrap { flex: 1; min-width: 0; }
.sn-title {
  font-size: 14px; font-weight: 650; line-height: 1.35;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sn-sub { font-size: 10.5px; color: var(--ink-3); margin-top: 3px; line-height: 1.4; }
/* 右上角三枚窗口按钮与主窗口 .win-btn 保持同一套尺寸与交互 */
.sn-acts { display: flex; align-items: center; flex-shrink: 0; margin: -5px -7px 0 0; }
.sn-btn {
  width: 36px; height: 32px;
  border: none; border-radius: 6px;
  display: grid; place-items: center;
  color: var(--ink-3); background: transparent;
  cursor: pointer; outline: none;
  transition: background 0.15s, color 0.15s;
}
.sn-btn:focus-visible, .sn-menu button:focus-visible, .sn-cb:focus-visible, .sn-allcb:focus-visible {
  outline: 2px solid var(--ink-3); outline-offset: 1px;
}
.sn-btn:hover { background: var(--line-soft); color: var(--ink); }
.sn-btn.on, .sn-btn[aria-expanded='true'] { color: var(--ink); }
.sn-btn.close:hover { background: var(--danger); color: #fff; }
.sn-slash { opacity: 0; }
.sn-btn:not(.on) .sn-slash { opacity: 1; }

.sn-input {
  width: 100%; height: 26px; padding: 0 5px;
  border: 1px solid var(--ink-3); border-radius: 5px;
  background: var(--paper); color: var(--ink);
  font-family: var(--font-sans); font-size: 12.5px; outline: none;
}
.sn-title-input { font-weight: 650; font-size: 13.5px; }
.sn-sub-input { font-size: 12.5px; }

.sn-prog { padding: 2px 14px 8px; }
.sn-prog-meta {
  display: flex; justify-content: space-between; align-items: baseline;
  font-size: 10.5px; color: var(--ink-3); margin-bottom: 5px;
}
.sn-prog-meta b { color: var(--ink); font-weight: 600; font-size: 11px; }
.sn-bar { height: 3px; border-radius: 3px; background: var(--line-soft); overflow: hidden; }
.sn-bar i { display: block; height: 100%; border-radius: 3px; background: var(--ink); transition: width 0.4s cubic-bezier(0.22, 1, 0.36, 1); }

.sn-list { list-style: none; margin: 0; padding: 2px 7px 5px; }
.sn-row {
  display: flex; align-items: center; gap: 8px;
  padding: 7px 7px; border-radius: 8px; font-size: 12.8px;
}
.sn-row:hover, .sn-row.editing { background: var(--hover); }
.sn-cb {
  flex-shrink: 0; width: 17px; height: 17px; border-radius: 50%;
  border: 1.4px solid var(--ink-4); background: transparent; color: var(--paper);
  display: grid; place-items: center; cursor: pointer;
}
.sn-cb.on { background: var(--ink); border-color: var(--ink); }
.sn-row-t { flex: 1; min-width: 0; line-height: 1.45; word-break: break-word; }
.sn-row.done .sn-row-t { color: var(--ink-4); text-decoration: line-through; text-decoration-color: var(--ink-4); }
.sn-row-acts { display: flex; gap: 1px; opacity: 0; transition: opacity 0.12s; }
.sn-row:hover .sn-row-acts, .sn-row.editing .sn-row-acts { opacity: 1; }
.sn-row-btn {
  width: 21px; height: 21px; border-radius: 5px;
  display: grid; place-items: center; color: var(--ink-3); background: transparent;
}
.sn-row-btn:hover { background: var(--active); color: var(--ink); }
.sn-empty { padding: 10px 14px 14px; font-size: 11.5px; color: var(--ink-4); }

.sn-foot {
  padding: 6px 9px 8px 12px;
  border-top: 1px solid var(--line-soft);
  display: flex; align-items: center; gap: 4px;
}
.sn-add-input {
  flex: 1; min-width: 0; height: 28px; padding: 0 3px;
  border: none; outline: none; background: transparent;
  color: var(--ink); font-family: var(--font-sans); font-size: 12px;
}
.sn-add-input::placeholder { color: var(--ink-4); }
.sn-add-btn {
  flex-shrink: 0; width: 26px; height: 26px; border-radius: 7px;
  display: grid; place-items: center; background: var(--canvas); color: var(--ink-2);
}
.sn-add-btn:disabled { opacity: 0.45; cursor: default; }
.sn-add-btn:not(:disabled):hover { background: var(--active); color: var(--ink); }

.sn-menu {
  position: absolute; top: 46px; right: 10px; z-index: 20;
  min-width: 178px; padding: 5px;
  border-radius: 10px; border: 1px solid var(--line);
  background: var(--paper);
  box-shadow: 0 16px 36px -12px rgba(10, 15, 22, 0.35), 0 6px 14px -8px rgba(10, 15, 22, 0.2);
}
:global(:root[data-theme='dark']) .sn-menu {
  box-shadow: 0 16px 36px -12px rgba(0, 0, 0, 0.75);
}
.sn-menu button {
  width: 100%; height: 31px; padding: 0 8px;
  display: flex; align-items: center; gap: 8px;
  border-radius: 6px; font-size: 12px; color: var(--ink);
  text-align: left; background: transparent; outline: none;
}
.sn-menu button:hover:not(:disabled) { background: var(--hover); }
.sn-menu button:disabled { opacity: 0.4; cursor: default; }
.sn-menu button.danger { color: var(--danger-ink); }
.sn-badge {
  margin-left: auto; min-width: 18px; height: 17px; padding: 0 5px;
  border-radius: 999px; background: var(--canvas); color: var(--ink-3);
  font-size: 10px; display: grid; place-items: center;
}
.sn-sep { height: 1px; margin: 4px 6px; background: var(--line-soft); }

.sn-toast {
  position: absolute; left: 50%; bottom: 12px; transform: translateX(-50%);
  z-index: 25; max-width: calc(100% - 24px);
  padding: 7px 12px; border-radius: 999px;
  background: var(--ink); color: var(--paper);
  font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  pointer-events: none;
  box-shadow: 0 10px 24px -10px rgba(10, 15, 22, 0.55);
}
</style>
