import { promises as fs } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../fs/atomicWrite'
import type { RecentVisitsFile } from '../../shared/types'

/**
 * 笔记访问记录（W03）：只记"最近一次打开"，用于把只看不写的笔记也排进「最近笔记」。
 *
 * 存工作区 .orbit/recent-notes.json，跟工作区走、重启保留、多窗口共享一份。
 * 这是 sidecar 数据——绝不改动笔记文件本身及其 mtime。
 * .orbit 本就在扫描 IGNORED 里，不会被当成笔记，也不进搜索。
 */

const VISITS_FILE = 'recent-notes.json'
/** 记录上限：够覆盖"最近"，又不会让文件无限增长 */
export const MAX_VISITS = 50

/** 空记录：文件不存在、损坏、字段不对时都回落到它 */
function empty(): RecentVisitsFile {
  return { version: 1, items: [] }
}

/** 文件路径：root/.orbit/recent-notes.json */
function visitsPath(root: string): string {
  return join(root, '.orbit', VISITS_FILE)
}

/** 规范化：只认 relPath 字符串 + openedAt 有限数，去重取最新，按时间倒序截断 */
function normalize(raw: unknown): RecentVisitsFile {
  if (!raw || typeof raw !== 'object') return empty()
  const list = (raw as Record<string, unknown>).items
  if (!Array.isArray(list)) return empty()

  const byPath = new Map<string, number>()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rel = (item as Record<string, unknown>).relPath
    const at = (item as Record<string, unknown>).openedAt
    if (typeof rel !== 'string' || !rel || typeof at !== 'number' || !Number.isFinite(at)) continue
    // 同一篇只留最新一次
    if ((byPath.get(rel) ?? -Infinity) < at) byPath.set(rel, at)
  }

  const items = [...byPath.entries()]
    .map(([relPath, openedAt]) => ({ relPath, openedAt }))
    .sort((a, b) => b.openedAt - a.openedAt)
    .slice(0, MAX_VISITS)

  return { version: 1, items }
}

/** 读访问记录；任何异常都当空记录，不能因为这条 sidecar 影响主流程 */
export async function readVisits(root: string): Promise<RecentVisitsFile> {
  try {
    const raw = await fs.readFile(visitsPath(root), 'utf8')
    return normalize(JSON.parse(raw) as unknown)
  } catch {
    return empty()
  }
}

/**
 * 记一次打开：更新该笔记的 openedAt 并置顶，裁剪到上限后原子写回。
 * 返回更新后的记录，供调用方即刻用（避免为排序再读一遍盘）。
 */
export async function recordVisit(root: string, relPath: string): Promise<RecentVisitsFile> {
  const clean = String(relPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
  if (!clean || clean.includes('..')) return readVisits(root)

  const current = await readVisits(root)
  const now = Date.now()
  const items = current.items.filter((it) => it.relPath !== clean)
  items.unshift({ relPath: clean, openedAt: now })
  items.sort((a, b) => b.openedAt - a.openedAt)

  const file: RecentVisitsFile = { version: 1, items: items.slice(0, MAX_VISITS) }
  try {
    await atomicWriteFile(visitsPath(root), JSON.stringify(file, null, 2) + '\n')
  } catch {
    // 写失败（如 .orbit 只读）就静默：最近笔记退化为按 mtime 排，不打断打开笔记
  }
  return file
}
