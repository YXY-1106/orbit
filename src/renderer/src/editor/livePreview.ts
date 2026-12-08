import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import { StateField, type EditorState, type Range, type Text } from '@codemirror/state'
import hljs from 'highlight.js/lib/common'
import { dirOf, orbitUrl, splitImageTarget } from './assets'
import { sanitizeHtml } from './sanitize'
import { renderMermaid } from './mermaidRender'
import { renderMath } from './math'
import { renderInline } from './markdownPipeline'

/**
 * 实时预览：Obsidian 式的「同一块编辑器 + 装饰」。
 * 源码仍是唯一内容，输入永远落到 Markdown 上；这里只负责把标题放大、
 * 标记淡化、图片内嵌、复选框变成可点控件、frontmatter 折叠成一条。
 */
export interface LivePreviewOptions {
  /** 当前笔记相对路径，用来算图片相对位置 */
  noteRel: string
  /** frontmatter 折叠条被点击时切到源码模式 */
  onOpenFrontmatter: () => void
  /** PDF 卡片点「打开」时切到只读标签页 */
  onOpenFile: (relPath: string) => void
  /** 双击图片时放大查看；单击仍然是把光标放进语法里编辑 */
  onZoomImage: (src: string, alt: string) => void
  /** 表格单元格里的链接点击（单元格渲染成 HTML 后，装饰层的点击处理管不到） */
  onOpenHref: (href: string) => void
}

const previewTheme = EditorView.theme({
  // 字体与行高由 MarkdownEditor 的 fontCompartment 按模式切换，这里不再重复设置：
  // 同一属性出现在两份主题里时，style-mod 会生成特异性相同的两条规则，谁生效取决于注入顺序。
  '& .cm-content': { maxWidth: 'var(--md-content-w)', margin: '0 auto', padding: '0' },
  '.cm-gutters': { display: 'none', background: 'transparent', border: 'none' },
  '.cm-activeLine': { background: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor': { borderLeftColor: 'var(--ink)', borderLeftWidth: '1.5px' },
  '.cm-selectionBackground, & ::selection': { background: '#e3e7ec !important' },

  // 标题的上下留白用 padding 表达（CM6 里 margin 不参与行高测量，会点错位置）
  '.cm-lp-h1': { padding: '22px 0 8px', fontSize: 'var(--md-h1)', fontWeight: '600', lineHeight: '1.4', textDecoration: 'none'},
  '.cm-lp-h2': { padding: '20px 0 8px', fontSize: 'var(--md-h2)', fontWeight: '600', lineHeight: '1.45', textDecoration: 'none', borderBottom: '1px solid var(--line-soft)'},
  '.cm-lp-h3': { padding: '16px 0 6px', fontSize: 'var(--md-h3)', fontWeight: '600', lineHeight: '1.5', textDecoration: 'none'},
  '.cm-lp-h4': { padding: '12px 0 4px', fontSize: 'var(--md-h4)', fontWeight: '600', textDecoration: 'none'},
  '.cm-lp-h5': { padding: '10px 0 3px', fontSize: '14px', fontWeight: '600', textDecoration: 'none'},
  '.cm-lp-h6': { padding: '3px 0 1px', fontSize: '13.5px', fontWeight: '600', color: 'var(--ink-2)', textDecoration: 'none'},

  // 默认语法高亮会给标题加下划线，这里连标题里的子元素一起清掉
  '.cm-lp-h1 *, .cm-lp-h2 *, .cm-lp-h3 *, .cm-lp-h4 *, .cm-lp-h5 *, .cm-lp-h6 *': {
    textDecoration: 'none'
  },
  '.cm-lp-wikilink': {
    color: 'var(--ink)',
    borderBottom: '1px dashed var(--ink-4)',
    cursor: 'pointer'
  },
  '.cm-lp-highlight': { background: '#e9edf1', borderRadius: '3px', padding: '0 1px' },
  '.cm-lp-flash': { borderLeft: '2px solid var(--ink-4)', paddingLeft: '10px' },
  '.cm-lp-flash-sep': { color: 'var(--ink-4)' },
  '.cm-lp-table': { position: 'relative', margin: '10px 0 14px', overflowX: 'auto' },
  // 表格悬停工具条：默认淡出，鼠标进表格才出现
  '.cm-lp-table-bar': {
    position: 'absolute',
    top: '-9px',
    right: '0',
    display: 'flex',
    gap: '4px',
    opacity: '0',
    transition: 'opacity .14s',
    zIndex: '2'
  },
  '.cm-lp-table:hover .cm-lp-table-bar': { opacity: '1' },
  '.cm-lp-table-bar button': {
    height: '20px',
    padding: '0 7px',
    border: '1px solid var(--line)',
    borderRadius: '5px',
    background: 'var(--paper)',
    color: 'var(--ink-3)',
    fontSize: '11px',
    fontFamily: 'var(--font-sans)',
    cursor: 'pointer',
    whiteSpace: 'nowrap'
  },
  '.cm-lp-table-bar button:hover': { borderColor: 'var(--ink)', color: 'var(--ink)' },
  '.cm-lp-table table': { borderCollapse: 'collapse', width: '100%', fontSize: '13px' },
  '.cm-lp-table th, .cm-lp-table td': { border: '1px solid var(--line)', padding: '6px 10px' },
  '.cm-lp-table th': { background: 'var(--hover)', fontWeight: '600' },
  '.cm-lp-link': {
    color: 'var(--ink)',
    textDecoration: 'underline',
    textDecorationColor: 'var(--ink-4)',
    textUnderlineOffset: '3px',
    cursor: 'pointer'
  },
  '.cm-lp-bullet': { color: 'var(--ink-3)', paddingRight: '6px' },
  // 有序列表标记：定宽 + 等宽数字，1. 和 10. 才对得齐
  '.cm-lp-ol': {
    display: 'inline-block',
    minWidth: '1.7em',
    color: 'var(--ink-2)',
    fontVariantNumeric: 'tabular-nums',
    paddingRight: '4px'
  },
  // 空行：默认会按 1.85 行高留出一大块白，压成阅读模式的段间距
  '.cm-lp-blank': { height: 'var(--md-gap)', lineHeight: '0', fontSize: '0', padding: '0' },
  '.cm-lp-strike': { textDecoration: 'line-through', color: 'var(--ink-3)' },
  '.cm-lp-fnref': {
    color: 'var(--ink-2)',
    fontSize: '0.75em',
    verticalAlign: 'super',
    cursor: 'pointer'
  },
  '.cm-lp-fn-def': { fontSize: '12.5px', color: 'var(--ink-3)', paddingTop: '4px' },
  '.cm-lp-fn-mark': { color: 'var(--ink-3)', paddingRight: '4px' },
  '.cm-lp-quote': { borderLeft: '2px solid var(--line)', paddingLeft: '12px', color: 'var(--ink-3)' },
  '.cm-lp-hr': { display: 'block', borderTop: '1px solid var(--line)', margin: '14px 0' },
  '.cm-lp-pdf-card': {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    padding: '9px 12px',
    margin: '10px 0',
    border: '1px solid var(--line)',
    borderRadius: '8px',
    background: 'var(--hover)',
    fontFamily: 'var(--font-sans)',
    fontSize: '12.5px'
  },
  '.cm-lp-pdf-card .nm': { flex: '1', color: 'var(--ink-2)' },
  '.cm-lp-pdf-card button': {
    height: '24px',
    padding: '0 10px',
    border: '1px solid var(--line)',
    borderRadius: '5px',
    background: 'var(--paper)',
    color: 'var(--ink-2)',
    cursor: 'pointer',
    fontFamily: 'var(--font-sans)',
    fontSize: '11.5px'
  },
  '.cm-lp-pdf-card button:hover': { borderColor: 'var(--ink)', color: 'var(--ink)' },
  '.cm-lp-strong': { fontWeight: '600' },
  '.cm-lp-em': { fontStyle: 'italic' },
  '.cm-lp-code': {
    fontFamily: 'var(--font-mono)',
    background: 'var(--line-soft)',
    padding: '1px 4px',
    borderRadius: '3px',
    fontSize: '12.5px'
  },
  '.cm-lp-task-done': { color: 'var(--ink-3)', textDecoration: 'line-through' },
  '.cm-lp-check': {
    width: '14px',
    height: '14px',
    verticalAlign: 'middle',
    marginRight: '7px',
    accentColor: 'var(--ink)',
    cursor: 'pointer'
  },
  '.cm-lp-img': { maxWidth: '100%', borderRadius: '8px', margin: '6px 0', display: 'block' },
  // Mermaid 图：宽度跟随内容区，过高时横向滚动
  '.cm-lp-mermaid': { margin: '12px 0', overflowX: 'auto', textAlign: 'center' },
  '.cm-lp-mermaid svg': { maxWidth: '100%', height: 'auto' },
  '.cm-lp-mermaid-loading': { color: 'var(--ink-4)', fontSize: '12px', fontFamily: 'var(--font-sans)' },
  '.cm-lp-mermaid-error': {
    padding: '8px 12px',
    border: '1px dashed var(--ink-4)',
    borderRadius: '6px',
    color: 'var(--ink-3)',
    fontSize: '12px',
    fontFamily: 'var(--font-sans)',
    whiteSpace: 'pre-wrap'
  },
  '.cm-lp-inline-html': { margin: '0 1px' },
  // 标签胶囊 #tag
  '.cm-lp-tag': {
    display: 'inline-block',
    padding: '0 6px',
    borderRadius: '4px',
    background: 'var(--hover)',
    border: '1px solid var(--line)',
    color: 'var(--ink-2)',
    fontSize: '12px',
    lineHeight: '18px',
    cursor: 'pointer'
  },
  // Callout：用内阴影画左侧色条，避免 margin 打乱行高测量
  '.cm-lp-callout': {
    paddingLeft: '14px',
    boxShadow: 'inset 3px 0 0 var(--ink-4)',
    background: '#fafbfc'
  },
  '.cm-lp-callout-note, .cm-lp-callout-info': {
    paddingLeft: '14px',
    boxShadow: 'inset 3px 0 0 #6b9bd2',
    background: '#f2f7fc'
  },
  '.cm-lp-callout-tip, .cm-lp-callout-success': {
    paddingLeft: '14px',
    boxShadow: 'inset 3px 0 0 #4f9c72',
    background: '#f1f9f4'
  },
  '.cm-lp-callout-warning, .cm-lp-callout-caution': {
    paddingLeft: '14px',
    boxShadow: 'inset 3px 0 0 #d8a53a',
    background: '#fdf8ec'
  },
  '.cm-lp-callout-danger, .cm-lp-callout-error, .cm-lp-callout-bug': {
    paddingLeft: '14px',
    boxShadow: 'inset 3px 0 0 #cf6b6b',
    background: '#fdf1f1'
  },
  '.cm-lp-callout-badge': {
    display: 'inline-block',
    marginRight: '6px',
    padding: '0 6px',
    borderRadius: '4px',
    background: 'rgba(10, 15, 22, 0.06)',
    color: 'var(--ink-2)',
    fontSize: '11px',
    fontFamily: 'var(--font-sans)',
    verticalAlign: '1px'
  },
  // 公式
  '.cm-lp-math-block': { display: 'block', margin: '10px 0', overflowX: 'auto', overflowY: 'hidden' },
  '.cm-lp-math-error': { color: 'var(--ink-3)', fontFamily: 'var(--font-mono)' },
  // 代码块右上角的复制按钮：默认淡出，悬停整块时出现
  '.cm-lp-fm-hidden': { height: '0', lineHeight: '0', fontSize: '0', padding: '0', margin: '0', overflow: 'hidden' },
  '.cm-lp-fm': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: '11px',
    fontFamily: 'var(--font-sans)',
    color: 'var(--ink-3)',
    border: '1px dashed var(--line)',
    borderRadius: '6px',
    padding: '5px 10px',
    margin: '2px 0 10px',
    cursor: 'pointer'
  },
  '.cm-lp-fm:hover': { color: 'var(--ink)', borderColor: 'var(--ink-4)' }
})

