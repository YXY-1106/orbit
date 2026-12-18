import { BrowserWindow, Notification, screen } from 'electron'
import { join } from 'path'
import { readMeta, writeCheckins } from '../core/meta/store'
import { getSessionRoot, hasSessionRoot } from './session'
import type { CheckinAlertPayload } from '../shared/types'

/**
 * 打卡提醒调度器（主进程）。
 *
 * 为什么放主进程：应用可能最小化到托盘，渲染层定时器随窗口隐藏体验很差；
 * 主进程常驻，能统一发系统原生通知，点通知再把窗口唤出来交给渲染层弹确认浮层。
 *
 * 策略：
 * - 每 30 秒扫一次提醒配置，时间点已到且在 10 分钟窗口内的提醒触发一次；
 * - 每条提醒每天只触发一次，跨天自动清空；
 * - 工作区切换 / 配置改动时 reload，清掉当天已触发记录避免刚加的提醒不响。
 */

const TICK_MS = 30_000
/** 超过这个分钟数就不再补发，避免开软件时一次弹一堆过期提醒 */
const FIRE_WINDOW_MIN = 10

let timer: NodeJS.Timeout | null = null
let firedDate = ''
let firedToday = new Set<string>()
const snoozeTimers = new Map<string, NodeJS.Timeout>()

/** 系统级提醒窗口：无边框、置顶、不进任务栏，最小化到托盘时照样可见 */
let alertWin: BrowserWindow | null = null
/** 当前窗口正在展示的提醒，按钮回传时据此决定打哪个目标 */
let activePayload: CheckinAlertPayload | null = null

/** 提醒窗口复用主渲染入口，用 #alert 区分（和 #pip / #full 同一套机制） */
function overlayUrl(hash: string): string {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  const base =
    !process.env.NODE_ENV?.includes('production') && devUrl
      ? devUrl
      : `file://${join(__dirname, '../renderer/index.html').replace(/\\/g, '/')}`
  return `${base}#${hash}`
}

/** 本地日期 YYYY-MM-DD（不用 toISOString，那是 UTC，跨零点会算错） */
function localDateKey(d = new Date()): string {
  return (
    d.getFullYear() +
    '-' +
    String(d.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(d.getDate()).padStart(2, '0')
  )
}

/** HH:MM 转当天分钟数；坏数据返回 NaN，由调用方跳过 */
function timeToMinutes(time: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time)
  if (!m) return NaN
  const h = Number(m[1])
  const min = Number(m[2])
  if (h > 23 || min > 59) return NaN
  return h * 60 + min
}

function rolloverIfNeeded(): void {
  const key = localDateKey()
  if (key === firedDate) return
  firedDate = key
  firedToday.clear()
  // 跨天后旧的稍后提醒也属于昨天，一并清掉
  for (const t of snoozeTimers.values()) clearTimeout(t)
  snoozeTimers.clear()
}

/**
 * 系统级提醒窗口：无边框置顶的小窗，右下角贴着任务栏显示。
 * 与原生通知不同，它能放完整的「忽略 / 稍后 / 立即打卡」按钮，
 * 而且窗口独立于主窗口存在，应用收进托盘时照样弹在桌面上。
 */
