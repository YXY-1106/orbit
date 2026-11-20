import { BrowserWindow, Menu, shell, type MenuItemConstructorOptions } from 'electron'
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
    // 显式声明可缩放：透明无边框窗口必须保留 thickFrame 才能被系统调整大小
    resizable: true,
    thickFrame: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 拼写检查交给 Chromium 自带的拼写器（中文不参与，英文笔记够用）
      spellcheck: true
    }
  })

  // 首帧就绪后再显示，避免白屏闪一下
  win.once('ready-to-show', () => win.show())

  // 站外链接交给系统浏览器，不在应用内开新窗口
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  /**
   * 拼错的单词才弹系统菜单（替换建议 / 加入词典）。
   * 其它右键一律放行给渲染进程——文件树、笔记卡片的右键菜单在那边。
   */
  win.webContents.on('context-menu', (_event, params) => {
    if (!params.misspelledWord) return

    const items: MenuItemConstructorOptions[] = params.dictionarySuggestions
      .slice(0, 6)
      .map((word) => ({ label: word, click: () => win.webContents.replaceMisspelling(word) }))

    if (items.length === 0) items.push({ label: '没有拼写建议', enabled: false })

    items.push(
      { type: 'separator' },
      {
        label: `加入词典：${params.misspelledWord}`,
        click: () =>
          win.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord)
      }
    )

    Menu.buildFromTemplate(items).popup({ window: win })
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!process.env.NODE_ENV?.includes('production') && devUrl) {
    win.loadURL(devUrl)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}
