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
import CheckinAlertToast from './components/CheckinAlertToast.vue'
import TaskReminderToast from './components/TaskReminderToast.vue'
import UpdateToast from './components/UpdateToast.vue'
import CheckinAlertWindow from './components/CheckinAlertWindow.vue'
import QuickCapture from './components/QuickCapture.vue'
import StickyNoteView from './components/StickyNoteView.vue'
import { loadPomodoro, handlePipAction, flushPomodoro, setMode } from './stores/pomodoro'
import {
  applyWorkspaceConfig,
  applyWorkspaceState,
  setWorkspaceConfig,
  workspace
} from './composables/useWorkspace'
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
import { applyDefaultMode, notes, openNote, resetNotes } from './stores/notes'
import { flushPersist as flushTasksPersist, tasks as taskStore } from './stores/tasks'
import type { OpenFileRequest, OpenWorkspaceResult } from '../../shared/types'
import type { KeybindingAction } from '../../shared/keybindings'

/**
 * 置顶小窗复用主渲染入口，用 #pip 区分：
 * 小窗只挂 PipWindow，不启动工作区流程，也不渲染主界面。
 */
const isPip = typeof window !== 'undefined' && window.location.hash === '#pip'
/** 全屏倒计时同样复用主渲染入口，只挂 FullWindow，不跑第二份计时器 */
const isFull = typeof window !== 'undefined' && window.location.hash === '#full'
/** 系统级打卡提醒窗口：独立置顶小窗，只挂提醒卡片，不跑主界面流程 */
const isAlert = typeof window !== 'undefined' && window.location.hash === '#alert'
/** 全局快速收集窗口：独立无边框小窗，只挂 QuickCapture */
const isQuick = typeof window !== 'undefined' && window.location.hash === '#quick'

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
/** 桌面置顶便签窗口：#sticky（兼容旧 #sticky=<taskId>），只挂一张便签，不跑主界面流程 */
const isSticky = typeof window !== 'undefined' && /^#sticky(?:=|$)/.test(window.location.hash)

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
/**
 * 「打开方式」带来、但所在目录还不是工作区的文件（绝对路径）。
 * 用户确认认领后，工作区一打开就把它接着打开。
 */
const pendingFile = ref<string | null>(null)
const busy = ref(false)
const error = ref('')

let offMaximized: (() => void) | null = null
let offWorkspace: (() => void) | null = null
let offConfig: (() => void) | null = null
let offPipAction: (() => void) | null = null
let offOpenFile: (() => void) | null = null
let offSettings: (() => void) | null = null
let offStickyLocate: (() => void) | null = null
let offStickyLocateMany: (() => void) | null = null
let offStickyPick: (() => void) | null = null

/** 把主题写到根元素上：CSS 变量在 tokens.css 里按 data-theme 切换 */
function applyTheme(theme: string): void {
  if (theme === 'dark') document.documentElement.setAttribute('data-theme', 'dark')
  else document.documentElement.removeAttribute('data-theme')
}

