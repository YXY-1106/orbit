import {
  app,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  globalShortcut,
  ipcMain,
  Menu,
  screen,
  shell,
  type Rectangle
} from 'electron'
import {
  cancelPreparedNoteWindow,
  createDetachedNoteWindow,
  createMainWindow,
  showPreparedNoteWindow
} from './window'
import {
  loadSettings,
  saveSettings,
  saveSettingsSync,
  sanitizeSession,
  settingsFilePath,
  type AppSettings
} from './settings'
import { readAutoLaunchState, writeAutoLaunch } from './autoLaunch'
import { readFileAssocState, writeFileAssoc } from './fileAssoc'
import {
  handleSecondInstance,
  initOpenFile,
  openStartupFile,
  setOpenFileSink
} from './openFile'
import { registerWorkspaceIpc, setStartupFileHook } from './workspace'
import { registerNotesIpc } from './notes'
import { registerSearchIpc } from './search'
import { registerGoalsIpc } from './goals'
import {
  startCheckinScheduler,
  stopCheckinScheduler,
  closeAlertWindow
} from './checkinReminder'
import { registerTasksIpc, setTasksChangedHook } from './tasks'
import {
  completeTaskReminder,
  dismissTaskReminder,
  getActiveTaskReminders,
  refreshTaskReminderSchedule,
  snoozeTaskReminder,
  startTaskReminderScheduler,
  stopTaskReminderScheduler
} from './taskReminder'
import { registerQuickCapture } from './quickCapture'
import {
  closeAllStickyNotes,
  registerStickyIpc,
  setStickyMainWindow,
  syncStickyThemes
} from './stickyNote'
import { registerPomodoroIpc } from './pomodoro'
import { applyUpdateSettings, initAutoUpdate } from './autoUpdate'
import { createTray, destroyTray, hasTray, updateTraySummary } from './tray'
import { readTasksSafe } from '../core/meta/tasks'
import { getSessionRoot, hasSessionRoot } from './session'
import { currentZoom, initZoom, resetZoom, stepZoom } from './zoom'
import type { OpenFileRequest } from '../shared/types'
// 本模块顶层注册自定义协议的安全策略，必须在 app ready 之前被 import
import { registerAssetProtocol } from './assets'
import { registerPdfjsProtocol } from './pdfjsAssets'

let win: BrowserWindow | null = null

/**
 * Windows 上系统通知与任务栏图标都按 AppUserModelID 归属到应用，必须在 app ready 之前设置。
 *
 * - 打包版必须与 package.json 的 build.appId 完全一致：electron-builder 写进开始菜单 / 桌面
 *   快捷方式的 AUMID 就是这个值。不一致时任务栏找不到对应快捷方式，会忽略窗口自己的 icon，
 *   回落到 Electron 默认图标（通知也会归错应用）。
 * - 开发模式跑的是 node_modules 里的 electron.exe，没有任何快捷方式带这个 AUMID；
 *   设了反而会让任务栏回落到 electron.exe 的默认图标，所以只在打包版设置，
 *   开发模式交给 BrowserWindow 的 icon 选项。
 */
const APP_USER_MODEL_ID = 'com.orbit.workspace'
if (process.platform === 'win32' && app.isPackaged) {
  app.setAppUserModelId(APP_USER_MODEL_ID)
}

/**
 * 倒数日备注提示框：一个独立的置顶小窗口。
 * 渲染进程里的 DOM 浮层逃不出 BrowserWindow 的边界，主窗口一小红字多就会被裁掉，
 * 所以这里单独开一个无边框、透明、不可聚焦的窗口来画，允许超出主窗口范围。
 */
let tipWin: BrowserWindow | null = null

/** 提示框四周留白：给 CSS box-shadow 和箭头留出空间，避免被窗口边缘切掉 */
const TIP_PAD = 8
/** 提示框与备注文字的间距 */
const TIP_GAP = 8

