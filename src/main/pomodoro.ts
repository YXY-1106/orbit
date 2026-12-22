import { app, BrowserWindow, ipcMain, screen } from 'electron'
import { promises as fs } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../core/fs/atomicWrite'
import type {
  PomodoroData,
  PomodoroMode,
  PomodoroPipAction,
  PomodoroPipView,
  PomodoroRecord,
  PomodoroSettings,
  PomodoroState
} from '../shared/types'

/**
 * 番茄钟数据放在用户数据目录，不放工作区：
 * 专注习惯是「这台机器上这个人」的数据，换工作区不该清空记录。
 * 与 settings.json 同级，但独立文件，避免设置改动把几百条记录反复重写。
 */
function dataPath(): string {
  return join(app.getPath('userData'), 'pomodoro.json')
}

const MODES: PomodoroMode[] = ['focus', 'short', 'long']

function defaults(): PomodoroData {
  return {
    version: 1,
    settings: {
      focus: 25,
      short: 5,
      long: 15,
      longEvery: 4,
      goal: 8,
      autoBreak: true,
      autoFocus: false,
      sound: true,
      notify: false
    },
    records: [],
    state: {
      mode: 'focus',
      remaining: 25 * 60000,
      running: false,
      endAt: null,
      completed: 0,
      taskId: '',
      taskLabel: ''
    }
  }
}

/** 数值夹到 min–max，坏值回落默认，防止手改 JSON 后计时器出现 NaN */
function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function normalizeSettings(raw: unknown): PomodoroSettings {
  const d = defaults().settings
  const s = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    focus: clamp(s.focus, 1, 180, d.focus),
    short: clamp(s.short, 1, 60, d.short),
    long: clamp(s.long, 1, 90, d.long),
    longEvery: clamp(s.longEvery, 2, 12, d.longEvery),
    goal: clamp(s.goal, 1, 24, d.goal),
    autoBreak: s.autoBreak !== false,
    autoFocus: s.autoFocus === true,
    sound: s.sound !== false,
    notify: s.notify === true
  }
}

function normalizeRecords(raw: unknown): PomodoroRecord[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: PomodoroRecord[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const at = Number(r.at)
    const minutes = Number(r.minutes)
    const id = typeof r.id === 'string' && r.id ? r.id : `p${at}${out.length}`
    if (!Number.isFinite(at) || at <= 0 || !Number.isFinite(minutes) || minutes <= 0) continue
    if (seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      at,
      minutes: Math.round(minutes),
      task: typeof r.task === 'string' ? r.task : '自由专注',
      // 保留任务绑定，任务详情按它统计已专注的番茄数
      taskId: typeof r.taskId === 'string' && r.taskId ? r.taskId : undefined
    })
    if (out.length >= 1000) break
  }
  return out
}

function normalizeState(raw: unknown, settings: PomodoroSettings): PomodoroState {
  const s = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const mode = MODES.includes(s.mode as PomodoroMode) ? (s.mode as PomodoroMode) : 'focus'
  const max = settings[mode] * 60000
  const remaining = clamp(s.remaining, 0, max, max)
  const endAt = typeof s.endAt === 'number' && Number.isFinite(s.endAt) && s.endAt > 0 ? s.endAt : null
  return {
    mode,
    remaining,
    running: s.running === true && endAt !== null,
    endAt,
    completed: clamp(s.completed, 0, 100000, 0),
    taskId: typeof s.taskId === 'string' ? s.taskId : '',
    taskLabel: typeof s.taskLabel === 'string' ? s.taskLabel : ''
  }
}

function normalize(raw: unknown): PomodoroData {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const settings = normalizeSettings(source.settings)
  return {
    version: 1,
    settings,
    records: normalizeRecords(source.records),
    state: normalizeState(source.state, settings)
  }
}

/** 启动时读一次并缓存；渲染层每次保存后会把规范化结果带回来更新缓存 */
let cache: PomodoroData | null = null

async function load(): Promise<PomodoroData> {
  if (cache) return cache
  try {
    const raw = await fs.readFile(dataPath(), 'utf8')
    cache = normalize(JSON.parse(raw) as unknown)
  } catch {
    cache = defaults()
  }
  return cache
}

async function save(raw: unknown): Promise<PomodoroData> {
  const file = normalize(raw)
  cache = file
  await atomicWriteFile(dataPath(), JSON.stringify(file, null, 2) + '\n')
  return file
}

/* ------------------------------------------------------------------
   悬浮小窗 / 全屏倒计时
   - 系统默认窗口栏做不到「只留最大化和关闭」：实测会带 File/Edit/View/Window
     菜单和最小化按钮，最大化事件也不可靠。因此按用户要求改为自绘标题栏：
     小窗只有「最大化 / 关闭」两个按钮。
   - 全屏是独立窗口，创建时先隐藏、设成全屏再显示，不会先闪一个小窗。
   - 计时逻辑不在这两个窗口里跑，它们只接收主窗口推来的状态快照。
   ------------------------------------------------------------------ */

type OverlayMode = 'pip' | 'full'

let pipWin: BrowserWindow | null = null
let fullWin: BrowserWindow | null = null
/** 全屏窗口是从小窗最大化过来的：退出全屏时退回小窗 */
let fullFromPip = false
let closingFull = false
/** 新开窗口时先把最近一帧状态推过去，避免闪一下默认值 */
let lastView: PomodoroPipView | null = null

function overlayUrl(mode: OverlayMode): string {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  const base =
    !process.env.NODE_ENV?.includes('production') && devUrl
      ? devUrl
      : `file://${join(__dirname, '../renderer/index.html').replace(/\\/g, '/')}`
  return `${base}#${mode}`
}

