import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import type { OpenDialogOptions } from 'electron'
import { promises as fs } from 'fs'
import type { Dirent } from 'fs'
import { basename, join, relative, resolve, sep } from 'path'
import {
  readMeta,
  writeCheckins,
  writeCountdowns,
  writeGoals,
  writeLabels,
  writeReminders
} from '../core/meta/store'
import { getSessionRoot, hasSessionRoot } from './session'
import { refreshWorkspaceTree } from './workspace'
import {
  getActiveAlert,
  handleAlertAction,
  notifyCheckin,
  previewCheckinAlert,
  refreshCheckinSchedule,
  resizeAlertWindow,
  snoozeAlert
} from './checkinReminder'
import type {
  CheckinAlertPayload,
  CheckinsFile,
  CheckinRemindersFile,
  CountdownsFile,
  DirCheckResult,
  GoalsFile,
  GoalsSnapshot,
  LabelsFile
} from '../shared/types'

/** 与扫描、笔记模块保持一致的忽略目录：这些目录既不进树，也不参与目录对账 */
const IGNORED = new Set(['.orbit', '.git', 'node_modules'])

/** 目录对账与批量选择只扫到这个深度，太深的层级对"目标"没有意义 */
const DIR_SCAN_DEPTH = 3

/** 工作区相对路径转绝对路径，拒绝越界与保留目录（与笔记模块同一套规则） */
function relToAbs(rel: string): string {
  const root = getSessionRoot()
  const clean = String(rel ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')

  if (!clean || clean.includes('..') || /^[a-zA-Z]:/.test(clean)) throw new Error('无效路径')
  const abs = resolve(root, clean)
  if (abs !== root && !abs.startsWith(root + sep)) throw new Error('路径越界')
  if (IGNORED.has(clean.split('/')[0])) throw new Error('该位置不可操作')
  return abs
}

/** 绝对路径转回 / 分隔的工作区相对路径 */
function toRel(abs: string): string {
  return relative(getSessionRoot(), abs).split(sep).join('/')
}

/** 工作区里没有打开任何工作区时，IPC 也要给界面一个能显示的失败原因 */
function noWorkspace(): Error {
  return new Error('还没有打开工作区')
}

/** 广播给所有窗口：目标页、工作台、倒数日页共用同一份数据，一处改动处处刷新 */
function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, payload)
  }
}

/**
 * 递归列出工作区内的目录（相对路径）。
 * 参数 absDir：当前扫到的绝对路径；relDir：对应的相对路径；depth：已下潜层数。
 * 只用于「检查目录」「批量选择目录」，所以限深并跳过保留目录。
 */
async function listDirs(absDir: string, relDir: string, depth: number): Promise<string[]> {
  if (depth >= DIR_SCAN_DEPTH) return []
  let entries: Dirent[] = []
  try {
    entries = await fs.readdir(absDir, { withFileTypes: true })
  } catch {
    return []
  }

  const out: string[] = []
  for (const entry of entries) {
    // 以 . 开头的目录（.idea、.vscode 之类）不是笔记目录，不进候选列表
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
    if (IGNORED.has(entry.name)) continue
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name
    out.push(rel)
    out.push(...(await listDirs(join(absDir, entry.name), rel, depth + 1)))
  }
  return out
}

/**
 * 目录对账：目标与磁盘目录是否对得上（需求 S15）。
 * 参数 goals：目标条目（只要 kind=goal 且 path 非空的会更细看）。
 * 返回三类差异：找不到的目录、还没成为目标的目录、被多个目标指向的目录。
 */
