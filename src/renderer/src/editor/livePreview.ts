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
  // 外层只做定位锚点，横向滚动交给内层：
  // 控件挂在外层才不会被滚动容器裁掉（旧工具条就是这样被裁、又压在表头上的）
  //
  // 纵向间距一律用 padding，不用 margin —— 这是光标错位的根因：
  // CM6 按元素 rect 累加行高，margin 不在 rect 内、也不计入高度表，
  // 每个带纵向 margin 的块级 widget 都让下方内容少算一截，误差逐块累积。
  '.cm-lp-table': {
    position: 'relative',
    padding: '10px 26px 38px 0', // 上 10 / 下 24+14：原 margin 10/14 折算进 padding
    // 右侧与底部留出控件槽位，表格本体不会压到它们
    boxSizing: 'border-box'
  },
  // 代码块 / HTML 块 / Mermaid 的 class 与分屏阅读共用（styles/markdown-blocks.css），
  // 那里写的是 margin。编辑器里必须换成 padding，否则块下方的光标整行错位。
  // 用更高特异性只覆盖编辑器内的实例，阅读模式不受影响。
  '.cm-content > .md-code-wrap': {
    margin: '0',
    padding: '12px 0', // 等于原 margin: 12px 0
    boxSizing: 'border-box'
  },
  '.cm-content > .md-html-block': {
    margin: '0',
    padding: '12px 0',
    boxSizing: 'border-box'
  },
  '.cm-content > .md-mermaid': {
    margin: '0',
    padding: '14px 0',
    boxSizing: 'border-box'
  },
  '.cm-lp-table-scroll': { overflowX: 'auto' },
  // 悬停控件：默认透明，鼠标进表格或菜单打开时才显现。
  //
  // 注意：这里只用 opacity 控制可见性，不能用 pointerEvents: none。
  // pointer-events 会参与命中测试——鼠标快速移入点击时，mousedown 那一刻
  // 按钮还是 none，事件就穿透到下面的表头单元格，于是「点了按钮又选中右上角那格」。
  // 按钮本来就贴着表头，穿透后正好落在 th 上。保持 pointerEvents: auto，
  // 让命中测试永远认按钮，事件再由按钮自己的处理器挡掉（preventDefault + stopPropagation）。
  '.cm-lp-table-more, .cm-lp-table-add': {
    position: 'absolute',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '0',
    border: '1px solid var(--line)',
    borderRadius: '5px',
    background: 'var(--paper)',
    color: 'var(--ink-3)',
    fontSize: '13px',
    lineHeight: '1',
    cursor: 'pointer',
    opacity: '0',
    pointerEvents: 'auto',
    transition: 'opacity .14s, border-color .14s, color .14s'
  },
  // 控件按「表格本体」定位：外层容器的 10px 上内边距把表格推下来了，
  // 绝对定位的 top 要补回去，否则按钮会浮在表格上方 10px 处
  '.cm-lp-table-more': { top: '10px', right: '0', width: '22px', height: '20px' },
  // 右侧加列：在表格区域内垂直居中（底部槽位不算进去）
  '.cm-lp-table-add-col': {
    top: '10px',
    bottom: '24px',
    right: '0',
    margin: 'auto 0',
    width: '22px',
    height: '24px'
  },
  // 底部加行：贴着表格本体的下边缘（下方 24px 是控件槽位、再往下 14px 是块间距）
  '.cm-lp-table-add-row': {
    bottom: '24px',
    left: '0',
    right: '26px',
    margin: '0 auto',
    width: '24px',
    height: '20px'
  },
  '.cm-lp-table:hover .cm-lp-table-more, .cm-lp-table:hover .cm-lp-table-add, .cm-lp-table.is-open .cm-lp-table-more, .cm-lp-table.is-open .cm-lp-table-add':
    { opacity: '1' },
  '.cm-lp-table-more:hover, .cm-lp-table-add:hover': {
    borderColor: 'var(--ink-4)',
    color: 'var(--ink)'
  },
  // 表格操作菜单：浮在表格右上，样式与 DatePicker 的浮层一致
  '.cm-lp-table-menu': {
    position: 'absolute',
    top: '34px', // 10px 上内边距 + 按钮 20px + 4px 间隔
    right: '0',
    zIndex: '3',
    minWidth: '168px',
    padding: '5px',
    border: '1px solid var(--line)',
    borderRadius: '8px',
    background: 'var(--paper)',
    boxShadow: '0 8px 24px rgba(10, 15, 22, 0.12), 0 2px 6px rgba(10, 15, 22, 0.06)'
  },
  '.cm-lp-table-menu-head': { padding: '4px 8px 5px', fontSize: '11px', color: 'var(--ink-4)' },
  '.cm-lp-table-menu button': {
    display: 'block',
    width: '100%',
    padding: '5px 8px',
    border: '0',
    borderRadius: '4px',
    background: 'transparent',
    color: 'var(--ink-2)',
    fontSize: '12px',
    fontFamily: 'var(--font-sans)',
    textAlign: 'left',
    cursor: 'pointer',
    whiteSpace: 'nowrap'
  },
  '.cm-lp-table-menu button:hover:not(:disabled)': {
    background: 'var(--hover)',
    color: 'var(--ink)'
  },
  '.cm-lp-table-menu button:disabled': { color: 'var(--ink-4)', cursor: 'default' },
  '.cm-lp-table-menu-sep': { height: '1px', margin: '5px 4px', background: 'var(--line)' },
  // 菜单的目标单元格：菜单会盖住表格一部分，圈出来才知道改的是哪一格
  '.cm-lp-table .is-target': { boxShadow: 'inset 0 0 0 1.5px var(--ink-3)' },
  '.cm-lp-table table': { borderCollapse: 'collapse', width: '100%', fontSize: '13px' },
  '.cm-lp-table th, .cm-lp-table td': { border: '1px solid var(--line)', padding: '6px 10px' },
  '.cm-lp-table th': { background: 'var(--hover)', fontWeight: '600' },
  // 单元格就地编辑：输入框盖在原内容上（不透明底色挡住渲染结果），表格结构和尺寸都不变
  '.cm-lp-table td.is-editing, .cm-lp-table th.is-editing': { position: 'relative' },
  '.cm-lp-table-cell-input': {
    position: 'absolute',
    top: '0',
    left: '0',
    width: '100%',
    height: '100%',
    boxSizing: 'border-box',
    padding: '0 10px',
    border: '0',
    borderRadius: '2px',
    outline: '1.5px solid var(--ink-3)',
    outlineOffset: '-1.5px',
    background: 'var(--paper)',
    color: 'var(--ink)',
    font: 'inherit',
    zIndex: '3'
  },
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
  // 分割线：纵向间距用 padding，margin 会让下方光标错行
  '.cm-lp-hr': { display: 'block', borderTop: '1px solid var(--line)', margin: '0', padding: '14px 0' },
  '.cm-lp-pdf-card': {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    padding: '19px 12px', // 原 9px + margin 10px，纵向间距并入 padding
    margin: '0',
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
  '.cm-lp-img': { maxWidth: '100%', borderRadius: '8px', margin: '0', padding: '6px 0', display: 'block', boxSizing: 'border-box' },
  // Mermaid 图：宽度跟随内容区，过高时横向滚动
  '.cm-lp-mermaid': { padding: '12px 0', overflowX: 'auto', textAlign: 'center' },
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
  // 行内 <img> 不设宽度上限会按原始像素撑破编辑区；<a> 跟随正文链接的样式（MD-007）
  '.cm-lp-inline-html img': { maxWidth: '100%', borderRadius: '8px', verticalAlign: 'middle' },
  '.cm-lp-inline-html a': {
    color: 'var(--ink)',
    textDecorationColor: 'var(--ink-4)',
    textUnderlineOffset: '3px',
    cursor: 'pointer'
  },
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
  '.cm-lp-math-block': { display: 'block', padding: '10px 0', overflowX: 'auto', overflowY: 'hidden' },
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
    padding: '7px 10px 15px', // 原 5px/2px+10px，纵向间距并入 padding
    margin: '0',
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

/** 一行里找到的一个 Markdown 图片 `![alt](src)` */
interface ImageMatch {
  /** 在行文本里的起点 */
  index: number
  /** 整个 `![…](…)` 的长度 */
  length: number
  alt: string
  /** 括号内的原始地址（可能带 title 或 `|宽度`） */
  target: string
}

/**
 * 扫描一行里的图片语法。
 * 为什么不用正则：`a_(1).png` 这类地址（维基百科、图床、CSDN 常见）本身带括号，
 * `/!\[([^\]]*)\]\(([^)\n]+)\)/` 会在第一个 `)` 处截断，实时预览拿到的 src 是残缺的，
 * 结果就是破图 + 正文里残留 `.png)`（MD-020）。这里按 CommonMark 的括号平衡规则找真正的右括号。
 */
function findImages(text: string): ImageMatch[] {
  const out: ImageMatch[] = []
  let cursor = 0

  while (cursor < text.length) {
    const open = text.indexOf('![', cursor)
    if (open === -1) break
    const closeBracket = text.indexOf(']', open + 2)
    if (closeBracket === -1) break
    if (text[closeBracket + 1] !== '(') {
      cursor = open + 2
      continue
    }

    // 括号平衡：`(` 深度 +1，`)` 深度 -1，归零处就是地址结尾
    let depth = 1
    let end = -1
    for (let i = closeBracket + 2; i < text.length; i++) {
      const ch = text[i]
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '(') {
        depth += 1
      } else if (ch === ')') {
        depth -= 1
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    // 没闭合：不是图片，从 `![` 之后继续找下一个
    if (end === -1) {
      cursor = open + 2
      continue
    }

    out.push({
      index: open,
      length: end + 1 - open,
      alt: text.slice(open + 2, closeBracket),
      target: text.slice(closeBracket + 2, end)
    })
    cursor = end + 1
  }

  return out
}

/**
 * 把行内 `<img>` 的 src 换成 orbit-asset:// 地址（MD-007）。
 * 与 Markdown 图片共用 orbitUrl：开发模式页面来自 http://localhost，
 * 直接给 file:// 会被 Chromium 拒绝，走自定义协议才能稳定显示本地图片。
 */
function rewriteInlineImgSrc(tag: string, baseDir: string): string {
  return tag.replace(
    /(\bsrc\s*=\s*)(["'])(.*?)\2/i,
    (_all: string, head: string, quote: string, src: string) =>
      `${head}${quote}${orbitUrl(src, baseDir)}${quote}`
  )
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

/** 行内 HTML：列表项里的 `<span style="color:red">…</span>`、`<a>`、`<img>` 走这里 */
class InlineHtmlWidget extends WidgetType {
  constructor(
    readonly html: string,
    readonly openHref: (href: string) => void
  ) {
    super()
  }

  eq(other: InlineHtmlWidget): boolean {
    return other.html === this.html
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-lp-inline-html'
    span.innerHTML = this.html
    // <a> 在应用窗口里点一下会把整个界面导航走，必须拦下来交给组件处理。
    // 用 mousedown + preventDefault，和表格单元格里的链接保持同一套做法（MD-007）
    span.addEventListener('mousedown', (e) => {
      const href = (e.target as HTMLElement | null)?.closest('a')?.getAttribute('href') ?? ''
      if (!href) return
      e.preventDefault()
      this.openHref(href)
    })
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
  html: string
}

/** 找 pos 之后第一个「未转义」的竖线，没有返回 -1 */
function nextPipe(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    // `\|` 是单元格内容里的竖线（绝对值、位运算的常见写法），不是列分隔符
    if (text[i] === '\\') {
      i += 1
      continue
    }
    if (text[i] === '|') return i
  }
  return -1
}

/**
 * 按未转义的 `|` 切分一行表格。
 * 转义序列 `\|` 原样留在单元格里：joinRows 写回时就不用再补一次转义，
 * 「解析 → 写回 → 再解析」结果不变，避免增删行把列结构改坏（MD-002）。
 */
function splitRow(line: string): string[] {
  const text = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i += 1
      continue
    }
    if (text[i] === '|') {
      cells.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  cells.push(text.slice(start).trim())
  return cells
}

/** 把单元格矩阵拼回 Markdown 表格 */
function joinRows(rows: string[][]): string {
  return rows.map((cells) => `| ${cells.join(' | ')} |`).join('\n')
}

function renderTable(rows: string[], baseDir: string): string {
  const header = splitRow(rows[0])
  const delimiter = splitRow(rows[1])
  const aligns = delimiter.map((cell) => {
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    return left && right ? 'center' : right ? 'right' : left ? 'left' : ''
  })
  const alignAttr = (i: number): string =>
    aligns[i] ? ` style="text-align:${aligns[i]}"` : ''

  // 单元格按行内 Markdown 渲染：粗体、行内代码、公式、标签在表格里也能生效。
  // baseDir 必须传进去，否则单元格里的相对图片只能靠主进程按文件名回退，同名文件会选错（MD-016）
  const thead = `<thead><tr>${header
    .map((cell, i) => `<th${alignAttr(i)}>${renderInline(cell, baseDir)}</th>`)
    .join('')}</tr></thead>`

  const body = rows.slice(2).map((row) => {
    const cells = splitRow(row)
    return `<tr>${cells
      .map((cell, i) => `<td${alignAttr(i)}>${renderInline(cell, baseDir)}</td>`)
      .join('')}</tr>`
  })
  return `<table>${thead}${body.length ? `<tbody>${body.join('')}</tbody>` : ''}</table>`
}

/** 找出可整体渲染的表格块（首行 |...|，第二行是 --- 分隔行） */
function findTableBlocks(doc: Text, baseDir: string): TableBlock[] {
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

    blocks.push({
      from: line.from,
      to: doc.line(end).to,
      startLine: n,
      endLine: end,
      rows,
      html: renderTable(rows, baseDir)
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
  // 同样只认未转义的竖线，否则含 `\|` 的行点单元格会把光标落到错位的位置（MD-002）
  let cursor = nextPipe(lineText, 0)
  if (cursor === -1) return null

  cursor += 1
  while (cursor <= lineText.length) {
    const next = nextPipe(lineText, cursor)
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

/** 表格可执行的操作：一律「改矩阵 → 整块写回」，保证写回去的 Markdown 结构始终合法 */
type TableAction =
  | 'addRow'
  | 'addCol'
  | 'removeRow'
  | 'removeCol'
  | 'rowAbove'
  | 'rowBelow'
  | 'colLeft'
  | 'colRight'
  | 'moveRowUp'
  | 'moveRowDown'
  | 'moveColLeft'
  | 'moveColRight'
  | 'editSource'

/** 菜单项：[文案, 操作, 当前目标是否允许] */
type TableMenuItem = [label: string, action: TableAction, enabled: boolean]

/**
 * 按目标单元格算出菜单内容（分四组：插入 / 删除 / 移动 / 出口）。
 * 参数 row：目标在源码里的行号（0 表头、1 分隔行、2 起才是数据行）；
 * 参数 col：目标列号；rowCount / colCount：当前行列数，用来判断能不能删、能不能移。
 */
function tableMenuGroups(
  row: number,
  col: number,
  rowCount: number,
  colCount: number
): TableMenuItem[][] {
  return [
    [
      ['上方插入行', 'rowAbove', row >= 2],
      ['下方插入行', 'rowBelow', true],
      ['左侧插入列', 'colLeft', true],
      ['右侧插入列', 'colRight', true]
    ],
    [
      ['删除本行', 'removeRow', row >= 2 && rowCount > 2],
      ['删除本列', 'removeCol', colCount > 1]
    ],
    [
      ['上移本行', 'moveRowUp', row >= 3],
      ['下移本行', 'moveRowDown', row >= 2 && row < rowCount - 1],
      ['左移本列', 'moveColLeft', col > 0],
      ['右移本列', 'moveColRight', col < colCount - 1]
    ],
    // 需要手写对齐、合并这类 Markdown 细节时的出口：退回源码视图
    [['编辑源码', 'editSource', true]]
  ]
}

/** 表格块内第 row 行（源码行号）对应的文档行 */
function tableLineAt(view: EditorView, tableFrom: number, row: number) {
  const doc = view.state.doc
  return doc.line(doc.lineAt(tableFrom).number + row)
}

/** 读出单元格的源码文本：编辑框里要显示 Markdown 原文，不能是渲染结果 */
function cellSourceText(view: EditorView, tableFrom: number, row: number, col: number): string {
  const line = tableLineAt(view, tableFrom, row)
  const range = cellRange(line.text, line.from, col)
  return range ? line.text.slice(range.from - line.from, range.to - line.from) : ''
}

/** 读出表格块的全部源码行（表头 + 分隔行 + 数据行），只读文档，组件重建后依然可用 */
function tableRowsAt(view: EditorView, tableFrom: number): string[] {
  const doc = view.state.doc
  const first = doc.lineAt(tableFrom)
  const rows = [first.text]
  for (let n = first.number + 1; n <= doc.lines; n++) {
    const text = doc.line(n).text
    if (!/^\s*\|.*\|\s*$/.test(text)) break
    rows.push(text)
  }
  return rows
}

/**
 * Tab / Shift+Tab 要跳去的相邻单元格。
 * 参数 step：1 下一格、-1 上一格。
 * 分隔行（源码第 1 行）没有对应的 DOM 单元格，直接跳过，否则会跳到一个看不见的格子上。
 */
function neighborCell(
  view: EditorView,
  tableFrom: number,
  row: number,
  col: number,
  step: number
): { row: number; col: number } | null {
  const flat: { row: number; col: number }[] = []
  tableRowsAt(view, tableFrom).forEach((text, index) => {
    if (index === 1) return
    for (let c = 0; c < splitRow(text).length; c++) flat.push({ row: index, col: c })
  })
  const current = flat.findIndex((item) => item.row === row && item.col === col)
  if (current === -1) return null
  return flat[current + step] ?? null
}

/**
 * 正下方的单元格（回车用）：同一列、下一行，下面没有行了返回 null。
 * 下一行格子不够（不齐整的表格）也返回 null，宁可不跳，也不要落到错的格子上。
 */
function cellBelow(
  view: EditorView,
  tableFrom: number,
  row: number,
  col: number
): { row: number; col: number } | null {
  const rows = tableRowsAt(view, tableFrom)
  // 表头（第 0 行）下面是分隔行，没有对应的 DOM 单元格，直接跳到第一条数据行
  const next = rows[row === 0 ? 2 : row + 1]
  if (!next) return null
  return col < splitRow(next).length ? { row: row === 0 ? 2 : row + 1, col } : null
}

/**
 * 单元格内容写回源码前的规范化。
 * 换行会把一行拆成两行、直接破坏表格结构，压成空格；
 * 裸 `|` 会被当成列分隔符，补成 `\|`（已经是 `\|` 的保持原样，避免重复转义）。
 */
function normalizeCellText(value: string): string {
  const text = value.replace(/\r?\n/g, ' ')
  let out = ''
  for (const ch of text) {
    if (ch === '|' && !out.endsWith('\\')) out += '\\'
    out += ch
  }
  return out.trim()
}

/** 当前打开的单元格编辑框：同一时刻只会有一个，所以放模块级而不是每个组件一份 */
let cellEditor: { input: HTMLInputElement; cell: HTMLElement } | null = null

function closeCellEditor(): void {
  if (!cellEditor) return
  const { input, cell } = cellEditor
  // 先清状态再移除：移除输入框可能触发 blur，不清就会重复提交一次
  cellEditor = null
  input.remove()
  cell.classList.remove('is-editing')
}

/**
 * 在单元格上打开就地编辑框，表格保持渲染态。
 * 参数 view：编辑器视图；tableFrom：表格块起点；cell：被点的单元格 DOM；
 * 参数 row：源码行号（0 表头、1 分隔行、2 起数据行）；col：列号。
 * 编辑期间不碰文档：每敲一个字就 dispatch 会让组件整体重建、把焦点弄丢，
 * 所以内容只在提交（Enter / Tab / 失焦）时一次写回。
 */
function openCellEditor(
  view: EditorView,
  tableFrom: number,
  cell: HTMLElement,
  row: number,
  col: number
): void {
  if (cellEditor?.cell === cell) return
  closeCellEditor()

  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'cm-lp-table-cell-input'
  input.spellcheck = false
  input.value = cellSourceText(view, tableFrom, row, col)
  input.dataset.row = String(row)
  input.dataset.col = String(col)

  cell.classList.add('is-editing')
  cell.append(input)
  cellEditor = { input, cell }
  input.focus()
  // 光标落在末尾：mousedown 已经被挡掉，拿不到点击位置，放末尾最可预期
  input.setSelectionRange(input.value.length, input.value.length)

  input.addEventListener('keydown', (e) => {
    // 输入法正在组字时 Enter / Escape 属于候选词操作，不能当成提交或取消
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeCellEditor()
      // 焦点交回编辑器：否则输入框被移除后焦点落到 body，键盘就没地方去了
      view.focus()
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      // 回车往下走一格（表格里的惯例）；已经在最后一行就结束编辑，把焦点还给编辑器
      const below = cellBelow(view, tableFrom, row, col)
      commitCellEdit(view, tableFrom, below)
      if (!below) view.focus()
      return
    }
    if (e.key === 'Tab') {
      e.preventDefault()
      commitCellEdit(view, tableFrom, neighborCell(view, tableFrom, row, col, e.shiftKey ? -1 : 1))
      return
    }
    // 其余按键别再冒泡：编辑器的 keymap 会抢 Enter、/、Ctrl+B 这类输入
    if (!e.ctrlKey && !e.metaKey && !e.altKey) e.stopPropagation()
  })

  input.addEventListener('blur', () => {
    // 输入框被移除时也会走 blur，用状态判断挡掉二次提交
    if (cellEditor?.input !== input) return
    commitCellEdit(view, tableFrom, null)
  })
}

/**
 * 提交编辑框内容并写回源码。
 * 参数 next：提交后要继续编辑的单元格（Tab / 点了另一格），null 表示到此为止。
 * 提交会让组件重建，所以「继续编辑」只能等下一帧在新 DOM 里重新打开。
 */
function commitCellEdit(
  view: EditorView,
  tableFrom: number,
  next: { row: number; col: number } | null
): void {
  if (!cellEditor) return
  const { input } = cellEditor
  // 编辑期间文档被别处改过（组件已重建），这一格的位置不再可靠，宁可丢弃也不能写错位置
  if (!input.isConnected) {
    closeCellEditor()
    return
  }

  const row = Number(input.dataset.row)
  const col = Number(input.dataset.col)
  const value = normalizeCellText(input.value)
  const before = cellSourceText(view, tableFrom, row, col)
  closeCellEditor()

  if (value !== before) {
    const line = tableLineAt(view, tableFrom, row)
    const range = cellRange(line.text, line.from, col)
    // 只改单元格文字，表格起点的位置不变，所以 next 还能用同一个 tableFrom 定位
    if (range) view.dispatch({ changes: { from: range.from, to: range.to, insert: value } })
  }

  if (next) focusCell(view, tableFrom, next.row, next.col)
}

/** 等新 DOM 挂上后再打开目标格子：dispatch 之后组件是重建的，旧引用已经失效 */
function focusCell(view: EditorView, tableFrom: number, row: number, col: number): void {
  requestAnimationFrame(() => {
    const cell = view.dom.querySelector<HTMLElement>(
      `.cm-lp-table[data-from="${tableFrom}"] [data-cell="${row}:${col}"]`
    )
    if (cell) openCellEditor(view, tableFrom, cell, row, col)
  })
}

/**
 * 表格块：整块渲染成真表格，点格子就地编辑，表格始终保持渲染态。
 * - 点某个单元格：格子上盖一层输入框直接改，Enter / 失焦提交，Tab 跳下一格；
 * - 悬停右侧 / 底部「+」：末尾加一列 / 加一行；
 * - 悬停右上「⋯」：插入、删除、上下左右移动行列，以及「编辑源码」出口。
 * 控件全部放在表格外侧的槽位里，横向滚动只作用于表格本体，不会被裁切。
 * 拖拽重排行列仍不做（需要一套拖拽命中模型，菜单里的移动已经覆盖需求）。
 */
class TableWidget extends WidgetType {
  constructor(
    readonly html: string,
    readonly from: number,
    readonly to: number,
    readonly rows: string[],
    readonly openHref: (href: string) => void
  ) {
    super()
  }

  eq(other: TableWidget): boolean {
    return other.html === this.html && other.from === this.from && other.to === this.to
  }

  /**
   * 增删 / 移动行列：把表格当成单元格矩阵改完，再整块写回文档。
   * 参数 row / col：目标单元格（源码行号与列号），只有按位置操作的动作才用得到。
   * 表头是第 0 行、分隔行是第 1 行、数据行从第 2 行开始，所有行操作都在这个前提下夹紧。
   * 越界的动作直接 return，避免 dispatch 一次什么都没改的变更（会白白占一格撤销）。
   */
  private applyAction(view: EditorView, action: TableAction, row = 0, col = 0): void {
    // 「编辑源码」是出口：先把正在编辑的内容落盘，再把光标放进表格源码，组件随之退回源码
    if (action === 'editSource') {
      commitCellEdit(view, this.from, null)
      view.dispatch({ selection: { anchor: this.from } })
      view.focus()
      return
    }

    const grid = this.rows.map((line) => splitRow(line))
    // 正在编辑的单元格先并进矩阵：一次 dispatch 同时完成「改内容 + 改结构」，
    // 既不会丢掉刚敲的字，也不用分两次 dispatch 让 this.rows 变成旧值
    this.flushCellEditor(grid)
    const columns = grid[0]?.length ?? 0
    const lastRow = grid.length - 1
    /** 新数据行：列数与表头对齐，全部留空 */
    const blankRow = (): string[] => new Array(columns).fill('')

    switch (action) {
      case 'addRow':
        grid.push(blankRow())
        break
      case 'addCol':
        // 分隔行（第 1 行）必须写合法对齐标记：一视同仁 push('') 会得到 `|  |`，
        // markdown-it 不认这种行，整张表在分屏与导出里退化成带竖线的纯文本（MD-001）。
        grid.forEach((cells, rowIndex) => cells.push(rowIndex === 1 ? '---' : ''))
        break
      case 'removeRow':
        // 至少保留表头 + 分隔行；目标落在表头/分隔行上不删（菜单里也已置灰）
        if (grid.length <= 2 || row < 2) return
        grid.splice(row, 1)
        break
      case 'removeCol':
        if (columns <= 1 || col < 0 || col >= columns) return
        grid.forEach((cells) => cells.splice(col, 1))
        break
      case 'rowAbove':
        // 表头之上不能再插行（会破坏表格结构）
        if (row < 2) return
        grid.splice(row, 0, blankRow())
        break
      case 'rowBelow':
        // 目标在表头或分隔行时，「下方」同样是第一条数据行
        grid.splice(Math.min(Math.max(row, 1) + 1, grid.length), 0, blankRow())
        break
      case 'colLeft':
        grid.forEach((cells, i) => cells.splice(col, 0, i === 1 ? '---' : ''))
        break
      case 'colRight':
        grid.forEach((cells, i) => cells.splice(col + 1, 0, i === 1 ? '---' : ''))
        break
      case 'moveRowUp': {
        if (row < 3) return
        const moved = grid[row - 1]
        grid[row - 1] = grid[row]
        grid[row] = moved
        break
      }
      case 'moveRowDown': {
        if (row < 2 || row >= lastRow) return
        const moved = grid[row + 1]
        grid[row + 1] = grid[row]
        grid[row] = moved
        break
      }
      case 'moveColLeft': {
        if (col <= 0) return
        for (const cells of grid) {
          const moved = cells[col - 1]
          cells[col - 1] = cells[col]
          cells[col] = moved
        }
        break
      }
      case 'moveColRight': {
        if (col >= columns - 1) return
        for (const cells of grid) {
          const moved = cells[col + 1]
          cells[col + 1] = cells[col]
          cells[col] = moved
        }
        break
      }
    }

    view.dispatch({
      changes: { from: this.from, to: this.to, insert: joinRows(grid) }
    })
    view.focus()
  }

  /** 把正在编辑的单元格内容并进矩阵（结构操作前调用，避免丢掉用户刚输入的文字） */
  private flushCellEditor(grid: string[][]): void {
    if (!cellEditor) return
    const row = Number(cellEditor.input.dataset.row)
    const col = Number(cellEditor.input.dataset.col)
    const cells = grid[row]
    if (cells && col < cells.length) cells[col] = normalizeCellText(cellEditor.input.value)
    closeCellEditor()
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-lp-table'
    // 提交后要在新 DOM 里按表格起点找回同一个表格（编辑单元格不会改动表格起点）
    wrap.dataset.from = String(this.from)

    // 表格本体单独一层滚动；控件挂在外层，横向滚动不会把控件一起裁掉
    const scroll = document.createElement('div')
    scroll.className = 'cm-lp-table-scroll'
    scroll.innerHTML = this.html
    wrap.append(scroll)

    // 给每个格子打上行列标记：Tab 提交后组件会重建，只能靠这个标记找回同一格
    const domRows = [...scroll.querySelectorAll('tr')]
    domRows.forEach((row, index) => {
      // DOM 第 0 行是表头、第 1 行起是 tbody；源码里第 1 行是分隔行，所以整体后移一位
      const sourceRow = index === 0 ? 0 : index + 1
      ;[...row.children].forEach((cell, col) => {
        ;(cell as HTMLElement).dataset.cell = `${sourceRow}:${col}`
      })
    })

    const rowCount = this.rows.length
    const colCount = splitRow(this.rows[0] ?? '').length

    // 菜单的目标单元格：渲染态的表格里没有光标（点一下就会退回源码），
    // 只能靠悬停记录；鼠标移向按钮时不清空，目标停在上一个格子上
    let targetRow = 0
    let targetCol = 0
    let targetCell: HTMLElement | null = null

    /**
     * 控件按钮统一初始化。
     *
     * 必须同时做三件事，否则点按钮会顺手把光标放进旁边的单元格：
     * 1. preventDefault —— 不让浏览器把焦点从编辑器挪到按钮上，否则组件会被重建；
     * 2. stopPropagation —— 让事件根本到不了 contentDOM。
     *    只做 preventDefault 是不够的：CM6 的 eventBelongsToEditor 开头就有
     *    `if (event.defaultPrevented) return false`，于是 ignoreEvent 根本不会被调用，
     *    后续的 click 事件照样畅通无阻地进入编辑器，浏览器原生选区就把光标放到了
     *    按钮坐标处——而按钮贴着表头，看起来就是「点了按钮又选中了右上角单元格」。
     * 3. click 也一并拦住，双保险。
     */
    const makeButton = (className: string, label: string, title: string): HTMLButtonElement => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = className
      button.textContent = label
      button.title = title
      const shield = (e: Event) => {
        e.preventDefault()
        e.stopPropagation()
      }
      button.addEventListener('mousedown', shield)
      button.addEventListener('click', (e) => e.stopPropagation())
      return button
    }

    const addCol = makeButton('cm-lp-table-add cm-lp-table-add-col', '+', '在右侧新增列')
    addCol.addEventListener('click', () => this.applyAction(view, 'addCol'))

    const addRow = makeButton('cm-lp-table-add cm-lp-table-add-row', '+', '在下方新增行')
    addRow.addEventListener('click', () => this.applyAction(view, 'addRow'))

    const more = makeButton('cm-lp-table-more', '⋯', '表格操作')

    const menu = document.createElement('div')
    menu.className = 'cm-lp-table-menu'
    menu.hidden = true

    /** 菜单标题里的目标名：取目标格文字，让人确认改的是哪一行 */
    const targetLabel = (): string => {
      if (targetRow === 0) return '表头'
      const cells = splitRow(this.rows[targetRow] ?? '')
      const text = String(cells[targetCol] ?? cells[0] ?? '')
        .replace(/[*_`~|]/g, '')
        .trim()
      if (!text) return `第 ${targetRow} 行`
      return text.length > 8 ? `${text.slice(0, 8)}…` : text
    }

    const closeMenu = (): void => {
      menu.hidden = true
      wrap.classList.remove('is-open')
      targetCell?.classList.remove('is-target')
    }

    const openMenu = (): void => {
      menu.textContent = ''

      const head = document.createElement('div')
      head.className = 'cm-lp-table-menu-head'
      head.textContent = `表格操作 · ${targetLabel()}`
      menu.append(head)

      tableMenuGroups(targetRow, targetCol, rowCount, colCount).forEach((items, index) => {
        if (index > 0) {
          const sep = document.createElement('div')
          sep.className = 'cm-lp-table-menu-sep'
          menu.append(sep)
        }
        for (const [label, action, enabled] of items) {
          const item = makeButton('', label, label)
          item.disabled = !enabled
          item.addEventListener('click', () => {
            // 先收起菜单：改完文档组件会重建，菜单留着也没意义
            closeMenu()
            this.applyAction(view, action, targetRow, targetCol)
          })
          menu.append(item)
        }
      })

      // 菜单会盖住表格一部分，把目标格圈出来，改的是哪一格一目了然
      targetCell?.classList.add('is-target')
      menu.hidden = false
      wrap.classList.add('is-open')
    }

    more.addEventListener('click', () => (menu.hidden ? openMenu() : closeMenu()))

    wrap.append(more, addCol, addRow, menu)

    // 记录悬停目标：只更新不清空，鼠标移向按钮时目标保持不变
    wrap.addEventListener('mousemove', (e) => {
      // 菜单打开时冻结目标：菜单项已按打开瞬间的格子生成，不能让悬停再改它
      if (!menu.hidden) return
      const cell = (e.target as HTMLElement | null)?.closest('td, th')
      if (!cell || cell === targetCell) return
      const row = cell.closest('tr')
      const table = row?.closest('table')
      if (!row || !table) return
      const domIndex = [...table.querySelectorAll('tr')].indexOf(row)
      // DOM 第 0 行是表头、第 1 行起是 tbody；源码里第 1 行是分隔行，所以整体后移一位
      targetRow = domIndex === 0 ? 0 : domIndex + 1
      targetCol = [...row.children].indexOf(cell)
      targetCell = cell as HTMLElement
    })

    wrap.addEventListener('mousedown', (e) => {
      const target = e.target as HTMLElement | null

      // 控件自己的 mousedown 已经 preventDefault，这里直接放过；
      // 否则会落到最后「点空白处」的分支，把刚打开的菜单和光标位置一起打乱
      if (target?.closest('.cm-lp-table-more, .cm-lp-table-add, .cm-lp-table-menu')) return

      // 点在自己的编辑框上：交给浏览器放光标，不能 preventDefault，否则点不到想改的位置
      if (target?.closest('.cm-lp-table-cell-input')) return

      // 单元格里的链接优先：点链接就跳，不进入编辑
      const link = target?.closest('a')
      const href = link?.getAttribute('href') ?? ''
      if (href) {
        e.preventDefault()
        this.openHref(href)
        return
      }

      // 点在单元格上：就地编辑这一格。
      // 以前是把光标 dispatch 进表格源码，但块组件一旦被选区碰到就不渲染，表格会立刻退回源码，
      // 所以这里绝不能动选区——只盖一层输入框，表格保持渲染态。
      const cell = target?.closest('td, th')
      const row = cell?.closest('tr')
      const table = row?.closest('table')
      if (cell && row && table) {
        e.preventDefault()
        // DOM 第 0 行是表头、第 1 行起是 tbody；源码里第 1 行是分隔行，所以整体后移一位
        const domIndex = domRows.indexOf(row)
        const lineIndex = domIndex === 0 ? 0 : domIndex + 1
        const col = [...row.children].indexOf(cell)
        // 正在编辑另一格：先提交当前内容，再接力打开这一格（提交会让组件重建）
        if (cellEditor && cellEditor.cell !== cell) {
          commitCellEdit(view, this.from, { row: lineIndex, col })
        } else {
          openCellEditor(view, this.from, cell as HTMLElement, lineIndex, col)
        }
        return
      }

      // 点在表格的空白处（内边距、行与行之间）：只收起编辑框，别把整块退回源码
      e.preventDefault()
      if (cellEditor) commitCellEdit(view, this.from, null)
    })

    return wrap
  }

  /**
   * 表格内部的一切交互都不交给编辑器。
   *
   * CM6 在 mousedown / click 时用 eventBelongsToEditor 沿 target 往上找 widget，
   * 只要 widget 的 ignoreEvent 返回 true 就整条事件链都不处理。
   * 以前这里只豁免了单元格里的输入框，控件按钮和菜单没被豁免——
   * 点「⋯」时编辑器照常在自己那边放光标 / 记选区原点，按钮又恰好贴在表头下方，
   * 于是看起来像「点了按钮，又顺手选中了别的格子」。
   */
  ignoreEvent(event: Event): boolean {
    const target = event.target
    if (!(target instanceof HTMLElement)) return false
    // 表格内的一切（单元格、就地编辑框、⋯ 菜单、+ 按钮）都由 widget 自己处理
    return !!target.closest('.cm-lp-table')
  }

  /**
   * 键盘事件不能被 ignoreEvent 豁免。
   *
   * 这是上一轮修「点 ⋯ 误选表头」时留下的坑：那时为了让鼠标事件整条不进编辑器，
   * 把 `.cm-lp-table` 里的一切都返回 true。但 CM6 里 ignoreEvent 对 keydown 同样生效，
   * 于是点在单元格上打开就地编辑框后按 ↓ / ↑，方向键被彻底吞掉——既不动输入框，
   * 也不会挪到下一格，看起来就是「光标卡在原来那一行、按方向键没反应」。
   * 键盘只该交给真正持有焦点的那个元素：输入框有自己的 keydown 处理，其余（比如菜单
   * 按钮、表格本体）一律交还编辑器，让默认的按键行为照常生效。
   */
  ignoreKeyboardEvent(event: KeyboardEvent): boolean {
    const target = event.target
    if (target instanceof HTMLElement && target.closest('.cm-lp-table-cell-input')) return true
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

  for (const block of findTableBlocks(state.doc, dirOf(opts.noteRel))) {
    add(
      block,
      new TableWidget(block.html, block.from, block.to, block.rows, opts.onOpenHref)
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
  for (const block of findTableBlocks(doc, dirOf(opts.noteRel))) markLines(block)
  for (const block of findPdfBlocks(doc)) markLines(block)
  for (const block of findRichBlocks(state)) markLines(block)
  for (const block of findMathBlocks(doc)) markLines(block)

  // 4) 复选框、图片、双链、高亮、闪卡：按行扫，规则简单且可预期
  const firstLine = doc.lineAt(from).number
  const lastLine = doc.lineAt(to).number
  // 图片地址可能带 title（`a.png "说明"`）、宽度（`a.png|300`）或括号（`a_(1).png`），
  // 统一交给 findImages 做括号平衡扫描，正则会在第一个 `)` 处截断（MD-020）
  // 双链整段捕获：`[[笔记]]`、`[[笔记|别名]]`、`[[笔记#^块id]]` 都要带上完整目标
  const wikiRe = /(?<!!)\[\[([^\]\n]+)\]\]/g
  const highlightRe = /==([^=\n]+)==/g
  const linkRe = /(?<!!)\[([^\]\n]+)\]\(([^)\s]+)\)/g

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

    for (const image of findImages(body)) {
      const imgFrom = line.from + base + image.index
      const imgTo = imgFrom + image.length
      if (touches(imgFrom, imgTo)) continue
      const target = splitImageTarget(image.target)
      // PDF 已经由整行的文件卡片接管，这里跳过免得渲染两次
      if (/\.pdf$/i.test(target.src)) continue
      decos.push(
        Decoration.replace({
          widget: new ImageWidget(
            orbitUrl(target.src, dirOf(opts.noteRel)),
            image.alt,
            target.width,
            opts.onZoomImage
          )
        }).range(imgFrom, imgTo)
      )
    }

    // 双链：显示为链接样式，隐藏 [[ ]]；点击由编辑器组件接管
    let match: RegExpExecArray | null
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
    // a / img 是 MD-007 补的：Typora 导出的笔记常见 <img src="attachments/x.png" width="300">
    const inlineHtmlRe =
      /<(span|b|i|u|s|strong|em|mark|code|small|sup|sub|kbd|font|del|ins|q|cite|abbr|a)\b[^<>]*>[^<>]*<\/\1>|<img\b[^<>]*\/?>|<br\s*\/?>/gi
    inlineHtmlRe.lastIndex = 0
    while ((match = inlineHtmlRe.exec(body)) !== null) {
      const start = line.from + base + match.index
      const end = start + match[0].length
      if (touches(start, end)) continue
      const raw = /^<img\b/i.test(match[0])
        ? rewriteInlineImgSrc(match[0], dirOf(opts.noteRel))
        : match[0]
      const html = sanitizeHtml(raw)
      // 净化后为空说明整段都是危险内容，保留原文更安全
      if (!html) continue
      decos.push(
        Decoration.replace({ widget: new InlineHtmlWidget(html, opts.onOpenHref) }).range(start, end)
      )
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