/**
 * 独立提示窗口的页面。样式与 ui.html 的 .cd-memo-tip 保持一致：白底黑字、可换行。
 * 用 data URL 是为了不新增 renderer 页面；页面本身不跑业务，只暴露三个测量/定位函数。
 */
const TIP_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  html,body{margin:0;background:transparent;overflow:hidden;}
  body{padding:${TIP_PAD}px;font-family:"PingFang SC","Microsoft YaHei UI","Microsoft YaHei",sans-serif;}
  #tip{
    box-sizing:border-box;
    /* 短备注按文字自然宽度收窄；长备注放宽到 --maxw，减少行数与高度 */
    width:max-content;max-width:var(--maxw,320px);
    padding:9px 11px;border:1px solid #e5e7eb;border-radius:6px;
    background:#fff;color:#111;font-size:12px;line-height:1.6;
    white-space:pre-wrap;word-break:break-word;
    box-shadow:0 6px 20px rgba(10,15,22,.14);position:relative;
  }
  #tip::after{
    content:"";position:absolute;left:var(--ax,50%);margin-left:-4px;
    width:8px;height:8px;background:#fff;transform:rotate(45deg);
  }
  #tip[data-place="top"]::after{
    bottom:-5px;border-right:1px solid #e5e7eb;border-bottom:1px solid #e5e7eb;
  }
  #tip[data-place="bottom"]::after{
    top:-5px;border-left:1px solid #e5e7eb;border-top:1px solid #e5e7eb;
  }
</style>
</head>
<body>
<div id="tip"></div>
<script>
  window.__orbitTipMeasure = function(text, maxWidth){
    var el = document.getElementById('tip');
    el.style.setProperty('--maxw', maxWidth + 'px');
    el.textContent = text;
    return { w: el.offsetWidth, h: el.offsetHeight };
  };
  window.__orbitTipAx = function(ax){
    document.getElementById('tip').style.setProperty('--ax', ax + 'px');
  };
  window.__orbitTipPlace = function(place){
    document.getElementById('tip').dataset.place = place;
  };
