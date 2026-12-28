/**
 * 主进程、preload、渲染进程共用的类型。
 * 放在 shared 是为了避免三处各写一份、字段一改就漏。
 */

import type { Keybindings } from './keybindings'
import type { SaveStats } from './diff'

export type { SaveStats } from './diff'

export type CloseBehavior = 'minimize' | 'quit'

/** 最近工作区：路径是唯一身份，名称随标记文件走 */
export interface RecentWorkspace {
  path: string
  name: string
  /** ISO 时间，用于排序与展示 */
  lastOpenedAt: string
}

/** 会话快照里的一个标签页；kind 与 NoteTab.kind 一致 */
export interface SessionTab {
  relPath: string
  kind: 'note' | 'file'
}

/**
 * 会话快照：上次退出时"人停在哪"。
 * 下次启动按它把模块、标签、光标、文件树展开状态一起放回去，
 * 不用重新点一遍才回到昨天写的那一行。
 */
export interface SessionSnapshot {
  /** 快照属于哪个工作区；和当前打开的工作区不一致时整份丢弃 */
  root: string
  /** 侧栏所在的模块 id，取值见 renderer 的 VIEW_IDS */
  view: string
  /** 编辑器视图：实时预览 / 源码 / 分屏 */
  mode: 'live' | 'source' | 'split'
  /** 打开过的标签页，顺序即标签顺序 */
  tabs: SessionTab[]
  /** 当前激活的标签；null 表示没开任何笔记 */
  active: string | null
  /** 光标位置：offset 是文档内字符偏移，line 是行号（1 起）作为越界兜底 */
  cursor: { offset: number; line: number } | null
  /** 编辑器滚动比例 0-1，正文变长变短也能大致回到原位 */
  scrollRatio: number
  /** 文件树里展开的目录 */
  expandedDirs: string[]
  /** 右侧大纲栏是否展开 */
  outlineOpen: boolean
  /** 记录时间（ISO），排查问题时用 */
  savedAt: string
}

export interface AppSettings {
  closeBehavior: CloseBehavior
  /** 侧栏是否收起，下次启动沿用 */
  sidebarCollapsed: boolean
  /** 侧栏宽度（px），可拖动调整 */
  sidebarWidth: number
  /** 笔记页文件树宽度（px），可拖动调整 */
  noteTreeWidth: number
  /** 笔记页大纲宽度（px），可拖动调整 */
  noteOutlineWidth: number
  /** 最近打开过的工作区，最多 8 条 */
  recentWorkspaces: RecentWorkspace[]
  /** 上次使用的工作区绝对路径 */
  lastWorkspace: string | null
  /** 启动时不再询问，直接打开上次工作区 */
  skipWorkspacePrompt: boolean
  /** 新建工作区与文件选择框的默认起点 */
  defaultWorkspaceDir: string
  /** 启动时默认页面：restore | dash | note */
  startupPage: 'restore' | 'dash' | 'note'
  /** 上次退出时的位置快照，启动时按 startupPage 决定还原到什么程度 */
  lastSession: SessionSnapshot | null
  /** 界面主题：light | dark */
  theme: 'light' | 'dark'
  /** 是否记住窗口位置和大小 */
  rememberWindowPos: boolean
  /** 上次关闭时的窗口位置与大小（rememberWindowPos 开启时生效） */
  windowBounds: { x: number; y: number; width: number; height: number } | null
  /** 侧栏默认展开（false = 每次启动都收起） */
  sidebarDefaultExpanded: boolean
  /** 小窗默认透明度（0-100） */
  windowOpacity: number
  /** 小窗置顶层级：alwaysOnTop | normal */
  windowLevel: 'alwaysOnTop' | 'normal'
  /** 开机自动启动 */
  autoLaunch: boolean
  /** 页面缩放档位（Chromium zoomLevel，0 = 100%），重启后沿用 */
  zoomLevel: number
  /** 自定义快捷键（应用级，跟这台电脑走） */
  keybindings: Keybindings
  /** 清单每日提醒：到点发一条系统通知，汇总今日待办与逾期 */
  taskReminder: { enabled: boolean; time: string }
  /** 在线更新：是否自动检查，以及用户点了「跳过此版本」的版本号 */
  update: UpdateSettings
}

