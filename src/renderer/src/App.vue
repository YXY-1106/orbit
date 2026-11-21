<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import TitleBar from './components/TitleBar.vue'
import SideBar from './components/SideBar.vue'
import SplitHandle from './components/SplitHandle.vue'
import WorkspaceModal from './components/WorkspaceModal.vue'
import DashboardView from './views/DashboardView.vue'
import GoalsView from './views/GoalsView.vue'
import CountdownsView from './views/CountdownsView.vue'
import NotesView from './views/NotesView.vue'
import ProfileView from './views/ProfileView.vue'
import SettingsView from './views/SettingsView.vue'
import { applyWorkspaceState, workspace } from './composables/useWorkspace'
import { layout, saveLayout } from './composables/useLayout'
import type { OpenWorkspaceResult } from '../../shared/types'

/** 当前视图。M1 只有路由切换，内容在后续里程碑补齐。 */
const current = ref('dashboard')

/** 拖动侧栏分隔条期间置位，用来关掉侧栏的宽度过渡动画（否则拖动会追不上指针） */
const sidebarResizing = ref(false)

/** 最大化时去掉外阴影留出的边距，让卡片贴满屏幕 */
const maximized = ref(false)

type ModalMode = 'startup' | 'switch' | 'create' | 'claim'
const modal = ref<ModalMode | null>(null)
/** 待认领的目录：所选文件夹还没有 .orbit 标记 */
const claim = ref<{ root: string; dirName: string } | null>(null)
const busy = ref(false)
const error = ref('')

let offMaximized: (() => void) | null = null
let offWorkspace: (() => void) | null = null
let offConfig: (() => void) | null = null

onMounted(async () => {
  const state = await window.orbit.window.getState()
  maximized.value = state.maximized
  offMaximized = window.orbit.window.onMaximizedChanged((v) => {
    maximized.value = v
  })

  // 启动流程：勾了「不再询问」时主进程直接带回已打开的工作区；
  // 否则交给选择弹窗，用户也可以关掉它进入「未打开工作区」空状态。
  const startup = await window.orbit.workspace.startup()
  workspace.recent = startup.recent
  workspace.last = startup.last
  workspace.defaultDir = startup.defaultDir
  workspace.skipPrompt = startup.skipPrompt

  if (startup.opened) applyWorkspaceState(startup.opened)
  else modal.value = 'startup'

  // 主进程切换工作区后广播，保证多窗口/后续派生视图看到同一份状态
  offWorkspace = window.orbit.workspace.onChanged((s) => applyWorkspaceState(s))
  // 设置页修改自动保存延迟后同步到所有窗口
  offConfig = window.orbit.workspace.onConfigChanged((c) => {
    workspace.config = c
  })
})

onUnmounted(() => {
  offMaximized?.()
  offWorkspace?.()
  offConfig?.()
})

const VIEWS = {
  dashboard: DashboardView,
  goals: GoalsView,
  countdowns: CountdownsView,
  notes: NotesView,
  profile: ProfileView,
  settings: SettingsView
} as const

const currentView = computed(() => VIEWS[current.value as keyof typeof VIEWS])

function go(view: string) {
  current.value = view
}

/**
 * 切换侧栏收起状态并立即落盘。
 * 顶栏按钮和笔记页的 Ctrl+B 都走这里，保证两条入口行为一致（需求 §8.5 要求持久化）。
 */
function toggleSidebar() {
  layout.sidebarCollapsed = !layout.sidebarCollapsed
  void saveLayout({ sidebarCollapsed: layout.sidebarCollapsed })
}

function showModal(mode: ModalMode) {
  error.value = ''
  modal.value = mode
}

function closeModal() {
  if (busy.value) return
  modal.value = null
  claim.value = null
  error.value = ''
}

/**
 * 统一处理打开/新建的结果。
 * 无标记目录进入认领确认；失败时尽量把原因显示在弹窗里，
 * 若当前没有弹窗（例如从顶栏「最近」直接打开），就打开切换框承接错误。
 */
async function applyResult(res: OpenWorkspaceResult, fallback: ModalMode) {
  if (res.needsClaim && res.root) {
    claim.value = { root: res.root, dirName: res.dirName || res.root }
    error.value = ''
    modal.value = 'claim'
    return
  }
  if (!res.ok) {
    error.value = res.error || '操作失败'
    if (!modal.value) modal.value = fallback
    return
  }

  if (res.state) applyWorkspaceState(res.state)
  if (res.recent) workspace.recent = res.recent
  modal.value = null
  claim.value = null
  error.value = ''
}

/**
 * 打开一个目录。isClaim 为 true 表示用户已确认在该目录创建工作区。
 *
 * 切换顺序（需求 P06）：保存当前文档 → 停掉 watcher → 清空索引与标签页 → 载入新工作区。
 * 编辑器、watcher、索引尚未接入，当前只有「清空树与选中态」这一步是真实生效的，
 * 其余三步留在这里，后续模块接入时按顺序补上，避免到处散落切换逻辑。
 */
