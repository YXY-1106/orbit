import { contextBridge, ipcRenderer } from 'electron'
import type {
  AppSettings,
  CloseBehavior,
  CountdownsFile,
  DirCheckResult,
  ExternalNoteChange,
  GoalsFile,
  GoalsSnapshot,
  LabelsFile,
  NoteDoc,
  NoteMutationResult,
  OpenWorkspaceResult,
  RecentNote,
  SearchHit,
  RecentWorkspace,
  WorkspaceConfig,
  WorkspaceStartup,
  WorkspaceState
} from '../shared/types'

// 类型统一放在 shared，这里重导出，渲染进程仍然从 preload 取类型
export type {
  AppSettings,
  CloseBehavior,
  CountdownsFile,
  DirCheckResult,
  ExternalNoteChange,
  GoalsFile,
  GoalsSnapshot,
  LabelsFile,
  NoteDoc,
  NoteMutationResult,
  RecentNote,
  RecentWorkspace,
  SearchHit,
  WorkspaceConfig,
  WorkspaceState,
  WorkspaceStartup,
  OpenWorkspaceResult
}

/**
 * 渲染进程能调用的全部能力都在这里，是一条白名单。
 * 渲染进程拿不到 Node 与 fs，想碰文件必须由主进程代理。
 */
const api = {
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: (): Promise<boolean> => ipcRenderer.invoke('window:toggleMaximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    getState: (): Promise<{ maximized: boolean; margin: number }> =>
      ipcRenderer.invoke('window:getState'),

    /**
     * 订阅最大化状态变化。返回取消订阅函数。
     * 主进程自己维护状态，因为透明窗口的 isMaximized() 不可信。
     */
    onMaximizedChanged: (cb: (maximized: boolean) => void): (() => void) => {
      const handler = (_e: unknown, maximized: boolean) => cb(maximized)
      ipcRenderer.on('window:maximized-changed', handler)
      return () => ipcRenderer.removeListener('window:maximized-changed', handler)
    },

    /**
     * 自定义缩放：在卡片边缘按下时开始（传按下瞬间的屏幕坐标做基准），
     * 移动时传屏幕坐标，主进程换算成新 bounds。
     */
    beginResize: (dir: string, screenX: number, screenY: number): Promise<boolean> =>
      ipcRenderer.invoke('window:beginResize', dir, screenX, screenY),
    resizeTo: (x: number, y: number): Promise<void> => ipcRenderer.invoke('window:resizeMove', x, y),
    endResize: (): Promise<void> => ipcRenderer.invoke('window:endResize')
  },

  settings: {
    get: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
    set: (patch: Partial<AppSettings>): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:set', patch),
    path: (): Promise<string> => ipcRenderer.invoke('settings:path'),
    onChanged: (cb: (s: AppSettings) => void): (() => void) => {
      const handler = (_e: unknown, s: AppSettings) => cb(s)
      ipcRenderer.on('settings:changed', handler)
      return () => ipcRenderer.removeListener('settings:changed', handler)
    }
  },

  workspace: {
    /** 启动状态：勾了不再询问就直接带回已打开的工作区 */
    startup: (): Promise<WorkspaceStartup> => ipcRenderer.invoke('workspace:startup'),
    /** 让用户选一个文件夹，只返回路径，打开与否由界面决定 */
    pickDirectory: (defaultPath?: string): Promise<string | null> =>
      ipcRenderer.invoke('workspace:pick', defaultPath),
    /**
     * 打开工作区。claim=false 时遇到无标记目录会返回 needsClaim，
     * 界面确认后再以 claim=true 调一次，才写入 .orbit/workspace.json。
     */
    open: (root: string, claim: boolean): Promise<OpenWorkspaceResult> =>
      ipcRenderer.invoke('workspace:open', root, claim),
    /** 打开系统默认位置（文档/Orbit）的工作区，缺失时自动初始化 */
    openDefault: (): Promise<OpenWorkspaceResult> => ipcRenderer.invoke('workspace:openDefault'),
    /** 在指定位置下新建并打开工作区；parent 留空用设置里的默认位置 */
    create: (name: string, parent?: string): Promise<OpenWorkspaceResult> =>
      ipcRenderer.invoke('workspace:create', name, parent),
    openInExplorer: (): Promise<void> => ipcRenderer.invoke('workspace:openInExplorer'),

    /** 工作区被主进程切换后广播，返回取消订阅函数 */
    onChanged: (cb: (state: WorkspaceState) => void): (() => void) => {
      const handler = (_e: unknown, state: WorkspaceState) => cb(state)
      ipcRenderer.on('workspace:changed', handler)
      return () => ipcRenderer.removeListener('workspace:changed', handler)
    },

    /** 工作区级配置（自动保存延迟等），存 .orbit/config.json */
    getConfig: (): Promise<WorkspaceConfig> => ipcRenderer.invoke('workspace:getConfig'),
    setConfig: (patch: Partial<WorkspaceConfig>): Promise<WorkspaceConfig> =>
      ipcRenderer.invoke('workspace:setConfig', patch),
    onConfigChanged: (cb: (config: WorkspaceConfig) => void): (() => void) => {
      const handler = (_e: unknown, config: WorkspaceConfig) => cb(config)
      ipcRenderer.on('workspace:config-changed', handler)
      return () => ipcRenderer.removeListener('workspace:config-changed', handler)
    }
  },

  notes: {
    /** 工作台「最近笔记」：按修改时间倒序取若干篇 */
    recent: (limit?: number): Promise<RecentNote[]> => ipcRenderer.invoke('notes:recent', limit),
    read: (relPath: string): Promise<{ ok: boolean; doc?: NoteDoc; error?: string }> =>
      ipcRenderer.invoke('notes:read', relPath),
    write: (relPath: string, content: string): Promise<NoteMutationResult> =>
      ipcRenderer.invoke('notes:write', relPath, content),
    createNote: (parentRel: string, name: string): Promise<NoteMutationResult> =>
      ipcRenderer.invoke('notes:createNote', parentRel, name),
    createFolder: (parentRel: string, name: string): Promise<NoteMutationResult> =>
      ipcRenderer.invoke('notes:createFolder', parentRel, name),
    rename: (relPath: string, name: string): Promise<NoteMutationResult> =>
      ipcRenderer.invoke('notes:rename', relPath, name),
    move: (relPath: string, targetDirRel: string): Promise<NoteMutationResult> =>
      ipcRenderer.invoke('notes:move', relPath, targetDirRel),
    trash: (relPath: string): Promise<NoteMutationResult> =>
      ipcRenderer.invoke('notes:trash', relPath),
    saveImage: (
      noteRel: string,
      fileName: string,
      data: string
    ): Promise<{ ok: boolean; relPath?: string; error?: string }> =>
      ipcRenderer.invoke('notes:saveImage', noteRel, fileName, data),
    reveal: (relPath: string): Promise<void> => ipcRenderer.invoke('notes:reveal', relPath),
    /** 用系统默认程序打开工作区内的文件（未知类型的只读文件用） */
    openPath: (relPath: string): Promise<NoteMutationResult> =>
      ipcRenderer.invoke('notes:openPath', relPath),
    /** 把笔记里写的资源地址解析成真实工作区相对路径，找不到返回 null */
    resolveAsset: (noteRel: string, target: string): Promise<string | null> =>
      ipcRenderer.invoke('notes:resolveAsset', noteRel, target),
    /** 导出 PDF：把渲染好的独立 HTML 交给主进程打印，返回保存路径 */
    exportPdf: (
      title: string,
      html: string
    ): Promise<{ ok: boolean; canceled?: boolean; filePath?: string; error?: string }> =>
      ipcRenderer.invoke('notes:exportPdf', title, html),

    /** 外部编辑器 / AI 改动后由主进程广播 */
    onExternalChange: (cb: (change: ExternalNoteChange) => void): (() => void) => {
      const handler = (_e: unknown, change: ExternalNoteChange) => cb(change)
      ipcRenderer.on('notes:external-change', handler)
      return () => ipcRenderer.removeListener('notes:external-change', handler)
    }
  },

  search: {
    /** 工作区全文搜索：中文按二元组切词，返回命中片段与行号 */
    query: (query: string, limit?: number): Promise<SearchHit[]> =>
      ipcRenderer.invoke('search:query', query, limit),
    /** 反向链接：哪些笔记写了 [[title]] */
    backlinks: (title: string): Promise<SearchHit[]> =>
      ipcRenderer.invoke('search:backlinks', title)
  },

  goals: {
    /** 一次取回目标树 + 标记字典 + 倒数日；没打开工作区时返回 null */
    load: (): Promise<GoalsSnapshot | null> => ipcRenderer.invoke('goals:load'),
    /** 整棵树落盘（meta/goals.json），返回规范化后的结果 */
    saveTree: (nodes: unknown): Promise<GoalsFile> => ipcRenderer.invoke('goals:saveTree', nodes),
    saveLabels: (labels: unknown): Promise<LabelsFile> =>
      ipcRenderer.invoke('goals:saveLabels', labels),
    /** 倒数日落盘；已失效的目标绑定会在主进程里清成手填 */
    saveCountdowns: (items: unknown): Promise<CountdownsFile> =>
      ipcRenderer.invoke('goals:saveCountdowns', items),
    /** 选择关联目录：只接受工作区内的目录，返回相对路径 */
    pickDir: (defaultRel?: string): Promise<string | null> =>
      ipcRenderer.invoke('goals:pickDir', defaultRel),
    /** 在文件管理器中显示目录 */
    revealInFileManager: (rel: string): Promise<void> => ipcRenderer.invoke('goals:reveal', rel),
    /** 新建目标时建目录（默认 courses/名称） */
    ensureDir: (rel: string): Promise<void> => ipcRenderer.invoke('goals:ensureDir', rel),
    /** 删除目标时勾了「同时删除目录」：移入 .orbit/trash，不做真删除 */
    trashDir: (rel: string): Promise<void> => ipcRenderer.invoke('goals:trashDir', rel),
    /** 检查目录：三类差异，只读 */
    checkDirs: (
      goals: { id: string; name: string; path: string }[]
    ): Promise<DirCheckResult> => ipcRenderer.invoke('goals:checkDirs', goals),
    /** 工作区内所有目录，批量选择目录时用 */
    listDirs: (): Promise<string[]> => ipcRenderer.invoke('goals:listDirs'),
    /** 任一窗口改了目标 / 标记 / 倒数日后广播 */
    onChanged: (
      cb: (patch: { goals?: GoalsFile; labels?: LabelsFile; countdowns?: CountdownsFile }) => void
    ): (() => void) => {
      const handler = (_e: unknown, patch: Parameters<typeof cb>[0]) => cb(patch)
      ipcRenderer.on('goals:changed', handler)
      return () => ipcRenderer.removeListener('goals:changed', handler)
    }
  },

  app: {
    quit: (): Promise<void> => ipcRenderer.invoke('app:quit'),
    /** 打开外部链接（仅 http/https，主进程会再校验一次） */
    openExternal: (url: string): Promise<void> => ipcRenderer.invoke('app:openExternal', url)
  },

  /**
   * 倒数日备注专用提示框。
   * 文字交给主进程画在一个独立的置顶小窗口里，因此可以超出 Orbit 主窗口边界，
   * 不会因为主窗口太小、备注太长而被裁掉。
   * rect 是备注文字在渲染进程视口里的位置，主进程换算成屏幕坐标。
   */
  countdownTip: {
    show: (
      text: string,
      rect: { x: number; y: number; width: number; height: number }
    ): Promise<void> => ipcRenderer.invoke('countdown-tip:show', text, rect),
    hide: (): Promise<void> => ipcRenderer.invoke('countdown-tip:hide')
  }
}

contextBridge.exposeInMainWorld('orbit', api)

export type OrbitApi = typeof api
