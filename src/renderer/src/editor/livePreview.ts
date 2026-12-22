import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import { StateEffect, StateField, type EditorState, type Range, type Text } from '@codemirror/state'
import hljs from 'highlight.js/lib/common'
import { dirOf, orbitUrl, splitImageTarget } from './assets'
import { sanitizeHtml } from './sanitize'
import { renderMermaid } from './mermaidRender'
import { renderMath } from './math'
import { renderInline } from './markdownPipeline'
import {
  codeBlockOptions,
  codeBlockOptionsVersion,
  lineNumbersText,
  onCodeSettingsChanged
} from './codeBlockOptions'
import { langLabel, normalizeLang } from './codeLanguages'
import { checkCode, issueTitle, snippetsFor } from './codeAssist'
import { openLanguagePicker } from './codeLanguagePicker'
import { openFloatingList } from './floatingList'
import { changeFenceLanguage } from './codeFence'
import { keymap, registerCommand } from '../composables/useKeymap'
import type { KeybindingAction } from '../../../shared/keybindings'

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
  /** 点击 Mermaid 块右上角的放大按钮时查看大图 */
  onZoomMermaid: (svg: string) => void
  /** 表格单元格里的链接点击（单元格渲染成 HTML 后，装饰层的点击处理管不到） */
  onOpenHref: (href: string) => void
}