/** 可点击的复选框：直接改回正文里的 [ ] / [x] */
class CheckboxWidget extends WidgetType {
  constructor(
    readonly from: number,
    readonly to: number,
    readonly checked: boolean
  ) {
    super()
  }

  eq(other: CheckboxWidget): boolean {
    return other.from === this.from && other.to === this.to && other.checked === this.checked
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.className = 'cm-lp-check'
    input.checked = this.checked
    input.addEventListener('change', () => {
      view.dispatch({
        changes: { from: this.from, to: this.to, insert: this.checked ? '[ ]' : '[x]' }
      })
      view.focus()
    })
    return input
  }

  ignoreEvent(): boolean {
    return false
  }
}

/** 内嵌图片：光标不在语法内时把 ![](path) 换成真正的图片 */
class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly width: number | undefined,
    readonly zoom: (src: string, alt: string) => void
  ) {
    super()
  }

  eq(other: ImageWidget): boolean {
    return other.src === this.src && other.alt === this.alt && other.width === this.width
  }

  /** 单击仍然交给编辑器把光标放进语法里；双击才放大，避免两种意图互相抢 */
  toDOM(): HTMLElement {
    const img = document.createElement('img')
    img.src = this.src
    img.alt = this.alt
    img.className = 'cm-lp-img'
    // 不用 loading="lazy"：widget 只在视口附近才存在，懒加载反而会让图片一直停在未加载状态
    img.loading = 'eager'
    if (this.width) {
      img.setAttribute('width', String(this.width))
      img.style.width = `${this.width}px`
      img.style.maxWidth = '100%'
    }
    img.addEventListener('dblclick', (e) => {
      e.preventDefault()
      this.zoom(this.src, this.alt)
    })
    return img
  }

  ignoreEvent(): boolean {
    return false
  }
}

