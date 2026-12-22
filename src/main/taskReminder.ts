import { BrowserWindow, Notification } from 'electron'
import { readTasksSafe } from '../core/meta/tasks'
import { getSessionRoot, hasSessionRoot } from './session'
import { loadSettings } from './settings'
import type { Task } from '../shared/types'

/**
 * 清单每日提醒调度器（主进程）。
 *
 * 和打卡提醒同一套思路：应用可能收进托盘，主进程常驻才能按时发系统通知。
 * 每天在设置的时间点扫一次当前工作区的任务，把「今日待办 / 已逾期」汇总成一条通知；
 * 当天没有待办也没有逾期就不打扰。超过 3 小时才打开应用不再补发，避免晚上突然弹早间提醒。
 */

const TICK_MS = 30_000
/** 到点后多久内仍补发（分钟） */
const FIRE_WINDOW_MIN = 180

let timer: NodeJS.Timeout | null = null
/** 已触发的「工作区 + 日期」，同一个工作区同一天只发一次 */
let firedKey = ''

function localDateKey(d = new Date()): string {
  return (
    d.getFullYear() +
    '-' +
    String(d.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(d.getDate()).padStart(2, '0')
  )
}

function timeToMinutes(time: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time)
  if (!m) return NaN
  const h = Number(m[1])
  const min = Number(m[2])
  if (h > 23 || min > 59) return NaN
  return h * 60 + min
}

interface DueItem {
  task: Task
  listName: string
}

function isMainWindow(win: BrowserWindow): boolean {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return false
  const url = win.webContents.getURL()
  return !/#(pip|full|alert|quick|note=)/.test(url)
}

function showNotification(dueToday: DueItem[], overdue: DueItem[]): void {
  if (!Notification.isSupported()) return
  const lines: string[] = [
    `今日待办 ${dueToday.length} 项${overdue.length ? ` · 已逾期 ${overdue.length} 项` : ''}`
  ]
  const preview = [...dueToday, ...overdue].slice(0, 3).map((x) => `· ${x.task.title}`)
  if (preview.length) lines.push(preview.join('\n'))
  const notification = new Notification({
    title: '今日清单提醒',
    body: lines.join('\n'),
    silent: false
  })
  notification.on('click', () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!isMainWindow(win)) continue
      if (win.isMinimized()) win.restore()
      if (!win.isVisible()) win.show()
      win.focus()
      win.webContents.send('tasks:open-view', 'today')
      break
    }
  })
  notification.show()
}

async function tick(): Promise<void> {
  const cfg = loadSettings().taskReminder
  if (!cfg.enabled || !hasSessionRoot()) return
  const root = getSessionRoot()
  const today = localDateKey()
  const key = `${root}|${today}`
  if (firedKey === key) return

  const at = timeToMinutes(cfg.time)
  const now = new Date()
  const nowMin = now.getHours() * 60 + now.getMinutes()
  if (Number.isNaN(at) || nowMin < at || nowMin - at > FIRE_WINDOW_MIN) return

  const res = await readTasksSafe(root)
  if (res.corrupted) return

  const all: DueItem[] = []
  for (const list of res.file.lists) {
    for (const task of list.tasks) all.push({ task, listName: list.name })
  }
  const active = all.filter((x) => x.task.status !== 'done' && !x.task.archived)
  const overdue = active.filter((x) => !!x.task.due && x.task.due < today)
  const dueToday = active.filter(
    (x) =>
      x.task.due === today ||
      (x.task.scheduled === today && x.task.due !== today) ||
      (x.task.start === today && !x.task.due && x.task.scheduled !== today)
  )
  if (!overdue.length && !dueToday.length) return

  firedKey = key
  showNotification(dueToday, overdue)
}

export function startTaskReminderScheduler(): void {
  if (timer) return
  timer = setInterval(() => void tick(), TICK_MS)
  void tick()
}

export function stopTaskReminderScheduler(): void {
  if (timer) clearInterval(timer)
  timer = null
}

/** 设置变更后调用：清掉当天已触发记录并立刻重算，刚开启 / 改时间马上生效 */
export function refreshTaskReminderSchedule(): void {
  firedKey = ''
  void tick()
}
