import { app, BrowserWindow, ipcMain, screen, type Rectangle } from 'electron'
import { createMainWindow, WINDOW_MARGIN } from './window'
import { loadSettings, saveSettings, settingsFilePath, type AppSettings } from './settings'

let win: BrowserWindow | null = null

/** 自管的"已最大化"标记：透明窗口的 isMaximized() 在 Windows 上不可信 */
let maximized = false
let restoreBounds: Rectangle | null = null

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

  w.on('close', (e) => {
    if (isQuitting) return

    const { closeBehavior } = loadSettings()
    if (closeBehavior === 'minimize') {
      e.preventDefault()
      w.minimize()
    }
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

  ipcMain.handle('settings:get', () => loadSettings())

  ipcMain.handle('settings:set', async (_e, patch: Partial<AppSettings>) => {
    const next = await saveSettings(patch)
    if (win) win.webContents.send('settings:changed', next)
    return next
  })

  ipcMain.handle('settings:path', () => settingsFilePath())

  // 设置里那个"立即退出"按钮走这里，绕过 closeBehavior
  ipcMain.handle('app:quit', () => {
    isQuitting = true
    app.quit()
  })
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
    w.setBounds(display.workArea)
    maximized = true
  } else {
    if (restoreBounds) w.setBounds(restoreBounds)
    maximized = false
  }

  w.webContents.send('window:maximized-changed', maximized)
}