/** 代码围栏：整块渲染成灰底代码块，能高亮就高亮，右上角带复制 */
class CodeBlockWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly lang: string,
    readonly html: string
  ) {
    super()
  }

  eq(other: CodeBlockWidget): boolean {
    return other.code === this.code && other.lang === this.lang
  }

  toDOM(): HTMLElement {
    // 输出与分屏阅读完全相同的 class，样式见 styles/markdown-blocks.css
    const wrapper = document.createElement('div')
    wrapper.className = 'md-code-wrap'

    const copy = document.createElement('button')
    copy.type = 'button'
    copy.className = 'md-copy'
    copy.textContent = '复制'
    copy.addEventListener('mousedown', (e) => e.preventDefault())
    copy.addEventListener('click', () => {
      void navigator.clipboard.writeText(this.code)
      copy.textContent = '已复制'
      setTimeout(() => {
        copy.textContent = '复制'
      }, 1200)
    })

    const pre = document.createElement('pre')
    pre.className = 'md-code'
    const code = document.createElement('code')
    if (this.html) {
      code.className = `hljs language-${this.lang || 'text'}`
      code.innerHTML = this.html
    } else {
      code.textContent = this.code
    }

    pre.append(code)
    wrapper.append(copy, pre)
    return wrapper
  }
}

/** 块级公式 $$…$$：整块交给 KaTeX，超宽时横向滚动 */
class MathBlockWidget extends WidgetType {
  constructor(readonly html: string) {
    super()
  }

  eq(other: MathBlockWidget): boolean {
    return other.html === this.html
  }

  toDOM(): HTMLElement {
    const div = document.createElement('div')
    div.className = 'cm-lp-math-block'
    div.innerHTML = this.html
    return div
  }
}

/** 行内公式 $…$ */
class MathInlineWidget extends WidgetType {
  constructor(readonly html: string) {
    super()
  }

  eq(other: MathInlineWidget): boolean {
    return other.html === this.html
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-lp-math-inline'
    span.innerHTML = this.html
    return span
  }
}

/** Callout 的标记替换成中文徽标，比直接隐藏更能说明"这是什么框" */
const CALLOUT_LABELS: Record<string, string> = {
  note: '备注',
  info: '信息',
  tip: '提示',
  success: '成功',
  warning: '注意',
  caution: '警告',
  danger: '危险',
  error: '错误',
  bug: '缺陷',
  quote: '引用'
}

class CalloutBadgeWidget extends WidgetType {
  constructor(readonly type: string) {
    super()
  }

  eq(other: CalloutBadgeWidget): boolean {
    return other.type === this.type
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-lp-callout-badge'
    span.textContent = CALLOUT_LABELS[this.type] ?? this.type
    return span
  }
}

/** Mermaid 图：先占位，渲染完成后把 SVG 塞进去 */
class MermaidWidget extends WidgetType {
  constructor(readonly source: string) {
    super()
  }

  eq(other: MermaidWidget): boolean {
    return other.source === this.source
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-lp-mermaid'
    wrap.textContent = '正在渲染图表…'
    wrap.classList.add('cm-lp-mermaid-loading')
    void renderMermaid(this.source).then((svg) => {
      // 用户可能已经把光标移进来、widget 被销毁了
      if (!wrap.isConnected) return
      wrap.classList.remove('cm-lp-mermaid-loading')
      wrap.innerHTML = svg
    })
    return wrap
  }
}

/** HTML 块：`<div>…</div>` 之类的整块 HTML 直接按浏览器语义渲染 */
class HtmlBlockWidget extends WidgetType {
  constructor(readonly html: string) {
    super()
  }

  eq(other: HtmlBlockWidget): boolean {
    return other.html === this.html
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'md-html-block'
    wrap.innerHTML = this.html
    return wrap
  }
}

/** 行内 HTML：列表项里的 `<span style="color:red">…</span>` 走这里 */
class InlineHtmlWidget extends WidgetType {
  constructor(readonly html: string) {
    super()
  }

  eq(other: InlineHtmlWidget): boolean {
    return other.html === this.html
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-lp-inline-html'
    span.innerHTML = this.html
    return span
  }
}

/** frontmatter 折叠条 */
class FrontmatterWidget extends WidgetType {
  constructor(
    readonly fields: number,
    readonly open: () => void
  ) {
    super()
  }

  eq(other: FrontmatterWidget): boolean {
    return other.fields === this.fields
  }

  toDOM(): HTMLElement {
    const div = document.createElement('div')
    div.className = 'cm-lp-fm'
    div.textContent = `属性 · ${this.fields} 项 · 点击切换到源码`
    div.addEventListener('mousedown', (e) => {
      e.preventDefault()
      this.open()
    })
    return div
  }

  ignoreEvent(): boolean {
    return false
  }
}

function findFrontmatter(doc: Text): { from: number; to: number } | null {
  if (doc.lines < 3) return null
  if (doc.line(1).text.trim() !== '---') return null
  for (let n = 2; n <= Math.min(doc.lines, 40); n++) {
    if (doc.line(n).text.trim() === '---') return { from: 0, to: doc.line(n).to }
  }
  return null
}

/** 图片地址统一交给 orbitUrl 解析（见 editor/assets.ts），这里不再自己拼 file:// */

interface TableBlock {
  from: number
  to: number
  startLine: number
  endLine: number
  /** 原始行（表头 + 分隔行 + 数据行）：增删行列都在这些字符串上做手术 */
  rows: string[]
  /** 每行在文档里的起始偏移，用来把点击的单元格映射回源码位置 */
  lineStarts: number[]
  html: string
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim())
}

/** 把单元格矩阵拼回 Markdown 表格 */
function joinRows(rows: string[][]): string {
  return rows.map((cells) => `| ${cells.join(' | ')} |`).join('\n')
}

function renderTable(rows: string[]): string {
  const header = splitRow(rows[0])
  const delimiter = splitRow(rows[1])
  const aligns = delimiter.map((cell) => {
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    return left && right ? 'center' : right ? 'right' : left ? 'left' : ''
  })
  const alignAttr = (i: number): string =>
    aligns[i] ? ` style="text-align:${aligns[i]}"` : ''

  // 单元格按行内 Markdown 渲染：粗体、行内代码、公式、标签在表格里也能生效
  const thead = `<thead><tr>${header
    .map((cell, i) => `<th${alignAttr(i)}>${renderInline(cell)}</th>`)
    .join('')}</tr></thead>`

  const body = rows.slice(2).map((row) => {
    const cells = splitRow(row)
    return `<tr>${cells
      .map((cell, i) => `<td${alignAttr(i)}>${renderInline(cell)}</td>`)
      .join('')}</tr>`
  })
  return `<table>${thead}${body.length ? `<tbody>${body.join('')}</tbody>` : ''}</table>`
}