async function openPath(root: string, isClaim = false) {
  if (busy.value) return
  busy.value = true
  error.value = ''

  try {
    if (!isClaim) {
      workspace.root = null
      workspace.name = null
      workspace.tree = []
    }
    const res = await window.orbit.workspace.open(root, isClaim)
    await applyResult(res, 'switch')
  } catch (err) {
    // IPC 本身失败（主进程异常）时也要把原因留在弹窗里，而不是静默卡住
    error.value = err instanceof Error ? err.message : '打开工作区失败'
    if (!modal.value) modal.value = 'switch'
  } finally {
    busy.value = false
  }
}

/** 打开系统目录选择框；选中后再走一次 openPath（可能需要认领） */
async function pickFolder() {
  if (busy.value) return
  busy.value = true
  let dir: string | null = null
  try {
    dir = await window.orbit.workspace.pickDirectory()
  } catch {
    error.value = '无法打开文件夹选择框'
    return
  } finally {
    busy.value = false
  }
  if (dir) await openPath(dir)
}

async function createNew(name: string, parent: string) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const res = await window.orbit.workspace.create(name, parent)
    await applyResult(res, 'create')
  } catch (err) {
    error.value = err instanceof Error ? err.message : '创建工作区失败'
  } finally {
    busy.value = false
  }
}

/** 打开系统默认位置的工作区；首次使用时主进程会建好目录与标记 */
async function openDefault() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const res = await window.orbit.workspace.openDefault()
    await applyResult(res, 'startup')
  } catch (err) {
    error.value = err instanceof Error ? err.message : '打开默认工作区失败'
  } finally {
    busy.value = false
  }
}

function confirmClaim() {
  if (claim.value) openPath(claim.value.root, true)
}

/** 「启动时不再询问」立即落盘，下次启动由主进程判断 */
async function setSkipPrompt(value: boolean) {
  workspace.skipPrompt = value
  await window.orbit.settings.set({ skipWorkspacePrompt: value })
}

function openInExplorer() {
  window.orbit.workspace.openInExplorer()
}

/* ------------------------------------------------------------------
   窗口缩放
   透明无边框窗口的原生缩放区在窗口真实边缘，而可见卡片还往里缩了 32px，
   用户抓到的是卡片边、抓不到窗口边。这里在卡片可见边缘放一圈透明手柄，
   按下后把屏幕坐标发给主进程换算 bounds，实现"抓到哪就能从哪缩放"。
   ------------------------------------------------------------------ */
type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
const RESIZE_DIRS: ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']
const resizing = ref<ResizeDir | null>(null)

function startResize(e: PointerEvent, dir: ResizeDir) {
  if (maximized.value) return
  e.preventDefault()
  // 捕获指针，鼠标移出手柄后仍能继续收到 move 事件
  ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
  resizing.value = dir
  window.orbit.window.beginResize(dir, e.screenX, e.screenY)
}

function onResizeMove(e: PointerEvent) {
  if (!resizing.value) return
  window.orbit.window.resizeTo(e.screenX, e.screenY)
}

function endResize() {
  if (!resizing.value) return
  resizing.value = null
  window.orbit.window.endResize()
}
</script>

<template>
  <!-- shell 负责留出画阴影的空间；最大化时收掉 -->
  <div class="shell" :class="{ maxed: maximized }">
    <!-- 侧栏宽度用 CSS 变量下发，SideBar 内部的 min-width 也跟着走 -->
    <div
      class="app"
      :class="{ collapsed: layout.sidebarCollapsed, resizing: sidebarResizing }"
      :style="{ '--sidebar-w': `${layout.sidebarWidth}px` }"
    >
      <TitleBar
        :maximized="maximized"
        :workspace-name="workspace.name"
        :workspace-root="workspace.root"
        :recent-workspaces="workspace.recent"
        @toggle-sidebar="toggleSidebar"
        @switch-workspace="showModal('switch')"
        @create-workspace="showModal('create')"
        @open-recent="openPath"
        @open-in-explorer="openInExplorer"
      />

      <div class="body">
        <SideBar :current="current" @navigate="go" />

        <!-- 收起时侧栏宽度为 0，分隔条跟着消失，避免留下一条抓不到的线 -->
        <SplitHandle
          v-if="!layout.sidebarCollapsed"
          :model-value="layout.sidebarWidth"
          panel="sidebar"
          side="left"
          label="调整侧栏宽度"
          @update:model-value="layout.sidebarWidth = $event"
          @dragging="sidebarResizing = $event"
          @commit="saveLayout({ sidebarWidth: $event })"
        />

        <main class="main">
          <component
            :is="currentView"
            @navigate="go"
            @open-workspace="showModal('switch')"
            @toggle-sidebar="toggleSidebar"
          />
        </main>
      </div>

      <!-- 弹窗挂在应用卡片内部：遮罩只覆盖卡片、跟随圆角裁切，不会盖住窗口外的阴影区 -->
      <WorkspaceModal
        v-if="modal"
        :mode="modal"
        :current-name="workspace.name"
        :current-root="workspace.root"
        :recent="workspace.recent"
        :last="workspace.last"
        :default-dir="workspace.defaultDir"
        :claim="claim"
        :busy="busy"
        :error="error"
        :skip-prompt="workspace.skipPrompt"
        @close="closeModal"
        @open-recent="openPath"
        @open-default="openDefault"
        @pick-folder="pickFolder"
        @new-workspace="showModal('create')"
        @create="createNew"
        @claim-confirm="confirmClaim"
        @set-skip="setSkipPrompt"
      />
    </div>

    <!-- 卡片可见边缘的缩放手柄（最大化时隐藏） -->
    <template v-if="!maximized">
      <div
        v-for="dir in RESIZE_DIRS"
        :key="dir"
        class="rz"
        :class="`rz-${dir}`"
        @pointerdown="startResize($event, dir)"
        @pointermove="onResizeMove"
        @pointerup="endResize"
        @pointercancel="endResize"
      />
    </template>
  </div>
