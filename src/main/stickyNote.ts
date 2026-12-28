import { BrowserWindow, ipcMain, screen } from 'electron'
import { join } from 'path'
import { readTasksSafe } from '../core/meta/tasks'
import {
  emptyStickyNote,
  hasStickyNote,
  readStickyNote,
  STICKY_MIN_OPACITY,
  writeStickyNote
} from '../core/meta/sticky'
import { getSessionRoot, hasSessionRoot } from './session'
import type { StickyNoteFile } from '../shared/types'

/**
 * 独立桌面置顶便签窗口。
 *
 * 一个工作区只有一张便签，不再按 taskId 建窗：用户从清单里挑任务放进来，
 * 便签本身记录标题、置顶、位置与已选任务（meta/sticky.json）。
 * 便签是桌面级浮窗，主窗口最小化或收进托盘后依然留在桌面上，因此不能作为主窗口的 child。
 * 任务数据仍走 tasks:load / tasks:save 读写同一份 meta/tasks.json，
 * 主进程广播 tasks:changed 让主窗口与便签窗同步。
 */

/**
 * 透明窗口四周留出的阴影内边距：卡片本身 320 宽、圆角 15px，
 * 外圈透明区域给 CSS 阴影用，这样四个角真正透明，不会露出方形白角。
 */
const STICKY_PAD = 18
const STICKY_CARD_WIDTH = 320
const STICKY_WIDTH = STICKY_CARD_WIDTH + STICKY_PAD * 2
const STICKY_HEIGHT = 380 + STICKY_PAD * 2
// 卡片最小高度：简洁模式只留任务列表时可以很矮（64 足够容纳一行任务 + 内边距），
// 避免窗口里留下大片透明却仍会挡住鼠标的空白区
const STICKY_CARD_MIN_HEIGHT = 64
const STICKY_CARD_MAX_HEIGHT = 620

let noteWin: BrowserWindow | null = null
let mainWindow: BrowserWindow | null = null
/** 应用退出中：关闭便签窗时不要回写 open=false，下次启动可恢复 */
let quitting = false
/** 静默关窗（切工作区 / 收起 / 星尘结束）：不触发 closed 里的状态回写 */
let silentClose = false
/**
 * 拖动中的窗口信息：记录「光标 - 窗口左上角」偏移与按下瞬间的宽高。
 * 拖动只改位置，宽高始终沿用按下时的值，避免拖动过程中窗口被撑大。
 */
let dragState: {
  winId: number
  offsetX: number
  offsetY: number
  width: number
  height: number
} | null = null

/** 透明窗口底色固定透明，主题 / 自定义背景色由渲染层卡片自己画 */
export function syncStickyThemes(): void {
  if (noteWin && !noteWin.isDestroyed()) noteWin.setBackgroundColor('#00000000')
}

export function setStickyMainWindow(w: BrowserWindow | null): void {
  mainWindow = w
}

function mainWin(): BrowserWindow | null {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow
  return (
    BrowserWindow.getAllWindows()
      .filter((w) => !w.isDestroyed() && !w.webContents.getURL().includes('#sticky'))
      .sort((a, b) => b.getBounds().width * b.getBounds().height - a.getBounds().width * a.getBounds().height)[0] ?? null
  )
}

function showMainWindow(): BrowserWindow | null {
  const main = mainWin()
  if (!main || main.isDestroyed()) return null
  if (main.isMinimized()) main.restore()
  if (!main.isVisible()) main.show()
  main.focus()
  return main
}

function defaultPosition(): { x: number; y: number } {
  const area = screen.getPrimaryDisplay().workArea
  return {
    x: Math.max(area.x, area.x + area.width - STICKY_WIDTH - 24),
    y: area.y + 72
  }
}

function clampToScreen(x: number, y: number): { x: number; y: number } {
  const display = screen.getDisplayMatching({ x, y, width: STICKY_WIDTH, height: STICKY_HEIGHT })
  const area = display.workArea
  return {
    x: Math.min(Math.max(x, area.x - STICKY_WIDTH + 60), area.x + area.width - 60),
    y: Math.min(Math.max(y, area.y), area.y + area.height - 60)
  }
}

function broadcastSticky(file: StickyNoteFile): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    win.webContents.send('sticky:changed', file)
  }
}