/** 找出可整体渲染的表格块（首行 |...|，第二行是 --- 分隔行） */
function findTableBlocks(doc: Text): TableBlock[] {
  const blocks: TableBlock[] = []
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    if (!/^\s*\|.*\|\s*$/.test(line.text)) continue
    if (n + 1 > doc.lines) continue
    const delimiter = doc.line(n + 1)
    if (!/^\s*\|?\s*:?-{3,}/.test(delimiter.text)) continue

    const rows = [line.text, delimiter.text]
    let end = n + 1
    for (let m = n + 2; m <= doc.lines; m++) {
      const next = doc.line(m)
      if (!/^\s*\|.*\|\s*$/.test(next.text)) break
      rows.push(next.text)
      end = m
    }

    const lineStarts: number[] = []
    for (let m = n; m <= end; m++) lineStarts.push(doc.line(m).from)

    blocks.push({
      from: line.from,
      to: doc.line(end).to,
      startLine: n,
      endLine: end,
      rows,
      lineStarts,
      html: renderTable(rows)
    })
    n = end
  }
  return blocks
}

/**
 * 计算某一行里第 col 个单元格在文档中的范围。
 * 参数 lineText：这一行的原始文本；lineFrom：这一行在文档里的起点；col：第几列（0 起）。
 * 找不到（列数对不上）返回 null，调用方就退回到"选中整张表格"。
 */
function cellRange(
  lineText: string,
  lineFrom: number,
  col: number
): { from: number; to: number } | null {
  const segments: { from: number; to: number }[] = []
  let cursor = lineText.indexOf('|')
  if (cursor === -1) return null

  cursor += 1
  while (cursor <= lineText.length) {
    const next = lineText.indexOf('|', cursor)
    const end = next === -1 ? lineText.length : next
    let a = cursor
    let b = end
    while (a < b && lineText[a] === ' ') a += 1
    while (b > a && lineText[b - 1] === ' ') b -= 1
    segments.push({ from: lineFrom + a, to: lineFrom + b })
    if (next === -1) break
    cursor = next + 1
  }
  return segments[col] ?? null
}

/**
 * 表格块：整块渲染成真表格，但保留"在表格上直接改"的能力。
 * - 点某个单元格：光标精确落到该单元格源码，直接打字即可改；
 * - 悬停右上角工具条：末尾加行 / 加列、删末行 / 删末列；
 * 拖拽重排行列暂不做（需要一套拖拽命中模型，收益不如上面几个动作大）。
 */
class TableWidget extends WidgetType {
  constructor(
    readonly html: string,
    readonly from: number,
    readonly to: number,
    readonly rows: string[],
    readonly lineStarts: number[],
    readonly openHref: (href: string) => void
  ) {
    super()
  }

  eq(other: TableWidget): boolean {
    return other.html === this.html && other.from === this.from && other.to === this.to
  }

  /** 增删行列：把表格当成单元格矩阵改完，再整块写回文档 */
  private applyAction(view: EditorView, action: 'addRow' | 'addCol' | 'removeRow' | 'removeCol'): void {
    const grid = this.rows.map((row) => splitRow(row))
    const columns = grid[0]?.length ?? 0

    if (action === 'addRow') {
      grid.push(new Array(columns).fill(''))
    } else if (action === 'addCol') {
      grid.forEach((cells) => cells.push(''))
    } else if (action === 'removeRow') {
      // 至少保留表头 + 分隔行
      if (grid.length > 2) grid.pop()
    } else if (columns > 1) {
      grid.forEach((cells) => cells.pop())
    }

    view.dispatch({
      changes: { from: this.from, to: this.to, insert: joinRows(grid) }
    })
    view.focus()
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-lp-table'
    wrap.innerHTML = this.html

    // 悬停工具条
    const bar = document.createElement('div')
    bar.className = 'cm-lp-table-bar'
    const actions: [string, 'addRow' | 'addCol' | 'removeRow' | 'removeCol'][] = [
      ['+ 行', 'addRow'],
      ['+ 列', 'addCol'],
      ['- 行', 'removeRow'],
      ['- 列', 'removeCol']
    ]
    for (const [label, action] of actions) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = label
      button.title = label
      button.addEventListener('mousedown', (e) => e.preventDefault())
      button.addEventListener('click', () => this.applyAction(view, action))
      bar.append(button)
    }
    wrap.append(bar)

    wrap.addEventListener('mousedown', (e) => {
      const target = e.target as HTMLElement | null

      // 单元格里的链接优先：点链接就跳，不把光标塞回表格源码
      const link = target?.closest('a')
      const href = link?.getAttribute('href') ?? ''
      if (href) {
        e.preventDefault()
        this.openHref(href)
        return
      }

      // 点在单元格上：把光标精确放到那个单元格的源码里
      const cell = target?.closest('td, th')
      const row = cell?.closest('tr')
      const table = row?.closest('table')
      if (cell && row && table) {
        e.preventDefault()
        const domRows = [...table.querySelectorAll('tr')]
        const domIndex = domRows.indexOf(row)
        // DOM 里第 0 行是表头，第 1 行起是 tbody；源码里第 0 行表头、第 1 行分隔行
        const lineIndex = domIndex === 0 ? 0 : domIndex + 1
        const text = view.state.doc.lineAt(this.lineStarts[lineIndex]).text
        const range = cellRange(text, this.lineStarts[lineIndex], [...row.children].indexOf(cell))
        view.dispatch({ selection: { anchor: range ? range.from : this.from } })
        view.focus()
        return
      }

      // 点在表格空白处：回到表格开头
      e.preventDefault()
      view.dispatch({ selection: { anchor: this.from } })
      view.focus()
    })

    return wrap
  }

  ignoreEvent(): boolean {
    return false
  }
}

class HrWidget extends WidgetType {
  toDOM(): HTMLElement {
    const div = document.createElement('div')
    div.className = 'cm-lp-hr'
    return div
  }
}

class BulletWidget extends WidgetType {
  constructor(readonly depth: number) {
    super()
  }

  eq(other: BulletWidget): boolean {
    return other.depth === this.depth
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-lp-bullet'
    span.textContent = ['•', '◦', '▪'][Math.min(this.depth, 2)]
    return span
  }
}

/** 有序列表标记：把源码里的 `1. ` 换成定宽数字，缩进和阅读模式一致 */
class OrderedMarkerWidget extends WidgetType {
  constructor(readonly label: string) {
    super()
  }

  eq(other: OrderedMarkerWidget): boolean {
    return other.label === this.label
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-lp-ol'
    span.textContent = this.label
    return span
  }
}

/** 脚注引用 [^1]：显示成上标数字，点它跳到文末定义 */
class FootnoteRefWidget extends WidgetType {
  constructor(
    readonly id: string,
    readonly jump: () => void
  ) {
    super()
  }

  eq(other: FootnoteRefWidget): boolean {
    return other.id === this.id
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-lp-fnref'
    span.textContent = this.id
    span.addEventListener('mousedown', (e) => {
      e.preventDefault()
      this.jump()
    })
    return span
  }

