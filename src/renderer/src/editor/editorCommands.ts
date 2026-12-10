import { EditorSelection, type ChangeSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

/** 当前选区；没有选中时 from === to */
export function selectedRange(view: EditorView): { from: number; to: number; text: string } {
  const { from, to } = view.state.selection.main
  return { from, to, text: view.state.sliceDoc(from, to) }
}

/** 替换一段文档，并把光标放到替换后的文本上 */
export function replaceRange(
  view: EditorView,
  from: number,
  to: number,
  insert: string,
  select?: { from: number; to: number }
): void {
  const anchor = select ? from + select.from : from + insert.length
  const head = select ? from + select.to : anchor
  view.dispatch({
    changes: { from, to, insert },
    selection: EditorSelection.range(anchor, head),
    scrollIntoView: true
  })
  view.focus()
}

/** 在光标处插入文本；没有选区时直接插入，有选区时替换选区 */
export function insertSnippet(view: EditorView, snippet: string, placeholder = ''): void {
  const { from, to } = selectedRange(view)
  const at = placeholder ? snippet.indexOf(placeholder) : -1
  const select = at >= 0 ? { from: at, to: at + placeholder.length } : undefined
  replaceRange(view, from, to, snippet, select)
}

/** 用 before/after 包住选区；没选中时插入占位文字并选中它 */
export function wrapSelection(
  view: EditorView,
  before: string,
  after: string,
  placeholder = '文字'
): void {
  const { from, to, text } = selectedRange(view)
  const body = text || placeholder
  replaceRange(view, from, to, before + body + after, {
    from: before.length,
    to: before.length + body.length
  })
}

/** 当前选区覆盖到的行范围（至少一行） */
function lineBounds(view: EditorView): { from: number; to: number } {
  const { from, to } = view.state.selection.main
  const first = view.state.doc.lineAt(from)
  const last = view.state.doc.lineAt(to === from ? from : to - 1)
  return { from: first.from, to: last.to }
}

/** 去掉行首的标题 / 引用 / 列表 / 任务前缀 */
function stripBlockPrefix(line: string): string {
  return line.replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/, '')
}

/**
 * 把当前行（或选中的多行）改成某个块类型。
 * 纯文本块只去掉前缀；其它类型按用户选的层级重新加前缀。
 */
export function setBlock(view: EditorView, kind: string): void {
  const { from, to } = lineBounds(view)
  const original = view.state.sliceDoc(from, to)
  const lines = original.split(/\r?\n/)

  if (kind === 'code' || kind === 'math') {
    const fence = kind === 'code' ? '```' : '$$'
    const body = lines.map(stripBlockPrefix).join('\n')
    insertSnippet(view, `\n${fence}\n${body || '内容'}\n${fence}\n`, '内容')
    return
  }

  if (kind === 'hr') {
    insertSnippet(view, '\n---\n')
    return
  }

  const mapped = lines.map((line) => {
    const text = stripBlockPrefix(line)
    switch (kind) {
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return `${'#'.repeat(Number(kind[1]))} ${text}`
      case 'quote':
        return `> ${text}`
      case 'list':
        return `- ${text}`
      case 'task':
        return `- [ ] ${text}`
      default:
        return text
    }
  })

  const insert = mapped.join('\n')
  view.dispatch({
    changes: { from, to, insert },
    selection: EditorSelection.range(from, from + insert.length),
    scrollIntoView: true
  })
  view.focus()
}

/** 清除选区里的常见行内 Markdown 标记 */
export function clearInline(view: EditorView): void {
  const { from, to, text } = selectedRange(view)
  const clean = text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1')
    .replace(/==([^=]+)==/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/<\/?(?:sup|sub|mark)>/g, '')
  if (clean !== text) replaceRange(view, from, to, clean)
}

/** 把剪贴板里的 HTML 粗略转成 Markdown；覆盖最常见的富文本标签 */
export function htmlToMarkdownLite(html: string): string {
  if (!html) return ''
  if (typeof DOMParser === 'undefined') return html.replace(/<[^>]+>/g, '')
  const doc = new DOMParser().parseFromString(html, 'text/html')

  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
    if (node.nodeType !== Node.ELEMENT_NODE) return ''
    const el = node as HTMLElement
    const tag = el.tagName.toLowerCase()
    const inner = Array.from(el.childNodes).map(walk).join('')
    switch (tag) {
      case 'br':
        return '\n'
      case 'p':
      case 'div':
        return `${inner}\n`
      case 'strong':
      case 'b':
        return `**${inner}**`
      case 'em':
      case 'i':
        return `*${inner}*`
      case 'code':
        return `\`${inner}\``
      case 'a':
        return `[${inner}](${el.getAttribute('href') || ''})`
      case 'img':
        return `![${el.getAttribute('alt') || ''}](${el.getAttribute('src') || ''})`
      case 'li':
        return `- ${inner}\n`
      default:
        return inner
    }
  }

  return walk(doc.body).replace(/\n{3,}/g, '\n\n').trim()
}

/** 去掉 Markdown 语法，只保留可读文字 */
export function markdownToPlain(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/^```[^\n]*\n?|```$/g, ''))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/gm, '')
    .replace(/[*_~`=]/g, '')
    .trim()
}

/** 给一批行加同一个前缀（右键菜单里的块操作直接用它） */
export function prefixLines(view: EditorView, prefix: string): void {
  const { from, to } = lineBounds(view)
  const lines = view.state.sliceDoc(from, to).split(/\r?\n/)
  const insert = lines.map((line) => `${prefix}${stripBlockPrefix(line)}`).join('\n')
  const changes: ChangeSpec = { from, to, insert }
  view.dispatch({ changes, selection: EditorSelection.range(from, from + insert.length) })
  view.focus()
}