<\/script>
</body>
</html>`

/** 自定义缩放会话：记录起始 bounds、起始鼠标位置与最小尺寸 */
let resizeSession: {
  dir: string
  start: Rectangle
  cursor: { x: number; y: number }
  minWidth: number
  minHeight: number
} | null = null

/** 程序化设置窗口位置/大小（自定义缩放用；最大化已交给系统，无需再屏蔽 move 事件） */
function setBoundsSilently(w: BrowserWindow, bounds: Rectangle): void {
  w.setBounds(bounds)
}

/** 保证独立提示窗口存在；第一次显示时才创建并加载页面 */
async function ensureTipWindow(parent: BrowserWindow): Promise<BrowserWindow> {
  if (tipWin && !tipWin.isDestroyed()) return tipWin

  const w = new BrowserWindow({
    parent,
    width: 200,
    height: 80,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  // 浮层只是展示文字，不该抢走鼠标事件（否则会把主窗口的 hover 打断）
  w.setIgnoreMouseEvents(true)
  await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(TIP_HTML))
  tipWin = w
  return w
}

/** 收起提示框，但不销毁窗口，避免反复悬停时反复建窗口 */
function hideTipWindow(): void {
  if (tipWin && !tipWin.isDestroyed()) tipWin.hide()
}

/** 主窗口最小化 / 关闭时一并收掉提示框，避免它悬在桌面上 */
function destroyTipWindow(): void {
  if (tipWin && !tipWin.isDestroyed()) tipWin.destroy()
  tipWin = null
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

/** 托盘动作：唤回主窗口 / 真正退出 */
const trayActions = {
  onShow: () => showMainWindow(),
  onQuit: () => quitApp()
}

/**
 * 真正退出应用。
 * 必须先把 isQuitting 立起来：close 事件看到它才会放行，
 * 否则「退出」会被 closeBehavior 拦成又一次最小化，变成关不掉的窗口。
 */
function quitApp(): void {
  isQuitting = true
  app.quit()
}

/**
 * 让主窗口回到用户眼前：最小化就还原、藏起来了就显示、真没了就重建。
 *
 * 托盘「打开 Orbit」、二次实例（双击 .md）、macOS 的 dock 点击都走这里。
 * 不能用 BrowserWindow.getAllWindows()[0]：倒数日提示小窗、拖出来的笔记窗口
 * 都会排进那个列表，拿错了就会"点了没反应"。
 */
function showMainWindow(): void {
  if (!win || win.isDestroyed()) {
    win = createWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  if (!win.isVisible()) win.show()
  win.focus()
}

/**
 * 让托盘图标与设置保持一致。
 * 设置里改「关闭窗口时」的当下就要生效：改成最小化到托盘得马上长出图标，
 * 改回退出应用则要顺手收掉，别在任务栏留下一个没有用的图标。
 */
/** 重算托盘上的待办 / 逾期计数；托盘未启用或没有工作区时保持原样 */
async function refreshTraySummary(): Promise<void> {
  if (!hasTray() || !hasSessionRoot()) return
  try {
    const res = await readTasksSafe(getSessionRoot())
    if (res.corrupted) return
    const today = new Date()
    const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    let pending = 0
    let overdue = 0
    for (const list of res.file.lists) {
      for (const t of list.tasks) {
        if (t.status === 'done' || t.archived) continue
        pending += 1
        if (t.due && t.due < todayKey) overdue += 1
      }
    }
    updateTraySummary({ pending, overdue })
  } catch {
    // 读清单失败不影响托盘本身
  }
}

function syncTray(): void {
  if (loadSettings().closeBehavior === 'minimize') {
    createTray(trayActions)
    void refreshTraySummary()
  } else {
    destroyTray()
  }
}

/**
 * 已经解析好、等渲染层挂载完成再投递的「打开方式」文件。
 * 窗口被关掉重建时页面还没挂载，这时直接 send 会丢，先排队等 app:renderer-ready。
 */
let pendingOpenFile: OpenFileRequest | null = null

/**
 * 把「打开方式」的结果交给渲染层：窗口不在就重建，最小化就还原，然后聚焦并投递。
 * 渲染层的处理见 App.vue 的 handleOpenFileRequest（切到笔记模块并打开这篇）。
 */
function deliverOpenFile(req: OpenFileRequest): void {
  if (!win || win.isDestroyed()) {
    pendingOpenFile = req
    win = createWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  win.webContents.send('app:open-file', req)
}

// 命令行里的文件要在 ready 之前接住：macOS 的 open-file 事件可能来得更早
initOpenFile(process.argv)

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    // Orbit 已经在跑时再双击 .md：路径在新进程的 argv 里，交给已有窗口打开
    handleSecondInstance(argv)
    // 藏进托盘时也要能把窗口唤回来（showMainWindow 会 show + focus）
    showMainWindow()
  })
}

app.whenReady().then(() => {
  // 协议要等 app ready 之后才能挂处理器；声明式的 privileges 已在模块顶层完成
  registerAssetProtocol()
  registerPdfjsProtocol()
  // 「打开方式」：启动时由 workspace:startup 带出去，运行期走 app:open-file 事件
  setStartupFileHook(openStartupFile)
  setOpenFileSink(deliverOpenFile)
  registerIpc()
  registerStickyIpc()
  installApplicationMenu()
  registerDevToolsShortcut()
  // 缩放要在建窗口之前挂好监听，新窗口首帧就带上用户上次的档位
  initZoom()
  win = createWindow()
  setStickyMainWindow(win)
  win.on('closed', () => setStickyMainWindow(null))

  // 启动时按配置对齐系统启动项：用户可能在系统设置里手动改过，
  // 开发模式下保存的自启配置也要等打包后第一次启动才真正生效。
  const settings = loadSettings()
  try {
    writeAutoLaunch(settings.autoLaunch)
  } catch (err) {
    console.warn('同步开机自启状态失败', err)
  }

  // 清单数据变化（保存 / 外部修改 / 切换工作区重读）后刷新托盘计数
  setTasksChangedHook(() => void refreshTraySummary())
  // 根据设置决定是否创建托盘：只有「最小化到托盘」模式才需要图标
  syncTray()

  // 打卡提醒常驻主进程：窗口收进托盘后仍能发系统通知
  startCheckinScheduler()
  // 清单每日提醒（今日待办 / 逾期摘要）
  startTaskReminderScheduler()
  // 全局快速收集：Ctrl+Shift+Space 弹出小输入框，回车直接进收集箱
  registerQuickCapture()
  // 在线更新：打包版延迟 10 秒自动检查，后台下载后只弹一次轻提示
  initAutoUpdate({ onBeforeQuit: () => { isQuitting = true } })

  app.on('activate', () => {
    showMainWindow()
  })
})

/**
 * 换掉 Electron 的默认菜单。
 *
 * 默认菜单的 View 里带着 Zoom In / Out / Reset 的加速键，主进程会先一步吃掉
 * Ctrl+- 与 Ctrl+=，渲染层的快捷键派发根本收不到——这正是「能缩不能放」的根源：
 * 放大绑的是 Ctrl+Plus，多数键盘要 Ctrl+Shift+= 才打得出来。
 * 缩放现在由应用自己管（见 zoom.ts，键位可改、档位可存），
 * 这里只留编辑类角色，保证输入框里的撤销 / 复制 / 粘贴在各平台都有系统级快捷键。
 */
function installApplicationMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'editMenu' }]))
}

/**
 * 开发者工具开关（Ctrl+Shift+F12）。
 *
 * 为什么走主进程的全局快捷键，而不是渲染层的 useKeymap：
 * - 菜单被简化成只有编辑项后，打包版没有 View → Developer 入口，普通用户找不到；
 * - 全局快捷键不依赖页面是否已经挂载、当前在哪个窗口，主窗口 / 独立笔记窗口 /
 *   小窗都能用，焦点在哪个窗口就打开哪个窗口的 DevTools；
 * - 打开 DevTools 后焦点会落进面板，渲染层收不到按键，只有主进程还能再切一次关闭。
 *
 * 注意 Electron 的全局快捷键是"系统级抢占"，注册失败（被别的软件占用）时
 * 只是记一条日志，不影响应用其余功能。
 */
function toggleDevTools(preferred?: BrowserWindow): void {
  // 先找已经打开的面板：DevTools 是独立窗口，焦点落进面板后
  // getFocusedWindow() 未必是宿主窗口，所以遍历一遍更容易一次关掉
  const opened = BrowserWindow.getAllWindows().find(
    (w) => !w.isDestroyed() && w.webContents.isDevToolsOpened()
  )
  if (opened) {
    opened.webContents.closeDevTools()
    return
  }
  const target = preferred ?? BrowserWindow.getFocusedWindow() ?? win
  if (!target || target.isDestroyed()) return
  target.webContents.openDevTools({ mode: 'detach' })
}

function registerDevToolsShortcut(): void {
  const ok = globalShortcut.register('Control+Shift+F12', () => {
    toggleDevTools()
  })
  if (!ok) console.warn('注册开发者工具快捷键 Ctrl+Shift+F12 失败：可能已被其他程序占用')
}

/**
 * 建窗口并把关闭行为挂上去。
 * 关闭行为读的是设置里的 closeBehavior：默认「退出应用」，
 * 只有用户主动选了「最小化到托盘」才把窗口藏进托盘。
 */
/** 校验上次保存的窗口位置是否仍在某个显示器可见范围内，越界就回落到默认居中 */
function usableWindowBounds(): { x: number; y: number; width: number; height: number } | null {
  const s = loadSettings()
  if (!s.rememberWindowPos || !s.windowBounds) return null
  const b = s.windowBounds
  if (![b.x, b.y, b.width, b.height].every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return null
  }
  const visible = screen.getAllDisplays().some((d) => {
    const a = d.workArea
    return b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y
  })
  if (!visible) return null
  return { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) }
}

function rememberWindowBounds(w: BrowserWindow): void {
  if (w.isDestroyed() || w.isMinimized() || w.isFullScreen()) return
  if (!loadSettings().rememberWindowPos) return
  const b = w.getNormalBounds()
  try {
    saveSettingsSync({ windowBounds: b })
  } catch (err) {
    console.warn('保存窗口位置失败', err)
  }
}

function createWindow(): BrowserWindow {
  const w = createMainWindow(usableWindowBounds())
  calibrateSizeOffset(w)

  w.on('close', (e) => {
    // 无论这次关闭是退出还是收进托盘，都先记下窗口位置
    rememberWindowBounds(w)
    if (isQuitting) return

    const { closeBehavior } = loadSettings()
    if (closeBehavior !== 'minimize') return

    // 托盘是藏起来之后唯一的入口：图标没起来（资源缺失等）就现场再试一次，
    // 还是不行就放行这次关闭 —— 宁可正常退出，也不能留下一个关不掉、又找不回的窗口。
    if (!hasTray() && !createTray(trayActions)) return

    e.preventDefault()
    // 必须 hide()，不能 minimize()：
    // minimize 只是缩进任务栏（任务栏照样占一格，点一下又回来了），
    // 而「最小化到托盘」的语义是从任务栏消失，只留托盘图标。
    w.hide()
  })

  w.on('minimize', hideTipWindow)
  w.on('hide', hideTipWindow)
  w.on('closed', () => {
    destroyTipWindow()
    // 主窗口真正关闭（「关闭窗口时 = 退出应用」，或选最小化到托盘但托盘没建起来）：
    // 整个应用跟着退出。桌面便签是独立浮窗，只靠 window-all-closed 等不到它——
    // 它开着时主窗口关了该事件不会触发，应用会变成只剩一张便签的"幽灵进程"。
    // 便签的 open 状态由 before-quit → closeAllStickyNotes() 静默保留，下次启动照常恢复。
    if (!isQuitting && process.platform !== 'darwin') quitApp()
  })

  /**
   * 最大化用系统原生 win.maximize()：拖动标题栏时的"还原 + 跟手"由 Windows 处理。
   * 这里只把系统状态同步给渲染层，驱动圆角/阴影和缩放手柄的显隐。
   */
  w.on('maximize', () => w.webContents.send('window:maximized-changed', true))
  w.on('unmaximize', () => w.webContents.send('window:maximized-changed', false))

  return w
}

// 「立即重启安装」与「退出时自动安装」最终都会走 app.quit() 触发 before-quit，
// 这里立起 isQuitting，保证 closeBehavior 不会把关窗拦成最小化到托盘
app.on('before-quit', () => {
  isQuitting = true
  destroyTipWindow()
  destroyTray()
  stopCheckinScheduler()
  stopTaskReminderScheduler()
  closeAlertWindow()
  closeAllStickyNotes()
  globalShortcut.unregisterAll()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

function registerIpc() {
  // 沙箱 preload 里拿不到 clipboard 模块，剪贴板统一由主进程代理。
  // 之前 preload 直接调用 clipboard 会在复制时抛错，菜单点了却没有任何效果。
  ipcMain.handle('clipboard:readText', () => clipboard.readText())
  ipcMain.handle('clipboard:writeText', (_e, text: unknown) =>
    clipboard.writeText(String(text ?? ''))
  )
  ipcMain.handle('clipboard:readHtml', async () => {
    const items = await clipboard.read()
    for (const item of items) {
      if (!item.types.includes('text/html')) continue
      const blob = await item.getType('text/html')
      return blob.text()
    }
    return ''
  })
  ipcMain.handle('clipboard:writeRich', (_e, text: unknown, html: unknown) =>
    clipboard.write([
      new ClipboardItem({
        'text/plain': String(text ?? ''),
        'text/html': String(html ?? '')
      })
    ])
  )

  ipcMain.handle('window:minimize', (e) => {
    BrowserWindow.fromWebContents(e.sender)?.minimize()
  })

  ipcMain.handle('window:toggleMaximize', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w) return false
    if (w.isMaximized()) w.unmaximize()
    else w.maximize()
    return w.isMaximized()
  })

  ipcMain.handle('window:close', (e) => {
    BrowserWindow.fromWebContents(e.sender)?.close()
  })

  ipcMain.handle('window:getState', (e) => ({
    maximized: BrowserWindow.fromWebContents(e.sender)?.isMaximized() ?? false
  }))

  // 页面缩放：档位落在设置里，下次启动沿用（键位见 shared/keybindings）
  ipcMain.handle('window:getZoom', () => currentZoom())
  ipcMain.handle('window:stepZoom', (_e, delta: unknown) =>
    stepZoom(typeof delta === 'number' ? delta : 1)
  )
  ipcMain.handle('window:resetZoom', () => resetZoom())

  // 标签页拖出 / 右键「在新窗口中打开」
  ipcMain.handle('window:openNote', (_e, rel: unknown, x: unknown, y: unknown) => {
    const relPath = String(rel ?? '')
    if (!relPath || !/\.md$/i.test(relPath)) return false
    const px = typeof x === 'number' && Number.isFinite(x) ? x : undefined
    const py = typeof y === 'number' && Number.isFinite(y) ? y : undefined
    createDetachedNoteWindow(relPath, px, py)
    return true
  })

  // 拖拽刚开始就后台创建窗口，让加载时间与拖拽手势重叠；返回窗口 id 供松手时显示
  ipcMain.handle('window:prepareNote', (_e, rel: unknown) => {
    const relPath = String(rel ?? '')
    if (!relPath || !/\.md$/i.test(relPath)) return 0
    return createDetachedNoteWindow(relPath, undefined, undefined, false).id
  })

  ipcMain.handle('window:showNote', (_e, id: unknown, x: unknown, y: unknown) => {
    if (typeof id !== 'number') return false
    const px = typeof x === 'number' && Number.isFinite(x) ? x : undefined
    const py = typeof y === 'number' && Number.isFinite(y) ? y : undefined
    return showPreparedNoteWindow(id, px, py)
  })

  ipcMain.handle('window:cancelNote', (_e, id: unknown) => {
    if (typeof id === 'number') cancelPreparedNoteWindow(id)
  })

  // 自定义缩放：渲染进程在卡片边缘按下时开始，移动时按屏幕坐标算新 bounds
  ipcMain.handle('window:beginResize', (e, dir: unknown, startX: unknown, startY: unknown) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w) return false

    // 从最大化状态拖边：先让系统还原，否则在屏幕边缘无法缩放。
    // unmaximize() 是同步生效的，随后 getBounds() 拿到的就是还原后的 bounds。
    if (w.isMaximized()) w.unmaximize()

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
    // 开机自启不能只写配置文件：先改系统登录项，成功后再落盘。
    // 写系统失败就抛错，渲染层据此回滚开关，避免界面显示「开」而系统里其实没生效。
    if (patch && typeof patch.autoLaunch === 'boolean') {
      writeAutoLaunch(patch.autoLaunch)
    }
    const next = await saveSettings(patch)
    // 「关闭窗口时」可能刚被改成 / 改离最小化到托盘，托盘图标要立刻跟着长出来或收掉
    if (patch && 'closeBehavior' in patch) syncTray()
    // 清单提醒开关 / 时间改动后立即重算
    if (patch && 'taskReminder' in patch) refreshTaskReminderSchedule()
    // 自动更新开关改动后重排定时器，并同步「退出时自动安装」策略
    if (patch && 'update' in patch) applyUpdateSettings()
    // 便签窗底色跟随主题，避免圆角处露出与卡片不一致的方块
    syncStickyThemes()
    // 所有窗口（含拖出的独立笔记窗口）都要立刻拿到新设置：主题、快捷键等改完即生效
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('settings:changed', next)
    }
    return next
  })

  ipcMain.handle('settings:path', () => settingsFilePath())

  ipcMain.handle('settings:autoLaunchState', () => readAutoLaunchState())

  // 文件关联（Windows「打开方式」）：状态直接查注册表，开关写注册表
  ipcMain.handle('fileAssoc:state', () => readFileAssocState())
  ipcMain.handle('fileAssoc:set', (_e, enabled: unknown) => writeFileAssoc(enabled === true))

  /**
   * 渲染层挂载完成后回报一次。
   * 「打开方式」的文件如果早于页面挂载就送达，事件会丢；先排队，这里再补发。
   */
  ipcMain.on('app:renderer-ready', (e) => {
    if (!pendingOpenFile) return
    // 只认主窗口：派生窗口（拖出的笔记窗口）不接「打开方式」，别让它把文件领走
    if (BrowserWindow.fromWebContents(e.sender) !== win) return
    e.sender.send('app:open-file', pendingOpenFile)
    pendingOpenFile = null
  })

  /**
   * 会话快照落盘（记住上次停在哪个模块、哪篇笔记、第几行）。
   *
   * 用 send 而不是 invoke：窗口关闭前的最后一次上报等不到回包，
   * 消息发出去就够了；主进程收到后自己清洗一遍再原子写。
   * 也不复用 settings:set —— 那条会广播 settings:changed，
   * 光标一动就把设置页刷一遍太浪费。
   */
  ipcMain.on('session:save', (_e, raw: unknown) => {
    const snapshot = sanitizeSession(raw)
    if (!snapshot) return
    // 写盘失败只打日志：位置记不住是小事，不该让主进程抛未捕获异常
    void saveSettings({ lastSession: snapshot }).catch((err) => {
      console.warn('保存会话位置失败', err)
    })
  })

  /**
   * 关窗前的最后一次上报：同步写。
   * 这条走 sendSync，渲染进程会一直等到写完才继续卸载 ——
   * 否则异步写还没落盘进程就退了，正好丢掉"刚写完就关软件"那一刻的位置。
   */
  ipcMain.on('session:save-sync', (e, raw: unknown) => {
    const snapshot = sanitizeSession(raw)
    if (snapshot) {
      try {
        saveSettingsSync({ lastSession: snapshot })
      } catch (err) {
        console.warn('退出前保存会话位置失败', err)
      }
    }
    e.returnValue = true
  })

  // 笔记里的外部链接交给系统浏览器，只允许 http(s)
  ipcMain.handle('app:openExternal', async (_e, url: unknown) => {
    const text = String(url ?? '')
    if (!/^https?:\/\//i.test(text)) return
    await shell.openExternal(text)
  })

  // 设置里那个"立即退出"按钮走这里，绕过 closeBehavior
  ipcMain.handle('app:quit', () => {
    quitApp()
  })

  // 设置页的「开发者工具」按钮：打开调用方所在窗口的 DevTools。
  // 键盘快捷键走主进程 globalShortcut（见 registerDevToolsShortcut），两条路互不影响。
  ipcMain.handle('app:toggleDevTools', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w || w.isDestroyed()) return
    toggleDevTools(w)
  })

  /**
   * 倒数日备注提示框：主进程负责测量文字、换算屏幕坐标并定位独立小窗口。
   * 这里故意不夹在主窗口 bounds 里，只夹在显示器工作区里，
   * 所以备注很长时可以往主窗口外面展开。
   */
  ipcMain.handle(
    'countdown-tip:show',
    async (e, text: unknown, rect: unknown) => {
      const parent = BrowserWindow.fromWebContents(e.sender)
      if (!parent || typeof text !== 'string' || !text.trim() || !rect || typeof rect !== 'object') {
        return
      }
      const r = rect as { x: number; y: number; width: number; height: number }
      if (![r.x, r.y, r.width, r.height].every((v) => typeof v === 'number' && Number.isFinite(v))) {
        return
      }

      const w = await ensureTipWindow(parent)
      // 渲染进程给的是视口坐标，主窗口内容区原点就是要加上的偏移
      const content = parent.getContentBounds()
      const screenX = content.x + r.x
      const screenY = content.y + r.y
      const display = screen.getDisplayMatching({
        x: screenX,
        y: screenY,
        width: r.width,
        height: r.height
      })
      const area = display.workArea

      // 内容越多允许越宽（最多 560px，且不超过屏幕工作区），用宽度换高度。
      // 短备注靠 CSS 的 width:max-content 自然收窄，不会被拉成一个大方块。
      const maxWidth = Math.min(560, Math.max(240, area.width - TIP_PAD * 2))
      // 先把测量窗口放宽到上限，否则 max-content 会被上一次的窄窗口限制住
      w.setContentSize(maxWidth + TIP_PAD * 2, 200)

      // 让提示窗口自己量文字尺寸，中文/换行/多行的宽度都比主进程估算准
      const measured = (await w.webContents.executeJavaScript(
        `window.__orbitTipMeasure(${JSON.stringify(text)}, ${JSON.stringify(maxWidth)})`,
        true
      )) as { w: number; h: number }
      const tw = Math.ceil(measured.w)
      const th = Math.ceil(measured.h)

      const cx = screenX + r.width / 2
      const above = screenY - th - TIP_GAP - TIP_PAD >= area.y + TIP_PAD
      const visibleX = cx - tw / 2
      const visibleY = above ? screenY - th - TIP_GAP : screenY + r.height + TIP_GAP
      // 只夹到屏幕工作区，不夹到 Orbit 主窗口 —— 这正是这里要解决的问题
      const x = Math.min(
        Math.max(visibleX, area.x + TIP_PAD),
        area.x + area.width - tw - TIP_PAD
      )
      const y = Math.min(
        Math.max(visibleY, area.y + TIP_PAD),
        area.y + area.height - th - TIP_PAD
      )
      const ax = Math.min(Math.max(cx - x, 12), Math.max(12, tw - 12))

      await w.webContents.executeJavaScript(
        `window.__orbitTipAx(${JSON.stringify(ax)});window.__orbitTipPlace(${JSON.stringify(
          above ? 'top' : 'bottom'
        )});`,
        true
      )
      w.setContentSize(tw + TIP_PAD * 2, th + TIP_PAD * 2)
      w.setPosition(Math.round(x - TIP_PAD), Math.round(y - TIP_PAD))
      w.showInactive()
    }
  )

  ipcMain.handle('countdown-tip:hide', () => {
    hideTipWindow()
  })

  registerWorkspaceIpc()
  registerNotesIpc()
  registerSearchIpc()
  registerGoalsIpc()
  registerTasksIpc()
  // 逐任务到点提醒卡片上的三个动作：10 分钟后提醒 / 知道了 / 标记完成
  ipcMain.handle('tasks:reminderState', () => getActiveTaskReminders())
  ipcMain.on('tasks:snoozeReminder', (_e, payload: unknown, minutes: unknown) => {
    snoozeTaskReminder(payload, minutes)
  })
  ipcMain.on('tasks:dismissReminder', (_e, payload: unknown) => {
    dismissTaskReminder(payload)
  })
  ipcMain.on('tasks:completeReminder', (_e, payload: unknown) => {
    completeTaskReminder(payload)
  })
  registerPomodoroIpc()
}
