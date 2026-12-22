import { app, BrowserWindow, Menu, shell, type MenuItemConstructorOptions } from 'electron'
import { join } from 'path'

/**
 * 窗口图标。开发时读项目根的 resources，打包后读 process.resourcesPath
 * （package.json 的 extraResources 会把 icon.png 拷到那里）。
 * 不设这一项，任务栏和 Alt+Tab 显示的是 electron.exe 自带的图标。
 */
const WINDOW_ICON = app.isPackaged
  ? join(process.resourcesPath, 'icon.png')
  : join(__dirname, '../../resources/icon.png')

/**
 * 创建主窗口。
 *
 * 关键参数：
 * - frame: false        无边框，标题栏自绘
 * - hasShadow: true     使用系统原生阴影（Windows 10+ 的 Aero 阴影）
 * - backgroundColor: 白色，因为不再使用透明窗口
 */
/** 拖标签时预创建、等待显示的独立笔记窗口 */
const preparedNoteWindows = new Map<number, BrowserWindow>()
/** 预创建窗口的首帧是否就绪；松手早于加载完成时用它延迟显示，避免白屏闪一下 */
const preparedNoteReady = new Set<number>()
const pendingShowNotes = new Set<number>()

/**
 * 标签页拖出来后的独立笔记窗口。
 * 用 #note=<相对路径> 告诉渲染层只开这一篇，不恢复主窗口的标签页与模块位置。
 *
 * showOnReady=false 用于「拖动刚开始就预创建」：窗口先在后台加载，
 * 用户松手时再瞬间显示，把整段加载时间藏进拖拽手势里。
 */
export function createDetachedNoteWindow(
  relPath: string,
  x?: number,
  y?: number,
  showOnReady = true
): BrowserWindow {
  const title = relPath.split('/').pop()?.replace(/\.md$/i, '') || '笔记'
  const win = new BrowserWindow({
    width: 980,
    height: 720,
    minWidth: 680,
    minHeight: 480,
    frame: false,
    hasShadow: true,
    show: false,
    icon: WINDOW_ICON,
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
    preparedNoteReady.add(win.id)
    if (showOnReady || pendingShowNotes.has(win.id)) {
      pendingShowNotes.delete(win.id)
      win.show()
      win.focus()
    }
  })

  // 独立窗口也要有最大化/还原按钮，把系统状态同步给渲染层切换图标
  win.on('maximize', () => win.webContents.send('window:maximized-changed', true))
  win.on('unmaximize', () => win.webContents.send('window:maximized-changed', false))

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  preparedNoteWindows.set(win.id, win)
  win.once('closed', () => {
    preparedNoteWindows.delete(win.id)
    preparedNoteReady.delete(win.id)
    pendingShowNotes.delete(win.id)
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

/** 把预创建的笔记窗口移到松手位置并显示；返回 false 表示窗口已失效，调用方需回退到直接新建 */
export function showPreparedNoteWindow(id: number, x?: number, y?: number): boolean {
  const win = preparedNoteWindows.get(id)
  if (!win || win.isDestroyed()) return false
  if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
    win.setPosition(Math.round(x), Math.round(y))
  }
  if (preparedNoteReady.has(id)) {
    if (!win.isVisible()) {
      win.show()
      win.focus()
    }
  } else {
    // 首帧还没好：记下来，ready-to-show 时再显示，避免露出白屏
    pendingShowNotes.add(id)
  }
  return true
}

/** 拖拽取消（没达到拖出阈值）时丢弃预创建的窗口 */
export function cancelPreparedNoteWindow(id: number): void {
  const win = preparedNoteWindows.get(id)
  preparedNoteWindows.delete(id)
  preparedNoteReady.delete(id)
  pendingShowNotes.delete(id)
  if (win && !win.isDestroyed()) win.close()
}

export function createMainWindow(
  bounds?: { x: number; y: number; width: number; height: number } | null
): BrowserWindow {
  const win = new BrowserWindow({
    ...(bounds
      ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
      : { width: 1320, height: 840 }),
    minWidth: 1024,
    minHeight: 640,
    frame: false,
    hasShadow: true,
    show: false,
    icon: WINDOW_ICON,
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