  ignoreEvent(): boolean {
    return false
  }
}

class PdfWidget extends WidgetType {
  constructor(
    readonly name: string,
    readonly open: () => void
  ) {
    super()
  }

  eq(other: PdfWidget): boolean {
    return other.name === this.name
  }

  /**
   * 只显示一张卡片，点「打开」切到独立只读标签页。
   * 为什么不在编辑器里内嵌 iframe：PDF 阅读器有几百像素高，会顶走滚动位置，
   * 点击坐标也会跟着错位；独立标签页既稳定又能用上缩放/翻页/搜索。
   */
  toDOM(): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-lp-pdf-card'

    const name = document.createElement('span')
    name.className = 'nm'
    name.textContent = this.name

    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = '打开'
    button.addEventListener('mousedown', (e) => e.preventDefault())
    button.addEventListener('click', () => this.open())

    wrap.append(name, button)
    return wrap
  }

  ignoreEvent(): boolean {
    return false
  }
}

interface EmbedBlock {
  from: number
  to: number
  startLine: number
  endLine: number
  /** 原文里写的目标路径，打开只读标签时交给主进程解析成真实文件 */
  target: string
  name: string
}

/** 独占一行的 PDF 嵌入：![[x.pdf]] 或 ![](x.pdf) */
function findPdfBlocks(doc: Text): EmbedBlock[] {
  const blocks: EmbedBlock[] = []
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    const text = line.text.trim()
    let target: string | null = null

    const wiki = /^!\[\[([^\]\n]+?\.pdf)(?:\|[^\]\n]*)?\]\]$/i.exec(text)
    if (wiki) {
      target = wiki[1].split('#')[0].trim()
    } else {
      const md = /^!\[[^\]]*\]\(([^)\s]+?\.pdf(?:#[^)\s]*)?)\)$/i.exec(text)
      if (md) target = md[1].split('#')[0].trim()
    }

    if (target) {
      const name = target.split('/').pop() ?? 'PDF'
      blocks.push({ from: line.from, to: line.to, startLine: n, endLine: n, target, name })
    }
  }
  return blocks
}

function createBlockField(opts: LivePreviewOptions) {
  return StateField.define<DecorationSet>({
    create(state) {
      return buildBlockDecorations(state, opts)
    },
    update(deco, tr) {
      if (tr.docChanged || tr.selection) return buildBlockDecorations(tr.state, opts)
      return deco
    },
    provide: (field) => EditorView.decorations.from(field)
  })
}

/** 会整体替换的块：代码围栏、Mermaid、整块 HTML */
interface RichBlock {
  from: number
  to: number
  startLine: number
  endLine: number
  kind: 'code' | 'mermaid' | 'html'
  text: string
  lang: string
}

/**
 * 从语法树里找出代码围栏与 HTML 块。
 * 为什么用语法树而不是正则：围栏里可能本身就有 ``` 以外的内容、HTML 块也可能嵌套标签，
 * lezer 已经解析好了边界，比自己数行靠谱。
 */
function findRichBlocks(state: EditorState): RichBlock[] {
  const doc = state.doc
  const out: RichBlock[] = []

  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name !== 'FencedCode' && node.name !== 'HTMLBlock') return
      const startLine = doc.lineAt(node.from).number
      const endLine = doc.lineAt(Math.max(node.from, node.to - 1)).number
      const raw = doc.sliceString(node.from, node.to)

      if (node.name === 'HTMLBlock') {
        out.push({ from: node.from, to: node.to, startLine, endLine, kind: 'html', text: raw, lang: '' })
        return
      }

      // 围栏：首行是 ```lang，末行如果是闭合围栏就一起去掉
      const lines = raw.split('\n')
      const first = lines.shift() ?? ''
      const tail = lines[lines.length - 1] ?? ''
      if (/^\s*(?:`{3,}|~{3,})\s*$/.test(tail)) lines.pop()

      const lang = first
        .replace(/^\s*(?:`{3,}|~{3,})/, '')
        .trim()
        .split(/\s+/)[0]
        .toLowerCase()
      const kind = lang === 'mermaid' ? 'mermaid' : 'code'
      out.push({ from: node.from, to: node.to, startLine, endLine, kind, text: lines.join('\n'), lang })
    }
  })

  return out
}

/** 代码高亮：语言不认识就返回空串，由 widget 退回纯文本 */
function highlightCode(code: string, lang: string): string {
  if (!lang || !hljs.getLanguage(lang)) return ''
  try {
    return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
  } catch {
    return ''
  }
}

interface MathBlockRange {
  from: number
  to: number
  startLine: number
  endLine: number
  tex: string
}

/**
 * 找出 `$$` 开头的多行公式块。
 * 只在 `$$` 独占行首时才认，避免把正文里的 "花费 $$ 表示…" 当成公式开头；
 * 没闭合就不算块，避免一个手误吃掉后面半篇笔记。
 */
function findMathBlocks(doc: Text): MathBlockRange[] {
  const out: MathBlockRange[] = []

  for (let n = 1; n <= doc.lines; n++) {
    const text = doc.line(n).text
    const open = text.indexOf('$$')
    if (open === -1) continue
    if (text.slice(0, open).trim()) continue

    const rest = text.slice(open + 2)
    // 同一行闭合的 $$x$$ 由行内规则处理，这里跳过
    if (rest.includes('$$')) continue

    const parts: string[] = []
    if (rest.trim()) parts.push(rest)

    let end = n + 1
    let closed = false
    for (; end <= doc.lines; end++) {
      const lineText = doc.line(end).text
      const closeAt = lineText.indexOf('$$')
      if (closeAt !== -1) {
        const tail = lineText.slice(0, closeAt)
        if (tail.trim()) parts.push(tail)
        closed = true
        break
      }
      parts.push(lineText)
    }
    if (!closed) continue

    out.push({
      from: doc.line(n).from,
      to: doc.line(end).to,
      startLine: n,
      endLine: end,
      tex: parts.join('\n')
    })
    n = end
  }

  return out
}

function buildBlockDecorations(state: EditorState, opts: LivePreviewOptions): DecorationSet {
  const ranges = state.selection.ranges
  const decos: Range<Decoration>[] = []

  const add = (block: { from: number; to: number; startLine: number; endLine: number }, widget: WidgetType) => {
    const touched = ranges.some((r) => r.from <= block.to && r.to >= block.from)
    if (touched) return false
    decos.push(Decoration.replace({ block: true, widget }).range(block.from, block.to))
    return true
  }

  for (const block of findTableBlocks(state.doc)) {
    add(
      block,
      new TableWidget(
        block.html,
        block.from,
        block.to,
        block.rows,
        block.lineStarts,
        opts.onOpenHref
      )
    )
  }
  for (const block of findPdfBlocks(state.doc)) {
    add(block, new PdfWidget(block.name, () => opts.onOpenFile(block.target)))
  }
  for (const block of findRichBlocks(state)) {
    if (block.kind === 'html') {
      add(block, new HtmlBlockWidget(sanitizeHtml(block.text)))
    } else if (block.kind === 'mermaid') {
      add(block, new MermaidWidget(block.text.trim()))
    } else {
      add(block, new CodeBlockWidget(block.text, block.lang, highlightCode(block.text, block.lang)))
    }
  }
  for (const block of findMathBlocks(state.doc)) {
    add(block, new MathBlockWidget(renderMath(block.tex, true)))
  }
  return Decoration.set(decos, true)
}

