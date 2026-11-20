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

/** 全文搜索 / 反向链接的一条结果 */
export interface SearchHit {
  relPath: string
  title: string
  /** 命中位置附近的片段 */
  snippet: string
  /** 命中所在行（1 起），用于打开后跳转 */
  line: number
}
