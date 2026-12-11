import { promises as fs } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../fs/atomicWrite'
import {
  DEFAULT_WORKSPACE_CONFIG,
  sanitizeWorkspaceConfig
} from '../../shared/workspaceConfig'
import type { WorkspaceConfig } from '../../shared/types'

export { DEFAULT_WORKSPACE_CONFIG } from '../../shared/workspaceConfig'

/** 读取 workspace/.orbit/config.json，缺失或损坏时回落到默认值 */
export async function readWorkspaceConfig(root: string): Promise<WorkspaceConfig> {
  try {
    const raw = await fs.readFile(join(root, '.orbit', 'config.json'), 'utf8')
    return sanitizeWorkspaceConfig(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_WORKSPACE_CONFIG }
  }
}

/**
 * 写入配置：先读旧值再合并 patch，字段范围统一由 shared 的清洗函数兜底。
 * 只写白名单字段，顺手把目录建出来。
 */
export async function writeWorkspaceConfig(
  root: string,
  patch: Partial<WorkspaceConfig>
): Promise<WorkspaceConfig> {
  const current = await readWorkspaceConfig(root)
  const next = sanitizeWorkspaceConfig({ ...current, ...patch })
  await fs.mkdir(join(root, '.orbit'), { recursive: true })
  await atomicWriteFile(join(root, '.orbit', 'config.json'), JSON.stringify(next, null, 2) + '\n')
  return next
}
