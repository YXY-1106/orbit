import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { promises as fs, watch, type FSWatcher } from 'fs'
import { basename, join, resolve, sep } from 'path'
import { loadSettings, saveSettings } from './settings'
import { createWorkspace, readWorkspaceMeta } from '../core/workspace/meta'
import { scanWorkspace } from '../core/workspace/scan'
import { upsertRecent } from '../core/workspace/recent'
import {
  DEFAULT_WORKSPACE_CONFIG,
  readWorkspaceConfig,
  writeWorkspaceConfig
} from '../core/workspace/config'
import {
  rebuildSearchIndex,
  removeSearchDocument,
  updateSearchDocument
} from './search'
import { setSessionRoot } from './session'
import { cleanupTrash } from './notes'
import { isSelfWrite } from './writeTrack'
import { notifyExternalTasksChange } from './tasks'
import { onWorkspaceOpened as onStickyWorkspaceOpened } from './stickyNote'
import type {
  ExternalNoteChange,
  OpenFileRequest,
  OpenWorkspaceResult,
  WorkspaceConfig,
  WorkspaceState,
  WorkspaceStartup
} from '../shared/types'

/** 当前工作区。null 表示用户还没选，界面进入空状态 */
let current: WorkspaceState | null = null

/**
 * 启动文件的处理钩子，由主进程入口注入。
 * 放在这里而不是直接 import openFile：openFile 反过来要用 openWorkspace，
 * 两个模块互相 import 会让打包后的初始化顺序变得不可预测。
 */
let startupFileHook:
  | (() => Promise<{ request: OpenFileRequest; opened: WorkspaceState | null } | null>)
  | null = null

export function setStartupFileHook(
  fn: (() => Promise<{ request: OpenFileRequest; opened: WorkspaceState | null } | null>) | null
): void {
  startupFileHook = fn
}

/** 上一次广播的目录树（JSON），用来避免每次保存都重发一遍树 */
let lastTreeJson = ''

/** 回收目录定时清理：打开工作区时先跑一次，之后每 6 小时按保留天数清理 */
let trashCleanupTimer: ReturnType<typeof setInterval> | null = null
function scheduleTrashCleanup(root: string): void {
  if (trashCleanupTimer) clearInterval(trashCleanupTimer)
  const run = (): void => {
    void readWorkspaceConfig(root)
      .then((cfg) => cleanupTrash(root, cfg.recycleKeepDays))
      .catch(() => {})
  }
  run()
  trashCleanupTimer = setInterval(run, 6 * 60 * 60 * 1000)
}

/** 文件监听与去抖 */
let watcher: FSWatcher | null = null
let watchTimer: ReturnType<typeof setTimeout> | null = null
const pendingPaths = new Set<string>()

/** 与扫描规则保持一致：这些目录不触发任何刷新 */
const IGNORED = new Set(['.orbit', '.git', 'node_modules'])

/** 把异常转成界面能直接显示的失败结果，避免 IPC 直接 reject 让界面永远等 */
function failure(err: unknown): OpenWorkspaceResult {
  const msg = err instanceof Error ? err.message : String(err)
  return { ok: false, error: `操作失败：${msg}` }
}

/**
 * 扫描目录并组装工作区状态。
 * 扫描失败时返回空树而不是抛错：文件太多、权限不足都不该让「打开工作区」整个失败。
 */
async function buildState(root: string, name: string): Promise<WorkspaceState> {
  let tree: WorkspaceState['tree'] = []
  try {
    tree = await scanWorkspace(root)
  } catch {
    tree = []
  }
  return { root, name, tree }
}

/** 工作区变化后通知所有窗口，主窗口自己靠返回值更新 */
function broadcast(state: WorkspaceState): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('workspace:changed', state)
  }
}

/** 向所有窗口发送一条事件（外部改动 / 配置变化） */
function sendToAll(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, payload)
  }
}

/**
 * 重新扫描当前工作区并广播。
 * 文件监听只关心"树有没有变"：内容变化不会改变树，避免每次自动保存都刷新界面。
 */
