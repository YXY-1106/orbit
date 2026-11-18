import { BrowserWindow, shell } from 'electron'
import { join } from 'path'

/**
 * 创建主窗口。
 *
 * 几个关键参数是经过验证壳实测确认的：
 * - frame: false        无边框，标题栏自绘
 * - transparent: true   允许 CSS 圆角把窗口四角切掉
 * - backgroundColor 全透明，否则会有一层白底盖住桌面
 * - hasShadow: false    透明窗口自带阴影会出现方形黑边
 */
export function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 1024,
    minHeight: 640,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  // 首帧就绪后再显示，避免白屏闪一下
  win.once('ready-to-show', () => win.show())

  // 站外链接一律交给系统浏览器，不在应用内开新窗口
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!process.env.NODE_ENV?.includes('production') && devUrl) {
    win.loadURL(devUrl)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}