/** 自动更新持久化设置（存 settings.json，跟这台机器走） */
export interface UpdateSettings {
  /** 启动后自动检查并在后台下载新版本 */
  autoCheck: boolean
  /** 用户选择不再提醒的版本；null 表示没有跳过 */
  skippedVersion: string | null
}

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'not-available'
  | 'error'

/** 自动更新实时状态：由主进程推送 update:state，主窗口/设置页共用 */
export interface UpdateState {
  status: UpdateStatus
  /** 当前运行版本（app.getVersion()） */
  currentVersion: string
  /** 最新发现的新版本号，尚未检查到时为 null */
  latestVersion: string | null
  /** 更新说明纯文本（已从 HTML / Markdown 转成纯文本） */
  releaseNotes: string
  /** 发布时间（ISO） */
  releaseDate: string | null
  /** 下载进度 0-100 */
  percent: number
  /** 已下载字节数 */
  transferred: number
  /** 安装包总字节数 */
  total: number
  /** 本次错误说明（可直接展示） */
  error: string | null
  /** 错误码：用于判断是否要给「手动下载」兜底 */
  errorCode: string | null
  /** GitHub Releases 页面地址 */
  releaseUrl: string
  /** 上次检查结束时间（ISO） */
  checkedAt: string | null
  /** 当前环境是否支持自动更新（仅打包安装后的版本为 true） */
  supported: boolean
}

/** 开机自启的系统真实状态；设置页据此显示支持情况与当前是否已加入启动项 */
export interface AutoLaunchState {
  supported: boolean
  enabled: boolean
  tip: string
}

/** 文件关联（系统「打开方式」）的真实状态；设置页据此显示开关与说明 */
export interface FileAssocState {
  /** 当前系统能否由应用自己写注册表（目前只有 Windows） */
  supported: boolean
  /** 是否已把 Orbit 写进 .md / .markdown 的「打开方式」 */
  registered: boolean
  tip: string
}

/**
 * 系统「打开方式」带进来的一篇笔记。
 *
 * 主进程已经把它所在的文件夹处理成工作区，渲染层只需要按 relPath 打开；
 * 文件夹还不是工作区时返回 needsClaim，由界面走认领确认（绝不擅自往
 * 用户目录里写 .orbit 标记）。
 */
export interface OpenFileRequest {
  /** 绝对路径：认领确认后用它换算工作区相对路径 */
  path: string
  /** 所在文件夹已是工作区，直接按相对路径打开 */
  relPath?: string
  /** 所在文件夹还不是工作区，需要用户确认认领 */
  needsClaim?: boolean
  /** 待认领的目录（绝对路径） */
  root?: string
  /** 待认领目录的名字，给确认框显示 */
  dirName?: string
  /** 打不开时的原因 */
  error?: string
}

export type WorkspaceNodeType = 'dir' | 'file'

/** 工作区目录树节点，relPath 用 / 分隔，仅用于展示与排序，不是身份 */
export interface WorkspaceNode {
  name: string
  relPath: string
  type: WorkspaceNodeType
  children?: WorkspaceNode[]
}

/** 成功打开的工作区状态 */
export interface WorkspaceState {
  root: string
  name: string
  tree: WorkspaceNode[]
}

export interface WorkspaceStartup {
  /** 勾了「不再询问」且上次工作区仍有效时，这里直接带回状态 */
  opened: WorkspaceState | null
  recent: RecentWorkspace[]
  last: string | null
  skipPrompt: boolean
  defaultDir: string
  /**
   * 这次启动是「打开方式」带进来的文件（双击 .md / 右键 → 打开方式）。
   * 有值时界面不再恢复上次位置，直接打开这篇笔记。
   */
  openFile?: OpenFileRequest | null
}

export interface OpenWorkspaceResult {
  ok: boolean
  state?: WorkspaceState
  recent?: RecentWorkspace[]
  /** 目录不是 Orbit 工作区，需要用户确认后才写标记 */
  needsClaim?: boolean
  root?: string
  dirName?: string
  error?: string
}

