import { BrowserWindow, ipcMain } from 'electron'
import { readTasks, writeTasks } from '../core/meta/tasks'
import { getSessionRoot, hasSessionRoot } from './session'
import type { TasksFile } from '../shared/types'

/** 广播给所有窗口：工作台、清单页、番茄钟页共用同一份数据 */
function broadcast(file: TasksFile): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('tasks:changed', file)
  }
}

/** 注册清单模块的 IPC */
export function registerTasksIpc(): void {
  ipcMain.handle('tasks:load', async (): Promise<TasksFile | null> => {
    if (!hasSessionRoot()) return null
    return readTasks(getSessionRoot())
  })

  ipcMain.handle('tasks:save', async (_e, raw: unknown): Promise<TasksFile> => {
    if (!hasSessionRoot()) throw new Error('还没有打开工作区')
    const file = await writeTasks(getSessionRoot(), raw)
    broadcast(file)
    return file
  })

  /**
   * 界面主动通知其他窗口刷新（例如清单元数据未变但视图状态变了）。
   * 目前主要给多窗口场景用；保存本身已经会广播，这条是显式入口。
   */
  ipcMain.handle('tasks:notify', async (_e, raw: unknown): Promise<void> => {
    if (!hasSessionRoot()) return
    const file = await readTasks(getSessionRoot())
    broadcast(raw && typeof raw === 'object' ? ({ ...file, ...(raw as object) } as TasksFile) : file)
  })
}
