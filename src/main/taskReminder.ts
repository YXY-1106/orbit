import { BrowserWindow, Notification } from 'electron'
import { readTasksSafe } from '../core/meta/tasks'
import { getSessionRoot, hasSessionRoot } from './session'
import { loadSettings } from './settings'
import type { Task, TaskReminderPayload } from '../shared/types'

/**
 * 清单提醒调度器（主进程），两部分：
 *
 * 1. 每日摘要：每天在设置的时间点扫一次当前工作区的任务，把「今日待办 / 已逾期」
 *    汇总成一条通知；当天没有待办也没有逾期就不打扰。
 *
 * 2. 逐任务到点提醒：任务带 remindAt（来自快速添加「半小时后…」或详情面板）时，
 *    到点给主窗口推「待办时间到了」轻提醒卡片（右下角，不抢焦点）；
 *    主窗口最小化 / 收进托盘时退回系统原生通知，点通知恢复窗口并补发卡片。
 *    卡片上「10 分钟后提醒」由这里挂一次性定时器，稍后照常弹。
 *
 * 为什么放主进程：应用可能收进托盘，主进程常驻才能按时触发；渲染层只负责展示卡片。
 */

const TICK_MS = 15_000
/** 每日摘要：到点后多久内仍补发（分钟） */
const FIRE_WINDOW_MIN = 180
/** 逐任务提醒：到点后多久内仍补发；超过就只标记不打扰（隔夜再开不会弹一堆） */
const TASK_FIRE_WINDOW_MS = 30 * 60_000
/** 稍后提醒的默认间隔（分钟） */
const DEFAULT_SNOOZE_MIN = 10

let timer: NodeJS.Timeout | null = null
/** 已触发的「工作区 + 日期」，同一个工作区同一天只发一次每日摘要 */
let firedKey = ''

/** 逐任务提醒：已触发 / 已处理过的 key（taskId@remindAt），同一个提醒时刻只弹一次 */
const taskFired = new Set<string>()
/** 稍后提醒定时器：taskId → timer */
const taskSnoozeTimers = new Map<string, NodeJS.Timeout>()
/** 逐任务提醒当前所属工作区；切工作区时清掉旧记录 */
let taskRoot = ''
/** 正在展示 / 待展示的提醒：窗口刚加载完时可主动拉取，避免推送早于监听注册丢事件 */
const activeReminders = new Map<string, TaskReminderPayload>()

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

/** YYYY-MM-DDTHH:mm（本地时间）→ 时间戳；非法返回 null */
function parseRemind(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value)
  if (!m) return null
  const d = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    0,
    0
  )
  const t = d.getTime()
  return Number.isNaN(t) ? null : t
}

/** 主窗口（排除打卡提醒窗、番茄钟小窗、全屏倒计时、快速收集、独立笔记窗） */
function isMainWindow(win: BrowserWindow): boolean {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return false
  const url = win.webContents.getURL()
  return !/#(pip|full|alert|quick|note=)/.test(url)
}

function findMainWindow(): BrowserWindow | null {
  return BrowserWindow.getAllWindows().find(isMainWindow) ?? null
}

/* ------------------------------------------------------------------
   每日摘要（今日待办 / 已逾期）
   ------------------------------------------------------------------ */

interface DueItem {
  task: Task
  listName: string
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

async function tickDailyDigest(): Promise<void> {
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

/* ------------------------------------------------------------------
   逐任务到点提醒（角落轻提醒）
   ------------------------------------------------------------------ */

/** 校验渲染层回传的载荷，坏数据直接忽略 */
function parsePayload(raw: unknown): TaskReminderPayload | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.taskId !== 'string' || !r.taskId) return null
  if (typeof r.remindAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(r.remindAt)) return null
  return {
    taskId: r.taskId,
    title: typeof r.title === 'string' && r.title ? r.title : '待办任务',
    listName: typeof r.listName === 'string' ? r.listName : '',
    remindAt: r.remindAt
  }
}

function remindKey(payload: { taskId: string; remindAt: string }): string {
  return `${payload.taskId}@${payload.remindAt}`
}

/**
 * 把到点提醒推给界面：主窗口可见时只弹应用内右下角卡片；
 * 窗口被最小化 / 收进托盘 / 不在时，补一条系统原生通知（点通知恢复窗口并再次推送卡片）。
 */
function pushTaskReminder(payload: TaskReminderPayload): void {
  activeReminders.set(remindKey(payload), payload)
  let shownInApp = false
  let mainWin: BrowserWindow | null = null
  for (const win of BrowserWindow.getAllWindows()) {
    if (!isMainWindow(win)) continue
    mainWin = mainWin ?? win
    win.webContents.send('tasks:reminder-due', payload)
    if (win.isVisible() && !win.isMinimized()) shownInApp = true
  }
  if (shownInApp) return
  if (!Notification.isSupported()) return

  const body = `${payload.title}${payload.listName ? ` · ${payload.listName}` : ''}`
  const notification = new Notification({
    title: '待办时间到了',
    body,
    silent: false
  })
  notification.on('click', () => {
    const target = mainWin && !mainWin.isDestroyed() ? mainWin : findMainWindow()
    if (!target) return
    if (target.isMinimized()) target.restore()
    if (!target.isVisible()) target.show()
    target.focus()
    target.webContents.send('tasks:reminder-due', payload)
  })
  notification.show()
}

