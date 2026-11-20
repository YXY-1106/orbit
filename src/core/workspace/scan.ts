import { promises as fs } from 'fs'
import { join } from 'path'
import type { WorkspaceNode } from '../../shared/types'

/** 这些目录永远不进入文件树：本应用的配置、版本库、依赖 */
const IGNORED = new Set(['.orbit', '.git', 'node_modules'])

/** 目录深度上限，防止软链接或异常结构把递归拖死 */
const MAX_DEPTH = 20

/**
 * 扫描工作区目录，返回只读的树结构。
 *
 * 参数 root：工作区绝对路径。
 * 返回：顶层节点数组。目录排在文件前，同类按中文语义排序。
 * 排序在前端直接使用，所以不在界面层再排一次。
 */
export async function scanWorkspace(root: string): Promise<WorkspaceNode[]> {
  return scanDir(root, '', 0)
}

async function scanDir(absDir: string, relDir: string, depth: number): Promise<WorkspaceNode[]> {
  if (depth >= MAX_DEPTH) return []

  const entries = await fs.readdir(absDir, { withFileTypes: true })

  // 目录在前、文件在后，再按中文名称排序；界面只读，顺序固定不抖动
  const visible = entries.filter((e) => !IGNORED.has(e.name) && !e.isSymbolicLink())
  visible.sort((a, b) => {
    const dirDiff = Number(!a.isDirectory()) - Number(!b.isDirectory())
    if (dirDiff !== 0) return dirDiff
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })

  const nodes: WorkspaceNode[] = []
  for (const entry of visible) {
    const relPath = relDir ? `${relDir}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      const children = await scanDir(join(absDir, entry.name), relPath, depth + 1).catch(() => [])
      nodes.push({ name: entry.name, relPath, type: 'dir', children })
    } else if (entry.isFile()) {
      nodes.push({ name: entry.name, relPath, type: 'file' })
    }
  }
  return nodes
}