/** 界面密度：紧凑会把列表行高从 42 收到 36 */
export type WorkspaceDensity = 'normal' | 'compact' | 'loose'
/** 编辑区等宽字体档位 */
export type WorkspaceMonofont = 'cascadia' | 'jetbrains' | 'consolas'
/** 打开笔记时的默认视图：编辑=源码，阅读=实时预览 */
export type WorkspaceDefaultMode = 'edit' | 'read'
/**
 * 点击非 Markdown 附件时用什么方式打开：
 * ask=每次询问，internal=总在应用内打开，external=总用系统程序打开。
 * 与确认框里的「记住这次选择」共用这一份配置，改一处全窗口同步。
 */
export type WorkspaceAttachmentOpenMode = 'ask' | 'internal' | 'external'

/** 粘贴图片存放位置：工作区根 assets / 笔记同目录 assets */
export type WorkspaceImageDir = 'assets' | 'same'

/**
 * 工作区级设置（存放在 .orbit/config.json）。
 * 的外观与排版、编辑器面板都读写这份配置，跟着工作区文件夹走。
 */
export interface WorkspaceConfig {
  /** 停止输入多少秒后落盘 */
  autosaveDelaySec: number
  /** 正文 / 实时预览字号（px） */
  bodyFontSize: number
  /** 正文行高（无单位倍数） */
  lineHeight: number
  density: WorkspaceDensity
  monofont: WorkspaceMonofont
  /** 源码字号（px） */
  editFontSize: number
  /** Tab 对应的空格数，CodeMirror tabSize facet */
  tabWidth: number
  showLineNumbers: boolean
  autoWrap: boolean
  /** 分屏时编辑区滚动是否带动预览区 */
  syncScroll: boolean
  defaultMode: WorkspaceDefaultMode
  /** 代码块是否显示行号 */
  codeShowLineNumbers: boolean
  /** 无语言标识的代码块按哪种语言高亮；text 表示不高亮 */
  codeDefaultLang: WorkspaceCodeLang
  /** 代码块内 Tab 对应的空格数 */
  codeIndentWidth: number
  /** 代码块长行是否折行；关闭后横向滚动 */
  codeWrap: boolean
  /** 点击非 Markdown 附件时的打开方式；Markdown 笔记始终在应用内打开 */
  attachmentOpenMode: WorkspaceAttachmentOpenMode
  /** 粘贴图片的保存位置：工作区根 assets 或笔记同目录 assets */
  imageDir: WorkspaceImageDir
  /** 回收目录（.orbit/trash）保留天数，到期自动清理 */
  recycleKeepDays: number
}

/** 代码块默认语言档位：highlight.js common 包里确实支持的常见语言 */
export type WorkspaceCodeLang =
  | 'text'
  | 'javascript'
  | 'typescript'
  | 'python'
  | 'json'
  | 'html'
  | 'css'
  | 'bash'
  | 'markdown'
  | 'java'
  | 'go'
  | 'rust'
  | 'sql'
  | 'yaml'
  | 'cpp'
  | 'csharp'

/** 读取笔记的结果 */
export interface NoteDoc {
  relPath: string
  content: string
  mtimeMs: number
  /** 源文件是否带 UTF-8 BOM */
  bom?: boolean
  /** 源文件换行符；读盘时统一成 \n，写回时按这里还原 */
  eol?: 'lf' | 'crlf'
}

/** 写入选项：编码与换行由状态栏控制，默认 UTF-8 + LF */
export interface NoteWriteOptions {
  bom?: boolean
  eol?: 'lf' | 'crlf'
}

/** 一条历史版本（.orbit/history 下的快照） */
export interface NoteHistoryEntry {
  /** 快照 id，就是写入时的时间戳 */
  id: string
  /** 生成时间（ms） */
  at: number
  /** 快照字节数，列表里显示体积 */
  bytes: number
}

/** 读取某个历史版本的结果 */
export interface NoteHistoryDoc {
  id: string
  at: number
  content: string
}

/** 新建 / 重命名 / 移动 / 删除统一返回结构 */
export interface NoteMutationResult {
  ok: boolean
  relPath?: string
  content?: string
  error?: string
  /** notes:write 返回本次最小 diff 的统计，供状态栏显示 */
  stats?: SaveStats
}

/** 外部改动通知（AI / 其他编辑器写入） */
export interface ExternalNoteChange {
  relPath: string
  content: string
}

