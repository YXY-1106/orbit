import { contextBridge, ipcRenderer } from 'electron'
import type {
  AppSettings,
  AutoLaunchState,
  CheckinAlertPayload,
  CheckinsFile,
  CheckinRemindersFile,
  CloseBehavior,
  CountdownsFile,
  DirCheckResult,
  ExternalNoteChange,
  FileAssocState,
  GoalsFile,
  GoalsSnapshot,
  LabelsFile,
  NoteDoc,
  NoteHistoryDoc,
  NoteHistoryEntry,
  NoteMutationResult,
  NoteWriteOptions,
  OpenFileRequest,
  OpenWorkspaceResult,
  PomodoroData,
  PomodoroPipAction,
  PomodoroPipView,
  RecentNote,
  SearchHit,
  RecentWorkspace,
  SessionSnapshot,
  StickyNoteFile,
  TaskReminderPayload,
  TaskTrashEntry,
  UpdateSettings,
  UpdateState,
  TasksFile,
  TasksLoadResult,
  WorkspaceConfig,
  WorkspaceStartup,
  WorkspaceState
} from '../shared/types'

// 类型统一放在 shared，这里重导出，渲染进程仍然从 preload 取类型
export type {
  AppSettings,
  AutoLaunchState,
  CheckinAlertPayload,
  CheckinsFile,
  CheckinRemindersFile,
  CloseBehavior,
  CountdownsFile,
  DirCheckResult,
  ExternalNoteChange,
  FileAssocState,
  GoalsFile,
  GoalsSnapshot,
  LabelsFile,
  NoteDoc,
  NoteHistoryDoc,
  NoteHistoryEntry,
  NoteMutationResult,
  NoteWriteOptions,
  OpenFileRequest,
  OpenWorkspaceResult,
  PomodoroData,
  PomodoroPipAction,
  PomodoroPipView,
  RecentNote,
  RecentWorkspace,
  SearchHit,
  SessionSnapshot,
  TaskReminderPayload,
  TaskTrashEntry,
  UpdateSettings,
  UpdateState,
  TasksFile,
  TasksLoadResult,
  WorkspaceConfig,
  WorkspaceState,
  WorkspaceStartup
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
    getState: (): Promise<{ maximized: boolean }> => ipcRenderer.invoke('window:getState'),

    /**
     * 页面缩放。档位存在设置里（重启沿用），小窗与全屏倒计时不参与。
     * step 传 +1 / -1 表示放大 / 缩小一档。
     */
    zoom: {
      get: (): Promise<number> => ipcRenderer.invoke('window:getZoom'),
      step: (delta: number): Promise<number> => ipcRenderer.invoke('window:stepZoom', delta),
      reset: (): Promise<number> => ipcRenderer.invoke('window:resetZoom')
    },

    /**
     * 订阅最大化状态变化。返回取消订阅函数。
     * 状态来自系统原生 win.isMaximized()，由 maximize/unmaximize 事件推送。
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
    endResize: (): Promise<void> => ipcRenderer.invoke('window:endResize'),

    /** 把标签页拖到独立窗口；x/y 是屏幕坐标，用来让新窗口出现在松手位置 */
    openNote: (relPath: string, x?: number, y?: number): Promise<boolean> =>
      ipcRenderer.invoke('window:openNote', relPath, x, y),

    /**
     * 拖拽开始后先在后台创建窗口，返回窗口 id。
     * 这样 2MB 多的渲染层代码、工作区状态与笔记内容都在拖拽过程中加载完，
     * 用户松手时只需显示窗口，感知上几乎没有等待。
     */
    prepareNote: (relPath: string): Promise<number> =>
      ipcRenderer.invoke('window:prepareNote', relPath),
    showNote: (id: number, x: number, y: number): Promise<boolean> =>
      ipcRenderer.invoke('window:showNote', id, x, y),
    cancelNote: (id: number): Promise<void> => ipcRenderer.invoke('window:cancelNote', id)
  },

  /** 文档右键菜单用的剪贴板能力；沙箱 preload 拿不到 clipboard 模块，统一走主进程 */
  clipboard: {
    readText: (): Promise<string> => ipcRenderer.invoke('clipboard:readText'),
    writeText: (text: string): Promise<void> => ipcRenderer.invoke('clipboard:writeText', text),
    readHtml: (): Promise<string> => ipcRenderer.invoke('clipboard:readHtml'),
    writeRich: (text: string, html: string): Promise<void> =>
      ipcRenderer.invoke('clipboard:writeRich', text, html)
  },

  settings: {
    get: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
    set: (patch: Partial<AppSettings>): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:set', patch),
    path: (): Promise<string> => ipcRenderer.invoke('settings:path'),
    /** 开机自启的系统真实状态（是否支持、是否已加入启动项） */
    autoLaunchState: (): Promise<AutoLaunchState> =>
      ipcRenderer.invoke('settings:autoLaunchState'),
    onChanged: (cb: (s: AppSettings) => void): (() => void) => {
      const handler = (_e: unknown, s: AppSettings) => cb(s)
      ipcRenderer.on('settings:changed', handler)
      return () => ipcRenderer.removeListener('settings:changed', handler)
    }
  },

  /**
   * 会话位置（上次停在哪个模块、哪篇笔记、第几行）。
   * 上报走 send，不等主进程回包：关窗口前那一次也不能因为等待而丢掉。
   * 读取走 settings.get() 的 lastSession 字段。
   */
  session: {
    save: (snapshot: SessionSnapshot): void => ipcRenderer.send('session:save', snapshot),
    /**
     * 关窗前用：同步等主进程写完再返回。
     * 页面正在卸载时异步 IPC 会被掐断，只有同步这条能保证落盘。
     */
    saveSync: (snapshot: SessionSnapshot): void => {
      ipcRenderer.sendSync('session:save-sync', snapshot)
    }
  },

  workspace: {
    /**
     * 启动状态。skipOpen=true 时只读设置、不打开工作区，
     * 给拖出来的笔记窗口这类派生窗口用，避免重复全量扫描与索引重建。
     */
    startup: (skipOpen = false): Promise<WorkspaceStartup> =>
      ipcRenderer.invoke('workspace:startup', skipOpen),
    /** 主进程当前已打开的工作区；没有打开时返回 null */
    current: (): Promise<WorkspaceState | null> => ipcRenderer.invoke('workspace:current'),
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

    /** 工作区级配置（外观 / 编辑器偏好），存 .orbit/config.json */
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
    /**
     * 最近笔记：按 max(修改时间, 打开时间) 倒序取若干篇。
     * dir 可选：传工作区相对目录则只看该目录（目标详情），不传看全工作区（工作台）。
     */
    recent: (limit?: number, dir?: string): Promise<RecentNote[]> =>
      ipcRenderer.invoke('notes:recent', limit, dir),
    /** 记一次笔记打开（W03）：void 调用即可，失败不影响打开笔记 */
    recordVisit: (relPath: string): Promise<void> =>
      ipcRenderer.invoke('notes:recordVisit', relPath),
    read: (relPath: string): Promise<{ ok: boolean; doc?: NoteDoc; error?: string }> =>
      ipcRenderer.invoke('notes:read', relPath),
    write: (
      relPath: string,
      content: string,
      opts?: NoteWriteOptions
    ): Promise<NoteMutationResult> => ipcRenderer.invoke('notes:write', relPath, content, opts),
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

    /** 历史版本：覆盖前自动留下的快照，新的在前 */
    history: {
      list: (
        relPath: string
      ): Promise<{ ok: boolean; entries?: NoteHistoryEntry[]; error?: string }> =>
        ipcRenderer.invoke('notes:history:list', relPath),
      read: (
        relPath: string,
        id: string
      ): Promise<{ ok: boolean; doc?: NoteHistoryDoc; error?: string }> =>
        ipcRenderer.invoke('notes:history:read', relPath, id),
      restore: (relPath: string, id: string): Promise<NoteMutationResult> =>
        ipcRenderer.invoke('notes:history:restore', relPath, id)
    },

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
    /** 设置页「重建索引」：从工作区文件重新构建内存索引 */
    rebuild: (): Promise<boolean> => ipcRenderer.invoke('search:rebuild'),
    /** 反向链接：哪些笔记写了 [[title]] */
    backlinks: (title: string): Promise<SearchHit[]> =>
      ipcRenderer.invoke('search:backlinks', title),
    /** 索引是否就绪；分片重建期间为 false，上面的查询结果为空 */
    status: (): Promise<boolean> => ipcRenderer.invoke('search:status'),
    /** 索引就绪状态变化（开始重建 / 重建完成）后广播 */
    onReady: (cb: (ready: boolean) => void): (() => void) => {
      const handler = (_e: unknown, ready: boolean) => cb(ready)
      ipcRenderer.on('search:ready', handler)
      return () => ipcRenderer.removeListener('search:ready', handler)
    }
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
    /** 打卡记录整份落盘 */
    saveCheckins: (days: unknown): Promise<CheckinsFile> =>
      ipcRenderer.invoke('goals:saveCheckins', days),
    /** 提醒配置整份落盘；主进程会按新配置重新排班 */
    saveReminders: (raw: unknown): Promise<CheckinRemindersFile> =>
      ipcRenderer.invoke('goals:saveReminders', raw),
    /** 浮层上的「稍后提醒」：交给主进程定时，收进托盘后仍会响 */
    snoozeAlert: (payload: CheckinAlertPayload, minutes: number): void =>
      ipcRenderer.send('goals:snoozeAlert', payload, minutes),
    /** 测试用：直接发一条系统通知，不写盘 */
    notifyCheckin: (payload: CheckinAlertPayload): void =>
      ipcRenderer.send('goals:notifyCheckin', payload),
    /** 预览：直接弹出带按钮的系统级提醒窗口 */
    previewAlert: (payload: CheckinAlertPayload): void =>
      ipcRenderer.send('goals:previewAlert', payload),
    /** 系统级提醒窗口收到要展示的提醒载荷 */
    onAlertPayload: (cb: (payload: CheckinAlertPayload) => void): (() => void) => {
      const handler = (_e: unknown, payload: CheckinAlertPayload) => cb(payload)
      ipcRenderer.on('goals:alert-payload', handler)
      return () => ipcRenderer.removeListener('goals:alert-payload', handler)
    },
    /** 提醒窗口挂载后主动拉取当前载荷 */
    alertState: (): Promise<CheckinAlertPayload | null> =>
      ipcRenderer.invoke('goals:alertState'),
    /** 提醒窗口按目标数量调整高度 */
    alertResize: (count: number): void => ipcRenderer.send('goals:alertResize', count),
    /** 主窗口内的确认浮层：系统通知广播时弹出 */
    onCheckinAlert: (cb: (payload: CheckinAlertPayload) => void): (() => void) => {
      const handler = (_e: unknown, payload: CheckinAlertPayload) => cb(payload)
      ipcRenderer.on('goals:checkin-alert', handler)
      return () => ipcRenderer.removeListener('goals:checkin-alert', handler)
    },
    /** 提醒窗口的按钮：忽略 / 稍后提醒 / 立即打卡 */
    alertAction: (action: 'ignore' | 'later' | 'checkin', snooze: number): Promise<void> =>
      ipcRenderer.invoke('goals:alertAction', action, snooze),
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
    /** 任一窗口改了目标 / 标记 / 倒数日 / 打卡 / 提醒后广播 */
    onChanged: (
      cb: (patch: {
        goals?: GoalsFile
        labels?: LabelsFile
        countdowns?: CountdownsFile
        checkins?: CheckinsFile
        reminders?: CheckinRemindersFile
      }) => void
    ): (() => void) => {
      const handler = (_e: unknown, patch: Parameters<typeof cb>[0]) => cb(patch)
      ipcRenderer.on('goals:changed', handler)
      return () => ipcRenderer.removeListener('goals:changed', handler)
    }
  },

  update: {
    getState: (): Promise<UpdateState> => ipcRenderer.invoke('update:getState'),
    /** 手动检查一次（设置页「检查更新」按钮）；失败原因通过返回的 state 给出 */
    check: (): Promise<UpdateState> => ipcRenderer.invoke('update:check'),
    /** 后台开始下载新版本；手动触发时会解除对该版本的跳过 */
    download: (): Promise<UpdateState> => ipcRenderer.invoke('update:download'),
    /** 重启并静默安装已下载好的版本（自动重新启动新版） */
    install: (): Promise<void> => ipcRenderer.invoke('update:install'),
    /** 跳过当前发现的版本：不再自动下载，也不再随退出自动安装 */
    skip: (): Promise<UpdateState> => ipcRenderer.invoke('update:skip'),
    onState: (cb: (s: UpdateState) => void): (() => void) => {
      const handler = (_e: unknown, s: UpdateState) => cb(s)
      ipcRenderer.on('update:state', handler)
      return () => ipcRenderer.removeListener('update:state', handler)
    }
  },

  app: {
    quit: (): Promise<void> => ipcRenderer.invoke('app:quit'),
    /** 打开外部链接（仅 http/https，主进程会再校验一次） */
    openExternal: (url: string): Promise<void> => ipcRenderer.invoke('app:openExternal', url),
    /** 打开 / 关闭当前窗口的开发者工具（等同全局快捷键 Ctrl+Shift+F12） */
    toggleDevTools: (): Promise<void> => ipcRenderer.invoke('app:toggleDevTools'),

    /**
     * 系统「打开方式」带进来的笔记（Orbit 已在运行时双击 .md）。
     * 冷启动那一次不走这里，而是随 workspace:startup 的 openFile 一起返回。
     */
    onOpenFile: (cb: (req: OpenFileRequest) => void): (() => void) => {
      const handler = (_e: unknown, req: OpenFileRequest) => cb(req)
      ipcRenderer.on('app:open-file', handler)
      return () => ipcRenderer.removeListener('app:open-file', handler)
    },
    /** 渲染层挂载完成：主进程据此补发早到的「打开方式」文件 */
    ready: (): void => ipcRenderer.send('app:renderer-ready'),

    /** 文件关联（Windows「打开方式」）：状态查注册表，开关写注册表 */
    fileAssoc: {
      state: (): Promise<FileAssocState> => ipcRenderer.invoke('fileAssoc:state'),
      set: (enabled: boolean): Promise<FileAssocState> =>
        ipcRenderer.invoke('fileAssoc:set', enabled)
    }
  },

  /** 清单（v3.0）：工作区 meta/tasks.json，整份读写 */
  tasks: {
    load: (): Promise<TasksLoadResult | null> => ipcRenderer.invoke('tasks:load'),
    save: (file: unknown): Promise<TasksFile> => ipcRenderer.invoke('tasks:save', file),
    notify: (file?: unknown): Promise<void> => ipcRenderer.invoke('tasks:notify', file),
    onChanged: (cb: (file: TasksFile) => void): (() => void) => {
      const handler = (_e: unknown, file: TasksFile) => cb(file)
      ipcRenderer.on('tasks:changed', handler)
      return () => ipcRenderer.removeListener('tasks:changed', handler)
    },
    /** 主进程通知切到某个清单视图（点每日提醒通知时触发） */
    onOpenView: (cb: (view: string) => void): (() => void) => {
      const handler = (_e: unknown, view: string) => cb(view)
      ipcRenderer.on('tasks:open-view', handler)
      return () => ipcRenderer.removeListener('tasks:open-view', handler)
    },
    /** 逐任务提醒到点：主进程推来载荷，右下角弹轻提醒卡片 */
    onReminderDue: (cb: (payload: TaskReminderPayload) => void): (() => void) => {
      const handler = (_e: unknown, payload: TaskReminderPayload) => cb(payload)
      ipcRenderer.on('tasks:reminder-due', handler)
      return () => ipcRenderer.removeListener('tasks:reminder-due', handler)
    },
    /** 卡片挂载后主动拉一次：窗口加载前已触发的提醒不至于丢 */
    reminderState: (): Promise<TaskReminderPayload[]> =>
      ipcRenderer.invoke('tasks:reminderState'),
    /** 轻提醒卡片上的「10 分钟后提醒」：主进程挂一次性定时器，收进托盘也照常响 */
    snoozeReminder: (payload: TaskReminderPayload, minutes: number): void =>
      ipcRenderer.send('tasks:snoozeReminder', payload, minutes),
    /** 轻提醒卡片上的「知道了」：关掉卡片并取消待触发的稍后提醒 */
    dismissReminder: (payload: TaskReminderPayload): void =>
      ipcRenderer.send('tasks:dismissReminder', payload),
    /** 轻提醒卡片上的「标记完成」：任务已在渲染层完成，主进程同步收掉定时器 */
    completeReminder: (payload: TaskReminderPayload): void =>
      ipcRenderer.send('tasks:completeReminder', payload),
    /** 导出带日期的未完成任务为 .ics 日历文件 */
    exportIcs: (
      range: '30d' | 'all'
    ): Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }> =>
      ipcRenderer.invoke('tasks:export-ics', range),
    /** 回收站：删除的清单 / 任务可在这里找回 */
    trash: {
      list: (): Promise<TaskTrashEntry[]> => ipcRenderer.invoke('tasks:trash:list'),
      add: (entry: TaskTrashEntry): Promise<TaskTrashEntry[]> =>
        ipcRenderer.invoke('tasks:trash:add', entry),
      remove: (id: string): Promise<TaskTrashEntry[]> =>
        ipcRenderer.invoke('tasks:trash:remove', id),
      clear: (): Promise<void> => ipcRenderer.invoke('tasks:trash:clear')
    }
  },

  /** 独立桌面置顶便签：一个工作区一张便签，与主清单共用同一份 meta/tasks.json */
  sticky: {
    open: (x?: number, y?: number): Promise<boolean> =>
      ipcRenderer.invoke('sticky:open', x, y),
    close: (): void => ipcRenderer.send('sticky:close'),
    isOpen: (): Promise<boolean> => ipcRenderer.invoke('sticky:isOpen'),
    load: (): Promise<StickyNoteFile> => ipcRenderer.invoke('sticky:load'),
    update: (patch: Partial<StickyNoteFile>): Promise<StickyNoteFile> =>
      ipcRenderer.invoke('sticky:update', patch),
    moveBegin: (): Promise<boolean> => ipcRenderer.invoke('sticky:moveBegin'),
    moveTick: (): Promise<boolean> => ipcRenderer.invoke('sticky:moveTick'),
    moveEnd: (): Promise<void> => ipcRenderer.invoke('sticky:moveEnd'),
    resize: (height: number): void => ipcRenderer.send('sticky:resize', height),
    setPinned: (pinned: boolean): Promise<void> =>
      ipcRenderer.invoke('sticky:setPinned', pinned),
    locate: (taskId: string): void => ipcRenderer.send('sticky:locate', taskId),
    locateMany: (taskIds: string[]): void => ipcRenderer.send('sticky:locateMany', taskIds),
    pickInList: (): void => ipcRenderer.send('sticky:pick'),
    dissolved: (count: number): void => ipcRenderer.send('sticky:dissolved', count),
    focusMain: (): void => ipcRenderer.send('sticky:focusMain'),
    /** 便签状态变化（标题 / 置顶 / 已选任务 / 展开状态）广播 */
    onChanged: (cb: (file: StickyNoteFile) => void): (() => void) => {
      const handler = (_e: unknown, file: StickyNoteFile) => cb(file)
      ipcRenderer.on('sticky:changed', handler)
      return () => ipcRenderer.removeListener('sticky:changed', handler)
    },
    /** 主窗口收到「在清单中定位单条任务」时触发 */
    onLocate: (cb: (taskId: string) => void): (() => void) => {
      const handler = (_e: unknown, taskId: string) => cb(taskId)
      ipcRenderer.on('sticky:locate', handler)
      return () => ipcRenderer.removeListener('sticky:locate', handler)
    },
    /** 主窗口收到「在清单中查看全部便签任务」时触发 */
    onLocateMany: (cb: (taskIds: string[]) => void): (() => void) => {
      const handler = (_e: unknown, taskIds: string[]) => cb(taskIds)
      ipcRenderer.on('sticky:locateMany', handler)
      return () => ipcRenderer.removeListener('sticky:locateMany', handler)
    },
    /** 主窗口收到「去清单选择」时触发 */
    onPick: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('sticky:pick', handler)
      return () => ipcRenderer.removeListener('sticky:pick', handler)
    },
    /** 主窗口收到「便签全部完成并收起」时触发 */
    onAllDone: (cb: (count: number) => void): (() => void) => {
      const handler = (_e: unknown, count: number) => cb(count)
      ipcRenderer.on('sticky:allDone', handler)
      return () => ipcRenderer.removeListener('sticky:allDone', handler)
    }
  },

  /** 全局快速收集窗口：回车创建后关闭自己 */
  quick: {
    close: (): void => ipcRenderer.send('quick:close'),
    onFocus: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('quick:focus', handler)
      return () => ipcRenderer.removeListener('quick:focus', handler)
    }
  },

  /** 番茄钟（v3.1）：设置与记录存用户数据目录，跨工作区共用 */
  pomodoro: {
    load: (): Promise<PomodoroData> => ipcRenderer.invoke('pomodoro:load'),
    save: (data: unknown): Promise<PomodoroData> => ipcRenderer.invoke('pomodoro:save', data),
    /** 打开 / 关闭系统置顶小窗 */
    openPip: (): Promise<void> => ipcRenderer.invoke('pomodoro:pip:open'),
    closePip: (): Promise<void> => ipcRenderer.invoke('pomodoro:pip:close'),
    /** 小窗的「最大化」：直接切到全屏倒计时 */
    maximizePip: (): Promise<void> => ipcRenderer.invoke('pomodoro:pip:maximize'),
    /** 打开 / 关闭铺满屏幕的全屏倒计时窗口 */
    openFull: (): Promise<void> => ipcRenderer.invoke('pomodoro:full:open'),
    closeFull: (): Promise<void> => ipcRenderer.invoke('pomodoro:full:close'),
    /** 主窗口把当前计时状态推给小窗 */
    syncPip: (view: PomodoroPipView): Promise<void> =>
      ipcRenderer.invoke('pomodoro:pip:sync', view),
    /** 小窗渲染页面订阅状态与上报按钮动作 */
    onView: (cb: (view: PomodoroPipView) => void): (() => void) => {
      const handler = (_e: unknown, view: PomodoroPipView) => cb(view)
      ipcRenderer.on('pomodoro:pip-view', handler)
      return () => ipcRenderer.removeListener('pomodoro:pip-view', handler)
    },
    action: (action: PomodoroPipAction): void => ipcRenderer.send('pomodoro:pip-action', action),
    /** 主窗口监听小窗发来的控制指令 */
    onAction: (cb: (action: PomodoroPipAction) => void): (() => void) => {
      const handler = (_e: unknown, action: PomodoroPipAction) => cb(action)
      ipcRenderer.on('pomodoro:pip-action', handler)
      return () => ipcRenderer.removeListener('pomodoro:pip-action', handler)
    }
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