function openAlertWindow(payload: CheckinAlertPayload): void {
  if (alertWin && !alertWin.isDestroyed()) {
    alertWin.close()
  }
  activePayload = payload

  const win = new BrowserWindow({
    width: 372,
    height: 300,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  alertWin = win
  win.setMenu(null)
  win.loadURL(overlayUrl('alert'))
  win.webContents.once('did-finish-load', () => {
    if (!win.isDestroyed()) win.webContents.send('goals:alert-payload', payload)
  })
  win.once('ready-to-show', () => {
    const area = screen.getPrimaryDisplay().workArea
    const [w, h] = win.getSize()
    win.setPosition(
      Math.round(area.x + area.width - w - 24),
      Math.round(area.y + area.height - h - 20)
    )
    win.show()
  })
  win.on('closed', () => {
    alertWin = null
    activePayload = null
  })
}

/** 渲染层挂载后主动拉取当前载荷，避免"推送早于监听注册"丢事件 */
export function getActiveAlert(): CheckinAlertPayload | null {
  return activePayload
}

/** 根据目标数量调整窗口高度：单个目标时收紧，避免大片空白 */
export function resizeAlertWindow(targetCount: number): void {
  if (!alertWin || alertWin.isDestroyed()) return
  const rows = Math.max(1, targetCount)
  const height = Math.min(340, 232 + Math.min(rows, 4) * 34)
  const [w] = alertWin.getSize()
  alertWin.setSize(w, height)
  const area = screen.getPrimaryDisplay().workArea
  alertWin.setPosition(
    Math.round(area.x + area.width - w - 24),
    Math.round(area.y + area.height - height - 20)
  )
}

/** 关掉提醒窗口；按钮点完、忽略或退出时都会走这里 */
export function closeAlertWindow(): void {
  if (alertWin && !alertWin.isDestroyed()) alertWin.close()
  alertWin = null
  activePayload = null
}

/**
 * 到点提醒：直接弹出带按钮的系统级提醒窗口。
 *
 * 原生 Notification 在 Windows 上不支持自定义按钮，只能"看"不能"操作"，
 * 所以到点就弹我们自己的置顶无边框窗口（独立于主窗口、托盘时照样可见），
 * 忽略 / 稍后 / 立即打卡 三个按钮都在窗口里。
 * 同时补一条原生通知作为系统托盘区的提示，两者点起来都能再次唤出窗口。
 */
function showNotification(payload: CheckinAlertPayload, snoozed = false): void {
  openAlertWindow(payload)

  if (Notification.isSupported()) {
    const title = snoozed ? '打卡提醒（稍后）' : '打卡提醒'
    const notification = new Notification({
      title,
      body: `到 ${payload.time} 了，记得给今天的目标打卡`,
      silent: false
    })
    notification.on('click', () => openAlertWindow(payload))
    notification.show()
  }
}

/** 扫描一次配置，触发到点的提醒 */
async function tick(): Promise<void> {
  if (!hasSessionRoot()) return
  rolloverIfNeeded()

  let snapshot
  try {
    snapshot = await readMeta(getSessionRoot())
  } catch {
    return
  }
  if (!snapshot.reminders.enabled) return

  const now = new Date()
  const nowMin = now.getHours() * 60 + now.getMinutes()

  for (const reminder of snapshot.reminders.times) {
    if (!reminder.on || firedToday.has(reminder.id)) continue
    const at = timeToMinutes(reminder.time)
    if (Number.isNaN(at)) continue
    if (nowMin >= at && nowMin - at <= FIRE_WINDOW_MIN) {
      firedToday.add(reminder.id)
      showNotification({ scope: reminder.scope, time: reminder.time })
    }
  }
}

/**
 * 渲染层点了浮层上的「稍后提醒」：主进程挂一个一次性定时器，到点再发系统通知。
 * 这样即使这之后把窗口收进托盘，提醒仍会照常出现。
 */
export function snoozeAlert(payload: CheckinAlertPayload, minutes: number): void {
  const key = `${payload.scope}@${payload.time}`
  const prev = snoozeTimers.get(key)
  if (prev) clearTimeout(prev)
  const delay = Math.max(1, Math.min(120, Number(minutes) || 10)) * 60_000
  const t = setTimeout(() => {
    snoozeTimers.delete(key)
    showNotification(payload, true)
  }, delay)
  snoozeTimers.set(key, t)
}

/** 提醒配置被改动后调用：清空当天触发记录并立刻重扫一次 */
export function refreshCheckinSchedule(): void {
  rolloverIfNeeded()
  firedToday.clear()
  void tick()
}

/** 应用启动、工作区就绪后调用一次；常驻定时器只建一个 */
export function startCheckinScheduler(): void {
  if (timer) return
  firedDate = localDateKey()
  timer = setInterval(() => void tick(), TICK_MS)
  void tick()
}

/** 退出时清理，避免 Electron 因定时器挂住 */
export function stopCheckinScheduler(): void {
  if (timer) clearInterval(timer)
  timer = null
  for (const t of snoozeTimers.values()) clearTimeout(t)
  snoozeTimers.clear()
}

/** 由渲染层的「测试提醒」按钮直接触发一条系统通知（不写盘） */
export function notifyCheckin(payload: CheckinAlertPayload): void {
  showNotification(payload)
}

/** 预览：直接弹出带按钮的系统级提醒窗口，让用户看到完整效果 */
export function previewCheckinAlert(payload: CheckinAlertPayload): void {
  openAlertWindow(payload)
}

/**
 * 提醒窗口三个按钮的动作：
 * - ignore：什么都不做，关窗
 * - later：按工作区配置的分钟数重新挂一次性通知，关窗
 * - checkin：把目标（all=所有目标）今天标为已打卡，落盘并广播，关窗
 */
export async function handleAlertAction(
  action: 'ignore' | 'later' | 'checkin',
  snooze: number
): Promise<void> {
  const payload = activePayload
  closeAlertWindow()
  if (!payload) return

  if (action === 'later') {
    snoozeAlert(payload, snooze)
    return
  }
  if (action !== 'checkin' || !hasSessionRoot()) return

  try {
    const root = getSessionRoot()
    const snapshot = await readMeta(root)
    const goals = snapshot.goals.nodes.filter((n) => n.kind === 'goal')
    const targets =
      payload.scope === 'all' ? goals : goals.filter((n) => n.id === payload.scope)
    if (!targets.length) return

    const day = localDateKey()
    const days: Record<string, string[]> = { ...snapshot.checkins.days }
    for (const g of targets) {
      const list = days[g.id] ?? []
      if (!list.includes(day)) days[g.id] = [...list, day].sort()
    }
    const goalIds = new Set(goals.map((n) => n.id))
    const file = await writeCheckins(root, days, goalIds)
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('goals:changed', { checkins: file })
      }
    }
  } catch (err) {
    console.warn('提醒窗口打卡失败', err)
  }
}