onMounted(async () => {
  // 先把默认排版写进 DOM，避免打开工作区前闪一下默认样式
  applyWorkspaceConfig(workspace.config)

  // 番茄钟只在主窗口加载一次（跨工作区共用）；小窗/全屏/提醒窗/独立笔记窗口都不需要它
  if (!isPip && !isFull && !isAlert && !isQuick && !isDetached) {
    void loadPomodoro()
    offPipAction = window.orbit.pomodoro.onAction((action) => {
      if (action === 'toggle' || action === 'reset' || action === 'skip') handlePipAction(action)
      else if (action === 'mode:focus') setMode('focus')
      else if (action === 'mode:short') setMode('short')
      else if (action === 'mode:long') setMode('long')
    })
  }

  // 主题：所有窗口（含便签 / 小窗）启动即按已保存设置应用，并跟随设置变更即时切换
  try {
    const saved = await window.orbit.settings.get()
    applyTheme(saved.theme)
  } catch {
    // 读设置失败按浅色启动，不阻断流程
  }
  offSettings = window.orbit.settings.onChanged((s) => applyTheme(s.theme))

  if (isPip || isFull || isAlert || isQuick || isSticky) {
    // 这几个窗口不跑工作区流程，别让它们也顶着一层加载遮罩
    endWorkspaceLoading()
    return
  }

  // 快捷键引擎：主窗口与独立笔记窗口都接，小窗 / 全屏不接管键盘
  startKeymap()

  // 桌面便签发来的定位 / 去清单选择：主窗口负责切到清单页，清单页消费请求做高亮 / 闪烁
  if (!isDetached) {
    offStickyLocate = window.orbit.sticky.onLocate((taskId) => {
      taskStore.locateIds = [taskId]
      taskStore.locateAt += 1
      handleNavigate('tasks')
    })
    offStickyLocateMany = window.orbit.sticky.onLocateMany((ids) => {
      taskStore.locateIds = [...ids]
      taskStore.locateAt += 1
      handleNavigate('tasks')
    })
    offStickyPick = window.orbit.sticky.onPick(() => {
      taskStore.pickPulseAt = Date.now()
      handleNavigate('tasks')
    })
  }

  // 字号滚轮挂在 capture 阶段，避免 CodeMirror / 列表先把事件吃掉；
  // passive: false 才能 preventDefault，挡掉 Chromium 自带的 Ctrl+滚轮页面缩放。
  document.addEventListener('wheel', onFontWheel, { capture: true, passive: false })

  void startSearchIndexTracking()

  // 启动期一旦 IPC 抛错也不能把遮罩永久留在屏幕上，统一由 finally 关闭
  try {
    beginWorkspaceLoading('正在启动 Orbit…')

    // 主窗口和独立笔记窗口都需要最大化状态：前者驱动缩放手柄，后者切换最大化/还原图标
    const state = await window.orbit.window.getState()
    maximized.value = state.maximized
    offMaximized = window.orbit.window.onMaximizedChanged((v) => {
      maximized.value = v
    })

    // 启动流程：勾了「不再询问」时主进程直接带回已打开的工作区；
    // 否则交给选择弹窗，用户也可以关掉它进入「未打开工作区」空状态。
    // 独立窗口不跑完整启动：主进程的工作区已由主窗口打开，
    // 这里只要 settings 里的 last/recent，跳过重扫目录与重建索引。
    const startup = await window.orbit.workspace.startup(isDetached)
    workspace.recent = startup.recent
    workspace.last = startup.last
    workspace.defaultDir = startup.defaultDir
    workspace.skipPrompt = startup.skipPrompt

    // 所有窗口都跟随工作区设置变化（独立笔记窗口也要跟着改字号、字体）
    offConfig = window.orbit.workspace.onConfigChanged((c) => {
      workspace.config = c
      applyWorkspaceConfig(c)
    })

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

      // 独立窗口没有会话恢复流程，直接按工作区默认模式打开
      await applyDefaultMode()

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
      // 先按工作区默认模式起步；有会话快照时下面的 restoreSession 会覆盖它
      await applyDefaultMode()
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

    // 系统「打开方式」带进来的文件：工作区已由主进程按文件所在目录打开，
    // 这里不再恢复上次位置，直接定位到那篇笔记（可能先要确认认领目录）。
    // 放在 startSessionTracking 之后，这次跳转本身才会被记进会话位置。
    if (startup.openFile) await handleOpenFileRequest(startup.openFile)

    // 主进程切换工作区后广播，保证多窗口/后续派生视图看到同一份状态
    offWorkspace = window.orbit.workspace.onChanged((s) => applyWorkspaceState(s))

    // Orbit 已经在跑时再双击 .md：主进程把解析结果推过来，走同一套处理
    offOpenFile = window.orbit.app.onOpenFile((req) => {
      void handleOpenFileRequest(req)
    })
  } catch (err) {
    // 启动失败时退回选择弹窗，让用户还能手动打开工作区
    console.warn('启动流程失败', err)
    error.value = err instanceof Error ? err.message : '启动失败'
    if (!modal.value) modal.value = 'startup'
  } finally {
    endWorkspaceLoading()
    // 告诉主进程「界面已就绪」：早于挂载到达的「打开方式」文件会在这之后补发。
    // 独立笔记窗口不接「打开方式」，别让它把排队的文件领走
    if (!isDetached && !isSticky) window.orbit.app.ready()
  }
})