/** 任务文件里仍存在且未归档的任务 id；文件损坏时返回 null（不做过滤） */
async function existingTaskIds(root: string): Promise<Set<string> | null> {
  const res = await readTasksSafe(root)
  if (res.corrupted) return null
  const ids = new Set<string>()
  for (const list of res.file.lists) {
    for (const task of list.tasks) {
      if (!task.archived) ids.add(task.id)
    }
  }
  return ids
}

/**
 * 老版本把便签状态挂在每条任务的 sticky 字段上。
 * 首次读取没有 sticky.json 的工作区时，把这些任务迁移成一张独立便签，避免升级后丢失。
 */
async function migrateLegacySticky(root: string): Promise<StickyNoteFile | null> {
  const res = await readTasksSafe(root)
  if (res.corrupted) return null
  const taskIds: string[] = []
  let first: { x: number; y: number; pinned: boolean } | null = null
  for (const list of res.file.lists) {
    for (const task of list.tasks) {
      if (task.archived || !task.sticky) continue
      taskIds.push(task.id)
      if (!first) first = task.sticky
    }
  }
  if (!taskIds.length) return null
  return {
    version: 1,
    title: '桌面便签',
    pinned: first?.pinned !== false,
    x: first?.x ?? null,
    y: first?.y ?? null,
    taskIds,
    open: false,
    bgColor: null,
    opacity: 1,
    compact: false
  }
}

/** 读取当前工作区的便签状态：首次访问时迁移老数据，并过滤掉已删除 / 已归档的任务 */
async function getStickyFile(root: string): Promise<StickyNoteFile> {
  let file = await readStickyNote(root)
  if (!(await hasStickyNote(root))) {
    const migrated = await migrateLegacySticky(root)
    if (migrated) {
      file = await writeStickyNote(root, migrated)
      return file
    }
  }
  const existing = await existingTaskIds(root)
  if (existing) {
    const filtered = file.taskIds.filter((id) => existing.has(id))
    if (filtered.length !== file.taskIds.length) {
      file = { ...file, taskIds: filtered }
    }
  }
  return file
}

/** 在磁盘当前值上合并补丁，写回并广播给所有窗口 */
async function updateSticky(
  root: string,
  patch: Partial<StickyNoteFile>
): Promise<StickyNoteFile> {
  const current = await getStickyFile(root)
  const next: StickyNoteFile = { ...current }
  if (typeof patch.title === 'string') {
    const title = patch.title.trim().slice(0, 20)
    if (title) next.title = title
  }
  if (typeof patch.pinned === 'boolean') next.pinned = patch.pinned
  if (typeof patch.x === 'number' && Number.isFinite(patch.x)) next.x = Math.round(patch.x)
  if (typeof patch.y === 'number' && Number.isFinite(patch.y)) next.y = Math.round(patch.y)
  if (Array.isArray(patch.taskIds)) {
    const seen = new Set<string>()
    const ids: string[] = []
    for (const item of patch.taskIds) {
      if (typeof item !== 'string' || !item || seen.has(item)) continue
      seen.add(item)
      ids.push(item)
    }
    next.taskIds = ids
  }
  if (typeof patch.open === 'boolean') next.open = patch.open
  if (patch.bgColor !== undefined) {
    if (patch.bgColor === null) next.bgColor = null
    else if (typeof patch.bgColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(patch.bgColor)) {
      next.bgColor = patch.bgColor.toLowerCase()
    }
  }
  if (typeof patch.opacity === 'number' && Number.isFinite(patch.opacity)) {
    const clamped = Math.min(1, Math.max(STICKY_MIN_OPACITY, patch.opacity))
    next.opacity = Math.round(clamped * 100) / 100
  }
  if (typeof patch.compact === 'boolean') next.compact = patch.compact
  const saved = await writeStickyNote(root, next)
  broadcastSticky(saved)
  return saved
}

async function setOpenFlag(open: boolean): Promise<StickyNoteFile | null> {
  if (!hasSessionRoot()) return null
  return updateSticky(getSessionRoot(), { open })
}

function loadSticky(w: BrowserWindow): void {
  const hash = 'sticky=note'
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!process.env.NODE_ENV?.includes('production') && devUrl) {
    const url = new URL(devUrl)
    url.hash = hash
    void w.loadURL(url.toString())
  } else {
    void w.loadFile(join(__dirname, '../renderer/index.html'), { hash })
  }
}