async function checkDirs(
  goals: { id: string; name: string; path: string }[]
): Promise<DirCheckResult> {
  const root = getSessionRoot()
  const allDirs = await listDirs(root, '', 0)
  const dirSet = new Set(allDirs)

  // ① 目标指向的目录已经不在了（目录被改名或移走）
  const missing = goals.filter((g) => !dirSet.has(g.path))

  // ② 已有目录但没有任何目标认领：目标目录内部的子目录不算缺口，避免刷出一屏噪音
  const claimed = goals.map((g) => g.path)
  const untracked = allDirs.filter(
    (dir) => !claimed.some((path) => path === dir || dir.startsWith(path + '/'))
  )

  // ③ 同一目录被多个目标指向：不强制阻止，只提示
  const byPath = new Map<string, string[]>()
  for (const g of goals) {
    const names = byPath.get(g.path) ?? []
    names.push(g.name)
    byPath.set(g.path, names)
  }
  const shared = [...byPath.entries()]
    .filter(([, names]) => names.length > 1)
    .map(([path, names]) => ({ path, names }))

  return { missing, untracked, shared }
}

/** 注册目标 / 标记 / 倒数日的全部 IPC */
export function registerGoalsIpc(): void {
  // 三份数据一次取回：进入目标页、工作台、倒数日页都只需要一轮 IPC
  ipcMain.handle('goals:load', async (): Promise<GoalsSnapshot | null> => {
    if (!hasSessionRoot()) return null
    return readMeta(getSessionRoot())
  })

  ipcMain.handle('goals:saveTree', async (_e, nodes: unknown): Promise<GoalsFile> => {
    if (!hasSessionRoot()) throw noWorkspace()
    const file = await writeGoals(getSessionRoot(), nodes)
    broadcast('goals:changed', { goals: file })
    return file
  })

  ipcMain.handle('goals:saveLabels', async (_e, labels: unknown): Promise<LabelsFile> => {
    if (!hasSessionRoot()) throw noWorkspace()
    const file = await writeLabels(getSessionRoot(), labels)
    broadcast('goals:changed', { labels: file })
    return file
  })

  ipcMain.handle('goals:saveCountdowns', async (_e, items: unknown): Promise<CountdownsFile> => {
    if (!hasSessionRoot()) throw noWorkspace()
    const root = getSessionRoot()
    // 目标可能刚被删掉：写入时用最新的目标列表过滤绑定关系
    const snapshot = await readMeta(root)
    const goalIds = new Set(snapshot.goals.nodes.filter((n) => n.kind === 'goal').map((n) => n.id))
    const file = await writeCountdowns(root, items, goalIds)
    broadcast('goals:changed', { countdowns: file })
    return file
  })

  // 选择关联目录：只接受工作区内部的目录，返回工作区相对路径
  ipcMain.handle('goals:saveCheckins', async (_e, days: unknown): Promise<CheckinsFile> => {
    if (!hasSessionRoot()) throw noWorkspace()
    const root = getSessionRoot()
    const snapshot = await readMeta(root)
    const goalIds = new Set(snapshot.goals.nodes.filter((n) => n.kind === 'goal').map((n) => n.id))
    const file = await writeCheckins(root, days, goalIds)
    broadcast('goals:changed', { checkins: file })
    return file
  })

  ipcMain.handle(
    'goals:saveReminders',
    async (_e, raw: unknown): Promise<CheckinRemindersFile> => {
      if (!hasSessionRoot()) throw noWorkspace()
      const root = getSessionRoot()
      const snapshot = await readMeta(root)
      const goalIds = new Set(
        snapshot.goals.nodes.filter((n) => n.kind === 'goal').map((n) => n.id)
      )
      const file = await writeReminders(root, raw, goalIds)
      broadcast('goals:changed', { reminders: file })
      // 让主进程按新配置重新排班
      refreshCheckinSchedule()
      return file
    }
  )

  // 渲染层点了浮层上的「稍后提醒」：交给主进程挂一次性定时器，收进托盘后仍会响
  ipcMain.on('goals:snoozeAlert', (_e, payload: CheckinAlertPayload, minutes: number) => {
    snoozeAlert(payload, minutes)
  })

  // 「测试提醒」：直接发一条系统通知，不写盘
  ipcMain.on('goals:notifyCheckin', (_e, payload: CheckinAlertPayload) => {
    notifyCheckin(payload)
  })

  // 「预览通知效果」：直接弹出带按钮的系统级提醒窗口
  ipcMain.on('goals:previewAlert', (_e, payload: CheckinAlertPayload) => {
    previewCheckinAlert(payload)
  })

  // 提醒窗口挂载后主动拉取载荷（避免推送早于监听注册）
  ipcMain.handle('goals:alertState', (): CheckinAlertPayload | null => getActiveAlert())

  // 提醒窗口按目标数量调整自身高度
  ipcMain.on('goals:alertResize', (_e, count: number) => resizeAlertWindow(Number(count) || 0))

  // 系统级提醒窗口的三个按钮：忽略 / 稍后提醒 / 立即打卡
  ipcMain.handle(
    'goals:alertAction',
    async (_e, action: 'ignore' | 'later' | 'checkin', snooze: number) => {
      await handleAlertAction(action, snooze)
    }
  )

  ipcMain.handle('goals:pickDir', async (e, defaultRel: unknown): Promise<string | null> => {
    if (!hasSessionRoot()) throw noWorkspace()
    const root = getSessionRoot()
    const win = BrowserWindow.fromWebContents(e.sender)
    const defaultPath = typeof defaultRel === 'string' && defaultRel ? relToAbs(defaultRel) : root
    const options: OpenDialogOptions = {
      title: '选择关联目录',
      defaultPath,
      properties: ['openDirectory', 'createDirectory']
    }

    const picked = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (picked.canceled || picked.filePaths.length === 0) return null

    const abs = resolve(picked.filePaths[0])
    const rel = toRel(abs)
    // 工作区之外的目录不能关联：目标只指向工作区内的笔记位置
    if (!rel || rel.startsWith('..')) throw new Error('请选择工作区内的目录')
    return rel
  })

  // 在文件管理器中显示目录
  ipcMain.handle('goals:reveal', async (_e, rel: unknown): Promise<void> => {
    if (!hasSessionRoot()) throw noWorkspace()
    const abs = relToAbs(String(rel ?? ''))
    await fs
      .stat(abs)
      .catch(() => {
        throw new Error('目录不存在')
      })
    await shell.showItemInFolder(abs)
  })

  // 新建目标时按需建目录（默认 courses/名称），建完刷新文件树
  ipcMain.handle('goals:ensureDir', async (_e, rel: unknown): Promise<void> => {
    if (!hasSessionRoot()) throw noWorkspace()
    await fs.mkdir(relToAbs(String(rel ?? '')), { recursive: true })
    await refreshWorkspaceTree()
  })

  // 删除目标时勾了「同时删除目录」：移进 .orbit/trash，不做真删除
  ipcMain.handle('goals:trashDir', async (_e, rel: unknown): Promise<void> => {
    if (!hasSessionRoot()) throw noWorkspace()
    const root = getSessionRoot()
    const abs = relToAbs(String(rel ?? ''))
    await fs
      .stat(abs)
      .catch(() => {
        throw new Error('目录不存在')
      })

    const trashDir = join(root, '.orbit', 'trash')
    await fs.mkdir(trashDir, { recursive: true })

    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    let target = join(trashDir, `${stamp}-${basename(abs)}`)
    let i = 1
    while (await fs.stat(target).then(() => true).catch(() => false)) {
      target = join(trashDir, `${stamp}-${i}-${basename(abs)}`)
      i += 1
    }

    await fs.rename(abs, target)
    await refreshWorkspaceTree()
  })

  // 检查目录：由界面把当前目标传上来，保证和界面看到的是同一份数据
  ipcMain.handle('goals:checkDirs', async (_e, goals: unknown): Promise<DirCheckResult> => {
    if (!hasSessionRoot()) throw noWorkspace()
    const list = Array.isArray(goals) ? goals : []
    const valid = list
      .map((g) => g as { id?: unknown; name?: unknown; path?: unknown })
      .filter(
        (g) => typeof g.id === 'string' && typeof g.name === 'string' && typeof g.path === 'string' && g.path
      )
      .map((g) => ({ id: g.id as string, name: g.name as string, path: g.path as string }))
    return checkDirs(valid)
  })

  // 批量选择目录时列出候选：只给工作区内的目录
  ipcMain.handle('goals:listDirs', async (): Promise<string[]> => {
    if (!hasSessionRoot()) return []
    return listDirs(getSessionRoot(), '', 0)
  })
}
