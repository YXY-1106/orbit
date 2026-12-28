import { BrowserWindow, ipcMain, screen } from 'electron'
import { join } from 'path'
import { readTasksSafe } from '../core/meta/tasks'
import { loadSettings } from './settings'
import { getSessionRoot, hasSessionRoot } from './session'
import { patchTaskSticky } from './tasks'

/**
 * 桌面置顶便签窗口。
 *
 * 每条任务最多对应一个便签窗，按 taskId 索引。便签是桌面级浮窗，
 * 主窗口最小化或收进托盘后依然留在桌面上，因此不能作为主窗口的 child。
 * 数据不走便签自己的内存副本：一律通过 tasks:load / tasks:save 读写同一份
 * meta/tasks.json，主进程广播 tasks:changed 让主窗口与其它便签窗同步。
 */

const STICKY_WIDTH = 320
const STICKY_HEIGHT = 400

const notes = new Map<string, BrowserWindow>()
/** 拖动时记录「光标屏幕坐标 - 窗口左上角坐标」，保证跟手且不受 DPI 影响 */
const dragOffsets = new Map<number, { x: number; y: number }>()
/**
 * Windows 上无边框窗口的 setBounds / setSize 与 getBounds 存在尺寸偏差，
 * 不校准的话，每次按内容高度伸缩都会把宽度也一圈圈撑大。
 * 建窗时探测一次偏差，之后所有尺寸写入都减去它。
 */
const sizeOffsets = new Map<number, { width: number; height: number }>()
let mainWindow: BrowserWindow | null = null

function themePaper(): string {
  return loadSettings().theme === 'dark' ? '#1a1a1a' : '#ffffff'
}

/** 主题切换时同步窗口底色，避免圆角处露出与主色不一的方块 */
export function syncStickyThemes(): void {
  const bg = themePaper()
  for (const w of notes.values()) {
    if (!w.isDestroyed()) w.setBackgroundColor(bg)
  }
}

function calibrateSizeOffset(w: BrowserWindow): void {
  const original = w.getBounds()
  const probeW = STICKY_WIDTH + 17
  const probeH = STICKY_HEIGHT + 23
  w.setBounds({ ...original, width: probeW, height: probeH })
  const probed = w.getBounds()
  const off = { width: probed.width - probeW, height: probed.height - probeH }
  sizeOffsets.set(w.id, off)
  w.setBounds({
    x: original.x,
    y: original.y,
    width: STICKY_WIDTH - off.width,
    height: STICKY_HEIGHT - off.height
  })
}

export function setStickyMainWindow(w: BrowserWindow | null): void {
  mainWindow = w
}

function mainWin(): BrowserWindow | null {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow
  // 兜底：按 hash 排除小窗，找最大的那个窗口
  return (
    BrowserWindow.getAllWindows()
      .filter((w) => !w.isDestroyed() && !w.webContents.getURL().includes('#sticky='))
      .sort((a, b) => b.getBounds().width * b.getBounds().height - a.getBounds().width * a.getBounds().height)[0] ?? null
  )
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

async function savedSticky(taskId: string): Promise<{ x: number; y: number; pinned: boolean } | null> {
  if (!hasSessionRoot()) return null
  const res = await readTasksSafe(getSessionRoot())
  if (res.corrupted) return null
  for (const list of res.file.lists) {
    const task = list.tasks.find((t) => t.id === taskId)
    if (task?.sticky) return task.sticky
  }
  return null
}

function loadSticky(w: BrowserWindow, taskId: string): void {
  const hash = `sticky=${encodeURIComponent(taskId)}`
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!process.env.NODE_ENV?.includes('production') && devUrl) {
    const url = new URL(devUrl)
    url.hash = hash
    void w.loadURL(url.toString())
  } else {
    void w.loadFile(join(__dirname, '../renderer/index.html'), { hash })
  }
}

