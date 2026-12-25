import { watch } from 'vue'
import type { AppSettings, SessionSnapshot, SessionTab } from '../../../shared/types'
import { workspace } from './useWorkspace'
import { notesUi } from './useNotesUi'
import { isViewId, nav } from './useNav'
import { caret, findNode, getText, notes, restoreTabs } from '../stores/notes'

/**
 * 会话位置：记住「上次人停在哪」，下次启动原样放回去。
 *
 * 记住的东西分三层：
 * 1. 界面层：当前模块、文件树展开了哪些目录、大纲栏开没开；
 * 2. 文档层：开了哪些标签、哪一篇是激活的、编辑器是预览还是源码；
 * 3. 位置层：光标落在第几个字符、正文滚到了几成。
 *
 * 全部塞进 AppSettings.lastSession（跟着这台机器走，不进工作区），
 * 这样换工作区不会互相污染，同一个工作区重开时又都能接上。
 */

/** 写盘节流：连续打字/滚动时只在停手后落一次盘 */
const SAVE_DELAY = 700

let timer: ReturnType<typeof setTimeout> | null = null
let tracking = false

/**
 * 启动时读到的那份快照。
 * 用来在"编辑器还没挂载"时兜住已经记好的位置 —— 否则停在桌面时一保存，
 * 上次记下的行号就被抹成文首了。
 */
let restoredSnapshot: SessionSnapshot | null = null

/** 偏移换算成行号（1 起）。行号只作兜底：偏移越界时还能大致落到同一段 */
function lineOf(relPath: string, offset: number): number {
  const text = getText(relPath)
  const end = Math.min(Math.max(0, offset), text.length)
  let line = 1
  for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) line += 1
  return line
}

/**
 * 把当前界面状态收成一份快照。
 *
 * 标签会先对着当前工作区树过一遍：切换工作区后 store 里可能还留着上一个工作区的
 * 标签（笔记页没挂载时没人清），直接记下来会让下次恢复去开一堆不存在的路径。
 *
 * @returns 没有打开工作区时返回 null —— 快照必须归属某个工作区才有意义
 */
export function captureSession(): SessionSnapshot | null {
  if (!workspace.root) return null

  const tabs: SessionTab[] = notes.tabs
    .filter((tab) => {
      const node = findNode(workspace.tree, tab.relPath)
      return !!node && node.type === 'file'
    })
    .map((tab) => ({ relPath: tab.relPath, kind: tab.kind }))

  const active = tabs.some((t) => t.relPath === notes.active) ? notes.active : null
  // 光标只在"就是当前这篇"时才算数，切过标签后旧位置不该跟着走
  const own = !!active && caret.relPath === active
  // 编辑器还没挂载（例如停在桌面 / 停在别的模块）时，沿用上次记下的位置，
  // 不要把已经记好的行号抹成文首
  const stale =
    !own && restoredSnapshot && restoredSnapshot.root === workspace.root && restoredSnapshot.active === active
      ? restoredSnapshot
      : null

  return {
    root: workspace.root,
    view: nav.view,
    mode: notes.mode,
    tabs,
    active,
    cursor: active
      ? {
          offset: own ? caret.offset : (stale?.cursor?.offset ?? 0),
          line: own ? lineOf(active, caret.offset) : (stale?.cursor?.line ?? 1)
        }
      : null,
    scrollRatio: own ? caret.scrollRatio : (stale?.scrollRatio ?? 0),
    expandedDirs: [...notesUi.expanded],
    outlineOpen: notesUi.outlineOpen,
    savedAt: new Date().toISOString()
  }
}

/** 立刻上报一次；主进程那边会清洗再原子写 */
export function flushSession(): void {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  const snapshot = captureSession()
  if (!snapshot) return
  try {
    window.orbit.session.save(snapshot)
  } catch {
    // 主进程已经退出（例如强制结束）就放弃这次记录，不影响用户操作
  }
}

/**
 * 同步上报，只给"页面正在卸载"用。
 * 页面卸载时异步 IPC 会被直接掐断，只有 sendSync 能保证这一笔真的写进磁盘。
 */
