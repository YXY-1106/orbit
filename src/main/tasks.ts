import { BrowserWindow, dialog, ipcMain, type WebContents } from 'electron'
import { promises as fs } from 'fs'
import { join } from 'path'
import {
  addTrashEntry,
  clearTrash,
  readTasksSafe,
  readTrash,
  removeTrashEntry,
  writeTasks
} from '../core/meta/tasks'
import { getSessionRoot, hasSessionRoot } from './session'
import { rememberWrite } from './writeTrack'
import type {
  StickyNoteState,
  TaskTrashEntry,
  TasksFile,
  TasksLoadResult
} from '../shared/types'

/**
 * 记录哪些工作区的清单文件处于"损坏只读"状态：
 * 损坏后拒绝保存，避免用空档案把原文件覆盖掉；直到重新读取成功才解除。
 */
const corruptedRoots = new Set<string>()

/** 清单数据变化后的回调（托盘计数等主进程附属能力用，避免 tasks 反向依赖 index） */
let tasksChangedHook: ((root: string) => void) | null = null

export function setTasksChangedHook(hook: ((root: string) => void) | null): void {
  tasksChangedHook = hook
}

/**
 * 广播给其它窗口：工作台、清单页、番茄钟页共用同一份数据。
 * 不回发给发起保存的窗口——它内存里的就是权威状态，回发重载会和输入防抖打架。
 */
function broadcast(file: TasksFile, sender?: WebContents): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (sender && win.webContents === sender) continue
    win.webContents.send('tasks:changed', file)
  }
}

/** 清单文件在工作区里的绝对路径 */
function tasksFileAbs(root: string): string {
  return join(root, 'meta', 'tasks.json')
}

/** 外部修改（编辑器 / AI 工具）后由工作区监听器调用：重读并广播给所有窗口 */
export async function notifyExternalTasksChange(root: string): Promise<void> {
  if (!hasSessionRoot() || getSessionRoot() !== root) return
  if (corruptedRoots.has(root)) return
  const res = await readTasksSafe(root)
  if (res.corrupted) return
  broadcast(res.file)
  tasksChangedHook?.(root)
}

/**
 * 更新某条任务的桌面便签位置 / 置顶状态（由便签窗口拖动、切换置顶时调用）。
 * 直接以磁盘为基准改这一个字段并广播，避免便签窗与主窗口各自持有一份内存互相覆盖。
 */
export async function patchTaskSticky(
  taskId: string,
  patch: Partial<StickyNoteState> | null
): Promise<void> {
  if (!hasSessionRoot()) return
  const root = getSessionRoot()
  if (corruptedRoots.has(root)) return
  const res = await readTasksSafe(root)
  if (res.corrupted) return
  let changed = false
  for (const list of res.file.lists) {
    for (const task of list.tasks) {
      if (task.id !== taskId) continue
      changed = true
      if (patch === null) {
        task.sticky = null
      } else {
        const prev = task.sticky ?? { x: 0, y: 0, pinned: true }
        task.sticky = { ...prev, ...patch }
      }
    }
  }
  if (!changed) return
  const file = await writeTasks(root, res.file)
  rememberWrite(tasksFileAbs(root), JSON.stringify(file, null, 2) + '\n')
  broadcast(file)
  tasksChangedHook?.(root)
}

