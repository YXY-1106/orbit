import { reactive } from 'vue'
import type {
  RecentWorkspace,
  WorkspaceConfig,
  WorkspaceNode,
  WorkspaceState
} from '../../../shared/types'
import {
  DEFAULT_WORKSPACE_CONFIG,
  MONOFONT_STACKS,
  sanitizeWorkspaceConfig
} from '../../../shared/workspaceConfig'
import { setCodeBlockOptions } from '../editor/codeBlockOptions'

/**
 * 工作区状态的单例。
 * 顶栏、启动弹窗、笔记树都读同一份数据，避免各自 invoke 一次导致不同步。
 */
export const workspace = reactive({
  root: null as string | null,
  name: null as string | null,
  tree: [] as WorkspaceNode[],
  recent: [] as RecentWorkspace[],
  last: null as string | null,
  defaultDir: '',
  skipPrompt: false,
  /** 工作区级配置：外观与编辑器偏好 */
  config: { ...DEFAULT_WORKSPACE_CONFIG } as WorkspaceConfig
})

/**
 * 把工作区配置落到 <html> 上：CSS 变量负责字号/行高/字体，
 * data-density 负责列表行高。主窗口与独立笔记窗口各自调用，保持一致。
 */
export function applyWorkspaceConfig(raw: WorkspaceConfig): void {
  const config = sanitizeWorkspaceConfig(raw)
  const root = document.documentElement
  root.style.setProperty('--md-size', `${config.bodyFontSize}px`)
  root.style.setProperty('--md-line', String(config.lineHeight))
  root.style.setProperty('--md-edit-size', `${config.editFontSize}px`)
  root.style.setProperty('--md-mono', MONOFONT_STACKS[config.monofont])
  root.dataset.density = config.density

  // 代码块：缩进宽度与换行交给 CSS 变量，行号 / 默认语言交给渲染层
  root.style.setProperty('--code-indent', String(config.codeIndentWidth))
  root.dataset.codeWrap = config.codeWrap ? 'wrap' : 'nowrap'
  root.dataset.codeLines = config.codeShowLineNumbers ? 'show' : 'hide'
  setCodeBlockOptions(config)
}

/** 读取当前工作区的 .orbit/config.json；没有工作区时回到默认值 */
export async function loadWorkspaceConfig(): Promise<void> {
  if (!workspace.root) {
    workspace.config = { ...DEFAULT_WORKSPACE_CONFIG }
    applyWorkspaceConfig(workspace.config)
    return
  }
  try {
    workspace.config = await window.orbit.workspace.getConfig()
  } catch {
    workspace.config = { ...DEFAULT_WORKSPACE_CONFIG }
  }
  applyWorkspaceConfig(workspace.config)
}

/** 把主进程返回的状态写入单例，并重新读一遍工作区配置 */
export function applyWorkspaceState(state: WorkspaceState): void {
  workspace.root = state.root
  workspace.name = state.name
  workspace.tree = state.tree
  void loadWorkspaceConfig()
}

/**
 * 修改工作区配置：主进程落盘后广播给所有窗口，
 * 这里直接用返回值更新单例，保证设置页点完立刻看到新值。
 */
export async function setWorkspaceConfig(patch: Partial<WorkspaceConfig>): Promise<void> {
  if (!workspace.root) return
  const next = await window.orbit.workspace.setConfig(patch)
  workspace.config = next
  applyWorkspaceConfig(next)
}

/** 设置自动保存延迟（秒），立即落盘到 .orbit/config.json */
export async function setAutosaveDelay(seconds: number): Promise<void> {
  await setWorkspaceConfig({ autosaveDelaySec: seconds })
}
