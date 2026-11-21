import { app, BrowserWindow, ipcMain, screen, shell, type Rectangle } from 'electron'
import { createMainWindow, WINDOW_MARGIN } from './window'
import { loadSettings, saveSettings, settingsFilePath, type AppSettings } from './settings'
import { registerWorkspaceIpc } from './workspace'
import { registerNotesIpc } from './notes'
import { registerSearchIpc } from './search'
import { registerGoalsIpc } from './goals'
// 本模块顶层注册自定义协议的安全策略，必须在 app ready 之前被 import
import { registerAssetProtocol } from './assets'

let win: BrowserWindow | null = null

/** 自管的"已最大化"标记：透明窗口的 isMaximized() 在 Windows 上不可信 */
let maximized = false
let restoreBounds: Rectangle | null = null

/** 程序化改 bounds 时忽略随之而来的 move 事件，避免和"拖动还原"互相触发 */
let programmaticMoveUntil = 0

/** 自定义缩放会话：记录起始 bounds、起始鼠标位置与最小尺寸 */
let resizeSession: {
  dir: string
  start: Rectangle
  cursor: { x: number; y: number }
  minWidth: number
  minHeight: number
} | null = null

/** 程序化设置窗口位置/大小，并给 move 事件留出忽略窗口 */
function setBoundsSilently(w: BrowserWindow, bounds: Rectangle): void {
  programmaticMoveUntil = Date.now() + 250
  w.setBounds(bounds)
}

/**
 * setBounds 与 getBounds 的尺寸偏差（Windows 无边框透明窗口实测 +2px）。
 * 不校准的话，每次拖拽都按"getBounds 的外尺寸"再 setBounds，窗口会一圈圈变大。
 */
let sizeOffset = { width: 0, height: 0 }

/** 启动时探测一次偏差；窗口此时还没 show，用户看不到跳动 */
function calibrateSizeOffset(w: BrowserWindow): void {
  const original = w.getBounds()
  w.setBounds({ ...original, width: 1200, height: 800 })
  const probed = w.getBounds()
  sizeOffset = { width: probed.width - 1200, height: probed.height - 800 }
  w.setBounds({
    x: original.x,
    y: original.y,
    width: original.width - sizeOffset.width,
    height: original.height - sizeOffset.height
  })
}

/** 把"期望的外尺寸"换算成 setBounds 需要的入参 */
function applyOuterBounds(w: BrowserWindow, bounds: Rectangle): void {
  setBoundsSilently(w, {
    x: bounds.x,
    y: bounds.y,
    width: Math.max(1, bounds.width - sizeOffset.width),
    height: Math.max(1, bounds.height - sizeOffset.height)
  })
}

/** 区分"用户想退出"和"用户点了 ✕" */
let isQuitting = false

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.focus()
  })
}

app.whenReady().then(() => {
  // 协议要等 app ready 之后才能挂处理器；声明式的 privileges 已在模块顶层完成
  registerAssetProtocol()
  registerIpc()
  win = createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) win = createWindow()
  })
})

/**
 * 建窗口并把关闭行为挂上去。
 * 关闭行为读的是设置里的 closeBehavior：默认最小化，不改设置就退不出去。
 */
function createWindow(): BrowserWindow {
  const w = createMainWindow()
  calibrateSizeOffset(w)

  w.on('close', (e) => {
    if (isQuitting) return

    const { closeBehavior } = loadSettings()
    if (closeBehavior === 'minimize') {
      e.preventDefault()
      w.minimize()
    }
  })

  /**
   * 最大化时拖动标题栏：按 Windows 习惯先还原到原来的尺寸，再让窗口跟随鼠标。
   * 我们的最大化是自算 bounds（不是系统最大化），所以系统不会替我们还原，
   * 必须在这里显式处理；程序化改 bounds 触发的 move 用时间窗忽略。
   */
  w.on('move', () => {
    if (!maximized || Date.now() < programmaticMoveUntil) return

    const area = screen.getDisplayMatching(w.getBounds()).workArea
    const target = restoreBounds ?? {
      x: area.x,
      y: area.y,
      width: Math.min(1320, area.width),
      height: Math.min(840, area.height)
    }
    const width = Math.min(target.width, area.width)
    const height = Math.min(target.height, area.height)

    // 让光标大致落在标题栏中部，避免窗口"跳"到别处
    const cursor = screen.getCursorScreenPoint()
    const x = Math.max(area.x, Math.min(cursor.x - Math.round(width / 2), area.x + area.width - width))
    const y = Math.max(area.y, Math.min(cursor.y - 16, area.y + area.height - height))

    maximized = false
    restoreBounds = { ...target, width, height }
    applyOuterBounds(w, { x, y, width, height })
    w.webContents.send('window:maximized-changed', false)
  })

  return w
}