const previewTheme = EditorView.theme({
  // 字体与行高由 MarkdownEditor 的 fontCompartment 按模式切换，这里不再重复设置：
  // 同一属性出现在两份主题里时，style-mod 会生成特异性相同的两条规则，谁生效取决于注入顺序。
  '& .cm-content': { maxWidth: 'var(--md-content-w)', margin: '0 auto', padding: '0' },
  '.cm-activeLine': { background: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor': { borderLeftColor: 'var(--ink)', borderLeftWidth: '1.5px' },
  '.cm-selectionBackground, & ::selection': { background: 'var(--selection) !important' },

  // 标题的上下留白用 padding 表达（CM6 里 margin 不参与行高测量，会点错位置）
  '.cm-lp-h1': { padding: '22px 0 8px', fontSize: 'var(--md-h1)', fontWeight: '600', lineHeight: '1.4', textDecoration: 'none'},
  '.cm-lp-h2': { padding: '20px 0 8px', fontSize: 'var(--md-h2)', fontWeight: '600', lineHeight: '1.45', textDecoration: 'none', borderBottom: '1px solid var(--line-soft)'},
  '.cm-lp-h3': { padding: '16px 0 6px', fontSize: 'var(--md-h3)', fontWeight: '600', lineHeight: '1.5', textDecoration: 'none'},
  '.cm-lp-h4': { padding: '12px 0 4px', fontSize: 'var(--md-h4)', fontWeight: '600', textDecoration: 'none'},
  '.cm-lp-h5': { padding: '10px 0 3px', fontSize: 'var(--md-h5)', fontWeight: '600', textDecoration: 'none'},
  '.cm-lp-h6': { padding: '3px 0 1px', fontSize: 'var(--md-h6)', fontWeight: '600', color: 'var(--ink-2)', textDecoration: 'none'},

  // 默认语法高亮会给标题加下划线，这里连标题里的子元素一起清掉
  '.cm-lp-h1 *, .cm-lp-h2 *, .cm-lp-h3 *, .cm-lp-h4 *, .cm-lp-h5 *, .cm-lp-h6 *': {
    textDecoration: 'none'
  },
  '.cm-lp-wikilink': {
    color: 'var(--ink)',
    borderBottom: '1px dashed var(--ink-4)',
    cursor: 'pointer'
  },
  '.cm-lp-highlight, .cm-lp-table mark': {
    background: '#e9edf1',
    borderRadius: '3px',
    padding: '0 2px',
    color: 'var(--ink)'
  },
  '.cm-lp-table u, .cm-lp-table ins': { textDecoration: 'underline' },
  '.cm-lp-table sup': { fontSize: '0.75em', verticalAlign: 'super' },
  '.cm-lp-table sub': { fontSize: '0.75em', verticalAlign: 'sub' },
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
  // 选中时把上内边距临时让给工具条，避免它盖住表格上方的正文；
  // 用 padding 而不是 margin，CM6 才能把这块高度算进光标定位。
  '.cm-lp-table.is-active': { paddingTop: '48px' },
  // 代码块 / HTML 块 / Mermaid 的 class 与分屏阅读共用（styles/markdown-blocks.css），
  // 那里写的是 margin。编辑器里必须换成 padding，否则块下方的光标整行错位。
  // 用更高特异性只覆盖编辑器内的实例，阅读模式不受影响。
  //
  // cursor: text —— 这几个块点一下就把光标放进源码（见 revealOnClick），
  // 不给文本光标的话，用户会以为块是死的、鼠标改不了。
  '.cm-content > .md-code-wrap': {
    margin: '0',
    padding: '12px 0', // 等于原 margin: 12px 0
    boxSizing: 'border-box',
    cursor: 'text'
  },
  // 代码块就地编辑（见 openCodeEditor）：
  // <pre> 作为定位基准，透明 textarea 用 inset:0 贴住它的内边距盒。
  // 字体、字号、行高、内边距必须和 .md-code 逐项相同，差一点字就和下面的高亮错位。
  '.cm-content > .md-code-wrap .md-code': { position: 'relative' },
  '.md-code-edit': {
    position: 'absolute',
    top: '0',
    left: '0',
    right: '0',
    bottom: '0',
    boxSizing: 'border-box',
    margin: '0',
    // 同 .md-code；操作条浮在右上角，不再预留一行。
    // 显示行号时行号列占 --code-gutter-total，正文要跟着右移
    padding: '12px 14px',
    paddingLeft: 'calc(14px + var(--code-gutter-total, 0px))',
    border: '0',
    background: 'transparent',
    // 字看不见、只留光标：用户看到的是下面 <code> 的高亮结果，不是输入框里的纯文本。
    //
    // 这里必须用 -webkit-text-fill-color 而不是 color: transparent ——
    // CM6 会注入 `.cm-content :focus { caret-color: initial !important }`，
    // initial 就是 currentColor，color 一旦透明，光标也跟着透明，等于没有光标。
    // 保持 color 正常、只把字形填充色抽掉，光标才是实的。
    color: 'var(--ink)',
    WebkitTextFillColor: 'transparent',
    caretColor: 'var(--ink)',
    fontFamily: 'var(--md-mono)',
    fontSize: 'var(--md-code-size)',
    lineHeight: '1.7',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    overflow: 'hidden',
    resize: 'none',
    outline: 'none',
    zIndex: '2'
  },
  // 选区底色压淡：透明字被选中时不能把下面的高亮整个盖住。
  // 两处覆盖缺一不可：
  // 1. 编辑器主题 `& ::selection` 原本给的是不透明底色 !important；
  // 2. CM 默认主题还有 `.cm-content :focus::selection { background-color: highlight !important }`，
  //    特异性比上面那条更高，聚焦代码块/公式源码时会盖出一块实心蓝。
  // 现在统一引用 --selection（设计规范规定的唯一选区色），新增控件也都照此写。
  '.md-code-edit::selection': { background: 'var(--selection) !important' },
  '& .cm-content .md-code-edit::selection, & .cm-content .md-code-edit:focus::selection': {
    backgroundColor: 'var(--selection) !important'
  },
  // 编辑器里外层用 12px padding 顶替了阅读态的 margin，操作条要跟着下移；
  // z-index 压住编辑用的透明输入框，按钮才点得到
  '.cm-content > .md-code-wrap .md-code-head': { top: '18px', zIndex: '3' },
  // 外层 padding 会在 <pre> 下方多出 12px：校验标记要贴住代码块自身的右下角，别掉到外面
  '.cm-content > .md-code-wrap .md-code-check': { bottom: '15px' },
  // 编辑中给个浅描边，明确「这一块正在改」
  '.md-code-wrap.is-editing .md-code': { borderColor: 'var(--ink-4)' },
  '.cm-content > .md-html-block': {
    margin: '0',
    padding: '12px 0',
    boxSizing: 'border-box',
    cursor: 'text',
    // CM6 的 .cm-content 是 white-space: break-spaces，会被用户 HTML 继承；
    // 源码里 <div> 开头/结尾的换行于是变成两行可见空白，块比分屏阅读高出一截。
    // 这里恢复浏览器正常的 HTML 空白折叠，两侧就一致了。
    whiteSpace: 'normal'
  },
  '.cm-content > .md-mermaid, .cm-content > .cm-lp-mermaid-block, .cm-content > .cm-lp-math-wrap': {
    margin: '0',
    padding: '14px 0',
    boxSizing: 'border-box',
    cursor: 'text'
  },
  '.cm-lp-table-scroll': { overflowX: 'auto' },
  // 点击表格后浮在表格上方的操作条。选中态会给表格加上 48px 上内边距，
  // 工具条落在这段槽位里，既不盖正文，也不占CM的额外行高。
  '.cm-lp-table-toolbar': {
    position: 'absolute',
    top: '8px',
    left: '0',
    zIndex: '5',
    display: 'flex',
    alignItems: 'center',
    gap: '2px',
    padding: '4px 6px',
    border: '1px solid var(--line)',
    borderRadius: '10px',
    background: 'var(--paper)',
    boxShadow: '0 4px 14px rgba(10, 15, 22, 0.10), 0 1px 3px rgba(10, 15, 22, 0.05)',
    whiteSpace: 'nowrap',
    opacity: '0',
    transform: 'translateY(3px)',
    pointerEvents: 'none',
    transition: 'opacity .14s, transform .14s'
  },
  '.cm-lp-table.is-active .cm-lp-table-toolbar': {
    opacity: '1',
    transform: 'translateY(0)',
    pointerEvents: 'auto'
  },
  '.cm-lp-table-toolbar button': {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: '25px',
    minWidth: '25px',
    padding: '0 5px',
    border: '0',
    borderRadius: '5px',
    background: 'transparent',
    color: 'var(--ink-2)',
    fontFamily: 'var(--font-sans)',
    fontSize: '12px',
    lineHeight: '1',
    cursor: 'pointer'
  },
  '.cm-lp-table-toolbar button:hover:not(:disabled)': {
    background: 'var(--hover)',
    color: 'var(--ink)'
  },
  '.cm-lp-table-toolbar button:disabled': { color: 'var(--ink-4)', cursor: 'default' },
  '.cm-lp-table-toolbar .tb-sep': {
    width: '1px',
    height: '17px',
    margin: '0 4px',
    background: 'var(--line)'
  },
  '.cm-lp-table-toolbar .tb-icon': { fontFamily: 'var(--font-sans)', fontSize: '14px' },
  '.cm-lp-table-toolbar .tb-danger:hover:not(:disabled)': {
    background: '#fdecec',
    color: '#c0392b'
  },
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
  // 底部加行：与右侧加列保持同样的 4px 距离（右侧留白 26px、按钮宽 22px）。
  // 之前 bottom 24px 会压在最后一行下边框上，看起来像和表格重叠。
  '.cm-lp-table-add-row': {
    bottom: '14px',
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
    display: 'flex',
    alignItems: 'center',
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
  '.cm-lp-table-menu .key-hint': {
    marginLeft: 'auto',
    paddingLeft: '16px',
    color: 'var(--ink-4)',
    fontSize: '11px'
  },
  '.cm-lp-table-menu-sep': { height: '1px', margin: '5px 4px', background: 'var(--line)' },
  // 菜单的目标单元格：菜单会盖住表格一部分，圈出来才知道改的是哪一格
  '.cm-lp-table .is-target': { boxShadow: 'inset 0 0 0 1.5px var(--ink-3)' },
  // 多单元格选区：浅灰底 + 内描边，和光标目标格区分开
  '.cm-lp-table td.is-selected, .cm-lp-table th.is-selected': {
    background: 'var(--hover)',
    boxShadow: 'inset 0 0 0 1px var(--ink-4)',
    color: 'var(--ink)'
  },
  '.cm-lp-table td.is-selected.is-target, .cm-lp-table th.is-selected.is-target': {
    boxShadow: 'inset 0 0 0 2px var(--ink-3)'
  },
  '.cm-lp-table table': { borderCollapse: 'collapse', width: '100%', fontSize: 'var(--md-table-size)' },
  // 空白行没有文字撑高，只有 padding 时显得很扁；给单元格一个最小高度，
  // 新增行和已有行的观感才一致。
  '.cm-lp-table th, .cm-lp-table td': {
    border: '1px solid var(--line)',
    padding: '9px 10px',
    minHeight: '34px',
    boxSizing: 'border-box'
  },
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
  // 单元格输入框选区统一用 --selection；CM 的 `.cm-content :focus::selection`
  // 会盖出深蓝，这里用同等结构的高特异性覆盖把它压回规范色。
  '.cm-lp-table-cell-input::selection': { background: 'var(--selection) !important' },
  '& .cm-content .cm-lp-table-cell-input::selection, & .cm-content .cm-lp-table-cell-input:focus::selection': {
    backgroundColor: 'var(--selection) !important'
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
  // 空行：默认会按 1.85 行高留出一大块白，压成阅读模式的段间距。
  // 行高和字号不能直接设 0 —— CM6 的 .cm-cursor 高度跟着所在行的行高走，
  // 行高为 0 时光标也是 0 高，空行上就看不见光标（表现为「前面有文字才看得到光标」）。
  // 设成和 height 相同的 md-gap：行盒仍被 height 固定成段间距，光标却有约 15px 可见。
  '.cm-lp-blank': {
    height: 'var(--md-gap)',
    lineHeight: 'var(--md-gap)',
    fontSize: 'var(--md-gap)',
    padding: '0'
  },
  '.cm-lp-strike': { textDecoration: 'line-through', color: 'var(--ink-3)' },
  '.cm-lp-fnref': {
    color: 'var(--ink-2)',
    fontSize: '0.75em',
    verticalAlign: 'super',
    cursor: 'pointer'
  },
  '.cm-lp-fn-def': { fontSize: 'var(--md-small-size)', color: 'var(--ink-3)', paddingTop: '4px' },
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
    fontSize: 'var(--md-small-size)'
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
    fontFamily: 'var(--md-mono)',
    background: 'var(--line-soft)',
    padding: '1px 4px',
    borderRadius: '3px',
    fontSize: 'var(--md-code-size)'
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
  // 图片：单击在图片上方显示 Markdown 源码（不退回代码态），双击仍然放大。
  // 独占一行的图片用 block 装饰替换，CM6 仍会在 widget 周围放一个文本节点占位；
  // 把这一行的 line-height/font-size 压成 0，那个占位不占高度，图片上方就不会多出一行空白。
  '.cm-lp-img-line': { lineHeight: '0', fontSize: '0' },
  '.cm-lp-img-wrap': { position: 'relative', display: 'block', boxSizing: 'border-box' },
  '.cm-lp-img': { maxWidth: '100%', borderRadius: '8px', margin: '0', display: 'block', boxSizing: 'border-box', cursor: 'pointer' },

  // Mermaid / 公式 / 图片共用的源码条：默认隐藏，显示后由 view.requestMeasure() 重算高度。
  // 背景、边框、字体只在这里写一次，三种块的外观完全一致。
  '.cm-lp-src': { position: 'relative', margin: '0 0 8px', padding: '0' },
  '.cm-lp-src[hidden]': { display: 'none' },
  '.cm-lp-src-code': {
    position: 'relative',
    margin: '0',
    padding: '12px 14px',
    background: '#f7f8fa',
    border: '1px solid var(--line)',
    borderRadius: '8px',
    color: 'var(--ink)',
    fontFamily: 'var(--md-mono)',
    fontSize: 'var(--md-code-size)',
    lineHeight: '1.7',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    overflow: 'auto'
  },
  '.cm-lp-src.is-editing .cm-lp-src-code': { borderColor: 'var(--ink-4)' },
  '.cm-lp-src code': { background: 'transparent', padding: '0', fontFamily: 'inherit', fontSize: 'inherit', color: 'inherit' },
  // .md-code-edit 是代码块和源码条共用的透明输入框：代码块顶部要留 30px 给语言栏，
  // 但源码条没有操作栏、高亮层只有 12px 上内边距。不覆盖的话光标会比可见源码低 18px，
  // 看起来像「光标没和文字在同一行」。这里把内边距拉回与高亮层一致。
  '.cm-lp-src .md-code-edit': { padding: '12px 14px', paddingLeft: '14px' },
  // Mermaid / 公式组合块：上面是可选中的源码，下面是持续的渲染结果。
  // 整块用 padding 撑开、不用 margin —— margin 不参与 CM6 的行高测量，会让下方光标错位。
  '.cm-lp-mermaid-block': { boxSizing: 'border-box' },
  '.cm-lp-math-wrap': { boxSizing: 'border-box' },
  '.cm-lp-preview-panel': {
    position: 'relative',
    padding: '20px 14px 12px',
    border: '1px solid var(--line)',
    borderRadius: '8px',
    background: 'var(--paper)'
  },
  // 类型标签放在源码块自己的顶部，只在源码展开时可见；图形区不再常驻一个标签。
  '.cm-lp-src-head': { display: 'flex', justifyContent: 'flex-end', height: '18px', marginBottom: '4px' },
  '.cm-lp-src-label': {
    height: '18px',
    padding: '0 8px',
    border: '1px solid var(--line)',
    borderRadius: '5px',
    background: 'var(--hover)',
    color: 'var(--ink-3)',
    fontFamily: 'var(--font-sans)',
    fontSize: '11px',
    lineHeight: '16px',
    cursor: 'pointer'
  },
  '.cm-lp-src-label:hover': { color: 'var(--ink)', borderColor: 'var(--ink-4)' },
  // 悬停放大：只改 opacity，不做 pointerEvents 切换，避免鼠标快速移入时按钮还没命中就穿透
  '.cm-lp-block-zoom': {
    position: 'absolute',
    top: '8px',
    right: '8px',
    zIndex: '3',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    padding: '0',
    border: '1px solid var(--line)',
    borderRadius: '5px',
    background: 'var(--paper)',
    color: 'var(--ink-2)',
    fontFamily: 'var(--font-sans)',
    fontSize: '13px',
    lineHeight: '1',
    cursor: 'pointer',
    opacity: '0',
    transition: 'opacity 120ms ease'
  },
  '.cm-lp-mermaid-block:hover .cm-lp-block-zoom, .cm-lp-block-zoom:focus-visible': { opacity: '1' },
  '.cm-lp-block-zoom:hover': { borderColor: 'var(--ink-3)', color: 'var(--ink)' },
  // Mermaid 图：宽度跟随内容区，过高时横向滚动
  '.cm-lp-mermaid': { padding: '0', overflowX: 'auto', textAlign: 'center' },
  '.cm-lp-mermaid svg': { maxWidth: '100%', height: 'auto' },
  '.cm-lp-mermaid-loading': { color: 'var(--ink-4)', fontSize: 'var(--md-note-size)', fontFamily: 'var(--font-sans)' },
  '.cm-lp-mermaid-error': {
    padding: '8px 12px',
    border: '1px dashed var(--ink-4)',
    borderRadius: '6px',
    color: 'var(--ink-3)',
    fontSize: 'var(--md-note-size)',
    fontFamily: 'var(--font-sans)',
    whiteSpace: 'pre-wrap'
  },
  '.cm-lp-inline-html': { margin: '0 1px' },
  // 行内 HTML 里的 Markdown（<span>**重点**</span>）走 renderInline 渲染成标签，
  // 样式要和编辑器里普通的强调/代码一致，否则同一段文字两种粗细节奏
  '.cm-lp-inline-html strong, .cm-lp-inline-html b': { fontWeight: '600' },
  '.cm-lp-inline-html em, .cm-lp-inline-html i': { fontStyle: 'italic' },
  '.cm-lp-inline-html code': {
    fontFamily: 'var(--md-mono)',
    background: 'var(--line-soft)',
    padding: '1px 4px',
    borderRadius: '3px',
    fontSize: 'var(--md-code-size)'
  },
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
    fontSize: 'var(--md-note-size)',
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
  '.cm-lp-math-block': { display: 'block', padding: '0', overflowX: 'auto', overflowY: 'hidden', cursor: 'pointer' },
  '.cm-lp-math-error': { color: 'var(--ink-3)', fontFamily: 'var(--md-mono)' },
  // 代码块右上角的复制按钮：默认淡出，悬停整块时出现
  '.cm-lp-fm-hidden': { height: '0', lineHeight: '0', fontSize: '0', padding: '0', margin: '0', overflow: 'hidden' },
  '.cm-lp-fm': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: 'var(--md-micro-size)',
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
    // 鼠标事件绝不能进编辑器：CM6 会把光标落进 [ ] 的语法区间，装饰层 touches()
    // 一命中就撤掉本 widget、露出源码（表现为「点勾选框变成代码」），input 随即被
    // 重建，change 事件也丢在半路——任务状态自然不会切换。
    const shield = (e: Event) => e.stopPropagation()
    input.addEventListener('mousedown', shield)
    input.addEventListener('click', shield)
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
    /** 图片在源码里的原文，例如 `![picsum](https://picsum.photos/300/200)` */
    readonly source: string,
    /** 图片语法在文档里的范围，编辑完源码条写回时用 */
    readonly from: number,
    readonly to: number,
    /** 源码条是否展开（提交写回后 widget 会重建，靠它保持展开态） */
    readonly sourceOpen: boolean,
    readonly zoom: (src: string, alt: string) => void
  ) {
    super()
  }

  eq(other: ImageWidget): boolean {
    return (
      other.src === this.src &&
      other.alt === this.alt &&
      other.width === this.width &&
      other.source === this.source &&
      other.sourceOpen === this.sourceOpen
    )
  }

  /**
   * 单击在图片上方浮出可编辑的源码条，不再把光标放进语法里退回代码态。
   * 双击仍然放大；用短延时区分两者，避免双击时源码条闪一下。
   * 源码条、编辑框、点击块外收起都和 Mermaid / 公式共用同一套实现。
   */
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-lp-img-wrap'
    const { panel: source, code } = createSourcePanel(this.source)
    source.hidden = !this.sourceOpen

    const img = document.createElement('img')
    img.src = this.src
    img.alt = this.alt
    img.className = 'cm-lp-img'
    img.title = '单击查看 / 编辑 Markdown 源码 · 双击放大'
    img.draggable = false
    img.loading = 'eager'
    if (this.width) {
      img.setAttribute('width', String(this.width))
      img.style.width = `${this.width}px`
      img.style.maxWidth = '100%'
    }

    const entry: ActiveSourceBlock = {
      root: wrap,
      close: () => {
        commitSourceEdit(false)
        source.hidden = true
        openSourceFrom = null
        deactivateSourceBlock(entry)
        view.requestMeasure()
      }
    }

    /** 点图片只展开源码显示、不抢焦点；点源码本身才创建编辑框进去改 */
    const reveal = (caret: number, edit = true): void => {
      activateSourceBlock(entry)
      source.hidden = false
      openSourceFrom = this.from
      if (edit) {
        openSourceEditor({
          view,
          source,
          code,
          from: this.from,
          codeFrom: this.from,
          codeTo: this.to,
          original: this.source,
          caret
        })
      }
      view.requestMeasure()
    }

    // 拦截整个 wrap，而不只是 img：CM6 在 widget 周围放的文本节点占位也要挡住，
    // 否则点图片最前面那个位置会把光标放进语法范围、装饰被撤销，图片变回代码。
    wrap.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.defaultPrevented) return
      if (!(e.target instanceof HTMLTextAreaElement)) e.preventDefault()
      e.stopPropagation()
    })
    wrap.addEventListener('click', (e) => {
      e.stopPropagation()
      if (!(e.target instanceof HTMLTextAreaElement)) e.preventDefault()
    })

    // 点源码任意位置：把光标落到对应字符上
    source.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      const raw = posFromClick(e, code, this.from)
      const caret = Math.max(0, Math.min(raw - this.from, this.source.length))
      reveal(caret)
    })

    let revealTimer: ReturnType<typeof setTimeout> | null = null
    img.addEventListener('click', (e) => {
      e.preventDefault()
      if (revealTimer !== null) clearTimeout(revealTimer)
      revealTimer = setTimeout(() => {
        revealTimer = null
        if (wrap.isConnected) reveal(this.source.length, false)
      }, 180)
    })
    img.addEventListener('dblclick', (e) => {
      e.preventDefault()
      if (revealTimer !== null) {
        clearTimeout(revealTimer)
        revealTimer = null
      }
      this.zoom(this.src, this.alt)
    })

    wrap.append(source, img)
    return wrap
  }

  destroy(dom: HTMLElement): void {
    if (sourceEditor && dom.contains(sourceEditor.area)) closeSourceEditor()
  }

  ignoreEvent(): boolean {
    return true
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

/**
 * 行内 HTML 的标签白名单。只收「能待在一段文字里」的标签，
 * `<div>` / `<table>` 这类跨行结构仍交给 HTMLBlock 整块渲染。
 */
const INLINE_HTML_TAGS = new Set([
  'span', 'b', 'i', 'u', 's', 'strong', 'em', 'mark', 'code', 'small',
  'sup', 'sub', 'kbd', 'font', 'del', 'ins', 'q', 'cite', 'abbr', 'a', 'img', 'br'
])
const VOID_INLINE_TAGS = new Set(['img', 'br'])

interface InlineHtmlTag {
  name: string
  start: number
  end: number
  closing: boolean
  selfClosing: boolean
}

/** 解析 pos 处的一个行内标签；属性里的 `>` 在引号内时不当成结束。 */
function readInlineTag(src: string, pos: number): InlineHtmlTag | null {
  if (src[pos] !== '<') return null
  const closing = src[pos + 1] === '/'
  const nameStart = pos + (closing ? 2 : 1)
  const match = /^[A-Za-z][A-Za-z0-9-]*/.exec(src.slice(nameStart))
  if (!match) return null
  const name = match[0].toLowerCase()
  if (!INLINE_HTML_TAGS.has(name)) return null
  // `<spanx>` 不是 `<span>`；标签名后必须是空白、/ 或 >
  const next = src[nameStart + name.length]
  if (next && !/[\s/>]/.test(next)) return null

  let quote = ''
  let i = nameStart + name.length
  for (; i < src.length; i++) {
    const ch = src[i]
    if (quote) {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '<') return null
    if (ch === '>') break
  }
  if (i >= src.length) return null
  return {
    name,
    start: pos,
    end: i + 1,
    closing,
    selfClosing: src[i - 1] === '/'
  }
}

/** 标记行内代码 `` `...` `` 的范围：代码里的 `<span>` 只是示例文本，不能当标签渲染。 */
function inlineCodeMask(src: string): boolean[] {
  const mask = new Array<boolean>(src.length).fill(false)
  const re = /(`+)([\s\S]*?)\1/g
  let match: RegExpExecArray | null
  while ((match = re.exec(src)) !== null) {
    for (let i = match.index; i < match.index + match[0].length; i++) mask[i] = true
  }
  return mask
}

/**
 * 找一行里完整的行内 HTML 片段。
 *
 * 用栈而不是正则的原因：笔记里大量 `<span style="背景"><span style="颜色">**重点**</span></span>`
 * 这种嵌套写法，老正则 `[^<>]*` 一遇到内层标签就失配，整行退化成源码原样显示。
 * 这里找到最外层开闭标签配对的区间，内部内容（包括 Markdown 强调）交给 renderInline 渲染。
 */
function findInlineHtmlRanges(body: string): Array<{ from: number; to: number }> {
  const found: Array<{ from: number; to: number }> = []
  const stack: Array<{ name: string; from: number }> = []
  const inCode = inlineCodeMask(body)
  let i = 0
  while (i < body.length) {
    if (body[i] !== '<' || inCode[i]) {
      i += 1
      continue
    }
    const tag = readInlineTag(body, i)
    if (!tag || inCode[tag.end - 1]) {
      i += 1
      continue
    }
    if (tag.selfClosing || VOID_INLINE_TAGS.has(tag.name)) {
      if (!stack.length) found.push({ from: tag.start, to: tag.end })
      i = tag.end
      continue
    }
    if (!tag.closing) {
      stack.push({ name: tag.name, from: tag.start })
      i = tag.end
      continue
    }
    // 关闭标签必须和栈顶同名；错配/多余的关闭标签原样保留，不猜用户意图
    const top = stack[stack.length - 1]
    if (!top || top.name !== tag.name) {
      i = tag.end
      continue
    }
    stack.pop()
    if (!stack.length) found.push({ from: top.from, to: tag.end })
    i = tag.end
  }
  // 没闭合的开标签：保持源码，避免把半截 HTML 吞掉
  return found
}

/**
 * 整块渲染的组件（代码块 / HTML 块 / Mermaid / 公式块）点一下就回到源码。
 *
 * 这些块是 Decoration.replace 把源码整段替换掉的，而 CM6 的 WidgetType.ignoreEvent()
 * 默认返回 true —— 编辑器根本不处理落在 widget 上的鼠标事件，于是点击既不移动光标，
 * 也不会让选区碰到这个块，块永远停在渲染态、鼠标改不了（键盘方向键能挪进去，所以以前没暴露）。
 * 这里自己把光标 dispatch 进去：选区一碰到块，装饰层就不再替换它，源码随即显形。
 *
 * 参数 getPos：按点击坐标算出落点，返回 null 表示这次点击不归它管。
 * 参数 except：内部控件（比如代码块的复制按钮）的选择器，点在它上面不算「点块」。
 */
function revealOnClick(
  el: HTMLElement,
  view: EditorView,
  getPos: (event: MouseEvent) => number | null,
  except = ''
): void {
  el.addEventListener('mousedown', (event) => {
    // 只认左键：右键要留给系统菜单
    if (event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (except && target?.closest(except)) return
    const raw = getPos(event)
    if (raw === null) return
    event.preventDefault()
    // 夹到文档范围内：越界的位置会让 dispatch 抛 RangeError，整个编辑器就废了
    const pos = Math.max(0, Math.min(raw, view.state.doc.length))
    view.dispatch({ selection: { anchor: pos } })
    view.focus()
  })
}

/**
 * 把点击坐标换算成源码位置（代码块用）。
 *
 * 高亮后的 `<code>` 文本内容与源码逐字一致（hljs 只插标签、不改字符），
 * 所以「点在渲染文本里的第几个字符」直接加上正文起点就是源码位置。
 * 拿不到精确位置（点在留白、浏览器不支持）就退回正文起点，绝不返回越界值。
 *
 * 参数 el：渲染容器；参数 base：容器文本第 0 个字符在文档里的位置。
 */
function posFromClick(event: MouseEvent, el: HTMLElement, base: number): number {
  const probe = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    // 用 globalThis.Range：本文件里的 Range 是 @codemirror/state 的泛型，会遮住 DOM 的同名类型
    caretRangeFromPoint?: (x: number, y: number) => globalThis.Range | null
  }
  let node: Node | null = null
  let offset = 0
  const caret = probe.caretPositionFromPoint?.(event.clientX, event.clientY)
  if (caret) {
    node = caret.offsetNode
    offset = caret.offset
  } else {
    const range = probe.caretRangeFromPoint?.(event.clientX, event.clientY)
    if (range) {
      node = range.startContainer
      offset = range.startOffset
    }
  }
  if (!node || (node !== el && !el.contains(node))) return base

  // 累加前面所有文本节点的长度，得到相对容器开头的字符偏移
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  let total = 0
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (text === node) return base + total + offset
    total += (text.textContent ?? '').length
  }
  return base
}

/** 把源码重新渲染进 `<code>`：能高亮就高亮，不认识的语言退回纯文本 */
function renderCodeInto(code: HTMLElement, text: string, lang: string): void {
  const html = highlightCode(text, lang)
  if (html) {
    code.className = `hljs language-${lang || 'text'}`
    code.innerHTML = html
  } else {
    code.className = ''
    code.textContent = text
  }
}

/** 当前打开的代码块编辑框：同一时刻只会有一个，和单元格编辑框一样放模块级 */
let codeEditor: {
  area: HTMLTextAreaElement
  wrap: HTMLElement
  code: HTMLElement
  view: EditorView
  codeFrom: number
  original: string
  lang: string
} | null = null

/** 当前正在编辑的代码块对应的校验小球；输入时跟着刷新 */
let codeCheckEl: HTMLElement | null = null

function closeCodeEditor(): void {
  if (!codeEditor) return
  const { area, wrap } = codeEditor
  // 先清状态再移除：移除输入框可能触发 blur，不清就会重复提交一次
  codeEditor = null
  codeCheckEl = null
  area.remove()
  wrap.classList.remove('is-editing')
}

/**
 * 提交编辑框内容并写回源码。
 * 只替换代码正文那一段（围栏行和闭合围栏不动），所以 ``` 和语言标识都还在原位。
 */
function commitCodeEdit(): void {
  if (!codeEditor) return
  const { area, code, view, codeFrom, original, lang } = codeEditor
  // 编辑期间文档被别处改过（组件已重建），这一段的位置不再可靠，宁可丢弃也不能写错地方
  if (!area.isConnected) {
    closeCodeEditor()
    return
  }
  const value = area.value
  closeCodeEditor()
  if (value === original) {
    // 内容没变（只是点了一下又走了）：把渲染结果按原文重建，清掉打字留下的半截高亮
    renderCodeInto(code, original, lang)
    return
  }
  view.dispatch({ changes: { from: codeFrom, to: codeFrom + original.length, insert: value } })
}

/** 在输入框光标处插入文本（Tab 缩进用），并让光标停在插入内容之后 */
function insertAtCaret(area: HTMLTextAreaElement, text: string): void {
  const start = area.selectionStart
  const end = area.selectionEnd
  area.setRangeText(text, start, end, 'end')
  // setRangeText 不触发 input，手动补一个，让高亮跟着更新
  area.dispatchEvent(new Event('input', { bubbles: true }))
}

/**
 * 在渲染态的代码块上打开就地编辑框。
 *
 * 为什么不是「点一下退回源码」：那样 ``` 围栏、高亮、灰底、圆角全没了，
 * 跟「实时预览」的预期相反。这里改成盖一层透明 textarea：
 * 输入框里的字是透明的（color: transparent），只有光标可见，用户看到的始终是下面
 * `<code>` 的高亮结果；每次输入就把新内容重新高亮写回 `<code>`，所以边打字边保持着色，
 * 块的外观一点不变。编辑期间不碰文档（每敲一个字 dispatch 会让组件重建、焦点丢失），
 * 内容在失焦 / Ctrl+Enter 时一次写回，Esc 直接丢弃。
 *
 * 参数 view：编辑器视图；wrap：块的根节点；code：被高亮的 `<code>`；
 * 参数 codeFrom：代码正文第一个字符在文档里的位置；source：当前正文；
 * 参数 lang：语言标识；caret：初始光标落在正文里的第几个字符。
 */
function openCodeEditor(
  view: EditorView,
  wrap: HTMLElement,
  code: HTMLElement,
  codeFrom: number,
  source: string,
  lang: string,
  caret: number
): void {
  if (codeEditor?.code === code) return
  closeCodeEditor()

  const area = document.createElement('textarea')
  area.className = 'md-code-edit'
  area.value = source
  area.spellcheck = false
  area.setAttribute('autocapitalize', 'off')
  area.setAttribute('autocorrect', 'off')

  wrap.classList.add('is-editing')
  // 挂在 <pre> 里：pre 是 position: relative，输入框 inset:0 正好贴住它的内边距盒，
  // 配上同样的 padding 和等宽字体，textarea 里的字符和下面高亮的字符逐个重合
  code.parentElement?.append(area)
  codeEditor = { area, wrap, code, view, codeFrom, original: source, lang }
  codeCheckEl = wrap.querySelector<HTMLElement>('.md-code-check') ?? null

  area.addEventListener('input', () => {
    renderCodeInto(code, area.value, lang)
    if (codeCheckEl?.isConnected) updateCodeCheck(codeCheckEl, area.value, lang)
    fitNowrap()
  })

  // 关闭长行换行时让编辑框按内容撑宽，由外层 .md-code 统一横向滚动，
  // 这样透明输入框和高亮层一起移动，不会出现两层各自滚动导致错位
  const fitNowrap = (): void => {
    if (codeBlockOptions.wrap) return
    area.style.width = ''
    const width = Math.max(area.clientWidth, area.scrollWidth)
    area.style.width = `${width}px`
  }
  fitNowrap()

  area.addEventListener('keydown', (e) => {
    // 输入法正在组字时 Enter / Esc 属于候选词操作，不能当成提交或取消
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      // 取消：文档没被改过，把渲染结果按原文重建，块回到原样
      const keep = { code, original: source, lang }
      closeCodeEditor()
      renderCodeInto(keep.code, keep.original, keep.lang)
      view.focus()
      return
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      e.stopPropagation()
      commitCodeEdit()
      view.focus()
      return
    }
    if (e.key === 'Tab') {
      // 敲完缩写按 Tab 自动展开成当前语言的骨架；没匹配就照旧缩进
      e.preventDefault()
      e.stopPropagation()
      if (!autoCompleteAtCaret(area, lang)) {
        insertAtCaret(area, ' '.repeat(codeBlockOptions.indentWidth))
      }
      return
    }
    if (e.key === ' ' && (e.ctrlKey || e.metaKey)) {
      // Ctrl/⌘ + Space 也走同一套自动补全，没有浮层、没有按钮
      e.preventDefault()
      e.stopPropagation()
      autoCompleteAtCaret(area, lang)
      return
    }
    // 其余按键别再冒泡：编辑器的 keymap 会抢 Tab、/、Ctrl+B 这类输入
    if (!e.ctrlKey && !e.metaKey && !e.altKey) e.stopPropagation()
  })

  area.addEventListener('blur', () => {
    // 输入框被移除时也会走 blur，用状态判断挡掉二次提交
    if (codeEditor?.area !== area) return
    commitCodeEdit()
  })

  area.focus()
  const pos = Math.max(0, Math.min(caret, source.length))
  area.setSelectionRange(pos, pos)
}

/**
 * 当前展开源码的块起点。提交编辑后 widget 会重建，
 * 靠它把「源码可见」这个 UI 状态带到新实例上；文档在别处改动时位置自然失效。
 */
let openSourceFrom: number | null = null

/** 一个展开了源码的块：root 用来判断点击是否在块内，close 负责提交并收起 */
interface ActiveSourceBlock {
  root: HTMLElement
  close: () => void
}

let activeSourceBlock: ActiveSourceBlock | null = null

function activateSourceBlock(entry: ActiveSourceBlock): void {
  if (activeSourceBlock === entry) return
  // 打开新块的源码时，旧块先收起；有未提交的编辑会一起写回
  activeSourceBlock?.close()
  activeSourceBlock = entry
}

function deactivateSourceBlock(entry?: ActiveSourceBlock): void {
  if (!entry || activeSourceBlock === entry) activeSourceBlock = null
}

/**
 * 统一收起规则：点到当前源码块以外的地方就收起。
 * 用 capture 阶段，抢在 CodeMirror 处理 mousedown / focusin 之前完成提交与收起。
 */
document.addEventListener(
  'mousedown',
  (event) => {
    const active = activeSourceBlock
    if (!active) return
    const target = event.target
    if (target instanceof Node && active.root.contains(target)) return
    active.close()
  },
  true
)

document.addEventListener(
  'focusin',
  (event) => {
    const active = activeSourceBlock
    if (!active) return
    const target = event.target
    if (target instanceof Node && active.root.contains(target)) return
    active.close()
  },
  true
)

/** Mermaid / 公式 / 图片共用的源码编辑框 */
interface BlockSourceEditor {
  area: HTMLTextAreaElement
  source: HTMLElement
  code: HTMLElement
  view: EditorView
  from: number
  codeFrom: number
  codeTo: number
  original: string
  preview?: (text: string) => void
  timer: ReturnType<typeof setTimeout> | null
}

let sourceEditor: BlockSourceEditor | null = null

/** 三种块共用的源码条 DOM：隐藏时不占高度，显示时和阅读态代码块同款灰底 */
function createSourcePanel(sourceText: string): { panel: HTMLElement; code: HTMLElement } {
  const panel = document.createElement('div')
  panel.className = 'cm-lp-src'
  panel.hidden = true
  const pre = document.createElement('pre')
  pre.className = 'cm-lp-src-code'
  const code = document.createElement('code')
  renderCodeInto(code, sourceText, '')
  pre.append(code)
  panel.append(pre)
  return { panel, code }
}

/** 源码条右上角的类型标签：只在源码展开时随源码一起出现 */
function createSourceLabel(source: HTMLElement, text: string): HTMLButtonElement {
  const head = document.createElement('div')
  head.className = 'cm-lp-src-head'
  const label = document.createElement('button')
  label.type = 'button'
  label.className = 'cm-lp-src-label'
  label.textContent = text
  label.title = '收起源码'
  // 标签的 mousedown 不冒泡：否则源码条会抢先把光标放进编辑框
  label.addEventListener('mousedown', (e) => {
    e.preventDefault()
    e.stopPropagation()
  })
  head.append(label)
  source.prepend(head)
  return label
}

function closeSourceEditor(): void {
  if (!sourceEditor) return
  const { area, source, timer } = sourceEditor
  // 先清状态再移除：移除输入框会触发 blur，不清就会重复提交一次
  sourceEditor = null
  if (timer !== null) clearTimeout(timer)
  area.remove()
  source.classList.remove('is-editing')
}

/**
 * 写回源码。只替换正文区间（围栏行 / $$ 行 / 图片边界之外的文字都不动），
 * 打字过程中不 dispatch，避免 widget 被反复重建。
 */
function commitSourceEdit(keepOpen = true): void {
  if (!sourceEditor) return
  const { area, code, view, from, codeFrom, codeTo, original } = sourceEditor
  if (!area.isConnected) {
    closeSourceEditor()
    return
  }
  const value = area.value
  closeSourceEditor()
  openSourceFrom = keepOpen ? from : null
  if (!value.trim() || value === original) {
    renderCodeInto(code, original, '')
    return
  }
  // 编辑期间文档在别处改过，位置对不上就放弃，绝不写错地方
  if (view.state.doc.sliceString(codeFrom, codeTo) !== original) return
  view.dispatch({ changes: { from: codeFrom, to: codeTo, insert: value } })
}

/** Esc：恢复原文和渲染结果，但源码条保持展开、输入框保持焦点 */
function cancelSourceEdit(): void {
  if (!sourceEditor) return
  const { area, code, original, preview } = sourceEditor
  area.value = original
  renderCodeInto(code, original, '')
  preview?.(original)
  area.setSelectionRange(0, 0)
}

interface OpenSourceEditorOptions {
  view: EditorView
  source: HTMLElement
  code: HTMLElement
  from: number
  codeFrom: number
  codeTo: number
  original: string
  caret: number
  preview?: (text: string) => void
}

function openSourceEditor(opts: OpenSourceEditorOptions): void {
  const { view, source, code, from, codeFrom, codeTo, original, caret, preview } = opts
  if (sourceEditor?.code === code) {
    sourceEditor.area.focus()
    return
  }
  closeSourceEditor()

  const area = document.createElement('textarea')
  area.className = 'md-code-edit'
  area.value = original
  area.spellcheck = false
  area.setAttribute('autocapitalize', 'off')
  area.setAttribute('autocorrect', 'off')

  source.classList.add('is-editing')
  code.parentElement?.append(area)
  sourceEditor = { area, source, code, view, from, codeFrom, codeTo, original, preview, timer: null }

  area.addEventListener('input', () => {
    renderCodeInto(code, area.value, '')
    const current = sourceEditor
    if (!current || current.code !== code) return
    if (current.timer !== null) clearTimeout(current.timer)
    current.timer = setTimeout(() => {
      current.timer = null
      current.preview?.(area.value)
    }, 220)
  })

  area.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      cancelSourceEdit()
      return
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      e.stopPropagation()
      commitSourceEdit()
      return
    }
    if (e.key === 'Tab') {
      e.preventDefault()
      e.stopPropagation()
      insertAtCaret(area, ' '.repeat(codeBlockOptions.indentWidth))
      return
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) e.stopPropagation()
  })

  area.addEventListener('blur', () => {
    // 点到块外时全局 capture 已经收起；这里兜住窗口失焦等没有 mousedown 的情况
    if (sourceEditor?.area !== area) return
    activeSourceBlock?.close()
  })

  area.focus()
  const pos = Math.max(0, Math.min(caret, original.length))
  area.setSelectionRange(pos, pos)
}

