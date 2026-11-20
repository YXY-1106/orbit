import { createHash } from 'crypto'

/**
 * 记住自己写过的文件内容（路径 + 内容哈希）。
 * 文件监听器收到事件时先比对：命中说明是应用刚写的，直接丢弃，
 * 否则外部编辑器/AI 的改动会被自己的保存触发成一次无意义的刷新（需求 A08）。
 */
const recent = new Map<string, { hash: string; expires: number }>()

const TTL_MS = 5000

function sha1(text: string): string {
  return createHash('sha1').update(text, 'utf8').digest('hex')
}

export function rememberWrite(absPath: string, content: string): void {
  recent.set(absPath.toLowerCase(), { hash: sha1(content), expires: Date.now() + TTL_MS })
}

export function isSelfWrite(absPath: string, content: string): boolean {
  const key = absPath.toLowerCase()
  const hit = recent.get(key)
  if (!hit) return false
  if (Date.now() > hit.expires) {
    recent.delete(key)
    return false
  }
  return hit.hash === sha1(content)
}