/**
 * 跳到脚注定义所在行。
 * 参数 view：当前编辑器视图；id：脚注编号（不含 ^）。
 * 找不到就什么都不做，避免把光标甩到文首。
 */
function jumpToFootnote(view: EditorView, id: string): void {
  const doc = view.state.doc
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    if (!line.text.trimStart().startsWith(`[^${id}]:`)) continue
    view.dispatch({ selection: { anchor: line.from }, scrollIntoView: true })
    view.focus()
    return
  }
}

function buildDecorations(view: EditorView, opts: LivePreviewOptions): DecorationSet {
  const { state } = view
  const doc = state.doc
  const ranges = state.selection.ranges
  const touches = (from: number, to: number): boolean =>
    ranges.some((r) => r.from <= to && r.to >= from)

  const decos: Range<Decoration>[] = []

  // 1) frontmatter 折叠：逐行隐藏，并在下一行行首放一个「属性」条。
  // 不用 block replace —— 它会和视口/行内装饰互相干扰；这种方式更稳，
  // 光标进入 frontmatter 时 touches 为真，自动恢复源码显示，方便修改。
  const fm = findFrontmatter(doc)
  if (fm && !touches(fm.from, fm.to)) {
    const fields = doc
      .sliceString(fm.from, fm.to)
      .split(/\r?\n/)
      .filter((line) => /^[A-Za-z_][\w-]*\s*:/.test(line)).length
    const first = doc.line(1).number
    const last = doc.lineAt(fm.to).number
    for (let n = first; n <= last; n++) {
      decos.push(Decoration.line({ class: 'cm-lp-fm-hidden' }).range(doc.line(n).from))
    }
    const widgetPos = Math.min(fm.to + 1, doc.length)
    decos.push(
      Decoration.widget({
        widget: new FrontmatterWidget(fields, opts.onOpenFrontmatter),
        side: -1
      }).range(widgetPos)
    )
  }

  const visible = view.visibleRanges.length
    ? view.visibleRanges
    : [{ from: 0, to: doc.length }]
  const from = visible[0].from
  const to = visible[visible.length - 1].to

  // 2) 标题与强调：用语法树，标记在光标不接触时隐藏
  syntaxTree(state).iterate({
    from,
    to,
    enter: (node) => {
      const name = node.name

      if (/^ATXHeading[1-6]$/.test(name)) {
        const level = Number(name.slice(-1))
        const line = doc.lineAt(node.from)
        decos.push(Decoration.line({ class: `cm-lp-h${level}` }).range(line.from))
        for (const mark of node.node.getChildren('HeaderMark')) {
          if (!touches(mark.from, mark.to)) {
            decos.push(Decoration.replace({}).range(mark.from, mark.to))
          }
        }
        return
      }

      if (name === 'StrongEmphasis' || name === 'Emphasis' || name === 'InlineCode') {
        const cls =
          name === 'StrongEmphasis' ? 'cm-lp-strong' : name === 'Emphasis' ? 'cm-lp-em' : 'cm-lp-code'
        decos.push(Decoration.mark({ class: cls }).range(node.from, node.to))

        for (const markName of ['EmphasisMark', 'CodeMark']) {
          for (const mark of node.node.getChildren(markName)) {
            if (!touches(mark.from, mark.to)) {
              decos.push(Decoration.replace({}).range(mark.from, mark.to))
            }
          }
        }
      }
    }
  })

  // 3) 表格、PDF、代码围栏、HTML 块先由 StateField 整块渲染；被替换掉的行不再做行内装饰
  const replacedLines = new Set<number>()
  const markLines = (block: { from: number; to: number; startLine: number; endLine: number }) => {
    if (touches(block.from, block.to)) return
    for (let n = block.startLine; n <= block.endLine; n++) replacedLines.add(n)
  }
  for (const block of findTableBlocks(doc)) markLines(block)
  for (const block of findPdfBlocks(doc)) markLines(block)
  for (const block of findRichBlocks(state)) markLines(block)
  for (const block of findMathBlocks(doc)) markLines(block)

  // 4) 复选框、图片、双链、高亮、闪卡：按行扫，规则简单且可预期
  const firstLine = doc.lineAt(from).number
  const lastLine = doc.lineAt(to).number
  // 图片和链接使用括号平衡扫描（与 CommonMark 一致），避免带括号的 URL 被截断
  // 双链整段捕获：`[[笔记]]`、`[[笔记|别名]]`、`[[笔记#^块id]]` 都要带上完整目标
  const wikiRe = /(?<!!)\[\[([^\]\n]+)\]\]/g
  const highlightRe = /==([^=\n]+)==/g
  // 普通链接正则：匹配到右括号为止（内部括号已由 markdown-it 处理，这里简化处理）
  // 注意：live preview 不使用链接正则的匹配结果做逻辑判断，只做装饰，所以简化处理无妨
  const linkRe = /(?<!!)\[([^\]\n]+)\]\(([^)]+)\)/g

  /**
   * 从文本中找出所有图片匹配，支持括号嵌套的 URL（如 `a_(1).png`）。
   * 使用括号平衡扫描，而不是正则的 `[^)]+`。
   */
  function findImages(text: string, lineOffset: number, base: number): Range<Decoration>[] {
    const ranges: Range<Decoration>[] = []
    let i = 0
    while (i < text.length) {
      // 找到下一个 `!`
      const start = text.indexOf('!', i)
      if (start === -1) break
      // 检查是否是图片语法 `![...](...)`
      if (start + 1 >= text.length || text[start + 1] !== '[') {
        i = start + 1
        continue
      }
      // 找到 `](`
      let closeBracket = text.indexOf(']', start + 2)
      if (closeBracket === -1) break
      let openParen = text.indexOf('(', closeBracket)
      if (openParen === -1) break
      // 括号平衡扫描找右括号
      let depth = 1
      let closeParen = openParen + 1
      while (depth > 0 && closeParen < text.length) {
        if (text[closeParen] === '(') depth++
        else if (text[closeParen] === ')') depth--
        closeParen++
      }
      if (depth > 0) break // 括号没闭合
      const imgText = text.slice(start + 2, closeBracket)
      const urlText = text.slice(openParen + 1, closeParen - 1)
      // PDF 已经由整行的文件卡片接管，这里跳过免得渲染两次
      if (/\.pdf$/i.test(urlText)) {
        i = closeParen
        continue
      }
      const imgFrom = lineOffset + base + start
      const imgTo = lineOffset + base + closeParen
      ranges.push(Decoration.replace({
        widget: new ImageWidget(
          orbitUrl(splitImageTarget(urlText).src, dirOf(opts.noteRel)),
          imgText,
          splitImageTarget(urlText).width,
          opts.onZoomImage
        )
      }).range(imgFrom, imgTo))
      i = closeParen
    }
    return ranges
  }

  // 记录当前是否处在某个 callout 内：连续以 `>` 开头的行共用同一个色块
  let calloutType: string | null = null

  for (let n = firstLine; n <= lastLine; n++) {
    if (replacedLines.has(n)) continue
    const line = doc.line(n)
    const text = line.text

    // 空行：压成阅读模式的段间距（这一行没有内容，处理完就可以跳过）
    if (!text.trim()) {
      decos.push(Decoration.line({ class: 'cm-lp-blank' }).range(line.from))
      continue
    }

    /**
     * 引用块 / Callout：先把 `>` 前缀剥掉，后面的规则都作用在「正文」上。
     * 不剥会有两类问题：
     * 1. `>` 一直显示在正文里（阅读模式里没有它）；
     * 2. `> - 第一点` 里的列表、`> [!note]` 里的标记都识别不出来。
     */
    const quotePrefix = /^(\s*>\s?)/.exec(text)
    const base = quotePrefix ? quotePrefix[0].length : 0
    const body = base ? text.slice(base) : text

    if (quotePrefix) {
      const prefixTo = line.from + base
      if (!touches(line.from, prefixTo)) {
        decos.push(Decoration.replace({}).range(line.from, prefixTo))
      }
    }

    // Callout 标记（在剥掉 `>` 之后判断）：整段套色块，标记换成中文徽标
    const calloutOpen = /^\[!(\w+)\][+-]?\s*/.exec(body)
    if (calloutOpen) {
      calloutType = calloutOpen[1].toLowerCase()
      decos.push(
        Decoration.line({ class: `cm-lp-callout cm-lp-callout-${calloutType}` }).range(line.from)
      )
      const markFrom = line.from + base
      const markTo = markFrom + calloutOpen[0].length
      if (!touches(markFrom, markTo)) {
        decos.push(
          Decoration.replace({ widget: new CalloutBadgeWidget(calloutType) }).range(markFrom, markTo)
        )
      }
    } else if (calloutType && quotePrefix) {
      // callout 的正文行：沿用同一底色，不能只染第一行
      decos.push(
        Decoration.line({ class: `cm-lp-callout cm-lp-callout-${calloutType}` }).range(line.from)
      )
    } else if (!quotePrefix) {
      calloutType = null
    }

    // 普通引用：加左侧竖线（callout 自己有色条，不再叠一层）
    if (quotePrefix && !calloutType) {
      decos.push(Decoration.line({ class: 'cm-lp-quote' }).range(line.from))
    }

    // 脚注定义 `[^1]: 内容`：标记换成定宽编号，正文样式缩小一档
    const fnDef = /^\[\^([^\]\n]+)\]:\s?/.exec(body)
    if (fnDef) {
      decos.push(Decoration.line({ class: 'cm-lp-fn-def' }).range(line.from))
      const markFrom = line.from + base
      const markTo = markFrom + fnDef[0].length
      if (!touches(markFrom, markTo)) {
        decos.push(
          Decoration.replace({ widget: new OrderedMarkerWidget(`${fnDef[1]}.`) }).range(markFrom, markTo)
        )
      }
    }

    // 块引用标记 `^id`：预览里隐藏，光标进来恢复源码
    const blockId = / \^([A-Za-z0-9-]+)\s*$/.exec(body)
    if (blockId) {
      const idFrom = line.from + base + blockId.index
      const idTo = line.from + base + body.replace(/\s+$/, '').length
      if (!touches(idFrom, idTo)) {
        decos.push(Decoration.replace({}).range(idFrom, idTo))
      }
    }

    const task = /^(\s*[-*+]\s+)\[([ xX])\](?!\()/.exec(body)
    if (task) {
      const checked = task[2].toLowerCase() === 'x'
      const start = line.from + base + task[1].length
      const end = start + 3
      decos.push(
        Decoration.line({ class: checked ? 'cm-lp-task-done' : 'cm-lp-task' }).range(line.from)
      )
      // 去掉「- 」标记，让复选框直接对着列表缩进（Obsidian 的任务没有短横线）
      const markerFrom = line.from + base + task[1].search(/[-*+]/)
      if (!touches(markerFrom, start)) {
        decos.push(Decoration.replace({}).range(markerFrom, start))
      }
      // 光标在复选框上时显示原文，避免「点了却看不到内容」
      if (!touches(start, end)) {
        decos.push(
          Decoration.replace({ widget: new CheckboxWidget(start, end, checked) }).range(start, end)
        )
      }
    }

    imageRe.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = imageRe.exec(body)) !== null) {
      const imgFrom = line.from + base + match.index
      const imgTo = imgFrom + match[0].length
      if (touches(imgFrom, imgTo)) continue
      const target = splitImageTarget(match[2])
      // PDF 已经由整行的文件卡片接管，这里跳过免得渲染两次
      if (/\.pdf$/i.test(target.src)) continue
      decos.push(
        Decoration.replace({
          widget: new ImageWidget(
            orbitUrl(target.src, dirOf(opts.noteRel)),
            match[1],
            target.width,
            opts.onZoomImage
          )
        }).range(imgFrom, imgTo)
      )
    }

    // 双链：显示为链接样式，隐藏 [[ ]]；点击由编辑器组件接管
    wikiRe.lastIndex = 0
    while ((match = wikiRe.exec(body)) !== null) {
      const start = line.from + base + match.index
      const end = start + match[0].length
      if (touches(start, end)) continue
      // 别名 `|xx` 只影响显示，跳转目标取 `|` 之前的部分
      const target = match[1].split('|')[0].trim()
      decos.push(
        Decoration.mark({
          class: 'cm-lp-wikilink',
          attributes: { 'data-wikilink': target }
        }).range(start, end)
      )
      decos.push(Decoration.replace({}).range(start, start + 2))
      decos.push(Decoration.replace({}).range(end - 2, end))
    }

    // 高亮 ==文字==
    highlightRe.lastIndex = 0
    while ((match = highlightRe.exec(body)) !== null) {
      const start = line.from + base + match.index
      const end = start + match[0].length
      if (touches(start, end)) continue
      decos.push(Decoration.mark({ class: 'cm-lp-highlight' }).range(start + 2, end - 2))
      decos.push(Decoration.replace({}).range(start, start + 2))
      decos.push(Decoration.replace({}).range(end - 2, end))
    }

    // 删除线 ~~文字~~
    const strikeRe = /~~([^~\n]+)~~/g
    while ((match = strikeRe.exec(body)) !== null) {
      const start = line.from + base + match.index
      const end = start + match[0].length
      if (touches(start, end)) continue
      decos.push(Decoration.mark({ class: 'cm-lp-strike' }).range(start + 2, end - 2))
      decos.push(Decoration.replace({}).range(start, start + 2))
      decos.push(Decoration.replace({}).range(end - 2, end))
    }

    // 普通链接 [文字](地址)：目录锚点、相对笔记、外链都由组件接管点击
    linkRe.lastIndex = 0
    while ((match = linkRe.exec(body)) !== null) {
      const start = line.from + base + match.index
      const end = start + match[0].length
      if (touches(start, end)) continue
      const textStart = start + 1
      const textEnd = textStart + match[1].length
      decos.push(
        Decoration.mark({
          class: 'cm-lp-link',
          attributes: { 'data-href': match[2] }
        }).range(textStart, textEnd)
      )
      decos.push(Decoration.replace({}).range(start, textStart))
      decos.push(Decoration.replace({}).range(textEnd, end))
    }

    // wiki 图片嵌入 ![[assets/x.png]]；`|300` 表示显示宽度
    const wikiImage = /!\[\[([^\]\n]+\.(?:png|jpe?g|gif|webp|svg)(?:\|\d+(?:x\d+)?)?)\]\]/gi
    let imgMatch: RegExpExecArray | null
    while ((imgMatch = wikiImage.exec(body)) !== null) {
      const start = line.from + base + imgMatch.index
      const end = start + imgMatch[0].length
      if (touches(start, end)) continue
      const target = splitImageTarget(imgMatch[1])
      decos.push(
        Decoration.replace({
          widget: new ImageWidget(
            orbitUrl(target.src, dirOf(opts.noteRel)),
            target.src.split('/').pop() ?? '',
            target.width,
            opts.onZoomImage
          )
        }).range(start, end)
      )
    }

    // 行内 HTML：列表项里的 <span style="color:red">…</span> 这类写法
    // 只处理「同一行内成对」的标签，跨行结构留给 HTMLBlock 整块渲染
    const inlineHtmlRe =
      /<(span|b|i|u|s|strong|em|mark|code|small|sup|sub|kbd|font|del|ins|q|cite|abbr)\b[^<>]*>[^<>]*<\/\1>|<br\s*\/?>/gi
    inlineHtmlRe.lastIndex = 0
    while ((match = inlineHtmlRe.exec(body)) !== null) {
      const start = line.from + base + match.index
      const end = start + match[0].length
      if (touches(start, end)) continue
      const html = sanitizeHtml(match[0])
      // 净化后为空说明整段都是危险内容，保留原文更安全
      if (!html) continue
      decos.push(Decoration.replace({ widget: new InlineHtmlWidget(html) }).range(start, end))
    }

    // 行内公式 $…$（整行含 $$ 时交给块级公式，避免抢）
    if (!body.includes('$$')) {
      const mathRe = /\$(?![\s$])([^$\n]+?)(?<![\s$])\$/g
      while ((match = mathRe.exec(body)) !== null) {
        const start = line.from + base + match.index
        const end = start + match[0].length
        if (touches(start, end)) continue
        decos.push(
          Decoration.replace({ widget: new MathInlineWidget(renderMath(match[1], false)) }).range(start, end)
        )
      }
    }

    // 标签 #tag：前面必须是行首或空白；标题行的 # 已由语法树处理，这里跳过
    if (!/^#{1,6}\s/.test(text)) {
      const tagRe = /(^|[\s(（])#([\p{L}\p{N}_/-]{1,40})/gu
      while ((match = tagRe.exec(body)) !== null) {
        const name = match[2]
        // 纯数字更像编号（#123），不当作标签
        if (!/\p{L}/u.test(name)) continue
        const start = line.from + base + match.index + match[1].length
        const end = start + 1 + name.length
        if (touches(start, end)) continue
        decos.push(
          Decoration.mark({
            class: 'cm-lp-tag',
            attributes: { 'data-tag': name }
          }).range(start, end)
        )
      }
    }

    // 脚注引用 [^1]：换成上标数字，点一下跳到文末定义
    if (!fnDef) {
      const fnRefRe = /\[\^([^\]\n]+)\]/g
      while ((match = fnRefRe.exec(body)) !== null) {
        const start = line.from + base + match.index
        const end = start + match[0].length
        if (touches(start, end)) continue
        const id = match[1]
        decos.push(
          Decoration.replace({
            widget: new FootnoteRefWidget(id, () => jumpToFootnote(view, id))
          }).range(start, end)
        )
      }
    }

    // 有序列表：`1. ` 换成等宽数字，避免 1. 与 10. 参差
    const ordered = /^(\s*)(\d{1,3})\.\s+/.exec(body)
    if (ordered) {
      const start = line.from + base + ordered[1].length
      const end = start + (ordered[0].length - ordered[1].length)
      if (!touches(start, end)) {
        decos.push(
          Decoration.replace({ widget: new OrderedMarkerWidget(`${ordered[2]}.`) }).range(start, end)
        )
      }
    }

    // 无序列表：把 - / * / + 换成圆点，按缩进给不同符号
    const bullet = /^(\s*)([-*+])\s+/.exec(body)
    if (bullet && !/^\s*[-*+]\s+\[[ xX]\]/.test(body)) {
      const depth = Math.floor(bullet[1].length / 2)
      const start = line.from + base + bullet[1].length
      const end = start + bullet[2].length + 1
      if (!touches(start, end)) {
        decos.push(Decoration.replace({ widget: new BulletWidget(depth) }).range(start, end))
      }
    }

    // 分隔线 --- / *** / ___（frontmatter 内除外）
    if (
      /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(body) &&
      !(fm && n >= doc.line(1).number && n <= doc.lineAt(fm.to).number)
    ) {
      if (!touches(line.from, line.to)) {
        decos.push(Decoration.replace({ widget: new HrWidget() }).range(line.from, line.to))
      }
    }

    // 闪卡语法「问题::答案」：仅做视觉区分，不改正文
    const sepIndex = body.indexOf('::')
    if (sepIndex > 0 && !body.includes('://') && !/^\s*([-*+>#|`]|\d+\.)\s?/.test(body)) {
      decos.push(Decoration.line({ class: 'cm-lp-flash' }).range(line.from))
      decos.push(
        Decoration.mark({ class: 'cm-lp-flash-sep' }).range(
          line.from + base + sepIndex,
          line.from + base + sepIndex + 2
        )
      )
    }
  }

  return Decoration.set(decos, true)
}

/**
 * 实时预览扩展。
 * 注意：每次切换笔记都要用新的 opts 重新配置，否则图片相对路径与 frontmatter 回调会串。
 */
export function livePreview(opts: LivePreviewOptions) {
  return [
    previewTheme,
    createBlockField(opts),
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet

        constructor(view: EditorView) {
          this.decorations = buildDecorations(view, opts)
        }

        update(update: ViewUpdate) {
          if (update.docChanged || update.selectionSet || update.viewportChanged) {
            this.decorations = buildDecorations(update.view, opts)
          }
        }
      },
      { decorations: (plugin) => plugin.decorations }
    )
  ]
}
