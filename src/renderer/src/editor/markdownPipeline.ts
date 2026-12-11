import MarkdownIt from 'markdown-it'
import taskLists from 'markdown-it-task-lists'
import footnote from 'markdown-it-footnote'
import hljs from 'highlight.js/lib/common'
import { orbitUrl, splitImageTarget } from './assets'
import { renderMath } from './math'
import { slugify } from './slug'
import { sanitizeHtml } from './sanitize'
import { renderMermaid } from './mermaidRender'
import { codeBlockOptions, lineNumbersText } from './codeBlockOptions'
import { langLabel } from './codeLanguages'
import { checkCode, issueTitle } from './codeAssist'

/**
 * 分屏预览的整篇渲染管线。
 *
 * 和实时预览的分工：实时预览（CM6 装饰）只负责"就地好看"，整篇语义渲染
 * （脚注、任务列表、代码高亮、Mermaid、标题锚点）统一在这里做一份，
 * 避免两套规则各写一遍、结果对不上。
 */
const md = new MarkdownIt({ html: true, linkify: true, breaks: false })

// 任务列表渲染成只读复选框：分屏是预览，写回由左侧编辑器负责
md.use(taskLists, { enabled: false, label: true, labelAfter: true })
md.use(footnote)

/** 去掉行内 Markdown 标记，只留纯文字，用来生成标题锚点 */
function plainText(content: string): string {
  return String(content ?? '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .trim()
}

// 1) 标题加 id：手写目录的 `#锚点` 靠它定位
md.core.ruler.push('orbit-headings', (state) => {
  const tokens = state.tokens
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'heading_open') continue
    const inline = tokens[i + 1]
    tokens[i].attrSet('id', slugify(plainText(inline?.type === 'inline' ? inline.content : '')))
  }
})

// 2) 图片地址改写成 orbit-asset://，并支持 `图.png|300` 这类宽度写法
md.core.ruler.push('orbit-images', (state) => {
  const baseDir = String((state.env as { baseDir?: string } | undefined)?.baseDir ?? '')
  for (const token of state.tokens) {
    if (token.type !== 'inline' || !token.children) continue
    for (const child of token.children) {
      if (child.type !== 'image') continue
      const { src, width } = splitImageTarget(String(child.attrGet('src') ?? ''))
      child.attrSet('src', orbitUrl(src, baseDir))
      if (width) child.attrSet('width', String(width))
    }
  }
})

// 3) Callout：`> [!note] 标题` 整段渲染成带色块的提示框。
// 做法是在 blockquote 外面套一层 div，而不是自己解析块结构：
// 正文仍然按引用块解析（里面有列表/代码都没问题），只是视觉上由 CSS 抹掉引用样式。
md.core.ruler.push('orbit-callouts', (state) => {
  const tokens = state.tokens
  const stack: number[] = []

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]

    if (token.type === 'blockquote_open') {
      stack.push(i)
      // 引用里的第一段文字就是标记所在行；往前找几个 token 就够（中间通常隔一个 paragraph_open）
      let inline: (typeof tokens)[number] | null = null
      for (let k = i + 1; k < Math.min(i + 4, tokens.length); k++) {
        if (tokens[k].type === 'inline') {
          inline = tokens[k]
          break
        }
      }
      const found = inline
      const match = found ? /^\[!(\w+)\][+-]?\s*/.exec(found.content) : null

      if (match && found) {
        const type = match[1].toLowerCase()
        token.meta = { callout: type }
        found.content = found.content.slice(match[0].length)
        // 已经解析好的子节点也要把标记去掉，否则标记还会显示出来
        const first = found.children?.[0]
        if (first && first.type === 'text') first.content = first.content.replace(/^\[!\w+\][+-]?\s*/, '')
      }
      continue
    }

    if (token.type === 'blockquote_close') {
      const openIndex = stack.pop()
      const open = openIndex === undefined ? null : tokens[openIndex]
      if (open?.meta?.callout) token.meta = { calloutClose: open.meta.callout }
    }
  }
})