function clearSnooze(taskId: string): void {
  const t = taskSnoozeTimers.get(taskId)
  if (t) {
    clearTimeout(t)
    taskSnoozeTimers.delete(taskId)
  }
}

/** 卡片「知道了」/「标记完成」：记下已处理并取消这条任务尚未触发的稍后提醒 */
export function dismissTaskReminder(rawPayload: unknown): void {
  const payload = parsePayload(rawPayload)
  if (!payload) return
  taskFired.add(remindKey(payload))
  activeReminders.delete(remindKey(payload))
  clearSnooze(payload.taskId)
}

/** 渲染层挂载后主动拉一次：窗口加载前已触发的提醒不至于丢掉 */
export function getActiveTaskReminders(): TaskReminderPayload[] {
  return [...activeReminders.values()]
}

/** 卡片「标记完成」：渲染层已完成任务，主进程同步收掉定时器与已触发记录 */
export function completeTaskReminder(rawPayload: unknown): void {
  dismissTaskReminder(rawPayload)
}

/**
 * 卡片「10 分钟后提醒」：挂一次性定时器。
 * 到点时再读一次清单，任务被删 / 已完成 / 提醒时间被改过就不再弹。
 */
export function snoozeTaskReminder(rawPayload: unknown, minutesRaw: unknown): void {
  const payload = parsePayload(rawPayload)
  if (!payload) return
  const minutes = Math.max(1, Math.min(120, Number(minutesRaw) || DEFAULT_SNOOZE_MIN))
  // 先把这次的提醒时刻记为已触发：否则 15 秒一次的扫描看到任务仍带过去的 remindAt，会立刻再弹一遍
  taskFired.add(remindKey(payload))
  activeReminders.delete(remindKey(payload))
  clearSnooze(payload.taskId)
  const t = setTimeout(() => {
    taskSnoozeTimers.delete(payload.taskId)
    void (async () => {
      if (!hasSessionRoot()) return
      try {
        const res = await readTasksSafe(getSessionRoot())
        if (res.corrupted) return
        let alive = false
        for (const list of res.file.lists) {
          const task = list.tasks.find((x) => x.id === payload.taskId)
          if (!task) continue
          if (task.status !== 'done' && !task.archived && task.remindAt === payload.remindAt) {
            alive = true
            payload.title = task.title
            payload.listName = list.name
          }
          break
        }
        if (!alive) return
        taskFired.add(remindKey(payload))
        pushTaskReminder(payload)
      } catch {
        // 读盘失败就放弃这次稍后提醒，不打扰用户
      }
    })()
  }, minutes * 60_000)
  taskSnoozeTimers.set(payload.taskId, t)
}

async function tickTaskReminders(): Promise<void> {
  if (!hasSessionRoot()) return
  const root = getSessionRoot()
  if (root !== taskRoot) {
    taskRoot = root
    taskFired.clear()
    activeReminders.clear()
    for (const t of taskSnoozeTimers.values()) clearTimeout(t)
    taskSnoozeTimers.clear()
  }

  let res
  try {
    res = await readTasksSafe(root)
  } catch {
    return
  }
  if (res.corrupted) return

  const now = Date.now()
  const aliveKeys = new Set<string>()
  for (const list of res.file.lists) {
    for (const task of list.tasks) {
      if (!task.remindAt || task.status === 'done' || task.archived) continue
      const key = `${task.id}@${task.remindAt}`
      aliveKeys.add(key)
      if (taskFired.has(key)) continue
      const at = parseRemind(task.remindAt)
      if (at === null) continue
      if (now < at) continue
      taskFired.add(key)
      // 过太久（例如隔夜后才打开应用）只记下已触发，不再弹窗打扰
      if (now - at > TASK_FIRE_WINDOW_MS) continue
      pushTaskReminder({
        taskId: task.id,
        title: task.title,
        listName: list.name,
        remindAt: task.remindAt
      })
    }
  }
  // 任务被完成 / 删除 / 改了提醒时间后，把残留的展示中卡片一并清掉
  for (const key of [...activeReminders.keys()]) {
    if (!aliveKeys.has(key)) activeReminders.delete(key)
  }
}

async function tick(): Promise<void> {
  await Promise.allSettled([tickDailyDigest(), tickTaskReminders()])
}

export function startTaskReminderScheduler(): void {
  if (timer) return
  timer = setInterval(() => void tick(), TICK_MS)
  void tick()
}

export function stopTaskReminderScheduler(): void {
  if (timer) clearInterval(timer)
  timer = null
  for (const t of taskSnoozeTimers.values()) clearTimeout(t)
  taskSnoozeTimers.clear()
  activeReminders.clear()
}

/** 每日摘要设置变更后调用：清掉当天已触发记录并立刻重算，刚开启 / 改时间马上生效 */
export function refreshTaskReminderSchedule(): void {
  firedKey = ''
  void tick()
}
