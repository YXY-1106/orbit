import { BrowserWindow, Menu, shell, type MenuItemConstructorOptions } from 'electron'
import { join } from 'path'

/**
 * 创建主窗口。
 *
 * 关键参数：
 * - frame: false        无边框，标题栏自绘
 * - hasShadow: true     使用系统原生阴影（Windows 10+ 的 Aero 阴影）
 * - backgroundColor: 白色，因为不再使用透明窗口
 */
/**
 * 标签页拖出来后的独立笔记窗口。
 * 用 #note=<相对路径> 告诉渲染层只开这一篇，不恢复主窗口的标签页与模块位置。
 */
export function createDetachedNoteWindow(relPath: string, x?: number, y?: number): BrowserWindow {
  const title = relPath.split('/').pop()?.replace(/\.md$/i, '') || '笔记'
  const win = new BrowserWindow({
    width: 980,
    height: 720,
    minWidth: 680,
    minHeight: 480,
    frame: false,
    hasShadow: true,
    show: false,
    title: `Orbit · ${title}`,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: true
    }
  })

  if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
    win.setPosition(Math.round(x), Math.round(y))
  }

  win.once('ready-to-show', () => {
    win.show()
    win.focus()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  const hash = `note=${encodeURIComponent(relPath)}`
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!process.env.NODE_ENV?.includes('production') && devUrl) {
    const url = new URL(devUrl)
    url.hash = hash
    void win.loadURL(url.toString())
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'), { hash })
  }

  return win
}

export function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 1024,
    minHeight: 640,
    frame: false,
    hasShadow: true,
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
