import katex from 'katex'

/**
 * KaTeX 渲染外壳。
 *
 * 为什么要单独一层：实时预览和分屏预览都要渲染公式，两边共用同一份结果；
 * 而且公式通常很短、重复出现（同一个笔记反复重渲染），做一层缓存能明显省掉
 * 每次按键都重新排版的开销。
 */
const cache = new Map<string, string>()

/** 最多缓存这么多条，超过就整体清空（笔记里公式不会多到需要 LRU） */
const MAX_CACHE = 500

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * 把 LaTeX 源码渲染成 HTML 片段。
 * 参数 tex：`$…$` 或 `$$…$$` 之间的内容（不含定界符）；
 * 参数 displayMode：true 表示块级公式（居中独占一行）。
 * 语法错误不抛异常，交给 KaTeX 自己渲染成红色错误文本，避免整篇预览挂掉。
 */
export function renderMath(tex: string, displayMode: boolean): string {
  const source = String(tex ?? '').trim()
  if (!source) return ''

  const key = `${displayMode ? 'B' : 'I'}:${source}`
  const cached = cache.get(key)
  if (cached) return cached

  let html: string
  try {
    html = katex.renderToString(source, {
      displayMode,
      throwOnError: false,
      // 用 html 输出而不是 mathml，体积小一半，Electron 里渲染也稳定
      output: 'html',
      maxSize: 30
    })
  } catch {
    html = `<code class="md-math-error">${escapeHtml(source)}</code>`
  }

  if (cache.size > MAX_CACHE) cache.clear()
  cache.set(key, html)
  return html
}
