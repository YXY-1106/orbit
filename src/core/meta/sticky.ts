import { promises as fs } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../fs/atomicWrite'
import type { StickyNoteFile } from '../../shared/types'

/**
 * 独立桌面便签（meta/sticky.json）的读写。
 *
 * 便签属于工作区：一个工作区一张便签，记录标题、置顶、位置、已选任务、
 * 背景色与整体不透明度。数据量很小，整份原子读写；读取时逐字段规范化。
 */

const STICKY_FILE = 'sticky.json'
export const DEFAULT_STICKY_TITLE = '桌面便签'
/** 不透明度下限：不允许完全透明到看不见 */
export const STICKY_MIN_OPACITY = 0.35

export function emptyStickyNote(): StickyNoteFile {
  return {
    version: 1,
    title: DEFAULT_STICKY_TITLE,
    pinned: true,
    x: null,
    y: null,
    taskIds: [],
    open: false,
    bgColor: null,
    opacity: 1,
    compact: false
  }
}

function normalizeColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const s = value.trim()
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : null
}

function normalizeOpacity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  const clamped = Math.min(1, Math.max(STICKY_MIN_OPACITY, value))
  return Math.round(clamped * 100) / 100
}

function normalizeSticky(raw: unknown): StickyNoteFile {
  const base = emptyStickyNote()
  if (!raw || typeof raw !== 'object') return base
  const src = raw as Record<string, unknown>
  const title =
    typeof src.title === 'string' && src.title.trim()
      ? src.title.trim().slice(0, 20)
      : base.title
  const x =
    typeof src.x === 'number' && Number.isFinite(src.x) ? Math.round(src.x) : null
  const y =
    typeof src.y === 'number' && Number.isFinite(src.y) ? Math.round(src.y) : null
  const seen = new Set<string>()
  const taskIds: string[] = []
  if (Array.isArray(src.taskIds)) {
    for (const item of src.taskIds) {
      if (typeof item !== 'string' || !item || seen.has(item)) continue
      seen.add(item)
      taskIds.push(item)
      if (taskIds.length >= 200) break
    }
  }
  return {
    version: 1,
    title,
    pinned: src.pinned !== false,
    x,
    y,
    taskIds,
    open: src.open === true,
    bgColor: normalizeColor(src.bgColor),
    opacity: normalizeOpacity(src.opacity),
    compact: src.compact === true
  }
}

export async function hasStickyNote(root: string): Promise<boolean> {
  try {
    await fs.access(join(root, 'meta', STICKY_FILE))
    return true
  } catch {
    return false
  }
}

export async function readStickyNote(root: string): Promise<StickyNoteFile> {
  try {
    const raw = await fs.readFile(join(root, 'meta', STICKY_FILE), 'utf8')
    return normalizeSticky(JSON.parse(raw) as unknown)
  } catch {
    return emptyStickyNote()
  }
}

export async function writeStickyNote(root: string, raw: unknown): Promise<StickyNoteFile> {
  const file = normalizeSticky(raw)
  await fs.mkdir(join(root, 'meta'), { recursive: true })
  await atomicWriteFile(
    join(root, 'meta', STICKY_FILE),
    JSON.stringify(file, null, 2) + '\n'
  )
  return file
}
