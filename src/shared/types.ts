/**
 * 主进程、preload、渲染进程共用的类型。
 * 放在 shared 是为了避免三处各写一份、字段一改就漏。
 */

export type CloseBehavior = 'minimize' | 'quit'

/** 最近工作区：路径是唯一身份，名称随标记文件走 */
export interface RecentWorkspace {
  path: string
  name: string
  /** ISO 时间，用于排序与展示 */
  lastOpenedAt: string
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
  /** 界面主题：light | dark */
  theme: 'light' | 'dark'
  /** 是否记住窗口位置和大小 */
  rememberWindowPos: boolean
  /** 侧栏默认展开（false = 每次启动都收起） */
  sidebarDefaultExpanded: boolean
  /** 小窗默认透明度（0-100） */
  windowOpacity: number
  /** 小窗置顶层级：alwaysOnTop | normal */
  windowLevel: 'alwaysOnTop' | 'normal'
  /** 开机自动启动 */
  autoLaunch: boolean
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

/** 工作区级设置（存放在 .orbit/config.json），目前只有编辑器自动保存 */
export interface WorkspaceConfig {
  /** 停止输入多少秒后落盘 */
  autosaveDelaySec: number
}

/** 读取笔记的结果 */
export interface NoteDoc {
  relPath: string
  content: string
  mtimeMs: number
}

/** 新建 / 重命名 / 移动 / 删除统一返回结构 */
export interface NoteMutationResult {
  ok: boolean
  relPath?: string
  content?: string
  error?: string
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

/** 标记灰阶档位：界面禁用彩色，只留三档明度（约束 §2.1） */
export type LabelTone = 't1' | 't2' | 't3'

export interface GoalLabel {
  id: string
  name: string
  tone: LabelTone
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

/** 主进程一次带回的三份元数据，省掉三轮 IPC */
export interface GoalsSnapshot {
  goals: GoalsFile
  labels: LabelsFile
  countdowns: CountdownsFile
}

/** 最近编辑的笔记条目（工作台 W02） */
export interface RecentNote {
  relPath: string
  title: string
  /** 所在目录，用于展示路径 */
  dir: string
  mtimeMs: number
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