/** 校验小球：编辑时跟着当前输入实时变化 */
function updateCodeCheck(el: HTMLElement, code: string, lang: string): void {
  const issues = checkCode(code, lang)
  el.classList.toggle('has-issue', issues.length > 0)
  el.textContent = issues.length ? `⚠ ${issues.length}` : '✓'
  el.title = issues.length ? issueTitle(issues) : '没有发现基础语法问题'
}

/**
 * 自动补全：光标前刚敲完的缩写（log / sysout / main / def…）按 Tab 展开成
 * 当前语言的常用骨架，不需要额外按钮。没有匹配就返回 false，Tab 照旧缩进。
 */
function autoCompleteAtCaret(area: HTMLTextAreaElement, lang: string): boolean {
  const caret = area.selectionStart
  if (caret !== area.selectionEnd) return false
  const match = /(^|[^\w$#])([\w$#]+)$/.exec(area.value.slice(0, caret))
  if (!match) return false
  const word = match[2]
  const snippet = snippetsFor(lang).find((s) => s.label.toLowerCase() === word.toLowerCase())
  if (!snippet) return false

  const mark = snippet.text.indexOf('|')
  const text = mark === -1 ? snippet.text : snippet.text.slice(0, mark) + snippet.text.slice(mark + 1)
  const from = caret - word.length
  area.setRangeText(text, from, caret, 'end')
  const pos = mark === -1 ? from + text.length : from + mark
  area.setSelectionRange(pos, pos)
  area.dispatchEvent(new Event('input', { bubbles: true }))
  return true
}

/** 代码围栏：整块渲染成灰底代码块，能高亮就高亮，头部带语言 / 复制，校验浮在右下角 */
class CodeBlockWidget extends WidgetType {
  constructor(
    /** 围栏块在文档里的起点（含 ``` 那一行） */
    readonly from: number,
    /** 代码正文第一个字符在文档里的位置：光标兜底落点 */
    readonly codeFrom: number,
    readonly code: string,
    readonly lang: string,
    readonly html: string,
    /** 代码块设置版本：行号 / 默认语言变化时强制重建 DOM */
    readonly settingsVersion: number
  ) {
    super()
  }

  eq(other: CodeBlockWidget): boolean {
    // from 也参与比较：块整体移动后必须重建 DOM，否则 mousedown 里捕获的旧位置会把光标甩到别处
    return (
      other.from === this.from &&
      other.codeFrom === this.codeFrom &&
      other.code === this.code &&
      other.lang === this.lang &&
      other.settingsVersion === this.settingsVersion
    )
  }

  toDOM(view: EditorView): HTMLElement {
    // 输出与分屏阅读完全相同的 class，样式见 styles/markdown-blocks.css
    const wrapper = document.createElement('div')
    wrapper.className = 'md-code-wrap'

    const pre = document.createElement('pre')
    pre.className = codeBlockOptions.showLineNumbers ? 'md-code has-lines' : 'md-code'
    if (codeBlockOptions.showLineNumbers) {
      const lines = document.createElement('span')
      lines.className = 'md-code-lines'
      lines.setAttribute('aria-hidden', 'true')
      lines.textContent = lineNumbersText(this.code)
      pre.append(lines)
    }
    const code = document.createElement('code')
    if (this.html) {
      code.className = `hljs language-${normalizeLang(this.lang) || 'text'}`
      code.innerHTML = this.html
    } else {
      code.textContent = this.code
    }
    pre.append(code)

    const head = document.createElement('div')
    head.className = 'md-code-head'

    // 语言按钮：显示的是围栏里写的语言；点开浮层后只改开围栏那一行
    const langBtn = document.createElement('button')
    langBtn.type = 'button'
    langBtn.className = 'md-lang'
    langBtn.dataset.lang = this.lang
    langBtn.title = '点击修改代码语言'
    const langText = document.createElement('span')
    langText.textContent = langLabel(this.lang)
    const langCaret = document.createElement('span')
    langCaret.className = 'md-lang-caret'
    langCaret.textContent = '▾'
    langBtn.append(langText, langCaret)
    langBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      openLanguagePicker(
        langBtn,
        this.lang,
        (lang) => changeFenceLanguage(view, view.state.doc.lineAt(this.from).number, lang),
        () => view.focus()
      )
    })

    // 基础校验：编辑中以当前输入框内容为准，未编辑时用渲染快照
    const check = document.createElement('span')
    check.className = 'md-code-check'
    const currentCode = (): string => (codeEditor?.code === code ? codeEditor.area.value : this.code)
    updateCodeCheck(check, this.code, this.lang)
    check.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
    })
    check.addEventListener('click', () => {
      const issues = checkCode(currentCode(), this.lang)
      if (!issues.length) return
      const area = codeEditor?.code === code ? codeEditor.area : null
      openFloatingList(
        check,
        {
          className: 'md-code-issues',
          placeholder: '基础语法问题',
          onClose: () => area?.focus(),
          items: issues.map((issue, i) => ({
            id: String(i),
            label: `第 ${issue.line} 行：${issue.message}`,
            detail: `第 ${issue.column} 列`,
            value: String(i)
          }))
        },
        (value) => {
          if (!area) return
          const issue = issues[Number(value)]
          if (!issue) return
          const offset = area.value
            .split('\n')
            .slice(0, issue.line - 1)
            .reduce((n, line) => n + line.length + 1, 0)
          area.setSelectionRange(offset, offset)
          area.focus()
        }
      )
    })

    const copy = document.createElement('button')
    copy.type = 'button'
    copy.className = 'md-copy'
    copy.textContent = '复制'
    copy.addEventListener('mousedown', (e) => {
      // 别让事件冒到编辑器：它会 view.focus()，把正在编辑的输入框顶掉（等于强制提交）
      e.preventDefault()
      e.stopPropagation()
    })
    copy.addEventListener('click', () => {
      // 正在就地编辑时复制的是编辑框里的内容，不是 widget 上那份已经过期的快照
      const live = codeEditor?.code === code ? codeEditor.area.value : this.code
      void navigator.clipboard.writeText(live)
      copy.textContent = '已复制'
      setTimeout(() => {
        copy.textContent = '复制'
      }, 1200)
    })

    // 校验小球浮在代码块右下角，不进头部那一行
    head.append(langBtn, copy)
    wrapper.append(head, pre, check)

    wrapper.addEventListener('mousedown', (event) => {
      // 只认左键：右键要留给系统菜单
      if (event.button !== 0) return
      const target = event.target as HTMLElement | null
      // 头部按钮和正在编辑的输入框：交给它们自己处理（输入框还要靠原生行为定位光标）
      if (target?.closest('.md-code-head, .md-code-edit')) return

      // 必须挡住冒泡：编辑器的 mousedown 处理器会 view.focus()，
      // 那一下会把刚聚焦的输入框顶掉、blur 立刻提交并关掉编辑框
      event.preventDefault()
      event.stopPropagation()

      // 按住 Alt / Ctrl 点：退回「显示源码」，手动改围栏行时还能用
      if (event.altKey || event.ctrlKey || event.metaKey) {
        const raw = posFromClick(event, code, this.codeFrom)
        const pos = Math.max(0, Math.min(raw, view.state.doc.length))
        view.dispatch({ selection: { anchor: pos } })
        view.focus()
        return
      }

      // 普通点击：块保持渲染态，只在上面开一层透明输入框，光标落在点到的那个字上
      const raw = posFromClick(event, code, this.codeFrom)
      const caret = Math.max(0, Math.min(raw - this.codeFrom, this.code.length))
      openCodeEditor(view, wrapper, code, this.codeFrom, this.code, this.lang, caret)
    })

    return wrapper
  }
}