export async function refreshWorkspaceTree(): Promise<void> {
  if (!current) return
  const next = await buildState(current.root, current.name)
  const json = JSON.stringify(next.tree)
  current = next
  if (json === lastTreeJson) return
  lastTreeJson = json
  broadcast(next)
}

/** 停止监听（切换工作区或退出时） */
function stopWatcher(): void {
  if (watchTimer) {
    clearTimeout(watchTimer)
    watchTimer = null
  }
  pendingPaths.clear()
  if (watcher) {
    watcher.close()
    watcher = null
  }
}

/**
 * 监听工作区变化。
 * 自己写入的事件靠 writeTrack 的内容哈希丢弃，外部改动则转发给界面（A07/A08）。
 * .orbit 必须跳过，否则索引/日志/回收目录会形成自激循环。
 */
function startWatcher(root: string): void {
  stopWatcher()
  try {
    watcher = watch(root, { recursive: true }, (_event, filename) => {
      if (!filename) return
      const rel = filename.toString().replace(/\\/g, '/')
      if (IGNORED.has(rel.split('/')[0])) return
      pendingPaths.add(rel)
      if (watchTimer) return
      watchTimer = setTimeout(() => {
        watchTimer = null
        const batch = [...pendingPaths]
        pendingPaths.clear()
        void handleWatchBatch(root, batch)
      }, 300)
    })
    watcher.on('error', () => stopWatcher())
  } catch {
    // 监听失败不应阻断打开工作区（例如网络盘不支持 recursive watch）
    stopWatcher()
  }
}

