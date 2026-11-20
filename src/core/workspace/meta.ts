import { promises as fs } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../fs/atomicWrite'

/** 工作区内的配置目录，形似 Obsidian 的 .obsidian */
export const MARKER_DIR = '.orbit'
export const MARKER_FILE = 'workspace.json'

/** 标记文件内容：有它才算 Orbit 工作区 */
export interface WorkspaceMarker {
  version: number
  name: string
  createdAt: string
}

/**
 * 读取工作区标记。
 * 参数 root：工作区绝对路径。
 * 返回：标记内容；文件不存在或无法解析时返回 null（交给调用方走认领流程）。
 */
export async function readWorkspaceMeta(root: string): Promise<WorkspaceMarker | null> {
  try {
    const raw = await fs.readFile(join(root, MARKER_DIR, MARKER_FILE), 'utf8')
    const parsed = JSON.parse(raw) as Partial<WorkspaceMarker>
    if (typeof parsed.name !== 'string') return null
    return {
      version: typeof parsed.version === 'number' ? parsed.version : 1,
      name: parsed.name,
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : ''
    }
  } catch {
    return null
  }
}

/**
 * 创建（或补写）工作区标记。
 * 参数 root：工作区绝对路径；name：写进配置的显示名。
 * 返回：写入的标记内容。目录不存在会一并创建。
 */
export async function createWorkspace(root: string, name: string): Promise<WorkspaceMarker> {
  const marker: WorkspaceMarker = {
    version: 1,
    name,
    createdAt: new Date().toISOString()
  }
  const dir = join(root, MARKER_DIR)
  await fs.mkdir(dir, { recursive: true })
  await atomicWriteFile(join(dir, MARKER_FILE), JSON.stringify(marker, null, 2) + '\n')
  return marker
}
