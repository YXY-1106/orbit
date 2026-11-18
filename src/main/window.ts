import { BrowserWindow, shell } from 'electron'
import { join } from 'path'

/**
 * 窗口四周留出的透明边距，用来画外阴影。
 *
 * 为什么是 32：CSS 阴影最大一层向下延伸约 28px
 * （blur 48/2 + spread -16 + offset 20），边距小于这个数就会被裁掉，
 * 看起来又硬又假。改动这里必须同步 tokens.css 里的 --window-margin。
 */
export const WINDOW_MARGIN = 32

/**
 * 创建主窗口。
 *
 * 关键参数都是验证壳里实测过的：
 * - frame: false        无边框，标题栏自绘
 * - transparent: true   允许圆角把四角切掉，也是外阴影的前提
 * - backgroundColor 全透明，否则会有一层白底盖住桌面
 * - hasShadow: false    系统阴影会沿窗口矩形画，和圆角对不上，改用 CSS 阴影
 */
export function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1320 + WINDOW_MARGIN * 2,
    height: 840 + WINDOW_MARGIN * 2,
    minWidth: 1024 + WINDOW_MARGIN * 2,
    minHeight: 640 + WINDOW_MARGIN * 2,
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

  // 站外链接交给系统浏览器，不在应用内开新窗口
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
