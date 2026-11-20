import { reactive } from 'vue'
import type { RecentWorkspace, WorkspaceConfig, WorkspaceNode, WorkspaceState } from '../../../shared/types'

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
  /** 工作区级配置（自动保存延迟等） */
  config: { autosaveDelaySec: 1 } as WorkspaceConfig
})

/** 读取当前工作区的 .orbit/config.json；没有工作区时回到默认值 */
export async function loadWorkspaceConfig(): Promise<void> {
  if (!workspace.root) {
    workspace.config = { autosaveDelaySec: 1 }
    return
  }
  try {
    workspace.config = await window.orbit.workspace.getConfig()
  } catch {
    workspace.config = { autosaveDelaySec: 1 }
  }
}

/** 把主进程返回的状态写入单例，并重新读一遍工作区配置 */
export function applyWorkspaceState(state: WorkspaceState): void {
  workspace.root = state.root
  workspace.name = state.name
  workspace.tree = state.tree
  void loadWorkspaceConfig()
}

/** 设置自动保存延迟（秒），立即落盘到 .orbit/config.json */
export async function setAutosaveDelay(seconds: number): Promise<void> {
  workspace.config = await window.orbit.workspace.setConfig({ autosaveDelaySec: seconds })
}
