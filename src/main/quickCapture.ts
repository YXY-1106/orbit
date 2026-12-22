import { BrowserWindow, globalShortcut, ipcMain, screen } from 'electron'
import { join } from 'path'

/**
 * 全局快速收集：系统级快捷键（Ctrl+Shift+Space）弹出一个小输入框，
 * 回车创建任务进「收集箱」后自动收起，不打断当前正在做的事。
 * 窗口复用主渲染入口，用 #quick 区分，只挂 QuickCapture 组件。
 */

const HOTKEY = 'CommandOrControl+Shift+Space'

let quickWin: BrowserWindow | null = null

function overlayUrl(hash: string): string {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  const base =
    !process.env.NODE_ENV?.includes('production') && devUrl
      ? devUrl
      : `file://${join(__dirname, '../renderer/index.html').replace(/\\/g, '/')}`
  return `${base}#${hash}`
}

function ensureWindow(): BrowserWindow {
  if (quickWin && !quickWin.isDestroyed()) return quickWin
  const win = new BrowserWindow({
    width: 480,
    height: 112,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  quickWin = win
  win.setMenu(null)
  win.loadURL(overlayUrl('quick'))
  win.on('blur', () => {
    if (!win.isDestroyed() && win.isVisible()) win.hide()
  })
  win.on('closed', () => {
    quickWin = null
  })
  return win
}

export function toggleQuickCapture(): void {
  const win = ensureWindow()
  if (win.isVisible()) {
    win.hide()
    return
  }
  const area = screen.getPrimaryDisplay().workArea
  const [w] = win.getSize()
  win.setPosition(Math.round(area.x + (area.width - w) / 2), Math.round(area.y + 140))
  win.show()
  win.focus()
  if (!win.webContents.isDestroyed()) win.webContents.send('quick:focus')
}

export function registerQuickCapture(): void {
  ipcMain.on('quick:close', () => {
    if (quickWin && !quickWin.isDestroyed()) quickWin.hide()
  })
  try {
    const ok = globalShortcut.register(HOTKEY, () => toggleQuickCapture())
    if (!ok) console.warn(`快速收集快捷键注册失败：${HOTKEY}`)
  } catch (err) {
    console.warn('快速收集快捷键注册异常', err)
  }
}