/* ------------------------------------------------------------------
   目标 / 标记 / 倒数日（v2.1）
   三份数据都放在工作区的 meta/ 下，整份 JSON 读写：
   目标树是逻辑结构，不依赖磁盘上有没有同名目录（需求 S01/S02）。
   ------------------------------------------------------------------ */

/** 节点类型：分组只用来归类，目标才是带元数据的条目 */
export type GoalKind = 'group' | 'goal'

/** 目标树节点，对应 meta/goals.json 的 nodes 条目 */
export interface GoalNode {
  /** 稳定 ID：改名、移动、换目录都不变 */
  id: string
  kind: GoalKind
  name: string
  /** 父节点 id，null 表示顶层 */
  parent: string | null
  /** 同级序号，只有手动拖拽过才有；没有则走默认排序（需求 S10） */
  sort?: number
  /** 关联目录（工作区相对路径），可为空；分组没有此字段 */
  path?: string | null
  /** 标记 id 数组，一个目标可挂多个（需求 S07） */
  labels?: string[]
  /** 目标日期 YYYY-MM-DD */
  exam?: string | null
  note?: string
}

export interface GoalsFile {
  version: number
  nodes: GoalNode[]
}

/**
 * 标记色调：9 档柔和彩色（浅底 + 同色深字），黑白灰界面里唯一的彩色点缀。
 * 与 renderer 的 TAG_COLORS 一一对应；主进程规范化时未知值回落到 blue。
 */
export type LabelTone =
  | 'red'
  | 'orange'
  | 'amber'
  | 'green'
  | 'teal'
  | 'blue'
  | 'violet'
  | 'pink'
  | 'gray'

export interface GoalLabel {
  id: string
  name: string
  tone: LabelTone
  /** 用途说明，可选；界面在标签管理与 tooltip 里展示 */
  desc?: string
}

export interface LabelsFile {
  version: number
  labels: GoalLabel[]
}

/** 一条倒数日；绑定目标后日期以目标的 exam 为准（需求 N02） */
export interface Countdown {
  id: string
  title: string
  /** 手填日期 YYYY-MM-DD；绑定目标时只作为兜底 */
  date: string
  /** 绑定的目标 id，null 表示纯手填 */
  goalId?: string | null
  note?: string
}

export interface CountdownsFile {
  version: number
  items: Countdown[]
}

/**
 * 打卡记录（v3.1）：工作区 meta/checkins.json。
 * 每个目标一个日期数组，日期 YYYY-MM-DD；整份读写，数据量很小。
 */
export interface CheckinsFile {
  version: number
  /** goalId -> 已打卡日期数组（升序存储，读时规范化） */
  days: Record<string, string[]>
}

/**
 * 一条打卡提醒：时间点 + 作用范围（all=所有目标，或某个 goalId）。
 * on=false 表示单条停用，不删除。
 */
export interface CheckinReminder {
  id: string
  /** HH:MM（24 小时制） */
  time: string
  /** 'all' 或目标 id */
  scope: string
  on: boolean
}

/** 提醒配置：工作区 meta/reminders.json */
export interface CheckinRemindersFile {
  version: number
  enabled: boolean
  /** “稍后提醒”延后分钟 */
  snooze: number
  times: CheckinReminder[]
}

/** 主进程一次带回的元数据，省掉多轮 IPC */
export interface GoalsSnapshot {
  goals: GoalsFile
  labels: LabelsFile
  countdowns: CountdownsFile
  checkins: CheckinsFile
  reminders: CheckinRemindersFile
}

/** 系统通知点击/动作回传给渲染层的打卡提醒载荷 */
export interface CheckinAlertPayload {
  /** 触发这条提醒的目标；'all' 表示全局提醒 */
  scope: string
  /** 提醒时间点 HH:MM */
  time: string
}

/** 最近编辑 / 打开的笔记条目（工作台 W02、S19） */
export interface RecentNote {
  relPath: string
  title: string
  /** 所在目录，用于展示路径 */
  dir: string
  /** 最后交互时间：max(磁盘修改时间, 最近打开时间)，用于排序与展示 */
  mtimeMs: number
}

/** 笔记访问记录文件：工作区 .orbit/recent-notes.json（W03） */
export interface RecentVisitsFile {
  version: number
  /** 每项 = 一篇笔记最近一次被打开的时间戳（ms），按 openedAt 倒序 */
  items: { relPath: string; openedAt: number }[]
}

