import { randomBytes } from 'crypto'

/**
 * 生成 8 位 base36 稳定 ID。
 * 笔记的 frontmatter 用它做身份，改名/移动不断关联（需求 A14）。
 */
export function genId(length = 8): string {
  let n = BigInt('0x' + randomBytes(8).toString('hex'))
  const chars = '0123456789abcdefghijklmnopqrstuvwxyz'
  let out = ''
  while (n > 0n) {
    out = chars[Number(n % 36n)] + out
    n /= 36n
  }
  return out.padStart(length, '0').slice(-length)
}

/** 新建笔记的初始内容：frontmatter 带 type/id/title/created */
export function newNoteContent(title: string): string {
  const safeTitle = title.replace(/[\r\n]+/g, ' ').trim() || '未命名'
  return [
    '---',
    'type: Note',
    `id: ${genId()}`,
    `title: ${safeTitle}`,
    `created: ${new Date().toISOString()}`,
    '---',
    '',
    `# ${safeTitle}`,
    ''
  ].join('\n')
}