function overlayPreferences(): Electron.BrowserWindowConstructorOptions {
  return {
    width: 250,
    height: 214,
    minWidth: 250,
    minHeight: 214,
    // 自绘标题栏：没有系统菜单、没有最小化按钮
    frame: false,
    show: false,
    // 无边框窗口不显示系统缩放控件，但 setFullScreen 需要窗口可缩放
    resizable: true,
    maximizable: true,
    minimizable: false,
    fullscreenable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  }
}

function pushView(view: PomodoroPipView): void {
  for (const win of [pipWin, fullWin]) {
    if (win && !win.isDestroyed()) win.webContents.send('pomodoro:pip-view', view)
  }
}

function createPip(_parent: BrowserWindow | null): BrowserWindow {
  const win = new BrowserWindow(overlayPreferences())
  pipWin = win
  win.setTitle('番茄钟 · 小窗')
  win.setMenu(null)
  win.loadURL(overlayUrl('pip'))
  win.webContents.once('did-finish-load', () => {
    if (lastView) pushView(lastView)
  })
  win.once('ready-to-show', () => {
    // 主屏工作区正中间；用工作区而不是整个屏幕，避免被任务栏顶掉
    const area = screen.getPrimaryDisplay().workArea
    const [w, h] = win.getSize()
    win.setPosition(
      Math.round(area.x + (area.width - w) / 2),
      Math.round(area.y + (area.height - h) / 2)
    )
    win.show()
    win.focus()
  })
  win.on('closed', () => {
    pipWin = null
  })
  return win
}

function createFull(fromPip: boolean): BrowserWindow {
  const win = new BrowserWindow(overlayPreferences())
  fullWin = win
  fullFromPip = fromPip
  win.setTitle('番茄钟 · 全屏倒计时')
  win.setMenu(null)
  win.loadURL(overlayUrl('full'))
  win.webContents.once('did-finish-load', () => {
    if (lastView) pushView(lastView)
  })
  win.once('ready-to-show', () => {
    // 窗口是 show:false 创建的，先设全屏再显示，用户完全看不到中间态
    win.setFullScreen(true)
    win.show()
    win.focus()
  })
  // 系统层面退出全屏（F11 / Esc）时也直接关掉，避免留下空窗口
  win.on('leave-full-screen', () => {
    if (!closingFull) closeFull()
  })
  win.on('closed', () => {
    fullWin = null
    fullFromPip = false
  })
  return win
}

function openPip(parent: BrowserWindow | null): void {
  if (pipWin && !pipWin.isDestroyed()) {
    pipWin.show()
    pipWin.focus()
    if (lastView) pushView(lastView)
    return
  }
  createPip(parent)
}

function openFull(parent: BrowserWindow | null, fromPip = false): void {
  if (fullWin && !fullWin.isDestroyed()) {
    fullWin.show()
    fullWin.focus()
    return
  }
  // 从小窗最大化过来时，先把小窗收掉，视觉上就是「小窗变成全屏」
  if (fromPip) closePip()
  createFull(fromPip)
  void parent
}

function closePip(): void {
  if (!pipWin || pipWin.isDestroyed()) return
  pipWin.close()
  pipWin = null
}

function closeFull(): void {
  if (!fullWin || fullWin.isDestroyed()) return
  closingFull = true
  if (fullWin.isFullScreen()) fullWin.setFullScreen(false)
  fullWin.close()
  fullWin = null
  closingFull = false
  if (fullFromPip) {
    fullFromPip = false
    // 从最大化退回时恢复小窗，用户能继续操作
    openPip(null)
  }
}

function maximizePip(parent: BrowserWindow | null): void {
  closePip()
  openFull(parent, true)
}

function closeOverlay(which: 'pip' | 'full' | 'both'): void {
  if (which !== 'full') closePip()
  if (which !== 'pip') closeFull()
}

/** 小窗 / 全屏窗口里的按钮点完后，广播给所有渲染窗口，让计时核心执行对应动作 */
function broadcastAction(action: PomodoroPipAction): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('pomodoro:pip-action', action)
  }
}

/** 注册番茄钟 IPC */
export function registerPomodoroIpc(): void {
  ipcMain.handle('pomodoro:load', async (): Promise<PomodoroData> => load())
  ipcMain.handle('pomodoro:save', async (_e, raw: unknown): Promise<PomodoroData> => save(raw))

  ipcMain.handle('pomodoro:pip:open', async (e) => {
    openPip(BrowserWindow.fromWebContents(e.sender))
  })
  ipcMain.handle('pomodoro:pip:close', async () => closePip())
  ipcMain.handle('pomodoro:pip:maximize', async (e) => {
    maximizePip(BrowserWindow.fromWebContents(e.sender))
  })
  ipcMain.handle('pomodoro:full:open', async (e) => {
    openFull(BrowserWindow.fromWebContents(e.sender), false)
  })
  ipcMain.handle('pomodoro:full:close', async () => closeFull())
  ipcMain.handle('pomodoro:pip:sync', async (_e, view: PomodoroPipView) => {
    lastView = view
    pushView(view)
  })
  ipcMain.on('pomodoro:pip-action', (e, action: PomodoroPipAction) => {
    if (action === 'close') {
      const sender = BrowserWindow.fromWebContents(e.sender)
      closeOverlay(sender === fullWin ? 'full' : sender === pipWin ? 'pip' : 'both')
    } else if (action === 'maximize') {
      maximizePip(BrowserWindow.fromWebContents(e.sender))
    } else {
      broadcastAction(action)
    }
  })
}