/** 检查目录结果：三类差异，全部只读（需求 S15） */
export interface DirCheckResult {
  /** 目标指向的目录已不存在 */
  missing: { id: string; name: string; path: string }[]
  /** 磁盘上有、但没有目标指向的目录 */
  untracked: string[]
  /** 被多个目标同时指向的目录 */
  shared: { path: string; names: string[] }[]
}

/** 全文搜索 / 反向链接的一条结果 */
export interface SearchHit {
  relPath: string
  title: string
  /** 命中位置附近的片段 */
  snippet: string
  /** 命中所在行（1 起），用于打开后跳转 */
  line: number
}

/* ------------------------------------------------------------------
   清单（v3.0）
   一个工作区一份 meta/tasks.json：分组名册 + 若干清单，每个清单带自己的任务。
   字段与 ui.html 草图一致，方便直接把草图数据搬进来。
   ------------------------------------------------------------------ */

export type TaskStatus = 'todo' | 'doing' | 'done'
export type TaskPriority = 'high' | 'medium' | 'low'
/** 周期任务：完成后自动生成下一次 */
export type RepeatRule = 'daily' | 'weekdays' | 'weekly' | 'monthly'

export interface Subtask {
  id: string
  title: string
  done: boolean
}

/**
 * 独立桌面便签：一个工作区只有一张便签（meta/sticky.json）。
 * 便签不绑定某条任务，而是由用户从各清单里挑选任务放进来；
 * 位置、置顶、标题、已选任务与展开状态都随工作区落盘。
 */
export interface StickyNoteFile {
  version: number
  /** 便签标题，默认「桌面便签」，可双击重命名 */
  title: string
  /** true = 始终置顶；false = 留在桌面但会被其他窗口遮挡 */
  pinned: boolean
  /** 便签窗口左上角屏幕坐标；null 表示使用默认位置 */
  x: number | null
  y: number | null
  /** 已选任务 id（按加入顺序）；任务被删除 / 归档时自动忽略 */
  taskIds: string[]
  /** 便签窗口是否展开；收起后已选任务保留 */
  open: boolean
  /** 便签背景色 #rrggbb；null 表示跟随应用主题 */
  bgColor: string | null
  /** 整体不透明度 0.35-1；下限保证不会完全透明不可见 */
  opacity: number
  /** 简洁模式：只显示任务列表，头部与底部隐藏，鼠标悬停时才浮现 */
  compact: boolean
}

/**
 * @deprecated 旧版「每条任务一张便签」的状态，仅用于读取老工作区时迁移到 StickyNoteFile。
 * 新版本不再写入该字段。
 */
export interface StickyNoteState {
  /** 便签左上角屏幕坐标 */
  x: number
  y: number
  /** true = 始终置顶；false = 仍在桌面但会被其他窗口遮挡 */
  pinned: boolean
}

export interface Task {
  id: string
  title: string
  status: TaskStatus
  priority: TaskPriority | null
  tags: string[]
  /** 截止日期 YYYY-MM-DD */
  due: string | null
  /** 开始日期 YYYY-MM-DD */
  start: string | null
  /** 计划日期 YYYY-MM-DD */
  scheduled: string | null
  /** 预估分钟数 */
  estimate: number | null
  subtasks: Subtask[]
  /** 绑定的目标 id（来自 goals.json），null 表示未关联 */
  goal: string | null
  note: string
  createdAt: string
  doneAt: string | null
  /** 重复规则；null / 缺省表示不重复 */
  repeat?: RepeatRule | null
  /** 已归档：只在「已完成」视图开启「显示已归档」时出现 */
  archived?: boolean
  /** 前置任务 id：未完成前不允许勾选完成 */
  blockedBy?: string | null
  /** 逐任务提醒时刻 YYYY-MM-DDTHH:mm（本地时间）；null / 缺省表示不提醒 */
  remindAt?: string | null
  /** 桌面置顶便签的位置与置顶状态；null / 缺省表示当前没有拖出便签 */
  sticky?: StickyNoteState | null
}