export async function openStickyNote(
  taskId: string,
  x?: number,
  y?: number
): Promise<boolean> {
  if (!taskId) return false
  const existing = notes.get(taskId)
  if (existing && !existing.isDestroyed()) {
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
      const p = clampToScreen(x, y)
      existing.setPosition(p.x, p.y)
      void patchTaskSticky(taskId, p)
    }
    if (!existing.isVisible()) existing.show()
    existing.focus()
    return true
  }

  const saved = await savedSticky(taskId)
  const fallback = defaultPosition()
  const pos = clampToScreen(
    typeof x === 'number' && Number.isFinite(x) ? x : (saved?.x ?? fallback.x),
    typeof y === 'number' && Number.isFinite(y) ? y : (saved?.y ?? fallback.y)
  )
  const pinned = saved?.pinned !== false

  const w = new BrowserWindow({
    width: STICKY_WIDTH,
    height: STICKY_HEIGHT,
    x: pos.x,
    y: pos.y,
    frame: false,
    // 与主窗口一致：不透明窗口 + 系统原生 Aero 阴影，不再用透明边距画 CSS 阴影
    transparent: false,
    hasShadow: true,
    show: false,
    alwaysOnTop: pinned,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    backgroundColor: themePaper(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  // 层级标明用途：置顶便签浮在普通窗口之上，Windows 上 Alt+Tab 不显示
  w.setAlwaysOnTop(pinned, 'floating')
  calibrateSizeOffset(w)

  notes.set(taskId, w)
  w.once('ready-to-show', () => {
    if (!w.isDestroyed()) {
      w.show()
      w.focus()
    }
  })
  w.on('closed', () => {
    notes.delete(taskId)
    dragOffsets.delete(w.id)
    sizeOffsets.delete(w.id)
  })
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  loadSticky(w, taskId)
  // 首次拖出即落盘位置与置顶状态，主窗口随之显示「便签」标记
  void patchTaskSticky(taskId, { ...pos, pinned })
  return true
}

export function closeStickyNote(taskId: string): void {
  const w = notes.get(taskId)
  if (w && !w.isDestroyed()) w.close()
  notes.delete(taskId)
}

export function closeAllStickyNotes(): void {
  for (const w of [...notes.values()]) {
    if (!w.isDestroyed()) w.close()
  }
  notes.clear()
  dragOffsets.clear()
  sizeOffsets.clear()
}

export function registerStickyIpc(): void {
  ipcMain.handle('sticky:open', async (_e, taskId: unknown, x: unknown, y: unknown) => {
    const px = typeof x === 'number' && Number.isFinite(x) ? x : undefined
    const py = typeof y === 'number' && Number.isFinite(y) ? y : undefined
    return openStickyNote(String(taskId ?? ''), px, py)
  })

  ipcMain.on('sticky:close', (_e, taskId: unknown) => {
    closeStickyNote(String(taskId ?? ''))
  })

  ipcMain.handle('sticky:isOpen', (_e, taskId: unknown) => {
    const w = notes.get(String(taskId ?? ''))
    return !!w && !w.isDestroyed()
  })

  /** 便签头部拖动：begin 记录光标偏移，tick 跟手移动，end 落盘最终位置 */
  ipcMain.handle('sticky:moveBegin', (e, taskId: unknown) => {
    const w = notes.get(String(taskId ?? ''))
    if (!w || w.isDestroyed() || w.webContents !== e.sender) return false
    const cursor = screen.getCursorScreenPoint()
    const bounds = w.getBounds()
    dragOffsets.set(w.id, { x: cursor.x - bounds.x, y: cursor.y - bounds.y })
    return true
  })

  ipcMain.handle('sticky:moveTick', (e, taskId: unknown) => {
    const w = notes.get(String(taskId ?? ''))
    if (!w || w.isDestroyed() || w.webContents !== e.sender) return false
    const offset = dragOffsets.get(w.id)
    if (!offset) return false
    const cursor = screen.getCursorScreenPoint()
    const p = clampToScreen(cursor.x - offset.x, cursor.y - offset.y)
    w.setPosition(p.x, p.y)
    return true
  })

  ipcMain.handle('sticky:moveEnd', async (e, taskId: unknown) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    dragOffsets.delete(w?.id ?? -1)
    const id = String(taskId ?? '')
    if (!w || w.isDestroyed() || !id) return
    const [x, y] = w.getPosition()
    await patchTaskSticky(id, { x, y })
  })

  /** 高度随子任务条数伸缩；宽度始终固定，校准偏差避免反复伸缩导致越变越宽 */
  ipcMain.on('sticky:resize', (e, height: unknown) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w || w.isDestroyed() || typeof height !== 'number' || !Number.isFinite(height)) return
    const h = Math.min(660, Math.max(220, Math.round(height)))
    if (w.getBounds().height === h) return
    const off = sizeOffsets.get(w.id) ?? { width: 0, height: 0 }
    w.setSize(STICKY_WIDTH - off.width, h - off.height)
  })

  ipcMain.handle('sticky:setPinned', async (e, taskId: unknown, pinned: unknown) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    const id = String(taskId ?? '')
    const next = pinned !== false
    if (w && !w.isDestroyed()) {
      w.setAlwaysOnTop(next, 'floating')
      if (!next) mainWin()?.moveTop()
    }
    if (id) await patchTaskSticky(id, { pinned: next })
  })

  /** 便签「在清单中定位」：通知主窗口切视图、选中并脉冲高亮 */
  ipcMain.on('sticky:locate', (_e, taskId: unknown) => {
    const main = mainWin()
    if (main && !main.isDestroyed()) {
      if (main.isMinimized()) main.restore()
      if (!main.isVisible()) main.show()
      main.webContents.send('sticky:locate', String(taskId ?? ''))
      main.focus()
    }
  })

  /** 星尘归档结束后关掉便签窗（archived 状态由便签渲染层通过 tasks:save 写入） */
  ipcMain.on('sticky:archive', (_e, taskId: unknown) => {
    closeStickyNote(String(taskId ?? ''))
  })

  /** 收起便签后把焦点还给主窗口 */
  ipcMain.on('sticky:focusMain', () => {
    mainWin()?.focus()
  })
}