/** 处理一批文件事件：外部改动通知 + 树刷新 */
async function handleWatchBatch(root: string, relPaths: string[]): Promise<void> {
  for (const rel of relPaths) {
    const abs = join(root, rel.replace(/\//g, sep))
    const stat = await fs.stat(abs).catch(() => null)

    // 被删除 / 移走：索引里也移除
    if (!stat || stat.isDirectory()) {
      if (/\.md$/i.test(rel)) removeSearchDocument(rel)
      continue
    }
    // 清单数据：外部编辑器 / AI 改过就重读并通知界面刷新（自身写入靠 writeTrack 识别）
    if (rel === 'meta/tasks.json') {
      const content = await fs.readFile(abs, 'utf8').catch(() => null)
      if (content === null || isSelfWrite(abs, content)) continue
      await notifyExternalTasksChange(root)
      continue
    }
    if (!/\.md$/i.test(rel)) continue

    const content = await fs.readFile(abs, 'utf8').catch(() => null)
    if (content === null) continue

    // 索引始终跟着磁盘走；自己写入也要更新索引，只是不通知界面
    updateSearchDocument(rel, content)
    if (isSelfWrite(abs, content)) continue

    const change: ExternalNoteChange = { relPath: rel, content }
    sendToAll('notes:external-change', change)
  }
  await refreshWorkspaceTree()
}

/**
 * 打开一个工作区。
 *
 * 参数 rootRaw：用户选择的目录；claim：用户是否已确认「认领」不是工作区的目录。
 * 返回：ok + 状态；目录不存在给 error；没有 .orbit 标记且未确认时返回 needsClaim，
 * 由界面弹确认，确认后再调一次 claim=true —— 绝不擅自往用户目录里写东西。
 */
export async function openWorkspace(rootRaw: string, claim: boolean): Promise<OpenWorkspaceResult> {
  if (typeof rootRaw !== 'string' || !rootRaw.trim()) {
    return { ok: false, error: '无效的文件夹路径' }
  }

  const root = resolve(rootRaw.trim())
  const stat = await fs.stat(root).catch(() => null)
  if (!stat?.isDirectory()) {
    return { ok: false, error: '文件夹不存在或无法访问' }
  }

  const marker = await readWorkspaceMeta(root)
  if (!marker && !claim) {
    return { ok: false, needsClaim: true, root, dirName: basename(root) }
  }
  if (!marker) {
    await createWorkspace(root, basename(root))
  }

  // 标记里的名字优先；为空时退回文件夹名，保证顶栏永远有字可显示
  const name = marker?.name?.trim() || basename(root)
  current = await buildState(root, name)
  lastTreeJson = JSON.stringify(current.tree)

  // 笔记模块的路径校验与监听都基于这个根目录
  setSessionRoot(root)
  startWatcher(root)
  scheduleTrashCleanup(root)
  // 桌面便签属于工作区：关掉旧工作区的便签窗，按新工作区保存的状态决定是否恢复展开
  void onStickyWorkspaceOpened()
  // 全文索引排到本次 IPC 回复之后：让 saveSettings 和 workspace:open/startup 的回包
  // 先用完事件循环，再开始分片建索引，否则启动那一下仍会被索引的读盘挤慢。
  // 索引重建内部按批 setImmediate 让出，期间搜索/反链由 search:ready 广播驱动刷新。
  const opened = current
  setImmediate(() => {
    void rebuildSearchIndex(opened.root, opened.tree)
  })

  // 记住最近工作区与上次使用：应用级设置，换工作区不影响窗口行为
  const settings = await saveSettings({
    lastWorkspace: root,
    recentWorkspaces: upsertRecent(loadSettings().recentWorkspaces, {
      path: root,
      name,
      lastOpenedAt: new Date().toISOString()
    })
  })

  broadcast(current)
  return { ok: true, state: current, recent: settings.recentWorkspaces }
}

/**
 * 在指定位置下新建工作区并打开。
 * 参数 nameRaw：用户输入的工作区名称（同时作为文件夹名）；
 * 参数 parentRaw：存放位置，留空时用设置里的默认位置。
 */
export async function createWorkspaceByName(
  nameRaw: string,
  parentRaw?: string
): Promise<OpenWorkspaceResult> {
  const name = typeof nameRaw === 'string' ? nameRaw.trim() : ''
  if (!name) return { ok: false, error: '名称不能为空' }
  // 名称要直接做文件夹名，路径分隔符与 Windows 非法字符一律拒绝
  if (/[\\/:*?"<>|]/.test(name) || name === '.' || name === '..') {
    return { ok: false, error: '名称不能包含路径字符' }
  }

  const parent =
    typeof parentRaw === 'string' && parentRaw.trim()
      ? resolve(parentRaw.trim())
      : resolve(loadSettings().defaultWorkspaceDir)
  const parentStat = await fs.stat(parent).catch(() => null)
  if (!parentStat?.isDirectory()) {
    return { ok: false, error: '存放位置不存在，请重新选择' }
  }

  const root = resolve(parent, name)
  const exists = await fs
    .stat(root)
    .then(() => true)
    .catch(() => false)
  if (exists) return { ok: false, error: '同名文件夹已存在，请换一个名称' }

  await fs.mkdir(root, { recursive: true })
  return openWorkspace(root, true)
}

/**
 * 打开系统默认位置的工作区（文档/Orbit）。
 * 首次使用目录不存在时自动建目录并写标记；目录已存在但还不是工作区时，
 * 仍返回 needsClaim 让用户确认，不在别人的文件夹里擅自写东西。
 */
export async function openDefaultWorkspace(): Promise<OpenWorkspaceResult> {
  const root = resolve(loadSettings().defaultWorkspaceDir)
  const stat = await fs.stat(root).catch(() => null)

  if (!stat) {
    await fs.mkdir(root, { recursive: true })
    await createWorkspace(root, basename(root))
  }

  return openWorkspace(root, false)
}

/**
 * 启动时的工作区状态。
 * 勾了「不再询问」且上次的工作区还在、仍带标记 → 直接打开；
 * 否则返回 null 让界面弹选择框（上次目录被删或标记丢失时不静默认领）。
 */
export async function getStartupState(skipOpen = false): Promise<WorkspaceStartup> {
  const s = loadSettings()
  const base: WorkspaceStartup = {
    opened: null,
    recent: s.recentWorkspaces,
    last: s.lastWorkspace,
    skipPrompt: s.skipWorkspacePrompt,
    defaultDir: s.defaultWorkspaceDir
  }

  // 派生窗口（拖出的笔记窗口）只需要 settings 里的 last/recent 等字段，
  // 绝不能在这里再 openWorkspace：那会重扫整棵目录树、重建全文索引、重启 watcher，
  // 在几千篇笔记的工作区里每次拖标签都要等好几秒。
  if (skipOpen) return base

  // 系统「打开方式」带进来的文件优先于「上次的工作区」：
  // 用户双击的是那篇笔记，把它所在的文件夹当工作区打开，再让界面定位到它。
  const hooked = startupFileHook ? await startupFileHook() : null
  if (hooked) {
    const next = loadSettings()
    return {
      opened: hooked.opened,
      recent: next.recentWorkspaces,
      last: next.lastWorkspace,
      skipPrompt: base.skipPrompt,
      defaultDir: base.defaultDir,
      openFile: hooked.request
    }
  }

  if (s.skipWorkspacePrompt && s.lastWorkspace) {
    const result = await openWorkspace(s.lastWorkspace, false)
    if (result.ok && result.state) {
      return { ...base, opened: result.state, recent: result.recent ?? base.recent }
    }
  }
  return base
}

/**
 * 当前工作区快照。
 * 独立笔记窗口等派生窗口直接读它，避免重新走一遍 openWorkspace：
 * 主进程状态是全局共享的，拖出标签时工作区必然已经打开。
 */
export function getCurrentWorkspace(): WorkspaceState | null {
  return current
}

/** 打开系统目录选择框，返回用户选中的路径；取消返回 null */
async function pickDirectory(win: BrowserWindow | null, defaultPathRaw?: unknown): Promise<string | null> {
  // 新建工作区时以当前选择的位置为起点，未指定时回到设置里的默认位置
  const startPath =
    typeof defaultPathRaw === 'string' && defaultPathRaw.trim()
      ? resolve(defaultPathRaw.trim())
      : loadSettings().defaultWorkspaceDir

  const options = {
    properties: ['openDirectory'] as Array<'openDirectory'>,
    defaultPath: startPath
  }
  const result = win
    ? await dialog.showOpenDialog(win, options)
    : await dialog.showOpenDialog(options)
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0]
}

/** 在系统文件管理器中定位当前工作区 */
export async function openCurrentInFileManager(): Promise<void> {
  if (!current) return
  await shell.openPath(current.root)
}

/** 注册工作区相关 IPC，由主进程入口调用 */
export function registerWorkspaceIpc(): void {
  ipcMain.handle('workspace:startup', (_e, skipOpen?: unknown) =>
    getStartupState(skipOpen === true)
  )

  // 已打开的工作区快照：派生窗口（拖出的笔记窗口）用它同步渲染层状态
  ipcMain.handle('workspace:current', () => getCurrentWorkspace())

  ipcMain.handle('workspace:pick', (e, defaultPath: unknown) =>
    pickDirectory(BrowserWindow.fromWebContents(e.sender), defaultPath)
  )

  ipcMain.handle('workspace:open', async (_e, root: unknown, claim: unknown) => {
    try {
      return await openWorkspace(String(root ?? ''), claim === true)
    } catch (err) {
      return failure(err)
    }
  })

  ipcMain.handle('workspace:openDefault', async () => {
    try {
      return await openDefaultWorkspace()
    } catch (err) {
      return failure(err)
    }
  })

  ipcMain.handle('workspace:create', async (_e, name: unknown, parent: unknown) => {
    try {
      return await createWorkspaceByName(
        String(name ?? ''),
        typeof parent === 'string' ? parent : undefined
      )
    } catch (err) {
      return failure(err)
    }
  })

  ipcMain.handle('workspace:openInExplorer', () => openCurrentInFileManager())

  // 工作区级配置（外观 / 编辑器偏好），存 .orbit/config.json
  ipcMain.handle('workspace:getConfig', async () => {
    if (!current) return { ...DEFAULT_WORKSPACE_CONFIG }
    return readWorkspaceConfig(current.root)
  })

  ipcMain.handle('workspace:setConfig', async (_e, patch: unknown) => {
    if (!current) return { ...DEFAULT_WORKSPACE_CONFIG }
    const p = (patch ?? {}) as Partial<WorkspaceConfig>
    const next = await writeWorkspaceConfig(current.root, p)
    // 改回收保留天数后立刻按新规则清理一次，不用等下一次定时任务
    if ('recycleKeepDays' in p) void cleanupTrash(current.root, next.recycleKeepDays)
    sendToAll('workspace:config-changed', next)
    return next
  })
}
