<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import TitleBar from './components/TitleBar.vue'
import SideBar from './components/SideBar.vue'
import SplitHandle from './components/SplitHandle.vue'
import WorkspaceModal from './components/WorkspaceModal.vue'
import DashboardView from './views/DashboardView.vue'
import GoalsView from './views/GoalsView.vue'
import CountdownsView from './views/CountdownsView.vue'
import NotesView from './views/NotesView.vue'
import TasksView from './views/TasksView.vue'
import PomodoroView from './views/PomodoroView.vue'
import SettingsView from './views/SettingsView.vue'
import PipWindow from './components/PipWindow.vue'
import FullWindow from './components/FullWindow.vue'
import WorkspaceLoading from './components/WorkspaceLoading.vue'
import { loadPomodoro, handlePipAction, flushPomodoro, setMode } from './stores/pomodoro'
import { applyWorkspaceState, workspace } from './composables/useWorkspace'
import {
  beginWorkspaceLoading,
  endWorkspaceLoading,
  workspaceLoading
} from './composables/useWorkspaceLoading'
import { layout, saveLayout } from './composables/useLayout'
import { startSearchIndexTracking, stopSearchIndexTracking } from './composables/useSearchIndex'
import { go, nav } from './composables/useNav'
import { restoreSession, startSessionTracking } from './composables/useSession'
import {
  blockKeymap,
  startKeymap,
  stopKeymap,
  useKeyCommand
} from './composables/useKeymap'
import { notes, openNote, resetNotes } from './stores/notes'
import type { OpenWorkspaceResult } from '../../shared/types'
import type { KeybindingAction } from '../../shared/keybindings'

/**
 * 置顶小窗复用主渲染入口，用 #pip 区分：
 * 小窗只挂 PipWindow，不启动工作区流程，也不渲染主界面。
 */
const isPip = typeof window !== 'undefined' && window.location.hash === '#pip'
/** 全屏倒计时同样复用主渲染入口，只挂 FullWindow，不跑第二份计时器 */
const isFull = typeof window !== 'undefined' && window.location.hash === '#full'

/**
 * 标签页拖出后的独立窗口：#note=<相对路径>。
 * 这种窗口只开这一篇笔记，不跑主窗口的会话恢复与侧栏流程。
 */
const detachedNote = (() => {
  if (typeof window === 'undefined') return null
  const match = /^#note=(.+)$/.exec(window.location.hash)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
})()
const isDetached = !!detachedNote

/**
 * 小窗和主窗口共用同一份样式表：给小窗的 <html> 打个标记，
 * 让只属于小窗的窗口级样式（暖色底、字体）不外泄到主窗口。
 */
if (isPip && typeof document !== 'undefined') {
  document.documentElement.classList.add('pip-win')
}

/** 当前视图由 nav 单例托管：会话快照要读它，重启后才知道该回哪个模块 */
const current = computed(() => nav.view)

/** 拖动侧栏分隔条期间置位，用来关掉侧栏的宽度过渡动画（否则拖动会追不上指针） */
const sidebarResizing = ref(false)

/** 最大化时去掉圆角和阴影，让窗口贴满屏幕 */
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
let offPipAction: (() => void) | null = null