// markdown-it 默认并没有给 blockquote_open/close 定义规则（走 renderToken 兜底），
// 所以这里必须自己调 self.renderToken，不能去取 rules.blockquote_open。
md.renderer.rules.blockquote_open = (tokens, idx, options, _env, self) => {
  const type = tokens[idx].meta?.callout
  if (!type) return self.renderToken(tokens, idx, options)
  return `<div class="md-callout md-callout-${md.utils.escapeHtml(String(type))}">`
}

md.renderer.rules.blockquote_close = (tokens, idx, options, _env, self) => {
  if (!tokens[idx].meta?.calloutClose) return self.renderToken(tokens, idx, options)
  return '</div>'
}

// 4) 数学公式：行内 `$…$`、块级 `$$…$$`
/** 规则签名直接从 ruler 推出来，省得依赖 markdown-it 的内部类型导出 */
type InlineRule = Parameters<typeof md.inline.ruler.push>[1]
type BlockRule = Parameters<typeof md.block.ruler.before>[2]

// 行内高亮：markdown-it 默认不认识 `==文字==`，编辑器源码装饰却早就按它渲染了。
// 这里补一条行内规则，让表格单元格、分屏预览和导出 HTML 都走同一套语义。
const orbitHighlight: InlineRule = (state, silent) => {
  const start = state.pos
  if (!state.src.startsWith('==', start)) return false
  if (start > 0 && state.src[start - 1] === '\\') return false

  const contentStart = start + 2
  let close = state.src.indexOf('==', contentStart)
  while (close !== -1) {
    if (close + 2 <= state.posMax && state.src[close - 1] !== '\\') break
    close = state.src.indexOf('==', close + 2)
  }
  if (close === -1 || close + 2 > state.posMax || close === contentStart) return false

  const content = state.src.slice(contentStart, close)
  if (!content.trim() || content.includes('\n')) return false
  if (silent) return true

  state.push('mark_open', 'mark', 1)
  // 内容递归解析：高亮里还能继续写粗体、链接、行内代码等
  state.md.inline.parse(content, state.md, state.env, state.tokens)
  state.push('mark_close', 'mark', -1)
  state.pos = close + 2
  return true
}
md.inline.ruler.before('text', 'orbit-highlight', orbitHighlight)

const mathInline: InlineRule = (state, silent) => {
  const start = state.pos
  if (state.src[start] !== '$') return false
  // `$` 后面紧跟空白通常是金额（"$5 和 $6"），不当公式
  const next = state.src[start + 1]
  if (!next || /\s/.test(next)) return false

  let cursor = start + 1
  let found = -1
  while (cursor < state.posMax) {
    cursor = state.src.indexOf('$', cursor)
    if (cursor === -1) break
    if (state.src[cursor - 1] === '\\') {
      cursor += 1
      continue
    }
    found = cursor
    break
  }
  if (found === -1) return false

  const content = state.src.slice(start + 1, found)
  if (!content.trim() || /\s$/.test(content)) return false

  if (!silent) {
    const token = state.push('math_inline', 'math', 0)
    token.content = content
  }
  state.pos = found + 1
  return true
}