function createStickyWindow(file: StickyNoteFile, pos: { x: number; y: number }): BrowserWindow {
  const w = new BrowserWindow({
    width: STICKY_WIDTH,
    height: STICKY_HEIGHT,
    useContentSize: true,
    x: pos.x,
    y: pos.y,
    frame: false,
    // 透明窗口 + CSS 圆角与阴影：四个角真正透明，不露出方形窗口底色
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    show: false,
    alwaysOnTop: file.pinned,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  // 层级标明用途：置顶便签浮在普通窗口之上，Windows 上 Alt+Tab 不显示
  w.setAlwaysOnTop(file.pinned, 'floating')
  noteWin = w
  w.once('ready-to-show', () => {
    if (!w.isDestroyed()) {
      w.show()
      w.focus()
    }
  })
  w.on('closed', () => {
    if (noteWin === w) noteWin = null
    dragState = null
    if (!quitting && !silentClose) {
      // 用户直接关掉窗口（如 Alt+F4）：同步展开状态，已选任务保留
      void setOpenFlag(false)
    }
    silentClose = false
  })
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  loadSticky(w)
  return w
}

function destroyNoteWindowSilently(): void {
  if (!noteWin || noteWin.isDestroyed()) {
    noteWin = null
    return
  }
  const w = noteWin
  silentClose = true
  noteWin = null
  dragState = null
  w.destroy()
}

export async function openStickyNote(x?: number, y?: number): Promise<boolean> {
  if (!hasSessionRoot()) return false
  const root = getSessionRoot()
  const px = typeof x === 'number' && Number.isFinite(x) ? x : undefined
  const py = typeof y === 'number' && Number.isFinite(y) ? y : undefined

  if (noteWin && !noteWin.isDestroyed()) {
    if (px !== undefined && py !== undefined) {
      const p = clampToScreen(px, py)
      noteWin.setPosition(p.x, p.y)
      await updateSticky(root, { x: p.x, y: p.y })
    }
    if (!noteWin.isVisible()) noteWin.show()
    noteWin.focus()
    const current = await getStickyFile(root)
    if (!current.open) await updateSticky(root, { open: true })
    return true
  }

  const current = await getStickyFile(root)
  const fallback = defaultPosition()
  const pos = clampToScreen(
    px ?? current.x ?? fallback.x,
    py ?? current.y ?? fallback.y
  )
  createStickyWindow(current, pos)
  await updateSticky(root, { open: true, x: pos.x, y: pos.y })
  return true
}

export function closeStickyNote(): void {
  if (noteWin && !noteWin.isDestroyed()) {
    destroyNoteWindowSilently()
  }
  if (hasSessionRoot()) void setOpenFlag(false)
}

export function closeAllStickyNotes(): void {
  quitting = true
  destroyNoteWindowSilently()
}

/**
 * 工作区打开 / 切换后调用：关掉旧工作区的便签窗，并按新工作区保存的状态决定是否恢复展开。
 * 退出应用不会走到这里，因此「退出时便签开着」下次打开同一工作区仍会恢复。
 */
export async function onWorkspaceOpened(): Promise<void> {
  destroyNoteWindowSilently()
  if (!hasSessionRoot()) return
  const root = getSessionRoot()
  const file = await getStickyFile(root)
  if (file.open) await openStickyNote()
}

export function registerStickyIpc(): void {
  ipcMain.handle('sticky:open', async (_e, x: unknown, y: unknown) => {
    const px = typeof x === 'number' && Number.isFinite(x) ? x : undefined
    const py = typeof y === 'number' && Number.isFinite(y) ? y : undefined
    return openStickyNote(px, py)
  })

  ipcMain.on('sticky:close', () => {
    closeStickyNote()
  })

  ipcMain.handle('sticky:isOpen', () => !!noteWin && !noteWin.isDestroyed())

  ipcMain.handle('sticky:load', async (): Promise<StickyNoteFile> => {
    if (!hasSessionRoot()) return emptyStickyNote()
    return getStickyFile(getSessionRoot())
  })

  ipcMain.handle('sticky:update', async (_e, patch: unknown): Promise<StickyNoteFile> => {
    if (!hasSessionRoot()) return emptyStickyNote()
    if (!patch || typeof patch !== 'object') return getStickyFile(getSessionRoot())
    const src = patch as Partial<StickyNoteFile>
    // open 只能由主进程的开窗 / 关窗流程维护，这里忽略渲染层传入的 open
    return updateSticky(getSessionRoot(), {
      title: src.title,
      pinned: src.pinned,
      x: src.x,
      y: src.y,
      taskIds: src.taskIds,
      bgColor: src.bgColor,
      opacity: src.opacity,
      compact: src.compact
    })
  })

  /** 便签头部拖动：begin 记录光标偏移与按下时的宽高，tick 跟手移动，end 落盘最终位置 */
  ipcMain.handle('sticky:moveBegin', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w || w.isDestroyed() || w !== noteWin) return false
    const cursor = screen.getCursorScreenPoint()
    const bounds = w.getBounds()
    dragState = {
      winId: w.id,
      offsetX: cursor.x - bounds.x,
      offsetY: cursor.y - bounds.y,
      width: bounds.width,
      height: bounds.height
    }
    return true
  })

  ipcMain.handle('sticky:moveTick', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w || w.isDestroyed() || !dragState || dragState.winId !== w.id) return false
    const cursor = screen.getCursorScreenPoint()
    const p = clampToScreen(cursor.x - dragState.offsetX, cursor.y - dragState.offsetY)
    // 宽高固定用按下瞬间的值：拖动只移动位置，窗口尺寸不会变
    w.setBounds({ x: p.x, y: p.y, width: dragState.width, height: dragState.height })
    return true
  })

  ipcMain.handle('sticky:moveEnd', async (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (w && dragState && dragState.winId === w.id) dragState = null
    if (!w || w.isDestroyed() || !hasSessionRoot()) return
    const [x, y] = w.getPosition()
    await updateSticky(getSessionRoot(), { x, y })
  })

  /** 高度随内容伸缩；宽度始终固定，拖动期间忽略，避免拖动时窗口变形 */
  ipcMain.on('sticky:resize', (e, height: unknown) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w || w.isDestroyed() || w !== noteWin) return
    if (dragState && dragState.winId === w.id) return
    if (typeof height !== 'number' || !Number.isFinite(height)) return
    const cardH = Math.min(
      STICKY_CARD_MAX_HEIGHT,
      Math.max(STICKY_CARD_MIN_HEIGHT, Math.round(height))
    )
    const h = cardH + STICKY_PAD * 2
    const [cw, ch] = w.getContentSize()
    if (Math.abs(cw - STICKY_WIDTH) < 0.5 && Math.abs(ch - h) < 0.5) return
    w.setContentSize(STICKY_WIDTH, h)
  })

  ipcMain.handle('sticky:setPinned', async (_e, pinned: unknown) => {
    const next = pinned !== false
    const w = noteWin
    if (w && !w.isDestroyed()) {
      w.setAlwaysOnTop(next, 'floating')
      if (!next) mainWin()?.moveTop()
    }
    if (hasSessionRoot()) await updateSticky(getSessionRoot(), { pinned: next })
  })

  /** 便签「在清单中定位」：通知主窗口切到清单、选中并脉冲高亮 */
  ipcMain.on('sticky:locate', (_e, taskId: unknown) => {
    const main = showMainWindow()
    if (main) main.webContents.send('sticky:locate', String(taskId ?? ''))
  })

  ipcMain.on('sticky:locateMany', (_e, ids: unknown) => {
    const list = Array.isArray(ids)
      ? ids.filter((x): x is string => typeof x === 'string' && !!x)
      : []
    if (!list.length) return
    const main = showMainWindow()
    if (main) main.webContents.send('sticky:locateMany', list)
  })

  /** 便签「去清单选择」：把主窗口带到清单并让行尾便签开关闪一下 */
  ipcMain.on('sticky:pick', () => {
    const main = showMainWindow()
    if (main) main.webContents.send('sticky:pick')
  })

  /** 星尘归档结束：收起便签窗并通知主窗口提示，已选任务与完成状态保留 */
  ipcMain.on('sticky:dissolved', async (_e, count: unknown) => {
    const n = typeof count === 'number' && Number.isFinite(count) ? Math.max(0, Math.round(count)) : 0
    closeStickyNote()
    const main = showMainWindow()
    if (main) main.webContents.send('sticky:allDone', n)
  })

  /** 收起便签后把焦点还给主窗口 */
  ipcMain.on('sticky:focusMain', () => {
    showMainWindow()
  })
}
