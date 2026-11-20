import { promises as fs } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../fs/atomicWrite'
import type { WorkspaceConfig } from '../../shared/types'

/** 工作区级配置：编辑器偏好等，跟着文件夹走（需求 §8.5） */
export const DEFAULT_WORKSPACE_CONFIG: WorkspaceConfig = {
  autosaveDelaySec: 1
}

const MIN_DELAY = 1
const MAX_DELAY = 60

function clampDelay(value: unknown): number {
  const n = typeof value === 'number' ? Math.round(value) : DEFAULT_WORKSPACE_CONFIG.autosaveDelaySec
  return Math.min(MAX_DELAY, Math.max(MIN_DELAY, n))
}

/** 读取 workspace/.orbit/config.json，缺失或损坏时回落到默认值 */
export async function readWorkspaceConfig(root: string): Promise<WorkspaceConfig> {
  try {
    const raw = await fs.readFile(join(root, '.orbit', 'config.json'), 'utf8')
    const parsed = JSON.parse(raw) as Partial<WorkspaceConfig>
    return { autosaveDelaySec: clampDelay(parsed.autosaveDelaySec) }
  } catch {
    return { ...DEFAULT_WORKSPACE_CONFIG }
  }
}

/** 写入配置：只接受秒数范围 1–60，顺手把目录建出来 */
export async function writeWorkspaceConfig(
  root: string,
  patch: Partial<WorkspaceConfig>
): Promise<WorkspaceConfig> {
  const current = await readWorkspaceConfig(root)
  const next: WorkspaceConfig = {
    autosaveDelaySec: clampDelay(patch.autosaveDelaySec ?? current.autosaveDelaySec)
  }
  await fs.mkdir(join(root, '.orbit'), { recursive: true })
  await atomicWriteFile(join(root, '.orbit', 'config.json'), JSON.stringify(next, null, 2) + '\n')
  return next
}