const mathBlock: BlockRule = (state, startLine, endLine, silent) => {
  const begin = state.bMarks[startLine] + state.tShift[startLine]
  const max = state.eMarks[startLine]
  if (state.src.slice(begin, max).trimStart().slice(0, 2) !== '$$') return false
  if (silent) return true

  const firstLine = state.src.slice(begin, max)
  const afterOpen = firstLine.slice(firstLine.indexOf('$$') + 2)

  let content = ''
  let nextLine = startLine

  if (afterOpen.trimEnd().endsWith('$$') && afterOpen.trim().length > 2) {
    // 单行写法：$$ x = 1 $$
    content = afterOpen.trim().replace(/\$\$$/, '')
  } else {
    const parts: string[] = []
    if (afterOpen.trim()) parts.push(afterOpen.trim())
    nextLine = startLine + 1
    let closed = false
    while (nextLine < endLine) {
      const lineStart = state.bMarks[nextLine] + state.tShift[nextLine]
      const lineEnd = state.eMarks[nextLine]
      const text = state.src.slice(lineStart, lineEnd)
      const closeAt = text.indexOf('$$')
      if (closeAt !== -1) {
        parts.push(text.slice(0, closeAt))
        closed = true
        break
      }
      parts.push(text)
      nextLine += 1
    }
    // 没闭合就不算公式块，交回段落处理，避免把后文全吃掉
    if (!closed) return false
    content = parts.join('\n')
  }

  const token = state.push('math_block', 'math', 0)
  token.block = true
  token.content = content
  token.map = [startLine, nextLine + 1]
  state.line = nextLine + 1
  return true
}

md.inline.ruler.after('escape', 'math_inline', mathInline)
md.block.ruler.before('fence', 'math_block', mathBlock, {
  alt: ['paragraph', 'reference', 'blockquote', 'list']
})
md.renderer.rules.math_inline = (tokens, idx) => renderMath(tokens[idx].content, false)
md.renderer.rules.math_block = (tokens, idx) => `<div class="md-math-block">${renderMath(tokens[idx].content, true)}</div>`

