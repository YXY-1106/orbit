import type { RecentWorkspace } from '../../shared/types'

/** 最近列表上限：够用且不会长到需要滚动很久 */
export const MAX_RECENT = 8

/**
 * 把一条工作区记录插到最近列表最前面。
 *
 * 参数 list：原列表；entry：刚打开的工作区。
 * 返回：去重、置顶、截断后的新列表（不修改入参）。
 * Windows 路径大小写不敏感，用同一规则去重，避免 D:\a 与 d:\A 出现两条。
 */
export function upsertRecent(
  list: RecentWorkspace[],
  entry: RecentWorkspace,
  max = MAX_RECENT
): RecentWorkspace[] {
  const samePath = (a: string, b: string): boolean =>
    process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b

  return [entry, ...list.filter((r) => !samePath(r.path, entry.path))].slice(0, max)
}