/** 注册清单模块的 IPC */
export function registerTasksIpc(): void {
  ipcMain.handle('tasks:load', async (): Promise<TasksLoadResult | null> => {
    if (!hasSessionRoot()) return null
    const root = getSessionRoot()
    const res = await readTasksSafe(root)
    if (res.corrupted) corruptedRoots.add(root)
    else corruptedRoots.delete(root)
    tasksChangedHook?.(root)
    return res
  })

  ipcMain.handle('tasks:save', async (e, raw: unknown): Promise<TasksFile> => {
    if (!hasSessionRoot()) throw new Error('还没有打开工作区')
    const root = getSessionRoot()
    if (corruptedRoots.has(root)) {
      throw new Error('清单数据文件损坏，当前处于只读保护；请先修复或恢复 meta/tasks.json 后重新加载')
    }
    const file = await writeTasks(root, raw)
    // 记下这次写入，工作区监听器收到事件时据此识别为自身写入，不触发外部刷新
    rememberWrite(tasksFileAbs(root), JSON.stringify(file, null, 2) + '\n')
    broadcast(file, e.sender)
    tasksChangedHook?.(root)
    return file
  })

  /**
   * 界面主动通知其他窗口刷新（例如清单元数据未变但视图状态变了）。
   * 目前主要给多窗口场景用；保存本身已经会广播，这条是显式入口。
   */
  ipcMain.handle('tasks:notify', async (e, raw: unknown): Promise<void> => {
    if (!hasSessionRoot()) return
    const root = getSessionRoot()
    if (corruptedRoots.has(root)) return
    const res = await readTasksSafe(root)
    if (res.corrupted) return
    const file = raw && typeof raw === 'object'
      ? ({ ...res.file, ...(raw as object) } as TasksFile)
      : res.file
    broadcast(file, e.sender)
  })

  /* ---------- 回收站 ---------- */

  ipcMain.handle('tasks:trash:list', async (): Promise<TaskTrashEntry[]> => {
    if (!hasSessionRoot()) return []
    return readTrash(getSessionRoot())
  })

  ipcMain.handle('tasks:trash:add', async (_e, entry: unknown): Promise<TaskTrashEntry[]> => {
    if (!hasSessionRoot()) return []
    return addTrashEntry(getSessionRoot(), entry as TaskTrashEntry)
  })

  ipcMain.handle('tasks:trash:remove', async (_e, id: unknown): Promise<TaskTrashEntry[]> => {
    if (!hasSessionRoot()) return []
    return removeTrashEntry(getSessionRoot(), String(id))
  })

  ipcMain.handle('tasks:trash:clear', async (): Promise<void> => {
    if (!hasSessionRoot()) return
    await clearTrash(getSessionRoot())
  })

  /* ---------- 导出日历（.ics） ---------- */

  ipcMain.handle(
    'tasks:export-ics',
    async (
      e,
      range: unknown
    ): Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }> => {
      if (!hasSessionRoot()) return { ok: false, error: '还没有打开工作区' }
      const root = getSessionRoot()
      const res = await readTasksSafe(root)
      if (res.corrupted) return { ok: false, error: '清单数据文件损坏，暂时无法导出' }

      const now = new Date()
      const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
      const win = BrowserWindow.fromWebContents(e.sender)
      const picked = await dialog.showSaveDialog(win ?? undefined as never, {
        title: '导出清单日历',
        defaultPath: join(
          root,
          `Orbit清单-${range === 'all' ? '全部' : '近30天'}-${stamp}.ics`
        ),
        filters: [{ name: 'iCalendar', extensions: ['ics'] }]
      })
      if (picked.canceled || !picked.filePath) return { ok: false, canceled: true }

      const esc = (text: string): string =>
        text
          .replace(/\\/g, '\\\\')
          .replace(/;/g, '\\;')
          .replace(/,/g, '\\,')
          .replace(/\r?\n/g, '\\n')

      const ymd = (iso: string): string => iso.replace(/-/g, '')
      const nextDay = (iso: string): string => {
        const [y, m, d] = iso.split('-').map(Number)
        const date = new Date(y, m - 1, d + 1)
        return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`
      }
      const dtstamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
      // 近 30 天：保留逾期任务与未来 30 天，更远的先不导出
      const horizonDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 30)
      const horizon = `${horizonDate.getFullYear()}-${String(horizonDate.getMonth() + 1).padStart(2, '0')}-${String(horizonDate.getDate()).padStart(2, '0')}`

      const lines: string[] = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Orbit//Tasks//ZH',
        'CALSCALE:GREGORIAN',
        'X-WR-CALNAME:Orbit 清单'
      ]
      let count = 0
      for (const list of res.file.lists) {
        for (const task of list.tasks) {
          if (task.status === 'done' || task.archived) continue
          const day = task.due || task.scheduled
          if (!day) continue
          if (range !== 'all' && day > horizon) continue
          const desc = [task.note, `清单：${list.name}`, task.tags.length ? `标签：${task.tags.map((t) => '#' + t).join(' ')}` : '']
            .filter(Boolean)
            .join('\n')
          lines.push(
            'BEGIN:VEVENT',
            `UID:${task.id}@orbit.local`,
            `DTSTAMP:${dtstamp}`,
            `DTSTART;VALUE=DATE:${ymd(day)}`,
            `DTEND;VALUE=DATE:${nextDay(day)}`,
            `SUMMARY:${esc(task.title)}`,
            `DESCRIPTION:${esc(desc)}`,
            'END:VEVENT'
          )
          count += 1
        }
      }
      lines.push('END:VCALENDAR')
      if (!count) return { ok: false, error: '没有带日期的未完成任务可导出' }
      try {
        await fs.writeFile(picked.filePath, lines.join('\r\n') + '\r\n', 'utf8')
        return { ok: true, path: picked.filePath }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '写入日历文件失败' }
      }
    }
  )
}