/** 块级公式 $$…$$：整块交给 KaTeX，超宽时横向滚动 */
/**
 * 块级公式 $$…$$：和 Mermaid 一样保持「源码 + 渲染结果」组合态。
 * 点击公式只展开上方源码，不再把光标 dispatch 进 $$ 范围导致整块退回代码。
 */
class MathBlockWidget extends WidgetType {
  constructor(
    readonly from: number,
    readonly codeFrom: number,
    readonly codeTo: number,
    readonly source: string,
    readonly html: string,
    readonly sourceOpen: boolean
  ) {
    super()
  }

  eq(other: MathBlockWidget): boolean {
    return (
      other.from === this.from &&
      other.codeFrom === this.codeFrom &&
      other.codeTo === this.codeTo &&
      other.source === this.source &&
      other.html === this.html &&
      other.sourceOpen === this.sourceOpen
    )
  }

  toDOM(view: EditorView): HTMLElement {
    const root = document.createElement('div')
    root.className = 'cm-lp-math-wrap'
    const { panel: source, code } = createSourcePanel(this.source)
    source.hidden = !this.sourceOpen
    const label = createSourceLabel(source, 'math')

    const panel = document.createElement('div')
    panel.className = 'cm-lp-preview-panel'
    const rendered = document.createElement('div')
    rendered.className = 'cm-lp-math-block'
    rendered.innerHTML = this.html
    panel.append(rendered)
    root.append(source, panel)

    // 输入源码时延迟重排公式；renderMath 自带 KaTeX 缓存，重复调用成本很低
    const paint = (text: string): void => {
      if (!rendered.isConnected) return
      rendered.innerHTML = renderMath(text, true)
      view.requestMeasure()
    }

    const entry: ActiveSourceBlock = {
      root,
      close: () => {
        commitSourceEdit(false)
        source.hidden = true
        openSourceFrom = null
        deactivateSourceBlock(entry)
        view.requestMeasure()
      }
    }

    /**
     * 展开源码。edit=false 时只显示、不创建编辑框也不抢焦点：
     * 点渲染区只该让源码浮出来，光标留在原处；只有点源码本身才进去编辑，
     * 否则光标会跳到块的上半部分，看起来像凭空多出一行。
     */
    const reveal = (caret: number, edit = true): void => {
      activateSourceBlock(entry)
      source.hidden = false
      openSourceFrom = this.from
      if (edit) {
        openSourceEditor({
          view,
          source,
          code,
          from: this.from,
          codeFrom: this.codeFrom,
          codeTo: this.codeTo,
          original: this.source,
          caret,
          preview: paint
        })
      }
      view.requestMeasure()
    }

    const shield = (e: Event): void => {
      if (e.target instanceof HTMLTextAreaElement) return
      e.preventDefault()
      e.stopPropagation()
    }
    // 整块拦截：点在 widget 边缘 / 零宽占位上时也不能让 CM6 把光标放进 $$ 范围
    root.addEventListener('mousedown', shield)
    root.addEventListener('click', shield)
    source.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target instanceof HTMLTextAreaElement) return
      e.preventDefault()
      e.stopPropagation()
      const raw = posFromClick(e, code, this.codeFrom)
      const caret = Math.max(0, Math.min(raw - this.codeFrom, this.source.length))
      reveal(caret)
    })
    rendered.addEventListener('click', (e) => {
      shield(e)
      reveal(this.source.length, false)
    })
    label.addEventListener('click', (e) => {
      shield(e)
      commitSourceEdit(false)
      source.hidden = true
      openSourceFrom = null
      deactivateSourceBlock(entry)
      view.requestMeasure()
    })

    return root
  }

  destroy(dom: HTMLElement): void {
    if (sourceEditor && dom.contains(sourceEditor.area)) closeSourceEditor()
  }

  ignoreEvent(event: Event): boolean {
    const target = event.target
    return target instanceof HTMLElement && !!target.closest('.cm-lp-math-wrap')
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

/**
 * Mermaid 组合块：图形始终保留，点图形才在上方展开可编辑源码。
 *
 * 以前整块只有 SVG，点一下就把光标 dispatch 进围栏范围，装饰随即撤销、
 * 图形变回代码。这里把所有鼠标交互都挡在 widget 内，源码编辑走透明 textarea，
 * 只有失焦 / Ctrl+Enter 才写回 Markdown，所以打字过程中图形不会消失。
 */
class MermaidWidget extends WidgetType {
  constructor(
    readonly from: number,
    readonly codeFrom: number,
    readonly codeTo: number,
    readonly source: string,
    readonly sourceOpen: boolean,
    readonly zoom: (svg: string) => void
  ) {
    super()
  }

  eq(other: MermaidWidget): boolean {
    return (
      other.from === this.from &&
      other.codeFrom === this.codeFrom &&
      other.codeTo === this.codeTo &&
      other.source === this.source &&
      other.sourceOpen === this.sourceOpen
    )
  }

  toDOM(view: EditorView): HTMLElement {
    const root = document.createElement('div')
    root.className = 'cm-lp-mermaid-block'
    root.dataset.from = String(this.from)

    const { panel: source, code } = createSourcePanel(this.source)
    source.hidden = !this.sourceOpen
    const label = createSourceLabel(source, 'mermaid')

    const panel = document.createElement('div')
    panel.className = 'cm-lp-preview-panel'
    const zoomButton = document.createElement('button')
    zoomButton.type = 'button'
    zoomButton.className = 'cm-lp-block-zoom'
    zoomButton.title = '放大查看图表'
    zoomButton.innerHTML =
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.5" cy="10.5" r="6.5"></circle><path d="M15.5 15.5 21 21"></path><path d="M10.5 7.5v6M7.5 10.5h6"></path></svg>'
    const diagram = document.createElement('div')
    diagram.className = 'cm-lp-mermaid cm-lp-mermaid-loading'
    diagram.textContent = '正在渲染图表…'
    panel.append(zoomButton, diagram)
    root.append(source, panel)

    // 异步渲染带序号：输入过程中连续重画时，旧结果不能盖掉新结果
    const renderState = { seq: 0 }
    let latestSvg = ''
    const paint = (text: string): void => {
      const seq = ++renderState.seq
      void renderMermaid(text).then((svg) => {
        if (!diagram.isConnected || renderState.seq !== seq) return
        latestSvg = svg
        diagram.classList.remove('cm-lp-mermaid-loading')
        diagram.innerHTML = svg
        view.requestMeasure()
      })
    }
    paint(this.source)

    const entry: ActiveSourceBlock = {
      root,
      close: () => {
        commitSourceEdit(false)
        source.hidden = true
        openSourceFrom = null
        deactivateSourceBlock(entry)
        view.requestMeasure()
      }
    }

    /** 展开源码并就地编辑；caret 是源码正文里的字符偏移 */
    /**
     * 展开源码。edit=false 时只显示、不创建编辑框也不抢焦点：
     * 点渲染区只该让源码浮出来，光标留在原处；只有点源码本身才进去编辑，
     * 否则光标会跳到块的上半部分，看起来像凭空多出一行。
     */
    const reveal = (caret: number, edit = true): void => {
      activateSourceBlock(entry)
      source.hidden = false
      openSourceFrom = this.from
      if (edit) {
        openSourceEditor({
          view,
          source,
          code,
          from: this.from,
          codeFrom: this.codeFrom,
          codeTo: this.codeTo,
          original: this.source,
          caret,
          preview: paint
        })
      }
      view.requestMeasure()
    }

    const shield = (e: Event): void => {
      if (e.target instanceof HTMLTextAreaElement) return
      e.preventDefault()
      e.stopPropagation()
    }
    // 整块拦截：点 widget 最前面 / 边缘的零宽占位时也不让 CM6 把光标放进围栏范围
    root.addEventListener('mousedown', shield)
    root.addEventListener('click', shield)

    source.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target instanceof HTMLTextAreaElement) return
      e.preventDefault()
      e.stopPropagation()
      const raw = posFromClick(e, code, this.codeFrom)
      const caret = Math.max(0, Math.min(raw - this.codeFrom, this.source.length))
      reveal(caret)
    })
    diagram.addEventListener('click', (e) => {
      shield(e)
      reveal(this.source.length, false)
    })
    label.addEventListener('click', (e) => {
      shield(e)
      // 标签只随源码出现，所以这里的点击就是收起
      commitSourceEdit(false)
      source.hidden = true
      openSourceFrom = null
      deactivateSourceBlock(entry)
      view.requestMeasure()
    })
    zoomButton.addEventListener('mousedown', shield)
    zoomButton.addEventListener('click', (e) => {
      shield(e)
      // 输入过程中源码还没重画完时，用最后一次成功渲染的结果；没有则现渲染
      if (latestSvg) {
        this.zoom(latestSvg)
      } else {
        void renderMermaid(this.source).then((svg) => this.zoom(svg))
      }
    })

    return root
  }

  destroy(dom: HTMLElement): void {
    if (sourceEditor && dom.contains(sourceEditor.area)) closeSourceEditor()
  }

  ignoreEvent(event: Event): boolean {
    const target = event.target
    return target instanceof HTMLElement && !!target.closest('.cm-lp-mermaid-block')
  }
}

/** HTML 块：`<div>…</div>` 之类的整块 HTML 直接按浏览器语义渲染 */
class HtmlBlockWidget extends WidgetType {
  constructor(
    readonly from: number,
    readonly html: string
  ) {
    super()
  }

