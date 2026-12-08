import { app, BrowserWindow, ipcMain, screen, shell, type Rectangle } from 'electron'
import { createMainWindow } from './window'
import { loadSettings, saveSettings, settingsFilePath, type AppSettings } from './settings'
import { registerWorkspaceIpc } from './workspace'
import { registerNotesIpc } from './notes'
import { registerSearchIpc } from './search'
import { registerGoalsIpc } from './goals'
import { createTray } from './tray'
// 本模块顶层注册自定义协议的安全策略，必须在 app ready 之前被 import
import { registerAssetProtocol } from './assets'

let win: BrowserWindow | null = null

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

  // 根据设置决定是否创建托盘
  const { closeBehavior } = loadSettings()
  if (closeBehavior === 'minimize') {
    createTray() // 只有最小化到托盘模式才创建托盘
  }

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

  w.on('minimize', hideTipWindow)
  w.on('closed', destroyTipWindow)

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
  destroyTipWindow()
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
    maximized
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
