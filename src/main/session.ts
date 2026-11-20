/**
 * 当前会话的工作区根目录。
 * 单独放一个小模块，避免 notes 与 workspace 互相 import 造成循环依赖。
 */
let root: string | null = null

export function setSessionRoot(next: string | null): void {
  root = next
}

export function getSessionRoot(): string {
  if (!root) throw new Error('还没有打开工作区')
  return root
}

export function hasSessionRoot(): boolean {
  return root !== null
}