onMounted(async () => {
  // 番茄钟只在主窗口加载一次（跨工作区共用）；小窗/全屏/独立笔记窗口都不需要它
  if (!isPip && !isFull && !isDetached) {
    void loadPomodoro()
    offPipAction = window.orbit.pomodoro.onAction((action) => {
      if (action === 'toggle' || action === 'reset' || action === 'skip') handlePipAction(action)
      else if (action === 'mode:focus') setMode('focus')
      else if (action === 'mode:short') setMode('short')
      else if (action === 'mode:long') setMode('long')
    })
  }

  if (isPip || isFull) {
    // 这两个窗口不跑工作区流程，别让它们也顶着一层加载遮罩
    endWorkspaceLoading()
    return
  }

  // 快捷键引擎：主窗口与独立笔记窗口都接，小窗 / 全屏不接管键盘
  startKeymap()

  void startSearchIndexTracking()

  // 启动期一旦 IPC 抛错也不能把遮罩永久留在屏幕上，统一由 finally 关闭
  try {
    beginWorkspaceLoading('正在启动 Orbit…')

    // 独立窗口没有缩放手柄，也不需要最大化状态，省掉一次 IPC 往返
    if (!isDetached) {
      const state = await window.orbit.window.getState()
      maximized.value = state.maximized
      offMaximized = window.orbit.window.onMaximizedChanged((v) => {
        maximized.value = v
      })
    }

    // 启动流程：勾了「不再询问」时主进程直接带回已打开的工作区；
    // 否则交给选择弹窗，用户也可以关掉它进入「未打开工作区」空状态。
    // 独立窗口不跑完整启动：主进程的工作区已由主窗口打开，
    // 这里只要 settings 里的 last/recent，跳过重扫目录与重建索引。
    const startup = await window.orbit.workspace.startup(isDetached)
    workspace.recent = startup.recent
    workspace.last = startup.last
    workspace.defaultDir = startup.defaultDir
    workspace.skipPrompt = startup.skipPrompt

    // 独立笔记窗口只承接一篇笔记：不恢复主窗口标签，也不写回会话快照。
    if (isDetached) {
      // 关键：先把主进程已打开的工作区同步过来。
      // 否则 workspace.root 为空，NotesView 会停在「先打开工作区」空态，
      // 即便 #note 里带着路径也不会去读盘 —— 表现就是拖出来一个空笔记窗口。
      const opened = await window.orbit.workspace.current()
      if (opened) {
        applyWorkspaceState(opened)
      } else if (startup.opened) {
        applyWorkspaceState(startup.opened)
      } else if (startup.last) {
        // 冷启动兜底：主进程还没打开工作区时，用上次目录打开
        await openPath(startup.last)
      }

      if (workspace.root && detachedNote) {
        beginWorkspaceLoading('正在打开笔记…', detachedNote)
        resetNotes()
        go('notes')
        await openNote(detachedNote)
        notes.tabs = notes.tabs.filter((tab) => tab.relPath === detachedNote)
        if (notes.tabs.length) notes.active = detachedNote
      }
      return
    }

    if (startup.opened) {
      applyWorkspaceState(startup.opened)
      // 打开工作区之后再还原：快照要拿 root 和目录树校验标签还在不在。
      // 恢复失败不该影响启动，兜住异常继续往下走。
      try {
        await restoreSession()
      } catch (err) {
        console.warn('恢复上次位置失败', err)
      }
    } else {
      modal.value = 'startup'
    }

    // 位置跟踪从这一刻开始：之后每次切模块 / 换笔记 / 挪光标都会节流落盘
    startSessionTracking()

    // 主进程切换工作区后广播，保证多窗口/后续派生视图看到同一份状态
    offWorkspace = window.orbit.workspace.onChanged((s) => applyWorkspaceState(s))
    // 设置页修改自动保存延迟后同步到所有窗口
    offConfig = window.orbit.workspace.onConfigChanged((c) => {
      workspace.config = c
    })
  } catch (err) {
    // 启动失败时退回选择弹窗，让用户还能手动打开工作区
    console.warn('启动流程失败', err)
    error.value = err instanceof Error ? err.message : '启动失败'
    if (!modal.value) modal.value = 'startup'
  } finally {
    endWorkspaceLoading()
  }
})

onUnmounted(() => {
  offMaximized?.()
  offWorkspace?.()
  offConfig?.()
  offPipAction?.()
  stopSearchIndexTracking()
  stopKeymap()
  flushPomodoro()
})

const VIEWS = {
  dashboard: DashboardView,
  goals: GoalsView,
  countdowns: CountdownsView,
  notes: NotesView,
  tasks: TasksView,
  pomodoro: PomodoroView
} as const

/**
 * 设置不再占主视图：点侧栏设置时只开弹窗，背后保留原来那个模块。
 * 老会话里若记着 settings，启动时回落到工作台，避免出现没有弹窗壳的设置页。
 */
const currentView = computed(() => {
  const key = current.value === 'settings' ? 'dashboard' : current.value
  return VIEWS[key as keyof typeof VIEWS] ?? DashboardView
})
const settingsOpen = ref(false)
const settingsReturn = ref('dashboard')

function handleNavigate(view: string) {
  if (view === 'settings') {
    settingsReturn.value = settingsOpen.value
      ? settingsReturn.value
      : current.value === 'settings' ? 'dashboard' : current.value
    settingsOpen.value = true
    return
  }
  settingsOpen.value = false
  go(view)
}