// 5) 标签 `#项目/子项`：渲染成可点击的胶囊
const tagInline: InlineRule = (state, silent) => {
  const start = state.pos
  if (state.src[start] !== '#') return false
  // 前面必须是行首或空白，避免把 URL 锚点、C#、颜色值当成标签
  if (start > 0 && !/[\s(（[>]/.test(state.src[start - 1])) return false

  const match = /^#([\p{L}\p{N}_/-]{1,40})/u.exec(state.src.slice(start, state.posMax))
  if (!match) return false
  // 纯数字不是标签（`#123` 更像编号）
  if (!/\p{L}/u.test(match[1])) return false

  if (!silent) {
    const token = state.push('md_tag', 'span', 0)
    token.content = match[1]
  }
  state.pos = start + match[0].length
  return true
}

md.inline.ruler.before('link', 'md_tag', tagInline)
md.renderer.rules.md_tag = (tokens, idx) => {
  const name = tokens[idx].content
  const safe = md.utils.escapeHtml(name)
  return `<span class="md-tag" data-tag="${safe}">#${safe}</span>`
}

// 6) 围栏代码块：mermaid 出图，其余语言做语法高亮，
// 头部带语言按钮（可切换）和复制按钮，校验小球浮在代码块右下角
/** 代码块外壳：头部操作条 + 与实时预览一致的灰底 */
function codeBlock(lang: string, innerHtml: string, raw: string, fenceLine = 0): string {
  const data = md.utils.escapeHtml(raw)
  const cls = lang ? `language-${md.utils.escapeHtml(lang)}` : 'language-text'
  // 行号列放在 <code> 之外：正文文本仍是源码逐字内容，复制按钮也不会把行号带进去
  const gutter = codeBlockOptions.showLineNumbers
    ? `<span class="md-code-lines" aria-hidden="true">${lineNumbersText(raw)}</span>`
    : ''
  const issues = checkCode(raw, lang)
  const checkText = issues.length ? `⚠ ${issues.length}` : '✓'
  const checkTitle = issues.length ? issueTitle(issues) : '没有发现基础语法问题'
  const check =
    `<span class="md-code-check${issues.length ? ' has-issue' : ''}" ` +
    `title="${md.utils.escapeHtml(checkTitle)}">${checkText}</span>`
  const langBtn =
    `<button type="button" class="md-lang" data-lang="${md.utils.escapeHtml(lang)}" data-fence-line="${fenceLine}" ` +
    `title="点击修改代码语言">${md.utils.escapeHtml(langLabel(lang))} <span class="md-lang-caret">▾</span></button>`
  const head = `<div class="md-code-head">${langBtn}` +
    `<button type="button" class="md-copy" data-code="${data}">复制</button></div>`
  return (
    `<div class="md-code-wrap">${head}` +
    `<pre class="md-code${codeBlockOptions.showLineNumbers ? ' has-lines' : ''}">${gutter}` +
    `<code class="hljs ${cls}">${innerHtml}</code></pre>${check}</div>`
  )
}

/** 无语言标识时用设置里的默认语言；text 仍走纯文本，不高亮 */
function effectiveLang(lang: string): string {
  return lang || (codeBlockOptions.defaultLang === 'text' ? '' : codeBlockOptions.defaultLang)
}

md.renderer.rules.fence = (tokens, idx, _options, env) => {
  const token = tokens[idx]
  const lang = (token.info ?? '').trim().split(/\s+/)[0].toLowerCase()
  // 分屏预览会先切掉 frontmatter，token.map 的行号要加回这段偏移才能对上源码
  const offset = Number((env as { lineOffset?: number } | undefined)?.lineOffset ?? 0)
  const fenceLine = (token.map?.[0] ?? 0) + offset + 1

  if (lang === 'mermaid') {
    // 先放占位 div：Mermaid 是异步渲染的，等 HTML 上屏后再替换成 SVG
    const source = md.utils.escapeHtml(token.content)
    return `<div class="md-mermaid" data-mermaid="${source}">${source}</div>`
  }

  const useLang = effectiveLang(lang)
  if (useLang && hljs.getLanguage(useLang)) {
    try {
      const html = hljs.highlight(token.content, { language: useLang, ignoreIllegals: true }).value
      // 标签显示围栏里真正写的语言（默认语言只是着色兜底，不该被当成源码标识）
      return codeBlock(lang, html, token.content, fenceLine)
    } catch {
      // 高亮失败就退回纯文本，不阻塞渲染
    }
  }

  return codeBlock(lang, md.utils.escapeHtml(token.content), token.content, fenceLine)
}

/**
 * 渲染一小段"行内" Markdown（表格单元格、图片 alt 这类场景用）。
 * 参数 text：单元格里的原始文字，可能带 **粗体**、`代码`、$公式$、#标签；
 * 参数 baseDir：笔记所在目录，单元格里的相对图片路径要靠它解析（MD-016）。
 * 走同一套管线，保证表格里的文字样式和正文完全一致。
 */
export function renderInline(text: string, baseDir = ''): string {
  return sanitizeHtml(md.renderInline(String(text ?? ''), { baseDir }))
}

/**
 * 渲染整篇 Markdown。
 * 参数 text：去掉 frontmatter 后的正文；
 * 参数 baseDir：笔记所在目录，用于解析相对图片路径；
 * 参数 lineOffset：正文在原文里从第几行开始，用来把代码围栏行号还原给语言按钮。
 * 返回：已净化的 HTML。
 */
export function renderMarkdown(text: string, baseDir = '', lineOffset = 0): string {
  return sanitizeHtml(md.render(text, { baseDir, lineOffset }))
}

/**
 * 把容器里的 Mermaid 占位块替换成真实 SVG。
 * 参数 container：刚刚写入渲染结果的预览容器。
 * 渲染是异步的，完成后会再检查节点是否还在（用户可能已经重新渲染，旧节点会被丢弃）。
 */
export async function hydrateMermaid(container: HTMLElement): Promise<void> {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>('.md-mermaid[data-mermaid]'))
  for (const node of nodes) {
    const source = node.dataset.mermaid ?? ''
    if (!source || node.dataset.rendered === '1') continue
    const svg = await renderMermaid(source)
    if (!node.isConnected) continue
    node.dataset.rendered = '1'
    node.innerHTML = svg
  }
}