onUnmounted(() => {
  offMaximized?.()
  offWorkspace?.()
  offConfig?.()
  offPipAction?.()
  offOpenFile?.()
  offSettings?.()
  offStickyLocate?.()
  offStickyLocateMany?.()
  offStickyPick?.()
  document.removeEventListener('wheel', onFontWheel, { capture: true })
  if (zoomHintTimer) clearTimeout(zoomHintTimer)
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
  // 取消认领时一并丢掉排队中的文件，避免下次认领别的目录时被带出来
  pendingFile.value = null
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
    await applyDefaultMode()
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
    // 切换工作区前先把清单尚未落盘的防抖写入落到旧工作区，避免写进新工作区
    await flushTasksPersist()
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
  const root = claim.value?.root
  if (!root) return
  // 认领完成后要接着打开「打开方式」带来的那篇笔记，所以这里不能只 fire-and-forget；
  // 旧根目录一并带上，用来判断要不要清空上一个工作区的标签
  const prevRoot = workspace.root
  void openPath(root, true).then(() => openPendingFile(prevRoot))
}

/**
 * 打开「打开方式」带来的文件。
 *
 * 主进程已经把文件所在目录处理成工作区（成功时）或带回待认领信息（目录还没有
 * .orbit 标记）。这里只负责：认领 → 同步状态 → 切到笔记模块 → 打开这篇。
 */
async function handleOpenFileRequest(req: OpenFileRequest): Promise<void> {
  if (req.needsClaim && req.root) {
    pendingFile.value = req.path
    claim.value = { root: req.root, dirName: req.dirName || req.root }
    error.value = ''
    modal.value = 'claim'
    return
  }

  if (!req.relPath) {
    // 文件被删、路径失效等：给一句可见的提示，别静默什么都不发生
    error.value = req.error || '打不开这个文件'
    if (!modal.value) modal.value = 'startup'
    return
  }

  const prevRoot = workspace.root
  const opened = await window.orbit.workspace.current()
  if (opened) applyWorkspaceState(opened)
  // 换到别的工作区了：旧标签的相对路径在新目录里会指向同名的另一篇，必须清掉。
  // NotesView 里也有同样的监听，但它没挂载时不会触发。
  // 同一工作区内双击只是切标签，不能顺手把编辑模式重置回默认。
  if (!prevRoot || workspace.root !== prevRoot) {
    resetNotes()
    await applyDefaultMode()
  }
  go('notes')
  await openNote(req.relPath)
}

/** 认领完成后打开排队中的文件；没有排队就什么都不做 */
async function openPendingFile(prevRoot: string | null): Promise<void> {
  const abs = pendingFile.value
  if (!abs) return
  pendingFile.value = null
  const root = workspace.root
  if (!root) return
  const rel = relFromAbs(root, abs)
  if (!rel) return
  if (!prevRoot || prevRoot !== root) {
    resetNotes()
    await applyDefaultMode()
  }
  go('notes')
  await openNote(rel)
}

/**
 * 绝对路径换算成工作区相对路径。
 * Windows 盘符大小写不固定，统一按小写比较前缀，避免同一文件认成两个。
 */
function relFromAbs(root: string, abs: string): string | null {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
  const r = norm(root)
  const a = norm(abs)
  if (a.toLowerCase() === r.toLowerCase()) return null
  if (!a.toLowerCase().startsWith(r.toLowerCase() + '/')) return null
  return a.slice(r.length + 1)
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
function detachedToggleMaximize(): void {
  void window.orbit.window.toggleMaximize()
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

/* ------------------------------------------------------------------
   页面缩放：档位由主进程统一应用并落盘，只由 Ctrl+= / Ctrl+- / Ctrl+0 控制。
   Ctrl/⌘ + 滚轮不碰页面缩放，只调正文字号与编辑字号（IDEA 式的滚轮调字号）；
   图片 / PDF 查看器里例外，由 FileViewer / PdfViewer 自己接管为缩放内容。
   ------------------------------------------------------------------ */
const zoomHint = ref({ visible: false, text: '' })
let zoomHintTimer: ReturnType<typeof setTimeout> | null = null

function showHint(text: string): void {
  zoomHint.value = { visible: true, text }
  if (zoomHintTimer) clearTimeout(zoomHintTimer)
  zoomHintTimer = setTimeout(() => {
    zoomHint.value.visible = false
    zoomHintTimer = null
  }, 900)
}

function showZoomHint(level: number): void {
  // Chromium 的 zoomLevel 1 ≈ 1.2 倍，换成用户熟悉的百分比
  showHint(`${Math.round(1.2 ** level * 100)}%`)
}

async function stepZoom(delta: number): Promise<void> {
  const level = await window.orbit.window.zoom.step(delta)
  showZoomHint(level)
}

async function resetZoom(): Promise<void> {
  const level = await window.orbit.window.zoom.reset()
  showZoomHint(level)
}

/**
 * 字号滚轮：正文与编辑字号设为同一个值，让提示框、设置页「正文字号」
 * 和「编辑字号」三处显示始终一致。以前保留两者差值（14/13），结果滚轮
 * 提示显示正文的数字，用户却盯着下限为 11 的编辑字号栏，永远差 1。
 * workspace.config 要等 IPC 回来才更新，快速滚轮时拿它当基准会丢档，
 * 所以用 pendingFont 记住最新目标，写盘串行排队；界面先即时预览。
 */
const FONT_SIZE_RANGE = { min: 12, max: 20 }
let pendingFont: { body: number; edit: number } | null = null
let fontWriteChain: Promise<void> = Promise.resolve()

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function applyFontPreview(body: number, edit: number): void {
  const root = document.documentElement
  root.style.setProperty('--md-size', `${body}px`)
  root.style.setProperty('--md-edit-size', `${edit}px`)
}

function queueFontWrite(body: number, edit: number): void {
  if (!workspace.root) return
  fontWriteChain = fontWriteChain.then(async () => {
    try {
      await setWorkspaceConfig({ bodyFontSize: body, editFontSize: edit })
    } catch {
      // 写盘失败不打断滚轮，预览仍留在屏幕上
    }
    if (pendingFont?.body === body && pendingFont.edit === edit) {
      pendingFont = null
    } else if (pendingFont) {
      // 排队期间又滚了几格：别让刚落盘的旧值把预览闪回去
      applyFontPreview(pendingFont.body, pendingFont.edit)
    }
  })
}

function stepFontSize(delta: number): void {
  // 以正在显示的字号（含未落盘的预览）为基准，避免快速滚轮丢档
  const base = pendingFont?.body ?? workspace.config.bodyFontSize
  const size = clamp(base + delta, FONT_SIZE_RANGE.min, FONT_SIZE_RANGE.max)
  if (size === base) return

  // 正文与编辑同值：提示显示的数字 = 设置页两栏的数字
  pendingFont = { body: size, edit: size }
  applyFontPreview(size, size)
  showHint(`字号 ${size} px`)
  queueFontWrite(size, size)
}

// 切换工作区会重新读盘覆盖字号，丢掉尚未落盘的本地预览基准
watch(() => workspace.root, () => {
  pendingFont = null
})

/**
 * 字号滚轮只认 Ctrl / ⌘，普通滚动仍交给列表和编辑器。
 * 累积 delta 而不是一格调一档：鼠标滚轮一格直接生效，触控板连续滑动也
 * 不会被高频事件瞬间推到边界；换方向时清掉反向累积，避免来回滚动抵消。
 */
let fontWheelAccum = 0
let fontWheelLast = 0

function onFontWheel(event: WheelEvent): void {
  if (!event.ctrlKey && !event.metaKey) return
  if (isPip || isFull || isAlert || isQuick) return
  // 图片查看器自己用 Ctrl+滚轮缩放图片，这里放行，别改成字号
  const target = event.target
  if (target instanceof Element && target.closest('[data-image-zoom]')) return
  // 这一下滚轮只用来调字号：挡掉 Chromium 自带缩放，也不让下面的编辑器跟着滚
  event.preventDefault()
  event.stopPropagation()

  // 不同设备的 deltaMode 不一样，统一折算成像素再判断阈值
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1
  const amount = event.deltaY * unit
  if (fontWheelAccum !== 0 && Math.sign(amount) !== Math.sign(fontWheelAccum)) {
    fontWheelAccum = 0
  }
  fontWheelAccum += amount

  const now = event.timeStamp
  if (now - fontWheelLast < 60) return
  if (Math.abs(fontWheelAccum) < 30) return

  const dir = fontWheelAccum > 0 ? -1 : 1 // 向下滚缩小，向上滚放大
  fontWheelAccum = 0
  fontWheelLast = now
  stepFontSize(dir)
}

useKeyCommand('app.zoom-in', () => {
  void stepZoom(1)
  return true
})

useKeyCommand('app.zoom-out', () => {
  void stepZoom(-1)
  return true
})

useKeyCommand('app.zoom-reset', () => {
  void resetZoom()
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
  <!-- 系统级打卡提醒窗口：独立置顶小窗，带完整的打卡操作按钮 -->
  <CheckinAlertWindow v-if="isAlert" />

  <!-- 全局快速收集窗口：只挂一行输入框 -->
  <QuickCapture v-else-if="isQuick" />

  <!-- 桌面置顶便签：独立无边框浮窗，与主清单实时双向同步 -->
  <StickyNoteView v-else-if="isSticky" />

  <template v-else>
    <!-- 主窗口里的确认浮层：工作区内点「预览」或目标页触发时用 -->
    <CheckinAlertToast />
    <!-- 逐任务到点提醒：清单任务到点后在右下角弹「待办时间到了」轻提醒卡片 -->
    <TaskReminderToast v-if="!isPip && !isFull && !isDetached" />
    <!-- 在线更新：新版本后台下载完成后在右上角弹一次轻卡片 -->
    <UpdateToast v-if="!isPip && !isFull && !isDetached" />

    <FullWindow v-if="isFull" />
  <PipWindow v-else-if="isPip" />

  <!-- 标签页拖出后的独立笔记窗口：只留标题栏和笔记编辑区 -->
  <div v-else-if="isDetached" class="detached-shell">
    <div class="detached-bar">
      <span class="dt-title">{{ detachedNote?.split('/').pop()?.replace(/\.md$/i, '') || '笔记' }}</span>
      <span class="dt-sub">独立窗口</span>
      <span class="dt-spacer" />
      <button class="dt-btn" aria-label="最小化" @click="detachedMinimize">—</button>
      <button
        class="dt-btn"
        :data-tip="maximized ? '向下还原' : '最大化'"
        :aria-label="maximized ? '向下还原' : '最大化'"
        @click="detachedToggleMaximize"
      >
        <!-- 与主标题栏一致：最大化是单方框，还原是两个错开的方框 -->
        <svg v-if="maximized" width="12" height="12" viewBox="0 0 12 12" fill="none">
          <rect x="1.4" y="3.8" width="6.8" height="6.8" rx="1.2" stroke="currentColor" stroke-width="1.2" />
          <path
            d="M3.8 3.8V2.6a1.2 1.2 0 0 1 1.2-1.2h4.4a1.2 1.2 0 0 1 1.2 1.2v4.4a1.2 1.2 0 0 1-1.2 1.2h-1.2"
            stroke="currentColor"
            stroke-width="1.2"
          />
        </svg>
        <svg v-else width="12" height="12" viewBox="0 0 12 12" fill="none">
          <rect x="1.8" y="1.8" width="8.4" height="8.4" rx="1.4" stroke="currentColor" stroke-width="1.2" />
        </svg>
      </button>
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

  <!-- IDEA 式提示：滚轮改字号显示 px，快捷键改页面缩放显示百分比 -->
  <Transition name="zoom-hint">
    <div v-if="zoomHint.visible" class="zoom-hint">{{ zoomHint.text }}</div>
  </Transition>
  </template>
</template>

<style scoped>
.zoom-hint {
  position: fixed;
  top: 22%;
  left: 50%;
  transform: translateX(-50%);
  z-index: 9999;
  padding: 10px 22px;
  border-radius: 10px;
  background: rgba(28, 30, 34, 0.82);
  color: #fff;
  font-family: var(--font-sans);
  font-size: 26px;
  font-weight: 600;
  letter-spacing: 0.02em;
  line-height: 1;
  pointer-events: none;
  user-select: none;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
}

.zoom-hint-enter-active,
.zoom-hint-leave-active {
  transition: opacity 0.14s ease, transform 0.14s ease;
}
.zoom-hint-enter-from,
.zoom-hint-leave-to {
  opacity: 0;
  transform: translateX(-50%) scale(0.94);
}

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
  display: inline-flex;align-items: center;justify-content: center;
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