</template>

<style scoped>
.shell {
  position: relative;
  height: 100%;
  padding: var(--window-margin);
  display: flex;
  box-sizing: border-box;
  transition: padding 0.18s ease;
}

.shell.maxed {
  padding: 0;
}

.app {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--paper);
  /* 作为内部弹窗的定位参照：遮罩只覆盖卡片区域，并被 overflow 按圆角裁切 */
  position: relative;
  border-radius: var(--radius);
  border: 1px solid rgba(10, 15, 22, 0.08);
  overflow: hidden;
  /* 三层阴影，按 ui.html 的层次来。
     最大一层向下延伸约 28px（blur 48/2 + spread -16 + offset 20），
     所以 --window-margin 必须 ≥ 32px 才不会被裁掉。 */
  box-shadow:
    0 1px 3px rgba(10, 15, 22, 0.05),
    0 10px 24px rgba(10, 15, 22, 0.1),
    0 20px 48px -16px rgba(10, 15, 22, 0.18);
  transition: border-radius 0.18s ease, box-shadow 0.18s ease;
}

.shell.maxed .app {
  border-radius: 0;
  border-color: transparent;
  box-shadow: none;
}

.body {
  flex: 1;
  display: flex;
  min-height: 0;
}

/* 拖动侧栏时取消宽度过渡：0.26s 的缓动会让侧栏明显落后于指针 */
.app.resizing .sidebar {
  transition: none;
}

.main {
  flex: 1;
  min-width: 0;
  overflow: auto;
}

/* 缩放热区：主要落在卡片外的留白里，只向卡片内吃 1px，避免挡住内容与滚动条 */
.rz {
  position: absolute;
  z-index: 20;
  -webkit-app-region: no-drag;
}

.rz-n {
  top: calc(var(--window-margin) - 11px);
  left: calc(var(--window-margin) + 14px);
  right: calc(var(--window-margin) + 14px);
  height: 12px;
  cursor: n-resize;
}

.rz-s {
  bottom: calc(var(--window-margin) - 11px);
  left: calc(var(--window-margin) + 14px);
  right: calc(var(--window-margin) + 14px);
  height: 12px;
  cursor: s-resize;
}

.rz-w {
  left: calc(var(--window-margin) - 11px);
  top: calc(var(--window-margin) + 14px);
  bottom: calc(var(--window-margin) + 14px);
  width: 12px;
  cursor: w-resize;
}

.rz-e {
  right: calc(var(--window-margin) - 11px);
  top: calc(var(--window-margin) + 14px);
  bottom: calc(var(--window-margin) + 14px);
  width: 12px;
  cursor: e-resize;
}

.rz-nw {
  left: calc(var(--window-margin) - 16px);
  top: calc(var(--window-margin) - 16px);
  width: 18px;
  height: 18px;
  cursor: nwse-resize;
}

.rz-ne {
  right: calc(var(--window-margin) - 16px);
  top: calc(var(--window-margin) - 16px);
  width: 18px;
  height: 18px;
  cursor: nesw-resize;
}

.rz-sw {
  left: calc(var(--window-margin) - 16px);
  bottom: calc(var(--window-margin) - 16px);
  width: 18px;
  height: 18px;
  cursor: nesw-resize;
}

.rz-se {
  right: calc(var(--window-margin) - 16px);
  bottom: calc(var(--window-margin) - 16px);
  width: 18px;
  height: 18px;
  cursor: nwse-resize;
}
</style>