function closeSettings() {
  if (!settingsOpen.value) return
  settingsOpen.value = false
  go(settingsReturn.value || 'dashboard')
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

  if (res.state) {
    applyWorkspaceState(res.state)
    // 重新打开的正好是上次那个工作区时，接着还原上次的位置；
    // 换成别的工作区则快照的 root 对不上，restoreSession 自己会跳过。
    try {
      await restoreSession()
    } catch (err) {
      console.warn('恢复上次位置失败', err)
    }
  }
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
  beginWorkspaceLoading(isClaim ? '正在创建工作区…' : '正在打开工作区…', root)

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
    endWorkspaceLoading()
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
  beginWorkspaceLoading('正在新建工作区…', name)
  try {
    const res = await window.orbit.workspace.create(name, parent)
    await applyResult(res, 'create')
  } catch (err) {
    error.value = err instanceof Error ? err.message : '创建工作区失败'
  } finally {
    busy.value = false
    endWorkspaceLoading()
  }
}

/** 打开系统默认位置的工作区；首次使用时主进程会建好目录与标记 */
async function openDefault() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  beginWorkspaceLoading('正在打开默认工作区…', workspace.defaultDir)
  try {
    const res = await window.orbit.workspace.openDefault()
    await applyResult(res, 'startup')
  } catch (err) {
    error.value = err instanceof Error ? err.message : '打开默认工作区失败'
  } finally {
    busy.value = false
    endWorkspaceLoading()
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

/** 独立笔记窗口的标题栏按钮 */
function detachedMinimize(): void {
  void window.orbit.window.minimize()
}
function detachedClose(): void {
  void window.orbit.window.close()
}

/* ------------------------------------------------------------------
   全局快捷键
   键位定义在 shared/keybindings.ts（用户可在设置里改），这里只声明
   「按下之后做什么」。模块内的动作（新建笔记、保存、重命名……）由各自
   的视图注册，所以这里不需要判断当前在哪个模块。
   ------------------------------------------------------------------ */
useKeyCommand('app.settings', () => {
  handleNavigate('settings')
  return true
})

useKeyCommand('app.toggle-sidebar', () => {
  toggleSidebar()
  return true
})

useKeyCommand('app.switch-workspace', () => {
  if (busy.value) return false
  showModal('switch')
  return true
})

/* 页面缩放：档位由主进程统一应用并落盘，小窗与全屏倒计时不受影响 */
useKeyCommand('app.zoom-in', () => {
  void window.orbit.window.zoom.step(1)
  return true
})

useKeyCommand('app.zoom-out', () => {
  void window.orbit.window.zoom.step(-1)
  return true
})

useKeyCommand('app.zoom-reset', () => {
  void window.orbit.window.zoom.reset()
  return true
})

const NAV_SHORTCUTS: { action: KeybindingAction; view: string }[] = [
  { action: 'nav.dashboard', view: 'dashboard' },
  { action: 'nav.goals', view: 'goals' },
  { action: 'nav.countdowns', view: 'countdowns' },
  { action: 'nav.notes', view: 'notes' },
  { action: 'nav.tasks', view: 'tasks' },
  { action: 'nav.pomodoro', view: 'pomodoro' }
]

for (const item of NAV_SHORTCUTS) {
  useKeyCommand(item.action, () => {
    handleNavigate(item.view)
    return true
  })
}

/**
 * 工作区弹窗、设置面板开着时把快捷键挂起：
 * 里面的输入框不该被 Ctrl+N 之类穿透，设置页录制键位时也才能收到原始按键。
 */
let releaseModalKeys: (() => void) | null = null
watch(
  () => !!modal.value || settingsOpen.value,
  (open) => {
    if (open && !releaseModalKeys) {
      releaseModalKeys = blockKeymap()
    } else if (!open && releaseModalKeys) {
      releaseModalKeys()
      releaseModalKeys = null
    }
  }
)

/* ------------------------------------------------------------------
   窗口缩放
   原生阴影窗口的缩放热区在卡片四周，用户可以直接从卡片边缘开始拖拽。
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
  <FullWindow v-if="isFull" />
  <PipWindow v-else-if="isPip" />

  <!-- 标签页拖出后的独立笔记窗口：只留标题栏和笔记编辑区 -->
  <div v-else-if="isDetached" class="detached-shell">
    <div class="detached-bar">
      <span class="dt-title">{{ detachedNote?.split('/').pop()?.replace(/\.md$/i, '') || '笔记' }}</span>
      <span class="dt-sub">独立窗口</span>
      <span class="dt-spacer" />
      <button class="dt-btn" aria-label="最小化" @click="detachedMinimize">—</button>
      <button class="dt-btn" aria-label="关闭" @click="detachedClose">✕</button>
    </div>
    <div class="detached-body">
      <NotesView />
    </div>
    <WorkspaceLoading
      v-if="workspaceLoading.active"
      :title="workspaceLoading.title"
      :detail="workspaceLoading.detail"
    />
  </div>

  <!-- 最大化时圆角和阴影自动收掉 -->
  <div v-else class="shell" :class="{ maxed: maximized }">
    <!-- 侧栏宽度用 CSS 变量下发，SideBar 内部的 min-width 也跟着走 -->
    <div
      class="app"
      :class="{ collapsed: layout.sidebarCollapsed, resizing: sidebarResizing, shadow: !maximized }"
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
        <SideBar
          :current="settingsOpen ? 'settings' : (current === 'settings' ? 'dashboard' : current)"
          @navigate="handleNavigate"
        />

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
            @navigate="handleNavigate"
            @open-workspace="showModal('switch')"
            @toggle-sidebar="toggleSidebar"
          />
        </main>
      </div>

      <!-- 弹窗挂在应用卡片内部：遮罩只覆盖卡片、跟随圆角裁切 -->
      <SettingsView v-if="settingsOpen" @close="closeSettings" />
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

      <!-- 启动 / 切换工作区期间盖住卡片，直到新工作区真正挂上 -->
      <WorkspaceLoading
        v-if="workspaceLoading.active"
        :title="workspaceLoading.title"
        :detail="workspaceLoading.detail"
      />
    </div>

    <!-- 窗口边缘的缩放手柄（最大化时隐藏） -->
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
.detached-shell {
  position: relative;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--paper);
}

.detached-bar {
  height: 38px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  border-bottom: 1px solid var(--line-soft);
  -webkit-app-region: drag;
  user-select: none;
}
.detached-bar .dt-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
}
.detached-bar .dt-sub {
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: .08em;
  color: var(--ink-4);
}
.detached-bar .dt-spacer { flex: 1; }
.detached-bar .dt-btn {
  width: 28px;height: 26px;
  border: none;background: transparent;border-radius: 5px;
  color: var(--ink-3);font-size: 12px;cursor: pointer;
  -webkit-app-region: no-drag;
}
.detached-bar .dt-btn:hover { background: var(--line-soft); color: var(--ink); }

.detached-body { flex: 1; min-height: 0; }
/* 独立窗口只写笔记：文件树、大纲栏和两条拖动条都不出现 */
.detached-body :deep(.notes > .tree),
.detached-body :deep(.notes > .split-handle),
.detached-body :deep(.editor-row > .outline),
.detached-body :deep(.editor-row > .split-handle) { display: none; }

.shell {
  position: relative;
  height: 100%;
  display: flex;
  box-sizing: border-box;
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
  box-shadow: 0 1px 3px rgba(10, 15, 22, 0.05),
    0 10px 24px rgba(10, 15, 22, 0.1),
    0 20px 48px -16px rgba(10, 15, 22, 0.18);
  transition: border-radius 0.18s ease, box-shadow 0.18s ease;
}

.shell.maxed .app,
.app.shadow {
  border-radius: var(--radius);
  border-color: rgba(10, 15, 22, 0.08);
  box-shadow: 0 1px 3px rgba(10, 15, 22, 0.05),
    0 10px 24px rgba(10, 15, 22, 0.1),
    0 20px 48px -16px rgba(10, 15, 22, 0.18);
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

.rz {
  position: absolute;
  z-index: 20;
  -webkit-app-region: no-drag;
}

/* 缩放热区：窗口边缘四周 */
.rz-n {
  top: -8px;
  left: 8px;
  right: 8px;
  height: 12px;
  cursor: n-resize;
}

.rz-s {
  bottom: -8px;
  left: 8px;
  right: 8px;
  height: 12px;
  cursor: s-resize;
}

.rz-w {
  left: -8px;
  top: 8px;
  bottom: 8px;
  width: 12px;
  cursor: w-resize;
}

.rz-e {
  right: -8px;
  top: 8px;
  bottom: 8px;
  width: 12px;
  cursor: e-resize;
}

.rz-nw {
  left: -8px;
  top: -8px;
  width: 18px;
  height: 18px;
  cursor: nwse-resize;
}

.rz-ne {
  right: -8px;
  top: -8px;
  width: 18px;
  height: 18px;
  cursor: nesw-resize;
}

.rz-sw {
  left: -8px;
  bottom: -8px;
  width: 18px;
  height: 18px;
  cursor: nesw-resize;
}

.rz-se {
  right: -8px;
  bottom: -8px;
  width: 18px;
  height: 18px;
  cursor: nwse-resize;
}
</style>