  eq(other: HtmlBlockWidget): boolean {
    return other.from === this.from && other.html === this.html
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'md-html-block'
    wrap.innerHTML = this.html
    // 顺带挡住块里的 <a>：应用窗口里点链接会把整个界面导航走
    revealOnClick(wrap, view, () => this.from)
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

/** 剪贴板：Electron API → navigator → execCommand 逐级兜底，返回是否写入成功 */
async function writeTableClipboard(text: string): Promise<boolean> {
  try {
    if (window.orbit?.clipboard?.writeText) {
      await window.orbit.clipboard.writeText(text)
      return true
    }
  } catch {
    // 权限或服务异常时继续走浏览器兜底，不能让「复制表格」静默失败
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 同上
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    area.setSelectionRange(0, text.length)
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

async function readTableClipboard(): Promise<string> {
  try {
    if (window.orbit?.clipboard?.readText) return await window.orbit.clipboard.readText()
  } catch {
    // 主进程读取失败时退回浏览器 API
  }
  try {
    if (navigator.clipboard?.readText) return await navigator.clipboard.readText()
  } catch {
    // 没有权限就当剪贴板为空
  }
  return ''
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
  | 'alignLeft'
  | 'alignCenter'
  | 'alignRight'
  | 'alignNone'
  | 'deleteTable'
  | 'copyTable'
  | 'clearTable'
  | 'editSource'

/** 表格单元格坐标：row 是源码行号（0 表头、1 分隔行、2 起数据行） */
interface TableCellCoord { row: number; col: number }

/** 选中的矩形区域：anchor/focus 用来记录拖拽方向，row/col 范围用来批量操作 */
interface TableCellSelection {
  anchor: TableCellCoord
  focus: TableCellCoord
  rowFrom: number
  rowTo: number
  colFrom: number
  colTo: number
}

/** 右键菜单里的单元格操作：除了改内容，剪贴板动作在组件里单独处理 */
type TableCellAction =
  | 'clearCells'
  | 'deleteCells'
  | 'formatBold'
  | 'formatItalic'
  | 'formatStrike'
  | 'formatHighlight'
  | 'formatUnderline'
  | 'formatSuperscript'
  | 'formatSubscript'
  | 'formatCode'
  | 'formatClear'
  // 单元格级对齐：Markdown 分隔行只能控制整列，单格对齐只能写进单元格的 HTML
  | 'cellAlignLeft'
  | 'cellAlignCenter'
  | 'cellAlignRight'
  | 'cellAlignNone'

/** 工具栏里的对齐操作：改分隔行对应列的标记，不影响单元格内容 */
type TableAlign = 'left' | 'center' | 'right' | 'none'

/** 表格里真正有 DOM 单元格的源码行：表头 + 数据行，跳过分隔行 */
function tableCellRows(rowCount: number): number[] {
  return [0, ...Array.from({ length: Math.max(0, rowCount - 2) }, (_, i) => i + 2)]
}

/** 把拖拽起点/终点规整成矩形，并把列号夹在现有表格范围内 */
function normalizeCellSelection(
  anchor: TableCellCoord,
  focus: TableCellCoord,
  rowCount: number,
  colCount: number
): TableCellSelection {
  const rows = tableCellRows(rowCount)
  const ai = Math.max(0, rows.indexOf(anchor.row))
  const bi = Math.max(0, rows.indexOf(focus.row))
  const lo = Math.min(ai, bi)
  const hi = Math.max(ai, bi)
  const maxCol = Math.max(0, colCount - 1)
  return {
    anchor,
    focus,
    rowFrom: rows[lo] ?? 0,
    rowTo: rows[hi] ?? 0,
    colFrom: Math.max(0, Math.min(anchor.col, focus.col, maxCol)),
    colTo: Math.min(maxCol, Math.max(anchor.col, focus.col))
  }
}

/** 单元格级对齐写成行内 HTML：Markdown 的分隔行只能控制整列，做不到只改一格 */
type CellAlign = 'left' | 'center' | 'right' | 'none'
const CELL_ALIGN_WRAP = /^<span style="display:block;text-align:(left|center|right)">([\s\S]*)<\/span>$/

/** 拆掉对齐包装，编辑框里只显示正文；同时把原对齐方式带回来，提交时再套上 */
function splitCellAlign(text: string): { text: string; align: CellAlign } {
  const match = CELL_ALIGN_WRAP.exec(text.trim())
  if (!match) return { text, align: 'none' }
  return { text: match[2], align: match[1] as CellAlign }
}

/** 套 / 换 / 脱单元格对齐；重复设置同一种对齐不会产生嵌套 */
function alignCellText(text: string, align: CellAlign): string {
  const { text: plain } = splitCellAlign(text)
  if (align === 'none') return plain
  return `<span style="display:block;text-align:${align}">${plain}</span>`
}

/** 给单个单元格套 / 脱行内 Markdown 标记；clear 会剥掉常见格式 */
function formatCellText(text: string, action: TableCellAction): string {
  if (action === 'clearCells' || action === 'deleteCells') return text
  if (
    action === 'cellAlignLeft' ||
    action === 'cellAlignCenter' ||
    action === 'cellAlignRight' ||
    action === 'cellAlignNone'
  ) {
    const align: CellAlign =
      action === 'cellAlignLeft' ? 'left'
      : action === 'cellAlignCenter' ? 'center'
      : action === 'cellAlignRight' ? 'right'
      : 'none'
    return alignCellText(text, align)
  }
  // 与编辑器顶部工具栏共用同一套标记：下划线 / 上下标直接写 HTML，
  // 高亮写 `==`，由 markdown 管线统一渲染成 <mark>。
  const markers: Partial<Record<TableCellAction, [open: string, close: string]>> = {
    formatBold: ['**', '**'],
    formatItalic: ['*', '*'],
    formatStrike: ['~~', '~~'],
    formatHighlight: ['==', '=='],
    formatUnderline: ['<u>', '</u>'],
    formatSuperscript: ['<sup>', '</sup>'],
    formatSubscript: ['<sub>', '</sub>'],
    formatCode: ['`', '`']
  }
  // 先拆掉对齐包装再处理格式，否则加粗会把整段 HTML 一起套进 **，** 里
  const { text: base, align } = splitCellAlign(text)
  if (action === 'formatClear') {
    return base
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1')
      .replace(/==([^=]+)==/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/<\/?(?:u|sup|sub|mark)>/g, '')
  }
  const pair = markers[action]
  if (!pair) return text
  const [open, close] = pair
  const raw = base.trim()
  if (!raw) return text
  // 已经套了同一种标记就脱掉，重复点不会越套越厚
  const formatted =
    raw.startsWith(open) && raw.endsWith(close) && raw.length > open.length + close.length
      ? raw.slice(open.length, -close.length)
      : `${open}${raw}${close}`
  return alignCellText(formatted, align)
}

/**
 * 按现有分隔标记生成新的对齐标记。
 * 保留原来的短横线长度，避免仅仅切换对齐就让整行宽度跳动。
 */
function alignmentMarker(cell: string | undefined, align: TableAlign): string {
  const raw = (cell ?? '').trim()
  const coreRaw = raw.replace(/^:+/, '').replace(/:+$/, '').trim()
  const core = /^-+$/.test(coreRaw) ? coreRaw : '---'
  if (align === 'left') return `:${core}`
  if (align === 'center') return `:${core}:`
  if (align === 'right') return `${core}:`
  return core
}

/** 菜单项：[文案, 操作, 当前目标是否允许, 快捷键动作] */
type TableMenuItem = [
  label: string,
  action: TableAction,
  enabled: boolean,
  shortcut?: KeybindingAction
]

/**
 * 「更多」菜单的内容。
 * 删除 / 移动 / 对齐已经有顶部工具条，这里不再重复；换成插入、复制、清空与源码出口。
 * 参数 row：目标在源码里的行号（0 表头、1 分隔行、2 起才是数据行）。
 */
function tableMenuGroups(row: number): TableMenuItem[][] {
  return [
    [
      ['上方插入行', 'rowAbove', row >= 2, 'table.row-above'],
      ['下方插入行', 'rowBelow', true, 'table.row-below'],
      ['左侧插入列', 'colLeft', true, 'table.col-left'],
      ['右侧插入列', 'colRight', true, 'table.col-right']
    ],
    [
      ['复制表格', 'copyTable', true, 'table.copy'],
      ['清空整表内容', 'clearTable', true]
    ],
    // 需要手写 Markdown 细节时的出口：退回源码视图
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
  // 对齐包装是给渲染用的，编辑框里只显示正文；提交时按 dataset 套回去
  const source = cellSourceText(view, tableFrom, row, col)
  const split = splitCellAlign(source)
  input.value = split.text
  input.dataset.align = split.align
  // 输入框盖住原单元格时继承它的实际对齐：列对齐 / 单元格级对齐都不会在选中后变成左对齐
  const alignSource = cell.querySelector<HTMLElement>('[style*="text-align"]') ?? cell
  const cellAlign = window.getComputedStyle(alignSource).textAlign
  input.style.textAlign = cellAlign === 'start' ? 'left' : cellAlign === 'end' ? 'right' : cellAlign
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
  const value = alignCellText(
    normalizeCellText(input.value),
    (input.dataset.align as CellAlign | undefined) ?? 'none'
  )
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
  const open = (): boolean => {
    const cell = view.dom.querySelector<HTMLElement>(
      `.cm-lp-table[data-from="${tableFrom}"] [data-cell="${row}:${col}"]`
    )
    if (cell) openCellEditor(view, tableFrom, cell, row, col)
    return !!cell
  }
  // 正常情况下一帧内新 DOM 就位；但 rAF 在窗口不可见 / 被系统节流时根本不触发
  // （最小化到托盘、被全屏应用盖住都会这样），那样 Tab 换格就再也没有下文。
  // 补一个定时器兜底，谁先找到格子谁生效（openCellEditor 对同一格是幂等的）。
  requestAnimationFrame(open)
  setTimeout(open, 30)
}

/** 表格选中后才响应的快捷键；复用编辑器动作里的加粗 / 斜体 / 删除线 */
const TABLE_SHORTCUT_ACTIONS: KeybindingAction[] = [
  'table.copy',
  'table.copy-selection',
  'table.paste',
  'table.cut',
  'table.clear',
  'table.delete-cells',
  'table.align-left',
  'table.align-center',
  'table.align-right',
  'table.align-none',
  'table.row-above',
  'table.row-below',
  'table.col-left',
  'table.col-right',
  'editor.bold',
  'editor.italic',
  'editor.strike',
  'editor.highlight',
  'editor.underline',
  'editor.superscript',
  'editor.subscript',
  'editor.code',
  'editor.clear-format'
]
type TableCommand = (action: KeybindingAction, e: KeyboardEvent) => boolean
let tableCommandProvider: TableCommand | null = null
let tableCommandOwner: object | null = null
function setTableCommandProvider(owner: object, command: TableCommand): void {
  tableCommandOwner = owner
  tableCommandProvider = command
}
function clearTableCommandProvider(owner: object): void {
  if (tableCommandOwner !== owner) return
  tableCommandOwner = null
  tableCommandProvider = null
}
for (const action of TABLE_SHORTCUT_ACTIONS) {
  registerCommand(action, (e) => tableCommandProvider?.(action, e) ?? false)
}

/** 菜单项右侧显示的快捷键；用户改过键位后跟着设置走 */
function keyHint(action: KeybindingAction): string {
  return (keymap.bindings[action] ?? []).join('+')
}

/** 给菜单按钮追加快捷键提示，键位被清空时什么都不加 */
function withKeyHint(button: HTMLElement, label: string, action?: KeybindingAction): void {
  button.textContent = ''
  const text = document.createElement('span')
  text.textContent = label
  button.append(text)
  const hint = action ? keyHint(action) : ''
  if (!hint) return
  const key = document.createElement('span')
  key.className = 'key-hint'
  key.textContent = hint
  button.append(key)
}

/**
 * 当前选中（点击过）的表格工具栏。
 * 表格 widget 会因每次文档事务重建，选中态必须放在模块级，才能跨重建保留。
 */
let activeTableFrom: number | null = null
let activeTableTarget: { row: number; col: number } | null = null
/** 多单元格选区同样跨 widget 重建保留，右键菜单与工具栏都按它工作 */
let activeTableSelection: TableCellSelection | null = null
let closeActiveTableToolbar: (() => void) | null = null
/**
 * 右键菜单全编辑器共用一份，不绑在任何 widget 实例上。
 * 表格 widget 会因为选区 / 文档事务频繁重建；以前每个 widget 自己建菜单，
 * 新实例 toDOM 时会删掉旧菜单，刚好在右键后重建就表现为「右键没反应」，
 * 多张表并存时 close 引用还会指向别的表格，点外面关不掉。
 */
let tableContextMenu: HTMLElement | null = null
/** mousedown 已经就地开过菜单时，紧随其后的 contextmenu 不能再开一次：
 *  openCtx 会让表格上移/下移，同一屏幕坐标会落到另一格，出现「右键甲格却改了表头」 */
let tableCtxOpenedAt = 0
function ensureTableContextMenu(): HTMLElement {
  if (tableContextMenu?.isConnected) return tableContextMenu
  document.querySelectorAll('.cm-lp-ctx').forEach((el) => el.remove())
  const ctx = document.createElement('div')
  ctx.className = 'cm-lp-ctx'
  ctx.hidden = true
  document.body.append(ctx)
  tableContextMenu = ctx
  return ctx
}
function closeTableContextMenu(): void {
  if (tableContextMenu) tableContextMenu.hidden = true
}

/** 点击表格外后收起工具栏 */
function dismissActiveTableToolbar(): void {
  closeActiveTableToolbar?.()
}

/**
 * 全局只装一次：只有在表格外按下指针时才收起工具栏。
 *
 * 不用 focusout 判断「失焦」：点同一张表的另一格、工具条按钮触发结构操作、
 * 组件重建导致的输入框移除，都会发出 focusout，却都不是用户离开表格。
 * 那会让工具栏在第一次点选后立刻消失，后面的格子没法再操作。
 */
let tableToolbarDismissInstalled = false
function installTableToolbarDismiss(): void {
  if (tableToolbarDismissInstalled || typeof document === 'undefined') return
  tableToolbarDismissInstalled = true
  document.addEventListener(
    'pointerdown',
    (e) => {
      const target = e.target
      if (!(target instanceof HTMLElement)) return
      // 右键菜单自己的按钮由 makeButton 遮挡事件，点它不是「点到别处」
      if (!target.closest('.cm-lp-ctx')) closeTableContextMenu()
      // 工具条和表格本体内部的点击都不算失焦；点别的表格时先关掉旧工具条，
      // 随后新表格自己的 mousedown 会把自己设为选中态。
      if (target.closest('.cm-lp-table.is-active')) return
      dismissActiveTableToolbar()
    },
    true
  )
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeTableContextMenu()
  })
  window.addEventListener('scroll', () => closeTableContextMenu(), true)
  window.addEventListener('resize', () => closeTableContextMenu())
}

/**
 * 表格块：整块渲染成真表格，点格子就地编辑，表格始终保持渲染态。
 * - 点某个单元格：格子上盖一层输入框直接改，Enter / 失焦提交，Tab 跳下一格，并浮出工具条；
 * - 点工具条：对齐、移动、删除行列 / 表格；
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

  destroy(): void {
    clearTableCommandProvider(this)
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

    // 「复制表格」只写剪贴板，不动文档，也不该让工具栏失焦
    if (action === 'copyTable') {
      void this.copyTable(view)
      return
    }

    if (action === 'deleteTable') {
      // 整块删掉，连同紧跟其后的换行；否则会留下一个空行。
      dismissActiveTableToolbar()
      if (cellEditor) closeCellEditor()
      const doc = view.state.doc
      const end = Math.min(doc.length, this.to + (doc.sliceString(this.to, this.to + 1) === '\n' ? 1 : 0))
      view.dispatch({ changes: { from: this.from, to: end } })
      view.focus()
      return
    }

    // 操作前是否正在编辑某一格：是的话操作完把编辑焦点带到目标的「新位置」
    const keepCellFocus = !!cellEditor
    const grid = this.rows.map((line) => splitRow(line))
    // 正在编辑的单元格先并进矩阵：一次 dispatch 同时完成「改内容 + 改结构」，
    // 既不会丢掉刚敲的字，也不用分两次 dispatch 让 this.rows 变成旧值
    this.flushCellEditor(grid)
    const columns = grid[0]?.length ?? 0
    const lastRow = grid.length - 1
    /** 新数据行：列数与表头对齐，全部留空 */
    const blankRow = (): string[] => new Array(columns).fill('')
    /** 操作后目标格的新位置；行列移动时跟着内容走，而不是留在原坐标 */
    let nextTarget: { row: number; col: number } = { row, col }

    switch (action) {
      case 'addRow':
        grid.push(blankRow())
        break
      case 'clearTable':
        // 分隔行必须保留合法标记，否则整张表会退化成普通文本
        grid.forEach((cells, i) => { if (i !== 1) cells.fill('') })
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
        // 删掉的是目标行：焦点落到补上来的下一行；没有数据行了就不再跟随
        nextTarget = grid.length > 2 ? { row: Math.max(2, Math.min(row, grid.length - 1)), col } : { row, col }
        break
      case 'removeCol':
        if (columns <= 1 || col < 0 || col >= columns) return
        grid.forEach((cells) => cells.splice(col, 1))
        // 删掉的是目标列：焦点落到右侧补上来的那一列；删的是末列则退回前一列
        nextTarget = { row, col: Math.min(col, columns - 2) }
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
        nextTarget = { row: row - 1, col }
        break
      }
      case 'moveRowDown': {
        if (row < 2 || row >= lastRow) return
        const moved = grid[row + 1]
        grid[row + 1] = grid[row]
        grid[row] = moved
        nextTarget = { row: row + 1, col }
        break
      }
      case 'moveColLeft': {
        if (col <= 0) return
        for (const cells of grid) {
          const moved = cells[col - 1]
          cells[col - 1] = cells[col]
          cells[col] = moved
        }
        nextTarget = { row, col: col - 1 }
        break
      }
      case 'moveColRight': {
        if (col >= columns - 1) return
        for (const cells of grid) {
          const moved = cells[col + 1]
          cells[col + 1] = cells[col]
          cells[col] = moved
        }
        nextTarget = { row, col: col + 1 }
        break
      }
      case 'alignLeft':
      case 'alignCenter':
      case 'alignRight':
      case 'alignNone': {
        const delimiter = grid[1]
        if (!delimiter || col < 0 || col >= delimiter.length) return
        const align: TableAlign =
          action === 'alignLeft' ? 'left'
          : action === 'alignCenter' ? 'center'
          : action === 'alignRight' ? 'right'
          : 'none'
        const marker = alignmentMarker(delimiter[col], align)
        if (delimiter[col] === marker) return
        delimiter[col] = marker
        break
      }
    }

    // 模块级目标跟着内容走到新位置。必须在 dispatch 前写好：组件可能在 dispatch 内
    // 同步重建，晚一步就会按旧坐标渲染工具条（按钮可用性还停在上一个格子）。
    activeTableFrom = this.from
    activeTableTarget = nextTarget
    view.dispatch({
      changes: { from: this.from, to: this.to, insert: joinRows(grid) }
    })
    view.focus()
    // 原先正在编辑这一格：在新位置重新打开编辑框，鼠标 / 键盘焦点都跟着目标走。
    // 只从悬停选中的目标（没点过格子）则不擅自打开编辑框。
    if (keepCellFocus) focusCell(view, this.from, nextTarget.row, nextTarget.col)
  }

  /**
   * 复制整张表格：从文档实时读源码，避免 widget 重建后 this.rows 还是旧快照。
   * 正在编辑某一格时把输入框里的新内容并进副本，但不动文档、不关编辑框。
   */
  private async copyTable(view: EditorView): Promise<boolean> {
    const rows = tableRowsAt(view, this.from)
    const input = cellEditor?.input
    if (input?.isConnected) {
      const row = Number(input.dataset.row)
      const col = Number(input.dataset.col)
      const line = rows[row]
      const range = line ? cellRange(line, 0, col) : null
      if (line && range) {
        const value = alignCellText(
          normalizeCellText(input.value),
          (input.dataset.align as CellAlign | undefined) ?? 'none'
        )
        rows[row] = line.slice(0, range.from) + value + line.slice(range.to)
      }
    }
    return writeTableClipboard(rows.join('\n'))
  }

  /** 把正在编辑的单元格内容并进矩阵（结构操作前调用，避免丢掉用户刚输入的文字） */
  private flushCellEditor(grid: string[][]): void {
    if (!cellEditor) return
    const row = Number(cellEditor.input.dataset.row)
    const col = Number(cellEditor.input.dataset.col)
    const cells = grid[row]
    if (cells && col < cells.length) {
      // 编辑框里只放正文，对齐方式存在 dataset 上；写回时必须套回去，
      // 否则给正在编辑的格子套格式会顺手丢掉原来的单元格对齐
      cells[col] = alignCellText(
        normalizeCellText(cellEditor.input.value),
        (cellEditor.input.dataset.align as CellAlign | undefined) ?? 'none'
      )
    }
    closeCellEditor()
  }

  /** 选区覆盖到的所有单元格坐标（跳过分隔行） */
  private cellsIn(range: TableCellSelection): TableCellCoord[] {
    const result: TableCellCoord[] = []
    for (const row of tableCellRows(this.rows.length)) {
      if (row < range.rowFrom || row > range.rowTo) continue
      for (let col = range.colFrom; col <= range.colTo; col++) {
        if (col < (splitRow(this.rows[0] ?? '').length)) result.push({ row, col })
      }
    }
    return result
  }

  /** 右键菜单里的批量操作：一次 dispatch 写完所有格子，选区保持高亮 */
  private applyCellAction(view: EditorView, action: TableCellAction, range: TableCellSelection): void {
    const grid = this.rows.map((line) => splitRow(line))
    this.flushCellEditor(grid)

    if (action === 'deleteCells') {
      // Markdown 表格必须保持矩形：每个选中行都把选中的格子删掉，右侧整体左移，末尾补空格。
      const removed = new Set<number>()
      for (let c = range.colFrom; c <= range.colTo; c++) removed.add(c)
      for (const row of tableCellRows(this.rows.length)) {
        if (row < range.rowFrom || row > range.rowTo || !grid[row]) continue
        grid[row] = [...grid[row].filter((_, i) => !removed.has(i)), ...new Array(removed.size).fill('')]
      }
    } else {
      for (const { row, col } of this.cellsIn(range)) {
        const cells = grid[row]
        if (!cells || col >= cells.length) continue
        cells[col] = action === 'clearCells' ? '' : formatCellText(cells[col], action)
      }
    }

    activeTableFrom = this.from
    activeTableSelection = range
    activeTableTarget = { row: range.focus.row, col: range.focus.col }
    view.dispatch({ changes: { from: this.from, to: this.to, insert: joinRows(grid) } })
    view.focus()
  }

  /** 复制选区：TSV 布局，粘到表格/Excel 都能对上行列 */
  private copySelection(view: EditorView, range: TableCellSelection): void {
    const lines: string[] = []
    for (const row of tableCellRows(this.rows.length)) {
      if (row < range.rowFrom || row > range.rowTo) continue
      const cells: string[] = []
      for (let col = range.colFrom; col <= range.colTo; col++) {
        // 正在编辑的格子以输入框为准，避免复制到的还是上一次提交前的内容
        const input = cellEditor?.input
        const source =
          input && Number(input.dataset.row) === row && Number(input.dataset.col) === col
            ? normalizeCellText(input.value)
            : cellSourceText(view, this.from, row, col)
        // 复制纯正文：对齐包装是显示样式，贴到表格软件里不该看到 HTML
        cells.push(splitCellAlign(source).text)
      }
      lines.push(cells.join('\t'))
    }
    void writeTableClipboard(lines.join('\n'))
  }

  /** 粘贴：从选区左上角开始铺开；单选格时按剪贴板内容自动扩展区域 */
  private async pasteSelection(view: EditorView, range: TableCellSelection): Promise<void> {
    const text = await readTableClipboard()
    if (!text) return
    const lines = text.replace(/\r/g, '').split('\n')
    const widths = lines.map((line) => line.split('\t').length)
    const single = range.rowFrom === range.rowTo && range.colFrom === range.colTo
    const rowNumbers = tableCellRows(this.rows.length)
    const endRow = single
      ? rowNumbers[Math.min(rowNumbers.indexOf(range.rowFrom) + lines.length - 1, rowNumbers.length - 1)] ?? range.rowTo
      : range.rowTo
    const endCol = single
      ? Math.min(range.colFrom + Math.max(0, ...widths) - 1, (splitRow(this.rows[0] ?? '').length || 1) - 1)
      : range.colTo

    const grid = this.rows.map((line) => splitRow(line))
    this.flushCellEditor(grid)
    lines.forEach((line, i) => {
      const row = rowNumbers[rowNumbers.indexOf(range.rowFrom) + i]
      if (row == null || row > endRow) return
      line.split('\t').forEach((value, j) => {
        const col = range.colFrom + j
        if (col <= endCol && col < (grid[row]?.length ?? 0)) grid[row][col] = normalizeCellText(value)
      })
    })

    const next: TableCellSelection = {
      ...range,
      rowTo: endRow,
      colTo: endCol,
      focus: { row: endRow, col: endCol }
    }
    activeTableFrom = this.from
    activeTableSelection = next
    activeTableTarget = { row: endRow, col: endCol }
    view.dispatch({ changes: { from: this.from, to: this.to, insert: joinRows(grid) } })
    view.focus()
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
     * 目标是否已被「点选」锁住。
     *
     * 悬停只能在没有点选时兜底：一旦点过某一格，目标就固定在这一格上。
     * 否则鼠标从格子移向右上角「⋯」的途中会掠过一串格子（按钮正对着表头那一行），
     * 目标被改写成按钮旁边那一格；落在表头时 `row >= 2` 不成立，
     * 菜单里的行操作全部置灰，看起来就是「点了 ⋯ 却改错了格 / 操作失败」。
     */
    let pinned = false

    /** 多单元格选区：拖拽起点 + 当前矩形，同样跨 widget 重建保存 */
    let selection: TableCellSelection | null = null
    let selectionAnchor: TableCellCoord | null = null
    const cellAt = (coord: TableCellCoord): HTMLElement | null =>
      scroll.querySelector<HTMLElement>(`[data-cell="${coord.row}:${coord.col}"]`)
    const coordOf = (cell: HTMLElement): TableCellCoord | null => {
      const raw = cell.dataset.cell
      if (!raw) return null
      const [row, col] = raw.split(':').map(Number)
      return Number.isFinite(row) && Number.isFinite(col) ? { row, col } : null
    }
    const paintSelection = (): void => {
      scroll.querySelectorAll('.is-selected').forEach((el) => el.classList.remove('is-selected'))
      if (!selection) return
      for (const coord of this.cellsIn(selection)) cellAt(coord)?.classList.add('is-selected')
    }
    /** 选中单个格子或一段矩形；focus 决定工具条和右键操作的目标格 */
    const selectCells = (
      anchor: TableCellCoord,
      focus: TableCellCoord,
      updateToolbar = true
    ): void => {
      selection = normalizeCellSelection(anchor, focus, rowCount, colCount)
      selectionAnchor = anchor
      activeTableFrom = this.from
      activeTableSelection = selection
      targetRow = focus.row
      targetCol = focus.col
      targetCell = cellAt(focus)
      pinned = true
      paintSelection()
      if (updateToolbar) {
        renderToolbar()
        showToolbar()
      }
    }
    const clearSelection = (): void => {
      selection = null
      selectionAnchor = null
      activeTableSelection = null
      paintSelection()
    }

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
      // 全站统一 tooltip（src/renderer/src/tooltip.ts 的 .tip 浮层）：只写 data-tip，
      // 不设原生 title，否则系统提示条会和自绘浮层叠在一起。
      button.dataset.tip = title
      button.setAttribute('aria-label', title)
      const shield = (e: Event) => {
        e.preventDefault()
        e.stopPropagation()
      }
      button.addEventListener('mousedown', shield)
      button.addEventListener('click', (e) => e.stopPropagation())
      return button
    }

    /** 快捷键处理器在选区 / 菜单定义之后赋值，这里先留个位置 */
    let runShortcut: TableCommand | null = null

    /**
     * 工具栏的选中态。widget 会因文档事务重建，所以状态登记在模块级，
     * 新 DOM 挂上时按表格起点恢复；点别处则由全局监听收起。
     */
    const hideToolbar = (): void => {
      wrap.classList.remove('is-active')
      toolbar.setAttribute('aria-hidden', 'true')
      // padding-top 从 48px 收回 10px，让 CM 重算这一块的高度
      if (view.dom.isConnected) view.requestMeasure()
      if (closeActiveTableToolbar === hideToolbar) {
        closeActiveTableToolbar = null
        activeTableFrom = null
        activeTableTarget = null
        activeTableSelection = null
        clearTableCommandProvider(this)
      }
    }
    const showToolbar = (): void => {
      // 拖拽多选时每次移动都会改目标，但只有首次激活才改变块高度；
      // 每次都 requestMeasure 会让 widget 在中途重建，后续 mousemove 就落在旧 DOM 上。
      const wasActive = wrap.classList.contains('is-active')
      if (closeActiveTableToolbar && closeActiveTableToolbar !== hideToolbar) closeActiveTableToolbar()
      activeTableFrom = this.from
      activeTableTarget = { row: targetRow, col: targetCol }
      closeActiveTableToolbar = hideToolbar
      wrap.classList.add('is-active')
      toolbar.setAttribute('aria-hidden', 'false')
      if (runShortcut) setTableCommandProvider(this, runShortcut)
      if (!wasActive && view.dom.isConnected) view.requestMeasure()
    }

    const toolbar = document.createElement('div')
    toolbar.className = 'cm-lp-table-toolbar'
    toolbar.setAttribute('aria-hidden', 'true')

    /** 简单的静态图标，避免引入图标库；全是固定字符串，不接受外部输入 */
    const svgIcon = (kind: 'alignLeft' | 'alignCenter' | 'alignRight' | 'trash'): string => {
      const line = (y: number, x1: number, x2: number): string =>
        `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>`
      if (kind === 'alignLeft') {
        return `<svg viewBox="0 0 20 20" width="15" height="15">${line(5, 3, 17)}${line(10, 3, 12)}${line(15, 3, 15)}</svg>`
      }
      if (kind === 'alignCenter') {
        return `<svg viewBox="0 0 20 20" width="15" height="15">${line(5, 3, 17)}${line(10, 6, 14)}${line(15, 4, 16)}</svg>`
      }
      if (kind === 'alignRight') {
        return `<svg viewBox="0 0 20 20" width="15" height="15">${line(5, 3, 17)}${line(10, 8, 17)}${line(15, 5, 17)}</svg>`
      }
      return `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10M9 9v4M11 9v4"/></svg>`
    }

    const separator = (): HTMLSpanElement => {
      const sep = document.createElement('span')
      sep.className = 'tb-sep'
      return sep
    }

    /** 工具条按钮：沿用 makeButton 的事件遮挡，点完不改焦点也不改选区 */
    const tbButton = (
      className: string,
      content: string,
      title: string,
      action: TableAction,
      enabled = true,
      asHtml = false
    ): HTMLButtonElement => {
      const button = makeButton(`tb ${className}`, '', title)
      if (asHtml) button.innerHTML = content
      else button.textContent = content
      button.disabled = !enabled
      button.addEventListener('click', () => {
        this.applyAction(view, action, targetRow, targetCol)
      })
      return button
    }

    /** 按当前选中的格子重建工具条：不可用的操作置灰，免得点了没反应 */
    const renderToolbar = (): void => {
      toolbar.textContent = ''
      toolbar.append(
        tbButton('tb-icon', svgIcon('alignLeft'), '本列左对齐', 'alignLeft', colCount > 0, true),
        tbButton('tb-icon', svgIcon('alignCenter'), '本列居中对齐', 'alignCenter', colCount > 0, true),
        tbButton('tb-icon', svgIcon('alignRight'), '本列右对齐', 'alignRight', colCount > 0, true),
        separator(),
        tbButton('tb-icon', '↑', '上移本行', 'moveRowUp', targetRow >= 3),
        tbButton('tb-icon', '↓', '下移本行', 'moveRowDown', targetRow >= 2 && targetRow < rowCount - 1),
        tbButton('tb-icon', '←', '左移本列', 'moveColLeft', targetCol > 0),
        tbButton('tb-icon', '→', '右移本列', 'moveColRight', targetCol < colCount - 1),
        tbButton('tb-icon', '↻', '清除本列对齐', 'alignNone', colCount > 0),
        separator(),
        tbButton('tb-text', '删除行', '删除本行', 'removeRow', targetRow >= 2 && rowCount > 2),
        tbButton('tb-text', '删除列', '删除本列', 'removeCol', colCount > 1),
        tbButton('tb-icon tb-danger', svgIcon('trash'), '删除整张表格', 'deleteTable', true, true)
      )
    }
    renderToolbar()
    // 切换表格/笔记时，同一位置的 widget 会重建；按模块级状态恢复展开、目标和多格选区
    if (activeTableFrom === this.from && activeTableTarget) {
      targetRow = activeTableTarget.row
      targetCol = activeTableTarget.col
      pinned = true
      if (activeTableFrom === this.from && activeTableSelection) {
        selection = activeTableSelection
        selectionAnchor = activeTableSelection.anchor
        paintSelection()
        targetRow = activeTableSelection.focus.row
        targetCol = activeTableSelection.focus.col
        targetCell = cellAt(activeTableSelection.focus)
      }
      renderToolbar()
      showToolbar()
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

      tableMenuGroups(targetRow).forEach((items, index) => {
        if (index > 0) {
          const sep = document.createElement('div')
          sep.className = 'cm-lp-table-menu-sep'
          menu.append(sep)
        }
        for (const [label, action, enabled, shortcut] of items) {
          const item = makeButton('', label, label)
          withKeyHint(item, label, shortcut)
          item.disabled = !enabled
          item.addEventListener('click', () => {
            if (action === 'copyTable') {
              // 复制不动文档，菜单先留着显示结果，用户能确认到底写没写进剪贴板
              void this.copyTable(view).then((ok) => {
                item.textContent = ok ? '已复制' : '复制失败'
                window.setTimeout(() => {
                  closeMenu()
                  item.textContent = label
                }, ok ? 450 : 1200)
              })
              return
            }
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

    /**
     * 右键菜单：挂在 body 上用 fixed 定位，避免被编辑器的滚动区裁切。
     * 单格显示行列 / 对齐 / 清空；多格显示批量清空、删除、剪贴板与文本格式。
     */
    // 菜单是全局单例：widget 重建不会把刚打开的菜单连根拔掉，
    // 多张表也不会出现「关的是另一张表的菜单」。
    const ctx = ensureTableContextMenu()

    const ctxSep = (): HTMLDivElement => {
      const sep = document.createElement('div')
      sep.className = 'cm-lp-ctx-sep'
      return sep
    }
    const ctxButton = (
      label: string,
      run: () => void,
      danger = false,
      shortcut?: KeybindingAction
    ): HTMLButtonElement => {
      const button = makeButton(`cm-lp-ctx-item${danger ? ' danger' : ''}`, label, label)
      withKeyHint(button, label, shortcut)
      // 菜单项本身文字已经说明功能，不再叠一层 tooltip
      button.removeAttribute('data-tip')
      button.addEventListener('click', () => {
        closeTableContextMenu()
        run()
      })
      return button
    }
    const ctxHead = (text: string): HTMLDivElement => {
      const head = document.createElement('div')
      head.className = 'cm-lp-ctx-head'
      head.textContent = text
      return head
    }
    /**
     * 右键菜单的二级入口：悬停或点击展开，键盘 Tab 进入也会展开。
     * 子菜单仍挂在同一个全局菜单节点里，关闭逻辑不用额外维护。
     */
    const ctxSubmenu = (
      label: string,
      items: [label: string, run: () => void, shortcut?: KeybindingAction][]
    ): HTMLDivElement => {
      const row = document.createElement('div')
      row.className = 'cm-lp-ctx-sub'
      const trigger = makeButton('cm-lp-ctx-item cm-lp-ctx-sub-trigger', label, label)
      trigger.removeAttribute('data-tip')
      trigger.setAttribute('aria-haspopup', 'menu')
      trigger.setAttribute('aria-expanded', 'false')

      const panel = document.createElement('div')
      panel.className = 'cm-lp-ctx-submenu'
      panel.setAttribute('role', 'menu')
      for (const [itemLabel, run, shortcut] of items) {
        panel.append(ctxButton(itemLabel, run, false, shortcut))
      }

      const place = (): void => {
        panel.classList.remove('to-left')
        const rect = panel.getBoundingClientRect()
        if (rect.right > window.innerWidth - 8) {
          panel.classList.add('to-left')
          const flipped = panel.getBoundingClientRect()
          if (flipped.left < 8) panel.classList.remove('to-left')
        }
      }
      const open = (): void => {
        row.classList.add('is-open')
        trigger.setAttribute('aria-expanded', 'true')
        place()
      }
      const close = (): void => {
        row.classList.remove('is-open')
        trigger.setAttribute('aria-expanded', 'false')
      }
      row.addEventListener('mouseenter', open)
      row.addEventListener('mouseleave', close)
      row.addEventListener('focusin', open)
      row.addEventListener('focusout', (e) => {
        if (!row.contains(e.relatedTarget as Node | null)) close()
      })
      trigger.addEventListener('click', (e) => {
        e.stopPropagation()
        if (row.classList.contains('is-open')) close()
        else open()
      })
      row.append(trigger, panel)
      return row
    }
    // widget 可能在拖拽途中因 requestMeasure 重建，右键时以模块级选区为准，
    // 否则事件落在的实例可能还拿着重建前的局部状态。
    const currentSelection = (): TableCellSelection | null =>
      activeTableFrom === this.from && activeTableSelection ? activeTableSelection : selection
    const inSelection = (coord: TableCellCoord): boolean => {
      const current = currentSelection()
      return (
        !!current &&
        coord.row !== 1 &&
        coord.row >= current.rowFrom &&
        coord.row <= current.rowTo &&
        coord.col >= current.colFrom &&
        coord.col <= current.colTo
      )
    }

    runShortcut = (action, e): boolean => {
      if (activeTableFrom !== this.from) return false
      const range = currentSelection()
      if (!range) return false
      const target = e.target as HTMLElement | null
      const inCellInput = !!target?.closest('.cm-lp-table-cell-input')
      // 右键菜单打开时，菜单里列出的每个快捷键都必须执行对应功能。此时焦点还
      // 停在单元格输入框上，若照旧「让给输入框原生行为」，菜单标注的
      // Ctrl+C / Ctrl+V / Ctrl+X / Delete / Ctrl+Shift+Delete 就全都没反应。
      // 只有菜单没开、用户确实在格子里打字时，这几个键才留给输入框原生行为。
      const menuOpen = !!tableContextMenu && !tableContextMenu.hidden
      if (
        inCellInput &&
        !menuOpen &&
        (action === 'table.copy-selection' ||
          action === 'table.paste' ||
          action === 'table.cut' ||
          action === 'table.clear' ||
          action === 'table.delete-cells')
      ) return false

      closeTableContextMenu()
      const targetCellCoord = range.focus
      switch (action) {
        case 'table.copy':
          void this.copyTable(view)
          return true
        case 'table.copy-selection':
          this.copySelection(view, range)
          return true
        case 'table.paste':
          void this.pasteSelection(view, range)
          return true
        case 'table.cut':
          this.copySelection(view, range)
          this.applyCellAction(view, 'clearCells', range)
          return true
        case 'table.clear':
          this.applyCellAction(view, 'clearCells', range)
          return true
        case 'table.delete-cells':
          this.applyCellAction(view, 'deleteCells', range)
          return true
        case 'table.align-left':
          this.applyCellAction(view, 'cellAlignLeft', range)
          return true
        case 'table.align-center':
          this.applyCellAction(view, 'cellAlignCenter', range)
          return true
        case 'table.align-right':
          this.applyCellAction(view, 'cellAlignRight', range)
          return true
        case 'table.align-none':
          this.applyCellAction(view, 'cellAlignNone', range)
          return true
        case 'table.row-above':
          this.applyAction(view, 'rowAbove', targetCellCoord.row, targetCellCoord.col)
          return true
        case 'table.row-below':
          this.applyAction(view, 'rowBelow', targetCellCoord.row, targetCellCoord.col)
          return true
        case 'table.col-left':
          this.applyAction(view, 'colLeft', targetCellCoord.row, targetCellCoord.col)
          return true
        case 'table.col-right':
          this.applyAction(view, 'colRight', targetCellCoord.row, targetCellCoord.col)
          return true
        case 'editor.bold':
        case 'editor.italic':
        case 'editor.strike':
        case 'editor.highlight':
        case 'editor.underline':
        case 'editor.superscript':
        case 'editor.subscript':
        case 'editor.code':
        case 'editor.clear-format': {
          const format: TableCellAction =
            action === 'editor.bold' ? 'formatBold'
            : action === 'editor.italic' ? 'formatItalic'
            : action === 'editor.strike' ? 'formatStrike'
            : action === 'editor.highlight' ? 'formatHighlight'
            : action === 'editor.underline' ? 'formatUnderline'
            : action === 'editor.superscript' ? 'formatSuperscript'
            : action === 'editor.subscript' ? 'formatSubscript'
            : action === 'editor.code' ? 'formatCode'
            : 'formatClear'
          this.applyCellAction(view, format, range)
          return true
        }
        default:
          return false
      }
    }
    if (activeTableFrom === this.from) setTableCommandProvider(this, runShortcut)

    const openCtx = (e: MouseEvent, coord: TableCellCoord): void => {
      closeMenu()
      if (!inSelection(coord)) selectCells(coord, coord)
      const range = currentSelection() ?? normalizeCellSelection(coord, coord, rowCount, colCount)
      const isMulti = range.rowFrom !== range.rowTo || range.colFrom !== range.colTo
      ctx.textContent = ''
      // 右键菜单里的对齐只作用于选中的单元格；顶部工具条的「本列对齐」才改分隔行
      const appendCellAlign = (): void => {
        ctx.append(ctxHead('对齐 · 仅选中单元格'))
        ctx.append(ctxButton('左对齐', () => this.applyCellAction(view, 'cellAlignLeft', range), false, 'table.align-left'))
        ctx.append(ctxButton('居中对齐', () => this.applyCellAction(view, 'cellAlignCenter', range), false, 'table.align-center'))
        ctx.append(ctxButton('右对齐', () => this.applyCellAction(view, 'cellAlignRight', range), false, 'table.align-right'))
        ctx.append(ctxButton('清除对齐', () => this.applyCellAction(view, 'cellAlignNone', range), false, 'table.align-none'))
      }
      const appendTextStyle = (): void => {
        ctx.append(
          ctxSubmenu('文本样式', [
            ['加粗', () => this.applyCellAction(view, 'formatBold', range), 'editor.bold'],
            ['倾斜', () => this.applyCellAction(view, 'formatItalic', range), 'editor.italic'],
            ['删除线', () => this.applyCellAction(view, 'formatStrike', range), 'editor.strike'],
            ['高亮', () => this.applyCellAction(view, 'formatHighlight', range), 'editor.highlight'],
            ['下划线', () => this.applyCellAction(view, 'formatUnderline', range), 'editor.underline'],
            ['上标', () => this.applyCellAction(view, 'formatSuperscript', range), 'editor.superscript'],
            ['下标', () => this.applyCellAction(view, 'formatSubscript', range), 'editor.subscript'],
            ['行内代码', () => this.applyCellAction(view, 'formatCode', range), 'editor.code'],
            ['清除格式', () => this.applyCellAction(view, 'formatClear', range), 'editor.clear-format']
          ])
        )
      }

      if (isMulti) {
        const count = this.cellsIn(range).length
        ctx.append(ctxHead(`已选 ${count} 个单元格`))
        ctx.append(ctxButton('清空选中单元格', () => this.applyCellAction(view, 'clearCells', range), false, 'table.clear'))
        ctx.append(ctxButton('删除选中单元格', () => this.applyCellAction(view, 'deleteCells', range), true, 'table.delete-cells'))
        ctx.append(ctxSep())
        ctx.append(ctxButton('复制', () => this.copySelection(view, range), false, 'table.copy-selection'))
        ctx.append(ctxButton('粘贴', () => { void this.pasteSelection(view, range) }, false, 'table.paste'))
        ctx.append(ctxButton('剪切', () => {
          this.copySelection(view, range)
          this.applyCellAction(view, 'clearCells', range)
        }, false, 'table.cut'))
        ctx.append(ctxSep())
        appendTextStyle()
        ctx.append(ctxSep())
        appendCellAlign()
      } else {
        const target = { row: range.focus.row, col: range.focus.col }
        ctx.append(ctxHead(`单元格 · ${targetLabel()}`))
        ctx.append(ctxHead('行 / 列'))
        const insertAbove = ctxButton('上方插入行', () => this.applyAction(view, 'rowAbove', target.row, target.col), false, 'table.row-above')
        insertAbove.disabled = target.row < 2
        ctx.append(insertAbove)
        ctx.append(ctxButton('下方插入行', () => this.applyAction(view, 'rowBelow', target.row, target.col), false, 'table.row-below'))
        ctx.append(ctxButton('左侧插入列', () => this.applyAction(view, 'colLeft', target.row, target.col), false, 'table.col-left'))
        ctx.append(ctxButton('右侧插入列', () => this.applyAction(view, 'colRight', target.row, target.col), false, 'table.col-right'))
        ctx.append(ctxSep())
        appendTextStyle()
        ctx.append(ctxSep())
        appendCellAlign()
        ctx.append(ctxSep())
        ctx.append(ctxButton('清空当前单元格', () => this.applyCellAction(view, 'clearCells', range), false, 'table.clear'))
        ctx.append(ctxButton('复制', () => this.copySelection(view, range), false, 'table.copy-selection'))
        ctx.append(ctxButton('粘贴', () => { void this.pasteSelection(view, range) }, false, 'table.paste'))
      }

      ctx.hidden = false
      tableCtxOpenedAt = Date.now()
      const rect = ctx.getBoundingClientRect()
      const pad = 8
      const left = Math.max(pad, Math.min(e.clientX, window.innerWidth - rect.width - pad))
      const top = Math.max(pad, Math.min(e.clientY, window.innerHeight - rect.height - pad))
      ctx.style.left = `${left}px`
      ctx.style.top = `${top}px`
    }

    wrap.addEventListener('contextmenu', (e) => {
      // mousedown 已经处理过这一次右键：别再按变化后的坐标开一遍
      if (Date.now() - tableCtxOpenedAt < 500) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      const target = e.target as HTMLElement | null
      if (
        target?.closest(
          '.cm-lp-table-toolbar, .cm-lp-table-more, .cm-lp-table-add, .cm-lp-table-menu'
        )
      ) return
      const cell = target?.closest<HTMLElement>('td, th')
      if (!cell) return
      e.preventDefault()
      e.stopPropagation()
      const coord = coordOf(cell)
      if (!coord) return
      openCtx(e, coord)
    })

    wrap.append(toolbar, more, addCol, addRow, menu)

    // 记录悬停目标：只更新不清空，鼠标移向按钮时目标保持不变。
    // 点选过的格子（pinned）不再被悬停改写 —— 见 pinned 的说明
    wrap.addEventListener('mousemove', (e) => {
      // 菜单打开时冻结目标：菜单项已按打开瞬间的格子生成，不能让悬停再改它
      if (!menu.hidden || pinned) return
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
      if (wrap.classList.contains('is-active')) renderToolbar()
    })

    wrap.addEventListener('mousedown', (e) => {
      // 右键必须在这里就地开菜单：不 preventDefault 的话 CM6 会把选区塞进表格源码，
      // 整块立刻退回源码、contextmenu 落在编辑器上弹系统菜单（表现为「右键没效果」）。
      // contextmenu 监听仍保留作为兜底，两条路走同一个 openCtx，重复调用没有副作用。
      if (e.button !== 0) {
        e.preventDefault()
        e.stopPropagation()
        const rightTarget = e.target as HTMLElement | null
        if (
          rightTarget?.closest(
            '.cm-lp-table-toolbar, .cm-lp-table-more, .cm-lp-table-add, .cm-lp-table-menu'
          )
        ) return
        const rightCell = rightTarget?.closest<HTMLElement>('td, th')
        const rightCoord = rightCell ? coordOf(rightCell) : null
        if (rightCoord) openCtx(e, rightCoord)
        return
      }
      const target = e.target as HTMLElement | null

      // 控件自己的 mousedown 已经 preventDefault，这里直接放过；
      // 否则会落到最后「点空白处」的分支，把刚打开的菜单和光标位置一起打乱
      if (
        target?.closest(
          '.cm-lp-table-toolbar, .cm-lp-table-more, .cm-lp-table-add, .cm-lp-table-menu'
        )
      ) return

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

      // 点在单元格上：先选中，松开时再判断是「单击进入编辑」还是「拖拽多选」。
      // 以前是把光标 dispatch 进表格源码，但块组件一旦被选区碰到就不渲染，表格会立刻退回源码，
      // 所以这里绝不能动选区——只盖一层输入框，表格保持渲染态。
      const cell = target?.closest<HTMLElement>('td, th')
      const row = cell?.closest('tr')
      const table = row?.closest('table')
      if (cell && row && table) {
        e.preventDefault()
        // DOM 第 0 行是表头、第 1 行起是 tbody；源码里第 1 行是分隔行，所以整体后移一位
        const domIndex = domRows.indexOf(row)
        const lineIndex = domIndex === 0 ? 0 : domIndex + 1
        const col = [...row.children].indexOf(cell)
        const coord = { row: lineIndex, col }
        if (!menu.hidden) closeMenu()

        // Shift + 单击：以上一次点击的格子为锚点扩展选区
        if (e.shiftKey && selectionAnchor) {
          selectCells(selectionAnchor, coord)
          return
        }

        const startX = e.clientX
        const startY = e.clientY
        let dragged = false
        selectCells(coord, coord)
        const onMove = (ev: MouseEvent): void => {
          if (!dragged && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return
          dragged = true
          const over = ev.target instanceof HTMLElement ? ev.target.closest<HTMLElement>('td, th') : null
          if (!over || !wrap.contains(over)) return
          const next = coordOf(over)
          if (next) selectCells(selectionAnchor ?? coord, next)
        }
        const onUp = (): void => {
          document.removeEventListener('mousemove', onMove, true)
          document.removeEventListener('mouseup', onUp, true)
          if (!dragged) {
            // 单击才进入编辑；正在编辑另一格时先提交，再接力打开这一格
            if (cellEditor && cellEditor.cell !== cell) {
              commitCellEdit(view, this.from, { row: lineIndex, col })
            } else {
              openCellEditor(view, this.from, cell, lineIndex, col)
            }
          } else if (cellEditor) {
            commitCellEdit(view, this.from, null)
          }
        }
        document.addEventListener('mousemove', onMove, true)
        document.addEventListener('mouseup', onUp, true)
        return
      }

      // 点在表格的空白处（内边距、行与行之间）：收起编辑框、解除目标锁定，别把整块退回源码
      e.preventDefault()
      if (!menu.hidden) closeMenu()
      pinned = false
      clearSelection()
      if (cellEditor) commitCellEdit(view, this.from, null)
      // 点在表格自己的留白上同样算「选中这张表」
      renderToolbar()
      showToolbar()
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

/**
 * 语法树是增量、延迟解析的：刚挂载或刚切到某篇笔记时，树往往只解析了一部分，
 * 依赖 syntaxTree 的装饰就只覆盖已解析区域，没解析到的地方还显示源码。
 * 解析推进时 @codemirror/language 会派发一个 docChanged=false 的事务，
 * 单靠 docChanged/selectionSet/viewportChanged 捕获不到，装饰就一直停在半成品状态，
 * 直到用户点一下页面（selectionSet）才重算——表现为「点一下就好了」。
 * 这里比较前后两棵树的引用，解析一推进就触发重算，把缺失的装饰补上。
 */
function syntaxTreeProgressed(before: EditorState, after: EditorState): boolean {
  return syntaxTree(before) !== syntaxTree(after)
}

/** 代码块设置变化后显式请求重建块装饰（空事务不会触发 StateField 的 update 重建） */
const rebuildCodeBlocks = StateEffect.define<null>()

function createBlockField(opts: LivePreviewOptions) {
  return StateField.define<DecorationSet>({
    create(state) {
      return buildBlockDecorations(state, opts)
    },
    update(deco, tr) {
      if (
        tr.docChanged ||
        tr.selection ||
        syntaxTreeProgressed(tr.startState, tr.state) ||
        tr.effects.some((e) => e.is(rebuildCodeBlocks))
      )
        return buildBlockDecorations(tr.state, opts)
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
  /** 代码正文第一个字符的位置：点代码块时光标落到这里（点块首的 ``` 没意义） */
  codeFrom: number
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
        out.push({
          from: node.from,
          to: node.to,
          startLine,
          endLine,
          kind: 'html',
          text: raw,
          lang: '',
          codeFrom: node.from
        })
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
      out.push({
        from: node.from,
        to: node.to,
        startLine,
        endLine,
        kind,
        text: lines.join('\n'),
        lang,
        // 跳过围栏行和它的换行符；单行围栏（没有正文）夹到块尾，避免越界
        codeFrom: Math.min(node.from + first.length + 1, node.to)
      })
    }
  })

  return out
}

/** 代码高亮：语言不认识就返回空串，由 widget 退回纯文本；空语言用设置里的默认语言 */
function highlightCode(code: string, lang: string): string {
  const raw = normalizeLang(lang) || normalizeLang(codeBlockOptions.defaultLang)
  const use = raw === 'text' || raw === 'plaintext' ? '' : raw
  if (!use || !hljs.getLanguage(use)) return ''
  try {
    return hljs.highlight(code, { language: use, ignoreIllegals: true }).value
  } catch {
    return ''
  }
}

interface MathBlockRange {
  from: number
  to: number
  /**
   * 正文区间：开围栏换行之后，到闭围栏行首之前（不含正文最后一行末尾的换行）。
   * 若把换行也算进正文，编辑框里的源码末尾会多出一个空行，光标落到 source.length
   * 时停在换行之后，看起来和文字错开了一行（像被无形的换行换到了下一行）。
   */
  codeFrom: number
  codeTo: number
  startLine: number
  endLine: number
  tex: string
  /** 正文区间的原文（保留空格），编辑框用它做往返校验 */
  source: string
}

/**
 * 找出 `$$…$$` 公式块：单行写法和 `$$` 独占行的多行写法都支持。
 *
 * 单行写法（`$$(2585.62)_{10}=…$$`、`> $$x^{-y}=…$$`）以前被这里跳过，
 * 而行内公式规则又刻意避开含 `$$` 的行，结果整行显示成源码。
 * 多行块仍要求 `$$` 独占行首，避免把正文里的 "花费 $$ 表示…" 当成公式开头；
 * 没闭合就不算块，避免一个手误吃掉后面半篇笔记。
 */
function findMathBlocks(state: EditorState): MathBlockRange[] {
  const doc = state.doc
  const out: MathBlockRange[] = []

  // 代码围栏里的 `echo $$`、示例里的 `` `$$x$$` `` 都不是公式，
  // 用语法树把这些行排除，避免和代码块 widget 的整行替换打架
  const codeLines = new Set<number>()
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name !== 'FencedCode' && node.name !== 'InlineCode') return
      const first = doc.lineAt(node.from).number
      const last = doc.lineAt(Math.max(node.from, node.to - 1)).number
      for (let i = first; i <= last; i++) codeLines.add(i)
    }
  })

  for (let n = 1; n <= doc.lines; n++) {
    if (codeLines.has(n)) continue
    const line = doc.line(n)
    const text = line.text
    const open = text.indexOf('$$')
    if (open === -1) continue
    const prefix = text.slice(0, open)
    // 引用行 `> $$…$$` 也算块；其它前缀（比如 `**$$`）不当公式
    if (prefix.trim() && !/^[\s>]+$/.test(prefix)) continue

    const rest = text.slice(open + 2)
    if (rest.includes('$$')) {
      // 单行 $$…$$：块级公式，不是两个行内公式
      const close = text.indexOf('$$', open + 2)
      // 闭合后还有正文就交给普通段落，别把后半行吞进公式
      if (close === -1 || text.slice(close + 2).trim()) continue
      const tex = text.slice(open + 2, close)
      if (!tex.trim()) continue
      out.push({
        from: line.from,
        to: line.to,
        codeFrom: line.from + open + 2,
        codeTo: line.from + close,
        startLine: n,
        endLine: n,
        tex,
        source: tex
      })
      continue
    }
    if (prefix.trim()) continue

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

    const openLine = doc.line(n)
    const closeLine = doc.line(end)
    const codeFrom = Math.min(openLine.from + openLine.text.length + 1, closeLine.from)
    // 闭围栏行首前一个字符是正文最后一行的换行符，不能算进正文：
    // 否则源码末尾多一个 \n，编辑框凭空多一行空行，光标停到空行上。
    // 用 max 兜底空公式块（$$ 紧挨着 $$），避免 codeTo 小于 codeFrom。
    const codeTo = Math.max(codeFrom, closeLine.from - 1)
    out.push({
      from: openLine.from,
      to: closeLine.to,
      codeFrom,
      codeTo,
      startLine: n,
      endLine: end,
      tex: parts.join('\n'),
      source: doc.sliceString(codeFrom, codeTo)
    })
    n = end
  }

  return out
}

function buildBlockDecorations(state: EditorState, opts: LivePreviewOptions): DecorationSet {
  const ranges = state.selection.ranges
  const decos: Range<Decoration>[] = []

  const add = (
    block: { from: number; to: number; startLine: number; endLine: number },
    widget: WidgetType,
    /** 源码块即使被选区碰到也保持渲染态：编辑走共用源码条，不靠光标进围栏 */
    force = false
  ) => {
    const touched = ranges.some((r) => r.from <= block.to && r.to >= block.from)
    if (touched && !force) return false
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
      add(block, new HtmlBlockWidget(block.from, sanitizeHtml(block.text)))
    } else if (block.kind === 'mermaid') {
      add(
        block,
        new MermaidWidget(
          block.from,
          block.codeFrom,
          block.codeFrom + block.text.length,
          block.text,
          openSourceFrom === block.from,
          opts.onZoomMermaid
        ),
        true
      )
    } else {
      add(
        block,
        new CodeBlockWidget(
          block.from,
          block.codeFrom,
          block.text,
          block.lang,
          highlightCode(block.text, block.lang),
          codeBlockOptionsVersion
        )
      )
    }
  }
  for (const block of findMathBlocks(state)) {
    add(
      block,
      new MathBlockWidget(
        block.from,
        block.codeFrom,
        block.codeTo,
        block.source,
        renderMath(block.tex, true),
        openSourceFrom === block.from
      ),
      true
    )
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
  for (const block of findMathBlocks(state)) markLines(block)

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
      // 不再因选区碰到图片语法就撤掉 widget：点图片边缘时 CM6 会把光标落在
      // widget 前后的零宽占位上，旧逻辑会瞬间把图片变回源码。编辑走共用源码条。
      const target = splitImageTarget(image.target)
      // PDF 已经由整行的文件卡片接管，这里跳过免得渲染两次
      if (/\.pdf$/i.test(target.src)) continue
      const source = body.slice(image.index, image.index + image.length)
      // 图片独占整行：CM6 会在 block widget 周围留一个零宽文本节点占位，
      // 那一行的正常行高就变成图片上方多出来的一行空白。压成 0 消除它。
      // 行内还有别的文字时不能压，否则文字会被挤没。
      if (body.trim() === source) {
        decos.push(Decoration.line({ class: 'cm-lp-img-line' }).range(line.from))
      }
      decos.push(
        Decoration.replace({
          widget: new ImageWidget(
            orbitUrl(target.src, dirOf(opts.noteRel)),
            image.alt,
            target.width,
            source,
            imgFrom,
            imgTo,
            openSourceFrom === imgFrom,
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
      const target = splitImageTarget(imgMatch[1])
      if (body.trim() === imgMatch[0]) {
        decos.push(Decoration.line({ class: 'cm-lp-img-line' }).range(line.from))
      }
      decos.push(
        Decoration.replace({
          widget: new ImageWidget(
            orbitUrl(target.src, dirOf(opts.noteRel)),
            target.src.split('/').pop() ?? '',
            target.width,
            imgMatch[0],
            start,
            end,
            openSourceFrom === start,
            opts.onZoomImage
          )
        }).range(start, end)
      )
    }

    // 行内 HTML：列表项里的 <span style="color:red">**重点**</span> 这类写法。
    // 标签可以嵌套，标签里的 Markdown 也要按正文规则渲染（和分屏预览一致），
    // 所以整段交给 renderInline，而不是把原始标签字符串直接塞进 innerHTML。
    for (const range of findInlineHtmlRanges(body)) {
      const start = line.from + base + range.from
      const end = line.from + base + range.to
      if (touches(start, end)) continue
      const snippet = body.slice(range.from, range.to)
      const raw = /^<img\b/i.test(snippet)
        ? rewriteInlineImgSrc(snippet, dirOf(opts.noteRel))
        : snippet
      // renderInline 内部已做净化；净化后为空说明整段都是危险内容，保留原文更安全
      const html = renderInline(raw, dirOf(opts.noteRel))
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
  installTableToolbarDismiss()
  return [
    previewTheme,
    createBlockField(opts),
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet
        /** 上一次构建装饰时的代码块设置版本 */
        private codeSettingsVersion = codeBlockOptionsVersion
        /** 设置变化时主动推一次空事务；组件销毁时退订，避免持有已销毁的 view */
        private offSettings: () => void

        constructor(view: EditorView) {
          this.decorations = buildDecorations(view, opts)
          // 代码块 widget 由 createBlockField 生成，只有显式 effect 才能触发它重建；
          // 空事务既不会进 StateField.update，也不会更新这里的行内装饰。
          this.offSettings = onCodeSettingsChanged(() => {
            if (view.dom.isConnected) {
              view.dispatch({ effects: rebuildCodeBlocks.of(null) })
            }
          })
        }

        destroy() {
          this.offSettings()
        }

        update(update: ViewUpdate) {
          // 设置本身不是文档变化，但改了行号 / 默认语言也得重建代码块 widget
          const settingsChanged = this.codeSettingsVersion !== codeBlockOptionsVersion
          if (settingsChanged) this.codeSettingsVersion = codeBlockOptionsVersion
          // 语法树增量解析推进时同样要重算，否则首屏只装饰到已解析的一半
          if (
            settingsChanged ||
            update.docChanged ||
            update.selectionSet ||
            update.viewportChanged ||
            syntaxTreeProgressed(update.startState, update.state)
          ) {
            this.decorations = buildDecorations(update.view, opts)
          }
        }
      },
      { decorations: (plugin) => plugin.decorations }
    )
  ]
}
