/**
 * 标题锚点工具。
 *
 * 为什么单独抽出来：手写目录里的 `[标题](#锚点)` 来自不同工具——
 * Typora 会去掉标点（`考点三、模型计算…` → `考点三模型计算…`），
 * GitHub/Pandoc 会把空格换成 `-` 并小写，有人干脆直接写中文原文。
 * 这三类锚点必须能落到同一个标题上，所以「生成 slug」与「宽松比对 key」都放这里，
 * 大纲、分屏预览的 heading id、跳转逻辑共用同一套规则。
 */

/** 标题里不该进入锚点的字符：Markdown 标记 + 中英文标点 */
const STRIP = /[`*_{}[\]()#+\-.!~"'“”‘’、，。：；？！（）《》〈〉【】「」『』…·—–|\\/]/g

/** 生成锚点 slug：去标点、小写、空白转 `-` */
export function slugify(text: string): string {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(STRIP, '')
    .trim()
    .replace(/\s+/g, '-')
}

/**
 * 宽松比对 key：去掉全部空白与标点。
 * 用来兜住「两边只是一边带标点、一边不带」这类差异。
 */
export function normalizeKey(text: string): string {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(STRIP, '')
    .replace(/\s+/g, '')
}