/**
 * 逐任务提醒到点后推给渲染层的载荷。
 * 主进程负责到点调度，渲染层只负责在右下角弹出「待办时间到了」轻提醒卡片。
 */
export interface TaskReminderPayload {
  taskId: string
  title: string
  listName: string
  /** 提醒时刻 YYYY-MM-DDTHH:mm */
  remindAt: string
}

export interface TaskList {
  id: string
  name: string
  /** 分组名，空串表示未分组 */
  group: string
  /** 置顶：排在所属分组第一位 */
  pinned?: boolean
  tasks: Task[]
}

export interface TasksFile {
  version: number
  /** 分组显示顺序名册，允许空分组存在 */
  groups: string[]
  lists: TaskList[]
}

/**
 * tasks:load 的返回：除了文件内容，还告诉界面文件是否损坏、有没有做备份、
 * 规范化时丢了多少条坏数据 —— 让"读不到"和"真的没有任务"能被区分开。
 */
export interface TasksLoadResult {
  file: TasksFile
  /** 文件存在但读不出来 / 解析失败：原文件已备份，界面进入只读保护 */
  corrupted: boolean
  /** 损坏文件的备份路径（相对工作区或绝对路径），没有备份时为 null */
  backupPath: string | null
  /** 规范化时被丢弃的条目数（非法结构 / 重复 id 等） */
  dropped: number
  error: string
}

/** 清单回收站条目：删除的清单或任务先落这里，可随时恢复 */
export type TaskTrashKind = 'list' | 'task'

export interface TaskTrashEntry {
  id: string
  kind: TaskTrashKind
  /** 删除时间戳（ms） */
  deletedAt: number
  /** 展示用标题：清单名 / 任务标题 */
  label: string
  /** 任务所属清单名（展示用） */
  listName: string
  payload:
    | { list: TaskList }
    | { task: Task; listId: string; index: number }
}

/* ------------------------------------------------------------------
   番茄钟（v3.1）
   设置、记录与运行状态放用户数据目录，跨工作区共用。
   ------------------------------------------------------------------ */

export type PomodoroMode = 'focus' | 'short' | 'long'

export interface PomodoroSettings {
  /** 专注分钟 */
  focus: number
  /** 短休息分钟 */
  short: number
  /** 长休息分钟 */
  long: number
  /** 每几个番茄一次长休息 */
  longEvery: number
  /** 每日目标番茄数 */
  goal: number
  autoBreak: boolean
  autoFocus: boolean
  sound: boolean
  notify: boolean
}

export interface PomodoroRecord {
  id: string
  /** 完成时间戳（ms） */
  at: number
  /** 本次专注分钟数 */
  minutes: number
  /** 完成时的任务名（快照，任务后来改名/删除也不影响历史） */
  task: string
  /** 绑定的任务 id（自定义任务名或旧记录没有该字段） */
  taskId?: string
}

export interface PomodoroState {
  mode: PomodoroMode
  /** 剩余毫秒；running 时以 endAt 为准 */
  remaining: number
  running: boolean
  /** 运行中的结束时间戳（ms），null 表示未运行 */
  endAt: number | null
  /** 当前轮次已完成的番茄数（清空记录时归零） */
  completed: number
  /** 绑定的任务 id（来自 tasks.json） */
  taskId: string
  /** 自定义任务名，非空时优先于 taskId */
  taskLabel: string
}

export interface PomodoroData {
  version: number
  settings: PomodoroSettings
  records: PomodoroRecord[]
  state: PomodoroState
}

/** 小窗发来的控制指令 */
export type PomodoroPipAction =
  | 'toggle'
  | 'reset'
  | 'skip'
  | 'close'
  | 'maximize'
  | 'mode:focus'
  | 'mode:short'
  | 'mode:long'

/** 小窗 / 全屏窗口每次渲染需要的状态快照 */
export interface PomodoroPipView {
  mode: PomodoroMode
  modeLabel: string
  time: string
  task: string
  /** 0-100 的进度，小窗进度条用 */
  progress: number
  /** 0-1 的剩余比例，全屏圆环用 */
  remainingRatio: number
  running: boolean
  /** 全屏下的状态文案 / 阶段 / 按钮文案 / 圆点 */
  label: string
  phase: string
  toggleLabel: string
  dots: { count: number; done: number }
}