export function flushSessionSync(): void {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  const snapshot = captureSession()
  if (!snapshot) return
  try {
    window.orbit.session.saveSync(snapshot)
  } catch {
    // 同 flushSession：主进程不在了就算了
  }
}

/** 安排一次延后上报；调用多少次都只会在停手 700ms 后写一次 */
export function scheduleSessionSave(): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    flushSession()
  }, SAVE_DELAY)
}

/**
 * 开始跟踪界面变化。
 * 在 App 启动流程里调一次即可，重复调用不会叠加监听。
 */
export function startSessionTracking(): void {
  if (tracking) return
  tracking = true

  watch(() => nav.view, scheduleSessionSave)
  watch(() => notes.mode, scheduleSessionSave)
  watch(() => notes.active, scheduleSessionSave)
  // 标签的增删、改名、拖动都靠这串路径反映出来
  watch(() => notes.tabs.map((t) => `${t.kind}:${t.relPath}`).join('|'), scheduleSessionSave)
  watch(() => notesUi.outlineOpen, scheduleSessionSave)
  watch(() => [...notesUi.expanded].join('|'), scheduleSessionSave)
  // 光标与滚动由编辑器写进 caret，这里只负责变化后补一次落盘
  watch(() => [caret.relPath, caret.offset, caret.scrollRatio], scheduleSessionSave)

  // 关窗口 / 刷新前再补一次：节流窗口内退出也不会丢掉最后几秒的位置。
  // 这两条用同步写，异步的在这个时机已经不保证送达了。
  window.addEventListener('beforeunload', flushSessionSync)
  window.addEventListener('pagehide', flushSessionSync)
  // 窗口被最小化 / 切到后台时也记一笔，托盘模式下的"关窗"走的是这条路
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSession()
  })
}

/**
 * 还原上次的位置。
 *
 * 只在「快照的 root 与当前工作区一致」时生效 —— 换了工作区还去开旧路径的笔记
 * 只会得到一片报错，那比不恢复更烦。
 *
 * startupPage 决定还原到什么程度：
 * - restore：模块、标签、光标全还原（默认）
 * - note：强制回到笔记模块，标签与光标照旧还原
 * - dash：只还原布局，停在桌面
 */
export async function restoreSession(): Promise<void> {
  const root = workspace.root
  if (!root) return

  let settings: AppSettings
  try {
    settings = await window.orbit.settings.get()
  } catch {
    return
  }

  const snapshot = settings.lastSession
  if (!snapshot || snapshot.root !== root) return
  // 记下来给 captureSession 兜底：编辑器挂载前保存时用它保住行号
  restoredSnapshot = snapshot

  // 上个工作区残留的标签先剪掉：笔记页没挂载时没人清，留着就是几个点不开的页签。
  // 只剪不重建，是因为当前标签里可能还有没落盘的内容。
  const alive = notes.tabs.filter((tab) => {
    const node = findNode(workspace.tree, tab.relPath)
    return !!node && node.type === 'file'
  })
  if (alive.length !== notes.tabs.length) {
    notes.tabs = alive
    if (!alive.some((tab) => tab.relPath === notes.active)) {
      notes.active = alive[0]?.relPath ?? null
    }
  }

  // 布局先放回去：这些不依赖磁盘，先恢复能让首帧就是用户熟悉的样子
  notesUi.outlineOpen = snapshot.outlineOpen
  notesUi.expanded = new Set(snapshot.expandedDirs)
  notes.mode = snapshot.mode

  if (settings.startupPage === 'dash') {
    nav.view = 'dashboard'
    return
  }

  if (settings.startupPage === 'note') nav.view = 'notes'
  else nav.view = isViewId(snapshot.view) ? snapshot.view : 'dashboard'

  const restored = await restoreTabs(snapshot.tabs, snapshot.active)
  // 只给可编辑笔记排光标：PDF / 图片走 FileViewer，没有编辑器来接这个位置
  const activeKind = notes.tabs.find((tab) => tab.relPath === snapshot.active)?.kind
  if (restored && snapshot.active && snapshot.cursor && activeKind === 'note') {
    notes.pendingCursor = {
      relPath: snapshot.active,
      offset: snapshot.cursor.offset,
      line: snapshot.cursor.line,
      scrollRatio: snapshot.scrollRatio
    }
  }
}