app.on('before-quit', () => {
  isQuitting = true
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

function registerIpc() {
  ipcMain.handle('window:minimize', (e) => {
    BrowserWindow.fromWebContents(e.sender)?.minimize()
  })

  ipcMain.handle('window:toggleMaximize', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w) return false
    toggleMaximize(w)
    return maximized
  })

  ipcMain.handle('window:close', (e) => {
    BrowserWindow.fromWebContents(e.sender)?.close()
  })

  ipcMain.handle('window:getState', () => ({
    maximized,
    margin: WINDOW_MARGIN
  }))

  // 自定义缩放：渲染进程在卡片边缘按下时开始，移动时按屏幕坐标算新 bounds
  ipcMain.handle('window:beginResize', (e, dir: unknown, startX: unknown, startY: unknown) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w) return false

    // 从最大化状态拖边：先还原到原尺寸，否则在屏幕边缘无法缩放
    if (maximized) {
      if (!restoreBounds) return false
      maximized = false
      applyOuterBounds(w, restoreBounds)
      w.webContents.send('window:maximized-changed', false)
    }

    // 用按下瞬间的屏幕坐标做基准；拿不到时退回系统光标位置
    const cursor =
      typeof startX === 'number' && typeof startY === 'number'
        ? { x: startX, y: startY }
        : screen.getCursorScreenPoint()
    const [minWidth, minHeight] = w.getMinimumSize()
    resizeSession = {
      dir: String(dir ?? ''),
      start: w.getBounds(),
      cursor,
      minWidth,
      minHeight
    }
    return true
  })

  ipcMain.handle('window:resizeMove', (e, x: unknown, y: unknown) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w || !resizeSession) return
    if (typeof x !== 'number' || typeof y !== 'number') return

    const s = resizeSession
    const dx = Math.round(x - s.cursor.x)
    const dy = Math.round(y - s.cursor.y)

    let { x: nx, y: ny, width: nw, height: nh } = s.start
    if (s.dir.includes('e')) nw = s.start.width + dx
    if (s.dir.includes('s')) nh = s.start.height + dy
    if (s.dir.includes('w')) {
      nw = s.start.width - dx
      nx = s.start.x + dx
    }
    if (s.dir.includes('n')) {
      nh = s.start.height - dy
      ny = s.start.y + dy
    }

    // 夹到最小尺寸；被夹住时把另一侧固定住，避免窗口"抽动"
    if (nw < s.minWidth) {
      if (s.dir.includes('w')) nx -= s.minWidth - nw
      nw = s.minWidth
    }
    if (nh < s.minHeight) {
      if (s.dir.includes('n')) ny -= s.minHeight - nh
      nh = s.minHeight
    }

    applyOuterBounds(w, { x: nx, y: ny, width: nw, height: nh })
  })

  ipcMain.handle('window:endResize', () => {
    resizeSession = null
  })

  ipcMain.handle('settings:get', () => loadSettings())

  ipcMain.handle('settings:set', async (_e, patch: Partial<AppSettings>) => {
    const next = await saveSettings(patch)
    if (win) win.webContents.send('settings:changed', next)
    return next
  })

  ipcMain.handle('settings:path', () => settingsFilePath())

  // 笔记里的外部链接交给系统浏览器，只允许 http(s)
  ipcMain.handle('app:openExternal', async (_e, url: unknown) => {
    const text = String(url ?? '')
    if (!/^https?:\/\//i.test(text)) return
    await shell.openExternal(text)
  })

  // 设置里那个"立即退出"按钮走这里，绕过 closeBehavior
  ipcMain.handle('app:quit', () => {
    isQuitting = true
    app.quit()
  })

  registerWorkspaceIpc()
  registerNotesIpc()
  registerSearchIpc()
  registerGoalsIpc()
}

/**
 * 自实现最大化。
 *
 * 为什么不用 win.maximize()：窗口是 transparent + frameless，
 * Windows 上系统最大化不可靠（isMaximized() 会一直返回 false，
 * 于是"再点一次还原"永远触发不了）。改为自己算屏幕工作区并 setBounds。
 */
function toggleMaximize(w: BrowserWindow) {
  if (!maximized) {
    restoreBounds = w.getBounds()
    const display = screen.getDisplayMatching(restoreBounds)
    // workArea 已排除任务栏，所以最大化不会盖住任务栏
    applyOuterBounds(w, display.workArea)
    maximized = true
  } else {
    if (restoreBounds) applyOuterBounds(w, restoreBounds)
    maximized = false
  }

  w.webContents.send('window:maximized-changed', maximized)
}
