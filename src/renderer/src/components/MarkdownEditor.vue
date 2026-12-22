<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { EditorSelection, EditorState, Compartment, Prec } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { indentLess, indentMore } from '@codemirror/commands'
import { basicSetup } from 'codemirror'
import {
  SearchQuery,
  closeSearchPanel,
  findNext as searchNext,
  findPrevious as searchPrev,
  openSearchPanel,
  replaceAll as searchReplaceAll,
  replaceNext as searchReplaceOne,
  search,
  setSearchQuery
} from '@codemirror/search'
import { indentUnit } from '@codemirror/language'
import { markdown } from '@codemirror/lang-markdown'
import { livePreview } from '../editor/livePreview'
import { hydrateMermaid, renderMarkdown } from '../editor/markdownPipeline'
import { openLanguagePicker } from '../editor/codeLanguagePicker'
import { changeFenceLanguage } from '../editor/codeFence'
import { buildPrintableHtml } from '../editor/exportHtml'
import { onCodeSettingsChanged } from '../editor/codeBlockOptions'
import { dirOf } from '../editor/assets'
import { editorStates, caret, getText, notes } from '../stores/notes'
import { setWorkspaceConfig, workspace } from '../composables/useWorkspace'
import { useKeyCommand } from '../composables/useKeymap'
import { notesUi } from '../composables/useNotesUi'
import {
  clearInline,
  htmlToMarkdownLite,
  insertSnippet,
  markdownToPlain,
  replaceRange,
  selectedRange,
  setBlock,
  wrapSelection
} from '../editor/editorCommands'
import type { WorkspaceNode } from '../../../shared/types'

/**
 * 单窗格 Markdown 编辑器。
 * - 实时预览：同一块编辑器 + 装饰；
 * - 源码：不挂装饰；
 * - 分屏：左边继续编辑，右边整篇渲染，滚动按比例同步。
 */
const props = defineProps<{
  relPath: string
  mode: 'live' | 'source' | 'split'
}>()

const emit = defineEmits<{
  (e: 'change', relPath: string, text: string): void
  (e: 'open-frontmatter'): void
  (e: 'open-link', name: string): void
  (e: 'open-href', href: string): void
  /** PDF/图片卡片点「打开」，交回上层切只读标签页；参数是原文里写的目标路径 */
  (e: 'open-file', target: string): void
  /** 点击标签胶囊：交给上层打开搜索并预填 */
  (e: 'open-tag', name: string): void
  /** 右键菜单里的「历史版本」：弹窗由 NotesView 承载 */
  (e: 'open-history'): void
}>()

const host = ref<HTMLDivElement | null>(null)
const previewEl = ref<HTMLDivElement | null>(null)
/** 图片 / Mermaid 图的放大层：null 表示没打开 */
const zoom = ref<{ src?: string; svg?: string; alt: string } | null>(null)

/** 关掉图片放大层 */
function closeZoom(): void {
  zoom.value = null
}

/** 预览装饰用 Compartment 单独管理，切模式只重配这一块 */
const previewCompartment = new Compartment()
/** 字体主题也走 Compartment：切模式时和装饰一起换，避免两套规则打架 */
const fontCompartment = new Compartment()

/** 工作区设置：制表符宽度 / 自动换行 / 行号各自一个 Compartment，改设置时只重配对应块 */
const tabSizeCompartment = new Compartment()
const wrapCompartment = new Compartment()
const gutterCompartment = new Compartment()
/** Tab 缩进单位：跟「制表符宽度」走，普通正文按 Tab 插入对应数量的空格 */
const indentCompartment = new Compartment()

/** basicSetup 自带行号，这里只控制显示与否；!important 用来压过旧主题残留的隐藏规则 */
function gutterTheme(show: boolean) {
  if (!show) {
    return EditorView.theme({ '& .cm-gutters': { display: 'none !important' } })
  }
  return EditorView.theme({
    '& .cm-gutters': {
      display: 'flex !important',
      background: 'transparent',
      color: 'var(--ink-4)',
      borderRight: 'none'
    },
    // 行号左对齐、槽宽固定：数字贴着左边缘成一列，不随位数增加把正文往右推。
    // 右对齐会让个位数的左边留一大块空白，看起来像悬在半空。
    '& .cm-lineNumbers .cm-gutterElement': {
      padding: '0 10px 0 12px',
      minWidth: '40px',
      textAlign: 'left',
      fontVariantNumeric: 'tabular-nums'
    },
    '& .cm-activeLineGutter': { background: 'transparent', color: 'var(--ink-2)' }
  })
}

function wrapExtension(autoWrap: boolean) {
  return autoWrap ? EditorView.lineWrapping : []
}

/** 三项一起重配：切标签 / 切模式时缓存的 state 也要对齐当前设置 */
function editorPrefsEffects() {
  const cfg = workspace.config
  return [
    tabSizeCompartment.reconfigure(EditorState.tabSize.of(cfg.tabWidth)),
    indentCompartment.reconfigure(indentUnit.of(' '.repeat(cfg.tabWidth))),
    wrapCompartment.reconfigure(wrapExtension(cfg.autoWrap)),
    gutterCompartment.reconfigure(gutterTheme(cfg.showLineNumbers))
  ]
}

let view: EditorView | null = null
let renderTimer: ReturnType<typeof setTimeout> | null = null
let offCodeSettings: (() => void) | null = null

const rendered = ref('')

/**
 * 查找替换条的状态。
 * 样式按 UI 稿的 .findbar 自己画，不再用 CM 自带面板；
 * CM 只负责「查询 → 高亮 + 跳到下/上一个 + 替换」这些实际动作。
 */
const findOpen = ref(false)
const findQuery = ref('')
const replaceQuery = ref('')
/** 当前命中是第几条 / 一共几条，"0 / 0" 表示没命中 */
const hitIndex = ref(0)
const hitTotal = ref(0)
const findInputEl = ref<HTMLInputElement | null>(null)
const replaceInputEl = ref<HTMLInputElement | null>(null)

/**
 * 基础主题：只放与模式无关的东西（内边距、光标、滚动区）。
 * 字体与行高单独由 fontTheme 按模式切换 —— 两套主题同时给 `.cm-scroller` 设字体时，
 * style-mod 会把两个选择器都改写成 `.主题类 .cm-scroller`（特异性相同），
 * 谁生效取决于注入顺序，靠"后加载覆盖"不可靠，所以同一属性只能有一个来源。
 */
const editorTheme = EditorView.theme({
  '&': { height: '100%', color: 'var(--ink)' },
  '.cm-scroller': {
    padding: '22px 44px 120px',
    overflow: 'auto'
  },
  '.cm-content': { maxWidth: '760px', margin: '0 auto', padding: '0' },
  // 行号槽的显示与否由 gutterCompartment 单独控制（跟随工作区设置）
  '.cm-activeLine': { background: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor': { borderLeftColor: 'var(--ink)', borderLeftWidth: '1.5px' },
  '.cm-selectionBackground, & ::selection': { background: 'var(--selection) !important' },

  // 查找面板不显示 CM 自带的那套（它是另一套排版）：真正的查找条是模板里的 .findbar。
  // 但 CM 的匹配高亮要求「面板处于打开状态」，所以 openSearchPanel 仍然照常调用，
  // 只是它拿到的容器是一个隐藏的空壳。
  '.cm-panels': { display: 'none' },
  '.cm-searchMatch': { background: '#fbf1c7', outline: '1px solid #e7cf8a' },
  '.cm-searchMatch.cm-searchMatch-selected': { background: '#f3d879' }
})

/** 源码模式用等宽字体（这是源码该有的样子），预览模式用正文字体 */
const sourceFontTheme = EditorView.theme({
  '& .cm-scroller': {
    fontFamily: 'var(--md-mono)',
    fontSize: 'var(--md-edit-size)',
    lineHeight: 'var(--md-line)'
  }
})

const previewFontTheme = EditorView.theme({
  '& .cm-scroller': {
    fontFamily: 'var(--md-font)',
    fontSize: 'var(--md-size)',
    lineHeight: 'var(--md-line)'
  }
})

/** 按模式挑选字体主题：只有实时预览用正文比例字体，源码与分屏左侧都该是等宽 */
function fontTheme(mode: 'live' | 'source' | 'split') {
  return mode === 'live' ? previewFontTheme : sourceFontTheme
}

/** 一条可插入的双链目标：标题用于显示，relPath 用于算相对路径 */
interface NoteLink {
  title: string
  relPath: string
  dir: string
}

/** 工作区里所有 Markdown 笔记，供 [[ 选择器使用 */
function noteLinks(): NoteLink[] {
  const out: NoteLink[] = []
  const walk = (nodes: WorkspaceNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'dir') {
        walk(node.children ?? [])
      } else if (/\.md$/i.test(node.name)) {
        const i = node.relPath.lastIndexOf('/')
        out.push({
          title: node.name.replace(/\.md$/i, ''),
          relPath: node.relPath,
          dir: i === -1 ? '' : node.relPath.slice(0, i)
        })
      }
    }
  }
  walk(workspace.tree)
  return out
}

/** 从当前笔记指向目标笔记的相对路径，写成标准 Markdown 链接用 */
function relativeLink(fromRel: string, toRel: string): string {
  const fromDir = fromRel.split('/').slice(0, -1)
  const toParts = toRel.split('/')
  let i = 0
  while (i < fromDir.length && i < toParts.length - 1 && fromDir[i] === toParts[i]) i += 1
  const up = new Array(fromDir.length - i).fill('..') as string[]
  const rel = [...up, ...toParts.slice(i)].join('/')
  // 空格、# 这类字符按 Markdown 规范做百分号编码，打开时再解码。
  // 括号要单独处理：encodeURIComponent 不编码 ()，而 `[文字](地址)` 的解析到
  // 第一个 `)` 就截止，文件名里带括号会把链接截断。
  return rel
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/\(/g, '%28').replace(/\)/g, '%29'))
    .join('/')
}

/** 点击双链跳转（由 NotesView 决定打开还是提示新建） */
const linkClick = EditorView.domEventHandlers({
  mousedown(event) {
    const target = event.target as HTMLElement
    const wiki = target.closest('[data-wikilink]') as HTMLElement | null
    if (wiki) {
      event.preventDefault()
      emit('open-link', wiki.getAttribute('data-wikilink') || '')
      return true
    }
    const hrefEl = target.closest('[data-href]') as HTMLElement | null
    if (hrefEl) {
      event.preventDefault()
      emit('open-href', hrefEl.getAttribute('data-href') || '')
      return true
    }
    return false
  }
})

/**
 * 预览装饰。显式接收 mode（不读 props.mode），避免 cached state 恢复后、
 * 或 watch 触发顺序变化时出现「配置与当前模式不一致」。
 * - live：挂全部装饰（标题放大、图片内嵌等）
 * - source / split 左侧：纯源码，不挂任何装饰
 */
function previewExtensions(mode: 'live' | 'source' | 'split') {
  if (mode !== 'live') return []
  return livePreview({
    noteRel: props.relPath,
    onOpenFrontmatter: () => emit('open-frontmatter'),
    onOpenFile: (target) => emit('open-file', target),
    onZoomImage: (src, alt) => {
      zoom.value = { src, alt }
    },
    onZoomMermaid: (svg) => {
      zoom.value = { svg, alt: 'Mermaid 图表' }
    },
    onOpenHref: (href) => emit('open-href', href)
  })
}

/** 粘贴图片：转 base64 交给主进程存 assets/，再插入相对路径 */
const pasteHandler = EditorView.domEventHandlers({
  paste(event) {
    const items = event.clipboardData?.items
    if (!items) return false
    const imageItem = [...items].find((item) => item.type.startsWith('image/'))
    if (!imageItem) return false

    const file = imageItem.getAsFile()
    if (!file) return false
    event.preventDefault()

    const reader = new FileReader()
    reader.onload = async () => {
      const result = String(reader.result ?? '')
      const base64 = result.slice(result.indexOf(',') + 1)
      const saved = await window.orbit.notes.saveImage(props.relPath, file.name || 'image.png', base64)
      if (!saved.ok || !saved.relPath) {
        notes.error = saved.error || '图片保存失败'
        return
      }
      const current = view
      if (!current) return
      current.dispatch(current.state.replaceSelection(`![](${saved.relPath})`))
      current.focus()
    }
    reader.readAsDataURL(file)
    return true
  }
})

/* ------------------------------------------------------------------
   文档右键菜单：所有命令都直接作用于 CodeMirror 当前文档
   ------------------------------------------------------------------ */
// flip：靠近窗口右边缘时，二级子菜单改为向左展开
// fromGutter：右键落在行号槽时，菜单里多给一项「关闭显示行号」
const docCtx = ref<{ x: number; y: number; flip: boolean; fromGutter: boolean } | null>(null)

const COPY_AS = [
  { key: 'copy-md', label: 'Markdown 源码', hk: '.md' },
  { key: 'copy-rich', label: '富文本', hk: '公众号 / 邮件' },
  { key: 'copy-html', label: 'HTML', hk: '带内联样式' },
  { key: 'copy-plain', label: '纯文本', hk: '去掉格式' }
] as const

const PASTE_AS = [
  { key: 'paste-md', label: 'Markdown（自动转换）', hk: '' },
  { key: 'paste-source', label: '保留源格式', hk: '' },
  { key: 'paste-text', label: '仅文字（去样式）', hk: '' }
] as const

const INLINE_ACTIONS = [
  { key: 'bold', label: '加粗', ic: 'B', hk: 'Ctrl+B' },
  { key: 'italic', label: '斜体', ic: 'I', hk: 'Ctrl+I' },
  { key: 'underline', label: '下划线', ic: 'U', hk: 'Ctrl+U' },
  { key: 'strike', label: '删除线', ic: 'S', hk: '' },
  { key: 'code', label: '行内代码', ic: '</>', hk: '' },
  { key: 'link', label: '链接', ic: '@', hk: 'Ctrl+K' },
  { key: 'mark', label: '高亮', ic: '==', hk: '' },
  { key: 'sup', label: '上标', ic: '^', hk: '' },
  { key: 'sub', label: '下标', ic: '~', hk: '' },
  { key: 'clear', label: '清除样式', ic: '', hk: '' }
] as const

const PARAGRAPH_ACTIONS = [
  { key: 'body', label: '正文', hk: 'Ctrl+0' },
  { key: 'h1', label: '标题 1', hk: 'Ctrl+1' },
  { key: 'h2', label: '标题 2', hk: 'Ctrl+2' },
  { key: 'h3', label: '标题 3', hk: 'Ctrl+3' },
  { key: 'h4', label: '标题 4', hk: '' },
  { key: 'h5', label: '标题 5', hk: '' },
  { key: 'h6', label: '标题 6', hk: '' },
  { key: 'quote', label: '引用', hk: '>' },
  { key: 'code-block', label: '代码块', hk: '```' },
  { key: 'math-block', label: '数学公式', hk: '$$' },
  { key: 'list', label: '无序列表', hk: '-' },
  { key: 'task-line', label: '任务列表', hk: '- [ ]' },
  { key: 'hr', label: '分割线', hk: '---' }
] as const

const INSERT_ACTIONS = [
  { key: 'insert-table', label: '表格', hk: '/table' },
  { key: 'insert-code', label: '代码块', hk: '' },
  { key: 'insert-math', label: '公式块', hk: '' },
  { key: 'insert-mermaid', label: 'Mermaid 图', hk: '' },
  { key: 'insert-image', label: '图片', hk: '' },
  { key: 'insert-link', label: '链接', hk: '' },
  { key: 'insert-footnote', label: '脚注', hk: '' },
  { key: 'insert-toc', label: '目录', hk: '' },
  { key: 'insert-callout', label: '提示块', hk: '' },
  { key: 'insert-date', label: '今天的日期', hk: '' },
  { key: 'insert-wiki', label: '双链 [[', hk: '' },
  { key: 'insert-task', label: '任务项', hk: '' }
] as const

const CTX_W = 224
const CTX_H = 280
const SUB_W = 214

async function openDocMenu(event: MouseEvent): Promise<void> {
  if ((event.target as HTMLElement | null)?.closest('input, textarea')) return
  const fromGutter = !!(event.target as HTMLElement | null)?.closest('.cm-gutters')
  const x = Math.max(8, Math.min(event.clientX, window.innerWidth - CTX_W - 8))
  const y = Math.max(8, Math.min(event.clientY, window.innerHeight - CTX_H - 8))
  docCtx.value = {
    x,
    y,
    // 右侧空间不够容纳子菜单时向左展开
    flip: x + CTX_W + SUB_W + 16 > window.innerWidth,
    fromGutter
  }
  // 菜单项随上下文增减（行号项、列编辑等），估算高度不可靠：
  // 渲染完按真实尺寸再夹一次，否则贴底弹出时最后几项会被切掉
  await nextTick()
  if (!docCtx.value) return
  const el = document.querySelector('.doc-ctx') as HTMLElement | null
  if (!el) return
  const h = el.offsetHeight
  const w = el.offsetWidth || CTX_W
  docCtx.value = {
    x: Math.max(8, Math.min(docCtx.value.x, window.innerWidth - w - 8)),
    y: Math.max(8, Math.min(docCtx.value.y, window.innerHeight - h - 8)),
    flip: docCtx.value.x + w + SUB_W + 16 > window.innerWidth,
    fromGutter
  }
}

function closeDocMenu(): void {
  docCtx.value = null
}

/** 右键行号菜单里的开关：关掉后行号槽直接从 CodeMirror 里摘掉 */
async function hideLineNumbers(): Promise<void> {
  closeDocMenu()
  if (!workspace.root) return
  await setWorkspaceConfig({ showLineNumbers: false })
}

/** 点空白处同时收起右键菜单与斜杠/双链浮层（菜单自身会 stop 掉冒泡） */
function onOutsidePointerDown(): void {
  closeDocMenu()
  closeFloat()
}

function onDocMenuKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') closeDocMenu()
}

/** 专注 / 打字机的开关 class 由模板绑定在 .editor-host 上，这里只处理打字机的滚动 */
function syncEditorModes(): void {
  if (!view) return
  if (notesUi.typewriterMode) centerCursor()
}

/** 打字机模式：把当前行滚到编辑器视口中间 */
function centerCursor(): void {
  if (!view || !notesUi.typewriterMode) return
  const pos = view.state.selection.main.head
  const block = view.lineBlockAt(pos)
  const scroller = view.scrollDOM
  scroller.scrollTop = Math.max(0, block.top - scroller.clientHeight / 2 + block.height / 2)
}

watch(() => notesUi.focusMode, syncEditorModes)
watch(() => notesUi.typewriterMode, syncEditorModes)

/** 工作区设置变化：只重配对应 Compartment，不打断正在输入的文档与撤销历史 */
watch(
  () => [
    workspace.config.tabWidth,
    workspace.config.autoWrap,
    workspace.config.showLineNumbers,
    // 正文字号 / 行高变化会连带标题、表格、代码、公式一起变，重新测量行高避免光标错位
    workspace.config.bodyFontSize,
    workspace.config.lineHeight
  ],
  () => {
    if (!view) return
    view.dispatch({ effects: editorPrefsEffects() })
    view.requestMeasure()
    editorStates.set(props.relPath, view.state)
  }
)

/**
 * 代码块设置变化：实时预览靠空事务让 ViewPlugin 检测到版本变化并重建装饰；
 * 分屏右侧是静态 HTML，直接重新渲染整篇（120ms 防抖不必要，这是低频操作）。
 */
watch(
  () => [
    workspace.config.codeShowLineNumbers,
    workspace.config.codeDefaultLang,
    workspace.config.codeIndentWidth,
    workspace.config.codeWrap
  ],
  () => {
    if (view && props.mode === 'live') view.dispatch({})
    if (props.mode === 'split') renderNow(getText(props.relPath))
  }
)

/** 重新打开同步滚动时立即把右侧预览拉到同一比例 */
watch(
  () => workspace.config.syncScroll,
  (enabled) => {
    if (enabled && props.mode === 'split') void nextTick(syncScroll)
  }
)

async function runDocAction(action: string): Promise<void> {
  if (!view) return
  closeDocMenu()

  if (action === 'cut' || action === 'copy' || action.startsWith('copy-')) {
    const { from, to, text } = selectedRange(view)
    if (action === 'cut' || action === 'copy' || action === 'copy-md') {
      await window.orbit.clipboard.writeText(text)
    } else if (action === 'copy-html' || action === 'copy-rich') {
      const html = renderMarkdown(text, dirOf(props.relPath))
      if (action === 'copy-html') await window.orbit.clipboard.writeText(html)
      else await window.orbit.clipboard.writeRich(text, html)
    } else if (action === 'copy-plain') {
      await window.orbit.clipboard.writeText(markdownToPlain(text))
    }
    if (action === 'cut') replaceRange(view, from, to, '')
    return
  }

  if (action.startsWith('paste-')) {
    const text = await window.orbit.clipboard.readText()
    const html = await window.orbit.clipboard.readHtml()
    let insert = text
    if (action === 'paste-source' && html) insert = htmlToMarkdownLite(html)
    if (action === 'paste-text') insert = markdownToPlain(text)
    insertSnippet(view, insert)
    return
  }

  switch (action) {
    case 'bold': wrapSelection(view, '**', '**'); break
    case 'italic': wrapSelection(view, '*', '*'); break
    case 'underline': wrapSelection(view, '<u>', '</u>'); break
    case 'strike': wrapSelection(view, '~~', '~~'); break
    case 'code': wrapSelection(view, '`', '`', '代码'); break
    case 'link': insertSnippet(view, '[文字](https://)', 'https://'); break
    case 'mark': wrapSelection(view, '==', '=='); break
    case 'sup': wrapSelection(view, '<sup>', '</sup>'); break
    case 'sub': wrapSelection(view, '<sub>', '</sub>'); break
    case 'clear': clearInline(view); break

    case 'body':
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
    case 'quote':
    case 'code-block':
    case 'math-block':
    case 'list':
    case 'task-line':
    case 'hr':
      setBlock(
        view,
        action
          .replace('-block', '')
          .replace('task-line', 'task')
          .replace('body', 'body')
      )
      break

    case 'insert-table':
      insertSnippet(view, '\n| 列 1 | 列 2 |\n| --- | --- |\n| 内容 | 内容 |\n', '列 1')
      break
    case 'insert-code':
      insertSnippet(view, '\n```js\n代码\n```\n', '代码')
      break
    case 'insert-math':
      insertSnippet(view, '\n$$\nE = mc^2\n$$\n', 'E = mc^2')
      break
    case 'insert-mermaid':
      insertSnippet(view, '\n```mermaid\ngraph TD\n  A --> B\n```\n', 'A')
      break
    case 'insert-image':
      insertSnippet(view, '![说明](assets/image.png)', '说明')
      break
    case 'insert-link':
      insertSnippet(view, '[标题](https://)', 'https://')
      break
    case 'insert-footnote':
      insertSnippet(view, '文字[^1]\n\n[^1]: 脚注内容', '脚注内容')
      break
    case 'insert-toc':
      insertSnippet(view, '\n- [标题](#标题)\n', '标题')
      break
    case 'insert-callout':
      insertSnippet(view, '\n> [!NOTE]\n> 提示内容\n', '提示内容')
      break
    case 'insert-date':
      insertSnippet(view, new Date().toISOString().slice(0, 10))
      break
    case 'insert-wiki':
      // 只插入触发串，选择器会接着弹出；选完写入的是标准 Markdown 链接
      insertSnippet(view, '[[')
      break
    case 'insert-task':
      insertSnippet(view, '\n- [ ] 待办事项', '待办事项')
      break
    case 'cursor-above':
      addCursorVertically(-1)
      break
    case 'cursor-below':
      addCursorVertically(1)
      break
    case 'cursor-clear':
      simplifySelection()
      break
  }
}

/* ------------------------------------------------------------------
   斜杠菜单 / 双链选择器
   两者共用一个浮层：输入 / 唤出命令，输入 [[ 唤出文档选择。
   查询词直接来自文档（不额外做输入框），插入时把触发串一并替换掉。
   ------------------------------------------------------------------ */
interface MenuItem {
  group: string
  label: string
  desc: string
  icon: string
  /** 中文 + 拼音关键词，用来筛选 */
  kw: string
  snippet: string
  placeholder?: string
}

const SLASH_ITEMS: MenuItem[] = [
  { group: '基础块', label: '正文', desc: '普通段落', icon: '¶', kw: 'zhengwen paragraph p', snippet: '\n普通正文段落\n' },
  { group: '基础块', label: '标题 2', desc: '二级标题', icon: 'H', kw: 'biaoti title h2', snippet: '\n## 二级标题\n' },
  { group: '基础块', label: '表格', desc: '插入 2×2 表格', icon: '▦', kw: 'biaoge table', snippet: '\n| 列 1 | 列 2 |\n| --- | --- |\n| 内容 | 内容 |\n', placeholder: '列 1' },
  { group: '基础块', label: '无序列表', desc: '圆点列表', icon: '≡', kw: 'liebiao list ul', snippet: '\n- 列表项\n', placeholder: '列表项' },
  { group: '基础块', label: '任务列表', desc: '可勾选待办', icon: '☑', kw: 'renwu todo task', snippet: '\n- [ ] 待办项\n', placeholder: '待办项' },
  { group: '基础块', label: '引用', desc: '引用段落', icon: '❞', kw: 'yinyong quote', snippet: '\n> 引用内容\n', placeholder: '引用内容' },
  { group: '基础块', label: '代码块', desc: '带语言标识的围栏', icon: '{}', kw: 'daimakuai code', snippet: '\n```js\n代码\n```\n', placeholder: '代码' },
  { group: '基础块', label: '分割线', desc: '水平分隔', icon: '—', kw: 'fengexian hr', snippet: '\n---\n' },
  { group: '技术内容', label: '数学公式', desc: '块级 LaTeX', icon: '∑', kw: 'gongshi math latex', snippet: '\n$$\nE = mc^2\n$$\n', placeholder: 'E = mc^2' },
  { group: '技术内容', label: 'Mermaid 图', desc: '流程 / 时序图', icon: '⇢', kw: 'mermaid liuchengtu flowchart', snippet: '\n```mermaid\ngraph TD\n  A --> B\n```\n', placeholder: 'A' },
  { group: '技术内容', label: '提示块', desc: 'NOTE / TIP 提示', icon: '!', kw: 'tishikuai callout', snippet: '\n> [!NOTE]\n> 提示内容\n', placeholder: '提示内容' },
  { group: '技术内容', label: '脚注', desc: '正文上标 + 文末参考', icon: '¹', kw: 'jiaozhu footnote', snippet: '文字[^1]\n\n[^1]: 脚注内容', placeholder: '脚注内容' },
  { group: '插入', label: '图片', desc: '本地图片引用', icon: '▣', kw: 'tupian image', snippet: '![图片说明](assets/image.png)', placeholder: '图片说明' },
  { group: '插入', label: '链接', desc: '外部链接', icon: '@', kw: 'lianjie link', snippet: '[链接文字](https://)', placeholder: 'https://' },
  { group: '插入', label: '双链', desc: '选择工作区内的文档', icon: '[[', kw: 'shuanglian wiki backlink', snippet: '' },
  { group: '插入', label: '目录', desc: '按标题生成 TOC', icon: '☰', kw: 'mulu toc', snippet: '\n- [标题](#标题)\n', placeholder: '标题' },
  { group: '插入', label: '今天的日期', desc: '插入当天日期', icon: '▤', kw: 'riqi date', snippet: '' }
]

type FloatKind = 'slash' | 'link'

interface FloatState {
  kind: FloatKind
  x: number
  y: number
  query: string
  index: number
  /** 触发串在文档里的起点（'/' 或第一个 '['） */
  from: number
}

const float = ref<FloatState | null>(null)

/** 斜杠项按分组拍平，showGroup 决定这一行要不要画分组标题 */
const slashRows = computed(() => {
  const q = (float.value?.query ?? '').trim().toLowerCase()
  const items = SLASH_ITEMS.filter(
    (it) => !q || `${it.label} ${it.desc} ${it.kw}`.toLowerCase().includes(q)
  )
  let last = ''
  return items.map((it) => {
    const showGroup = it.group !== last
    last = it.group
    return { ...it, showGroup }
  })
})

const linkRows = computed(() => {
  const q = (float.value?.query ?? '').trim().toLowerCase()
  return noteLinks()
    .filter((n) => !q || n.title.toLowerCase().includes(q))
    .slice(0, 30)
})

function floatCount(): number {
  if (!float.value) return 0
  return float.value.kind === 'slash' ? slashRows.value.length : linkRows.value.length
}

/** 打开 / 更新浮层；同一个触发源保持位置不动，避免每次输入都跳 */
function openFloat(kind: FloatKind, from: number, query: string, pos: number): void {
  const prev = float.value
  if (prev && prev.kind === kind) {
    float.value = { ...prev, from, query, index: 0 }
    return
  }
  const coords = view?.coordsAtPos(pos)
  const width = kind === 'slash' ? 344 : 286
  const height = kind === 'slash' ? 372 : 300
  const x = Math.max(8, Math.min(coords?.left ?? 160, window.innerWidth - width - 12))
  const y = Math.max(8, Math.min((coords?.bottom ?? 160) + 4, window.innerHeight - height - 12))
  float.value = { kind, x, y, query, index: 0, from }
}

/** 光标附近的文本决定要不要开浮层；选区不为空时一律收起 */
function syncFloat(state: EditorState): void {
  // 列编辑（多光标）时不弹浮层：否则一列列表项每行行首的 / 都会抢一次菜单
  if (state.selection.ranges.length > 1) {
    if (float.value) float.value = null
    return
  }
  const sel = state.selection.main
  if (sel.from !== sel.to) {
    if (float.value) float.value = null
    return
  }
  const pos = sel.head
  const before = state.sliceDoc(state.doc.lineAt(pos).from, pos)

  const link = /\[\[([^\]\n]*)$/.exec(before)
  if (link) {
    openFloat('link', pos - link[1].length - 2, link[1], pos)
    return
  }
  const slash = /(?:^|\s)\/([\p{L}\p{N}]*)$/u.exec(before)
  if (slash) {
    openFloat('slash', pos - slash[1].length - 1, slash[1], pos)
    return
  }
  if (float.value) float.value = null
}

/**
 * 在上一行 / 下一行同列加一个光标（IDE 里 Ctrl+Alt+↑/↓ 的那个）。
 *
 * basicSetup 只给了「Alt + 拖动」的矩形选择，没有键盘加光标；
 * 而「给一列列表项统一加前缀」这种活儿，键盘连按比拖准得多。
 *
 * 列位置优先用屏幕 x 反查（中文、全角标点、制表符混排也能对齐），
 * 拿不到坐标（目标行在视口外）就退回字符偏移。
 */
function addCursorVertically(dir: -1 | 1): boolean {
  if (!view) return false
  const state = view.state
  const ranges = state.selection.ranges
  const sorted = [...ranges].sort((a, b) => a.head - b.head)
  const edge = dir < 0 ? sorted[0] : sorted[sorted.length - 1]
  const line = state.doc.lineAt(edge.head)
  const targetNo = line.number + dir
  // 已经在首/末行：吃掉按键，避免落到 CM 默认的「扩选一行」
  if (targetNo < 1 || targetNo > state.doc.lines) return true

  const target = state.doc.line(targetNo)
  let pos = -1
  const at = view.coordsAtPos(edge.head)
  const anchorTop = view.coordsAtPos(target.from)
  if (at && anchorTop) {
    const hit = view.posAtCoords({ x: at.left, y: anchorTop.top + 2 })
    if (hit != null && hit >= target.from && hit <= target.to) pos = hit
  }
  if (pos < 0) pos = target.from + Math.min(edge.head - line.from, target.length)

  // 这一行同位置已经有光标了，就别再叠一个（连按到底时不会越加越多）
  if (ranges.some((r) => r.empty && r.head === pos)) return true

  view.dispatch({
    selection: EditorSelection.create([...ranges, EditorSelection.cursor(pos)], ranges.length),
    scrollIntoView: true
  })
  return true
}

/** 多光标时按 Esc 只留主光标，回到普通编辑（和 VS Code 一致） */
function simplifySelection(): boolean {
  if (!view) return false
  const sel = view.state.selection
  if (sel.ranges.length <= 1) return false
  view.dispatch({ selection: EditorSelection.cursor(sel.main.head) })
  return true
}

/** 键盘移动选中项后把它滚进可视区，列表比浮层高时也能看到 */
function scrollFloatSelection(): void {
  void nextTick(() => {
    const el = document.querySelector('.float-menu .fm-item.sel')
    if (el instanceof HTMLElement) el.scrollIntoView({ block: 'nearest' })
  })
}

function moveFloat(step: number): boolean {
  if (!float.value) return false
  const total = floatCount()
  if (!total) return false
  float.value = { ...float.value, index: (float.value.index + step + total) % total }
  scrollFloatSelection()
  return true
}

/** 把 [触发串起点, 光标] 换成片段，并把光标/选区落到占位文字上 */
function applySlash(item: MenuItem): void {
  if (!view || !float.value) return
  const from = float.value.from
  const to = view.state.selection.main.head
  float.value = null
  if (item.label === '双链') {
    // 双链没有固定片段：清掉刚输入的 /双链，直接转成文档选择
    view.dispatch({
      changes: { from, to, insert: '[[' },
      selection: EditorSelection.cursor(from + 2),
      scrollIntoView: true
    })
    view.focus()
    return
  }
  if (item.label === '今天的日期') {
    const date = new Date().toISOString().slice(0, 10)
    view.dispatch({
      changes: { from, to, insert: date },
      selection: EditorSelection.cursor(from + date.length),
      scrollIntoView: true
    })
    view.focus()
    return
  }

  const snippet = item.snippet
  const ph = item.placeholder ?? ''
  const at = ph ? snippet.indexOf(ph) : -1
  const anchor = at >= 0 ? from + at : from + snippet.length
  const head = at >= 0 ? from + at + ph.length : anchor
  view.dispatch({
    changes: { from, to, insert: snippet },
    selection: EditorSelection.range(anchor, head),
    scrollIntoView: true
  })
  view.focus()
}

/**
 * 插入双链。存进文件的是最普通的 Markdown 链接 `[标题](相对路径.md)`，
 * 不用 `[[...]]` 私有语法，换任何编辑器都能读。
 */
function applyLink(link: NoteLink): void {
  if (!view || !float.value) return
  const from = float.value.from
  const to = view.state.selection.main.head
  const href = relativeLink(props.relPath, link.relPath)
  const insert = `[${link.title}](${href})`
  float.value = null
  view.dispatch({
    changes: { from, to, insert },
    selection: EditorSelection.cursor(from + insert.length),
    scrollIntoView: true
  })
  view.focus()
}

function chooseFloat(): boolean {
  if (!float.value) return false
  // 没有匹配项就把浮层收掉，让回车恢复成换行
  if (!floatCount()) {
    closeFloat()
    return false
  }
  if (float.value.kind === 'slash') {
    const item = slashRows.value[float.value.index]
    if (item) applySlash(item)
    return true
  }
  const link = linkRows.value[float.value.index]
  if (link) applyLink(link)
  return true
}

function closeFloat(): void {
  if (float.value) float.value = null
}

/** 分屏预览前先去掉 frontmatter，并把笔记语法转成可视元素 */
function renderPreview(text: string): string {
  let body = text
  // 切掉 frontmatter 后 token.map 的行号会前移，记下偏移才能把语言按钮对回源码
  let lineOffset = 0
  if (/^---\r?\n/.test(body)) {
    const end = body.indexOf('\n---', 3)
    if (end !== -1) {
      lineOffset = body.slice(0, end + 4).split('\n').length
      body = body.slice(end + 4)
    }
  }
  // 双链和 ==高亮== 是笔记自己的语法，先转成 HTML 再交给通用管线
  body = body.replace(/==([^=\n]+)==/g, '<mark>$1</mark>')
  // 带上 data-wikilink，预览里点它也能跳转（和编辑器内点击行为一致）
  // `|别名` 只影响显示文字，真正跳转的目标取 `|` 之前
  body = body.replace(/\[\[([^\]\n]+)\]\]/g, (_all, inner: string) => {
    const parts = inner.split('|')
    const target = parts[0].trim().replace(/"/g, '&quot;')
    const label = (parts[1] ?? parts[0]).trim()
    return `<span class="wl" data-wikilink="${target}">${label}</span>`
  })
  return renderMarkdown(body, dirOf(props.relPath), lineOffset)
}

/** 渲染结果上屏后补一次 Mermaid 渲染：图是异步生成的，必须等 DOM 存在 */
async function hydratePreview(): Promise<void> {
  await nextTick()
  if (previewEl.value) await hydrateMermaid(previewEl.value)
}

/** 分屏右侧的整篇渲染，输入停顿后再更新，避免每次按键都重排 */
function scheduleRender(text: string): void {
  if (props.mode !== 'split') return
  if (renderTimer) clearTimeout(renderTimer)
  renderTimer = setTimeout(() => {
    renderTimer = null
    rendered.value = renderPreview(text)
    void hydratePreview()
  }, 120)
}

function renderNow(text: string): void {
  if (renderTimer) clearTimeout(renderTimer)
  renderTimer = null
  rendered.value = renderPreview(text)
  void hydratePreview()
}

/** 预览里的点击：复制按钮 / 标签 / 双链 / 图片放大 / 锚点与外链 */
function onPreviewClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  if (!target) return

  const langBtn = target.closest('.md-lang') as HTMLElement | null
  if (langBtn && view) {
    event.preventDefault()
    event.stopPropagation()
    const line = Number(langBtn.dataset.fenceLine ?? '')
    const editor = view
    openLanguagePicker(
      langBtn,
      langBtn.dataset.lang ?? '',
      (lang) => changeFenceLanguage(editor, line, lang),
      () => editor.focus()
    )
    return
  }

  const copy = target.closest('.md-copy') as HTMLElement | null
  if (copy) {
    event.preventDefault()
    void navigator.clipboard.writeText(copy.dataset.code ?? '')
    copy.textContent = '已复制'
    setTimeout(() => {
      copy.textContent = '复制'
    }, 1200)
    return
  }

  const tag = target.closest('[data-tag]') as HTMLElement | null
  if (tag) {
    event.preventDefault()
    emit('open-tag', tag.getAttribute('data-tag') || '')
    return
  }

  const wiki = target.closest('[data-wikilink]') as HTMLElement | null
  if (wiki) {
    event.preventDefault()
    emit('open-link', wiki.getAttribute('data-wikilink') || '')
    return
  }

  const img = target.closest('img')
  if (img) {
    event.preventDefault()
    zoom.value = { src: img.getAttribute('src') || '', alt: img.getAttribute('alt') || '' }
    return
  }

  const anchor = target.closest('a')
  if (!anchor) return
  const href = anchor.getAttribute('href') || ''
  if (!href) return
  event.preventDefault()
  emit('open-href', href)
}

/**
 * 导出 PDF 用：把当前笔记渲染成一份独立 HTML（含 Mermaid SVG）。
 * 渲染节点先挂到屏幕外再截图式取 innerHTML —— Mermaid 渲染完成后会检查节点是否还在文档里，
 * 脱离文档的节点会被跳过，最后导出的就是代码块而不是图。
 */
async function buildExportHtml(): Promise<{ title: string; html: string }> {
  const text = getText(props.relPath)
  const holder = document.createElement('div')
  holder.style.cssText = 'position:fixed;left:-10000px;top:0;width:760px;'
  document.body.append(holder)
  try {
    holder.innerHTML = renderPreview(text)
    await hydrateMermaid(holder)
    const title = (props.relPath.split('/').pop() ?? 'note').replace(/\.md$/i, '')
    return { title, html: buildPrintableHtml(title, holder.innerHTML) }
  } finally {
    holder.remove()
  }
}

/** 编辑区滚动时按比例带动右侧预览 */
function syncScroll(): void {
  if (props.mode !== 'split' || !workspace.config.syncScroll || !view || !previewEl.value) return
  const scroller = view.scrollDOM
  const max = scroller.scrollHeight - scroller.clientHeight
  if (max <= 0) return
  const ratio = scroller.scrollTop / max
  const preview = previewEl.value
  preview.scrollTop = ratio * Math.max(0, preview.scrollHeight - preview.clientHeight)
}

/**
 * 记下滚动位置（比例而不是像素：下次正文长度可能变了）。
 * 与 syncScroll 分开，是因为分屏以外的模式也要记。
 */
function rememberScroll(): void {
  if (!view) return
  const scroller = view.scrollDOM
  const range = scroller.scrollHeight - scroller.clientHeight
  caret.relPath = props.relPath
  caret.scrollRatio = range > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / range)) : 0
}

/**
 * 把启动时记下的光标/滚动放回去。
 * 偏移越界（正文被删短了）就退回行号，行号也越界就落回文首。
 * 用 requestAnimationFrame 再滚一次：setState 之后行高还没量出来，
 * 立刻读 scrollHeight 拿到的是旧值，滚动比例会算歪。
 */
function applyPendingCursor(): void {
  const pending = notes.pendingCursor
  if (!view || !pending || pending.relPath !== props.relPath) return
  notes.pendingCursor = null

  const doc = view.state.doc
  let pos = pending.offset
  if (pos < 0 || pos > doc.length) {
    pos = doc.line(Math.min(Math.max(1, pending.line), doc.lines)).from
  }
  view.dispatch({ selection: { anchor: pos }, scrollIntoView: false })

  requestAnimationFrame(() => {
    if (!view) return
    const scroller = view.scrollDOM
    const range = scroller.scrollHeight - scroller.clientHeight
    if (range > 0) scroller.scrollTop = pending.scrollRatio * range
  })
}

/**
 * 把编辑器当前的 Compartment 配置强制对齐到 props.mode。
 *
 * 为什么需要它：editorStates 缓存的是完整 EditorState（含 Compartment 配置）。
 * 切模式那次 dispatch 只有 effects、没有 docChanged/selectionSet，updateListener
 * 不会重新缓存，于是缓存里永远留着「旧模式」的配置。等下次挂载 / 切回这个笔记
 * view.setState(cached) 时，旧的装饰/字体就回来了 —— 表现就是图标是「源码」、
 * 编辑区却还是实时预览。所以凡是「state 被整体替换」的时机都要再对齐一次。
 */
function syncModeToView(): void {
  if (!view) return
  const mode = props.mode
  view.dispatch({
    effects: [
      fontCompartment.reconfigure(fontTheme(mode)),
      previewCompartment.reconfigure(previewExtensions(mode)),
      ...editorPrefsEffects()
    ]
  })
  // reconfigure 本身不进 updateListener 的缓存分支，这里主动更新一次缓存，
  // 保证之后切走再切回拿到的是当前模式的配置。
  editorStates.set(props.relPath, view.state)
}

function createState(relPath: string): EditorState {
  return EditorState.create({
    doc: getText(relPath),
    extensions: [
      basicSetup,
      // 列编辑入口一：Alt+单击在点击处再加一个光标（和 IDE 一致）
      EditorView.clickAddsSelectionRange.of((event) => event.altKey),
      markdown(),
      editorTheme,
      fontCompartment.of(fontTheme(props.mode)),
      previewCompartment.of(previewExtensions(props.mode)),
      gutterCompartment.of(gutterTheme(workspace.config.showLineNumbers)),
      wrapCompartment.of(wrapExtension(workspace.config.autoWrap)),
      tabSizeCompartment.of(EditorState.tabSize.of(workspace.config.tabWidth)),
      indentCompartment.of(indentUnit.of(' '.repeat(workspace.config.tabWidth))),
      // 搜索状态与高亮：面板换成隐藏空壳，真正的界面是 .findbar
      search({
        createPanel: () => {
          const dom = document.createElement('div')
          dom.style.display = 'none'
          return { dom, top: true }
        }
      }),
      // 浮层打开时先吃掉方向键/回车，避免同时移动光标；Ctrl+F 交给我们自己
      Prec.highest(
        keymap.of([
          { key: 'ArrowDown', run: () => moveFloat(1) },
          { key: 'ArrowUp', run: () => moveFloat(-1) },
          { key: 'Enter', run: () => chooseFloat() },
          { key: 'Tab', run: () => chooseFloat() },
          { key: 'Tab', run: insertTabIndent },
          { key: 'Shift-Tab', run: (v) => { indentLess(v); return true } },
          // 列编辑：Cmd+Option+↑/↓（Win 是 Ctrl+Alt+↑/↓）逐行加光标
          { key: 'Mod-Alt-ArrowUp', run: () => addCursorVertically(-1) },
          { key: 'Mod-Alt-ArrowDown', run: () => addCursorVertically(1) },
          {
            key: 'Escape',
            run: () => {
              if (float.value) {
                closeFloat()
                return true
              }
              // 浮层没开时，Esc 用来退出列编辑
              return simplifySelection()
            }
          },
          // 兜底：Ctrl+F 在 basicSetup 里也绑了 CM 自带的搜索面板，
          // 这里用最高优先级抢过来，统一走 .findbar（键位改成别的也不至于露出旧面板）
          {
            key: 'Mod-f',
            run: () => {
              openFind()
              return true
            }
          }
        ])
      ),
      pasteHandler,
      linkClick,
      EditorView.updateListener.of((update) => {
        if (!update.docChanged && !update.selectionSet) return
        // 斜杠菜单 / 双链选择器跟着光标位置走
        if (update.docChanged || update.selectionSet) syncFloat(update.state)
        // 每次改动/移动光标都缓存状态，切标签时原样恢复
        editorStates.set(props.relPath, update.state)
        // 顺便记下"光标停在哪个字符"，退出时写进会话快照
        caret.relPath = props.relPath
        caret.offset = update.state.selection.main.head
        // 文档或光标变了，命中序号要跟着刷新
        if (findOpen.value) refreshHits(update.state)
        if (update.docChanged) {
          const text = update.state.doc.toString()
          emit('change', props.relPath, text)
          scheduleRender(text)
        }
        if (notesUi.typewriterMode) requestAnimationFrame(centerCursor)
      })
    ]
  })
}

/* ------------------------------------------------------------------
   编辑器快捷键
   scope 是 editor：只有焦点在正文里才响应，所以 Ctrl+B 在正文是加粗、
   在别处是收起侧栏，两者可以共用同一个键。
   ------------------------------------------------------------------ */
/** 按「制表符宽度」缩进：单光标插入空格，多行选区整体缩进 */
function insertTabIndent(target: EditorView): boolean {
  const state = target.state
  const range = state.selection.main
  if (state.selection.ranges.length > 1 || state.sliceDoc(range.from, range.to).includes('\n')) {
    return indentMore(target)
  }
  target.dispatch(state.replaceSelection(' '.repeat(workspace.config.tabWidth)), {
    scrollIntoView: true,
    userEvent: 'input'
  })
  return true
}

function applyWrap(before: string, after: string): boolean {
  if (!view) return false
  wrapSelection(view, before, after)
  return true
}

useKeyCommand('editor.bold', () => applyWrap('**', '**'))
useKeyCommand('editor.italic', () => applyWrap('*', '*'))
useKeyCommand('editor.strike', () => applyWrap('~~', '~~'))
useKeyCommand('editor.highlight', () => applyWrap('==', '=='))
useKeyCommand('editor.clear-format', () => {
  if (!view) return false
  clearInline(view)
  return true
})
useKeyCommand('editor.code', () => applyWrap('`', '`'))
useKeyCommand('editor.underline', () => applyWrap('<u>', '</u>'))
useKeyCommand('editor.superscript', () => applyWrap('<sup>', '</sup>'))
useKeyCommand('editor.subscript', () => applyWrap('<sub>', '</sub>'))
useKeyCommand('editor.link', () => applyWrap('[', '](https://)'))

useKeyCommand('editor.find', () => {
  if (!view) return false
  openFind()
  return true
})

useKeyCommand('editor.replace', () => {
  if (!view) return false
  openFind(true)
  return true
})

onMounted(() => {
  const cached = editorStates.get(props.relPath)
  view = new EditorView({
    parent: host.value as HTMLElement,
    state: cached ?? createState(props.relPath)
  })
  document.addEventListener('mousedown', onOutsidePointerDown)
  document.addEventListener('keydown', onDocMenuKeydown)
  view.scrollDOM.addEventListener('scroll', syncScroll, { passive: true })
  view.scrollDOM.addEventListener('scroll', rememberScroll, { passive: true })
  // cached state 带着它上次保存时的模式配置，挂载后按当前模式纠正一次
  syncModeToView()
  if (props.mode === 'split') renderNow(view.state.doc.toString())
  view.focus()
  // 代码块设置（行号 / 换行 / 缩进 / 默认语言）改完立即重渲染分屏预览，
  // 不必关掉设置再重新打开笔记
  offCodeSettings = onCodeSettingsChanged(() => {
    if (view && props.mode === 'split') renderNow(view.state.doc.toString())
  })
  // 启动恢复：快照里的光标位置可能比编辑器先到，这里补上
  applyPendingCursor()
})

onBeforeUnmount(() => {
  if (renderTimer) clearTimeout(renderTimer)
  offCodeSettings?.()
  document.removeEventListener('mousedown', onOutsidePointerDown)
  document.removeEventListener('keydown', onDocMenuKeydown)
  if (view) {
    view.scrollDOM.removeEventListener('scroll', syncScroll)
    view.scrollDOM.removeEventListener('scroll', rememberScroll)
    editorStates.set(props.relPath, view.state)
    view.destroy()
    view = null
  }
})

// 切标签：先缓存旧状态，再恢复/新建目标状态
watch(
  () => props.relPath,
  (next, prev) => {
    if (!view) return
    // 换了笔记，上一轮的查找词和高亮都没意义了，先收起查找条与浮层
    closeFind()
    closeFloat()
    if (prev) editorStates.set(prev, view.state)
    const cached = editorStates.get(next)
    view.setState(cached ?? createState(next))
    // 恢复的 cached state 可能来自另一种模式，按当前模式纠正
    syncModeToView()
    if (props.mode === 'split') renderNow(view.state.doc.toString())
    view.focus()
    // 恢复流程可能比编辑器挂载晚（标签是异步读盘的），换到目标笔记时再试一次
    applyPendingCursor()
  }
)

// 快照里的光标位置是异步读出来的：编辑器已经挂在那儿时靠这条补上
watch(() => notes.pendingCursor, applyPendingCursor)

// 切模式：源码/实时预览只重配装饰；分屏再渲染一次右侧
watch(
  () => props.mode,
  async (mode) => {
    if (!view) return
    syncModeToView()
    if (mode === 'split') {
      renderNow(view.state.doc.toString())
      await nextTick()
      syncScroll()
    }
  }
)

// 草稿恢复 / 外部改动：正文被整体替换
watch(
  () => notes.textVersion,
  () => {
    if (!view) return
    const next = getText(props.relPath)
    const current = view.state.doc.toString()
    if (next === current) return
    view.dispatch({ changes: { from: 0, to: current.length, insert: next } })
    scheduleRender(next)
  }
)

/** 大纲 / 搜索结果点击后跳到对应行（行号从 1 开始） */
function focusLine(line: number): void {
  if (!view) return
  const target = Math.min(Math.max(1, line), view.state.doc.lines)
  const l = view.state.doc.line(target)
  view.dispatch({ selection: { anchor: l.from }, scrollIntoView: true })
  view.focus()
}

/**
 * 用输入框内容构造 CM 查询。
 * 固定「字面量 + 不区分大小写」：UI 稿的查找条没有正则/大小写开关，行为保持一致。
 * @returns 查询为空时返回 null（空查询不该让整篇高亮）
 */
function buildQuery(): SearchQuery | null {
  if (!findQuery.value) return null
  return new SearchQuery({
    search: findQuery.value,
    replace: replaceQuery.value,
    literal: true
  })
}

/**
 * 把输入框内容同步给 CM，并刷新命中数。
 * 只有同步到搜索状态里，编辑器正文才会出现匹配高亮。
 */
function syncQuery(): void {
  if (!view) return
  view.dispatch({ effects: setSearchQuery.of(buildQuery() ?? new SearchQuery({ search: '' })) })
  refreshHits()
}

/**
 * 重新统计命中：一共几条、当前光标所在的命中是第几条。
 * 文档改动和光标移动都要重算，否则 "3 / 12" 会停在旧值上。
 * @param state 要统计的编辑器状态，默认取当前视图；updateListener 里传的是最新状态
 */
function refreshHits(state: EditorState | null = view?.state ?? null): void {
  const query = buildQuery()
  if (!state || !query) {
    hitIndex.value = 0
    hitTotal.value = 0
    return
  }
  const cursor = query.getCursor(state)
  const selFrom = state.selection.main.from
  let total = 0
  let index = 0 // 光标正好落在这个命中上
  let next = 0 // 光标之后第一个命中，「下一个」会跳的那条
  for (let step = cursor.next(); !step.done; step = cursor.next()) {
    total += 1
    if (!index && step.value.from === selFrom) index = total
    if (!next && step.value.from >= selFrom) next = total
  }
  hitTotal.value = total
  // 没跳转时按「下一条会是谁」显示，光标在最后一个命中之后则绕回第一条
  hitIndex.value = total ? index || next || 1 : 0
}

/**
 * 打开查找条：带出当前选中的单行文字，并把焦点收到输入框。
 * focusReplace 为 true 时（Ctrl+H）直接把焦点落到替换框。
 */
function openFind(focusReplace = false): void {
  findOpen.value = true
  if (view) {
    const { from, to } = view.state.selection.main
    const selected = from === to ? '' : view.state.sliceDoc(from, to)
    // 选中一段再按 Ctrl+F 是最常见的用法，直接带进输入框比空着顺手
    if (selected && !selected.includes('\n') && selected.length <= 100) findQuery.value = selected
    // 让 CM 进入「搜索面板已开」状态，匹配高亮依赖它
    openSearchPanel(view)
    syncQuery()
  }
  void nextTick(() => {
    if (focusReplace) {
      replaceInputEl.value?.focus()
      return
    }
    findInputEl.value?.focus()
    findInputEl.value?.select()
  })
}

/** 关闭查找条：同时关掉匹配高亮，焦点还回编辑器 */
function closeFind(): void {
  findOpen.value = false
  hitIndex.value = 0
  hitTotal.value = 0
  if (!view) return
  closeSearchPanel(view)
  view.focus()
}

/**
 * 跳到上一个 / 下一个命中。
 * @param direction 1 向下、-1 向上（到末尾会绕回开头，由 CM 处理）
 */
function stepFind(direction: 1 | -1): void {
  if (!view || !findQuery.value) return
  if (direction > 0) searchNext(view)
  else searchPrev(view)
  refreshHits()
}

/**
 * 替换当前这一处。
 * 光标没落在命中上时，CM 会先跳过去而不改字，再点一次才替换 —— 和按钮语义一致。
 */
function replaceOne(): void {
  if (!view || !findQuery.value) return
  searchReplaceOne(view)
  refreshHits()
}

/** 替换全部命中（只改真正完整匹配的那些，跳过去的碎片不动） */
function replaceAllMatches(): void {
  if (!view || !findQuery.value) return
  searchReplaceAll(view)
  refreshHits()
}

// 输入框内容一变就同步给 CM。
// 不用 @input：v-model 的赋值和事件回调谁先跑没有保证，watch 能确保读到的是新值。
watch([findQuery, replaceQuery], () => syncQuery())

defineExpose({ focusLine, buildExportHtml, openFind })
</script>

<template>
  <div class="editor-root">
    <!-- 查找替换：排版与 UI 稿的 .findbar 一致，Ctrl+F 打开 -->
    <div v-if="findOpen" class="findbar">
      <input
        ref="findInputEl"
        v-model="findQuery"
        type="text"
        placeholder="查找"
        @keydown.enter.prevent="stepFind(1)"
        @keydown.escape="closeFind"
      />
      <span class="fb-count">{{ hitIndex }} / {{ hitTotal }}</span>
      <button class="fb-btn" @click="stepFind(-1)">上一个</button>
      <button class="fb-btn" @click="stepFind(1)">下一个</button>
      <input
        ref="replaceInputEl"
        v-model="replaceQuery"
        type="text"
        placeholder="替换为"
        @keydown.enter.prevent="replaceOne"
        @keydown.escape="closeFind"
      />
      <button class="fb-btn" @click="replaceOne">替换</button>
      <button class="fb-btn" @click="replaceAllMatches">全部替换</button>
      <button class="fb-x" aria-label="关闭查找" @click="closeFind">✕</button>
    </div>

    <div class="editor-wrap" :class="{ split: props.mode === 'split' }">
      <div
        ref="host"
        class="editor-host"
        :class="{ 'focus-mode': notesUi.focusMode, 'typewriter-mode': notesUi.typewriterMode }"
        @contextmenu.prevent="openDocMenu"
      />
      <div v-if="props.mode === 'split'" ref="previewEl" class="md-preview" v-html="rendered" @click="onPreviewClick" />

      <!-- 图片 / 图表放大层：点任意处关闭 -->
      <div v-if="zoom" class="zoom-mask" @click="closeZoom">
        <img v-if="zoom.src" :src="zoom.src" :alt="zoom.alt" />
        <div v-else-if="zoom.svg" class="zoom-svg" v-html="zoom.svg" @click.stop></div>
      </div>
    </div>

    <!-- 文档右键菜单：单列紧凑项 + hover 二级子菜单，和 UI 原型保持一致 -->
    <div
      v-if="docCtx"
      class="doc-ctx"
      :class="{ flip: docCtx.flip }"
      :style="{ left: `${docCtx.x}px`, top: `${docCtx.y}px` }"
      @mousedown.stop
      @click.stop
      @contextmenu.prevent
    >
      <template v-if="docCtx.fromGutter">
        <div class="dc-item" @click="hideLineNumbers">关闭显示行号</div>
        <div class="dc-sep" />
      </template>
      <div class="dc-item" @click="runDocAction('cut')">剪切<span class="dc-hk">Ctrl+X</span></div>
      <div class="dc-item" @click="runDocAction('copy')">复制<span class="dc-hk">Ctrl+C</span></div>
      <div class="dc-item" @click="runDocAction('paste-md')">粘贴<span class="dc-hk">Ctrl+V</span></div>
      <div class="dc-sep" />

      <div class="dc-item has-sub">复制为…
        <div class="dc-sub">
          <div
            v-for="item in COPY_AS"
            :key="item.key"
            class="dc-item"
            @click="runDocAction(item.key)"
          >{{ item.label }}<span v-if="item.hk" class="dc-hk">{{ item.hk }}</span></div>
        </div>
      </div>
      <div class="dc-item has-sub">粘贴为…
        <div class="dc-sub">
          <div
            v-for="item in PASTE_AS"
            :key="item.key"
            class="dc-item"
            @click="runDocAction(item.key)"
          >{{ item.label }}<span v-if="item.hk" class="dc-hk">{{ item.hk }}</span></div>
        </div>
      </div>
      <div class="dc-sep" />

      <div class="dc-item has-sub">内联样式
        <div class="dc-sub">
          <div
            v-for="item in INLINE_ACTIONS"
            :key="item.key"
            class="dc-item"
            @click="runDocAction(item.key)"
          ><span v-if="item.ic" class="dc-ic">{{ item.ic }}</span>{{ item.label }}<span v-if="item.hk" class="dc-hk">{{ item.hk }}</span></div>
        </div>
      </div>
      <div class="dc-item has-sub">段落
        <div class="dc-sub">
          <div
            v-for="item in PARAGRAPH_ACTIONS"
            :key="item.key"
            class="dc-item"
            @click="runDocAction(item.key)"
          >{{ item.label }}<span v-if="item.hk" class="dc-hk">{{ item.hk }}</span></div>
        </div>
      </div>
      <div class="dc-item has-sub">插入
        <div class="dc-sub">
          <div
            v-for="item in INSERT_ACTIONS"
            :key="item.key"
            class="dc-item"
            @click="runDocAction(item.key)"
          >{{ item.label }}<span v-if="item.hk" class="dc-hk">{{ item.hk }}</span></div>
        </div>
      </div>
      <div class="dc-item has-sub">列编辑
        <div class="dc-sub">
          <div class="dc-item" @click="runDocAction('cursor-above')">向上加光标<span class="dc-hk">Ctrl+Alt+↑</span></div>
          <div class="dc-item" @click="runDocAction('cursor-below')">向下加光标<span class="dc-hk">Ctrl+Alt+↓</span></div>
          <div class="dc-item" @click="runDocAction('cursor-clear')">退出多光标<span class="dc-hk">Esc</span></div>
        </div>
      </div>
      <div class="dc-sep" />
      <div class="dc-item" @click="emit('open-history')">历史版本<span class="dc-hk">快照</span></div>
    </div>

    <!-- 斜杠命令 / 双链选择器：共用一个浮层 -->
    <div
      v-if="float"
      class="float-menu"
      :class="float.kind"
      :style="{ left: `${float.x}px`, top: `${float.y}px` }"
      @mousedown.stop
      @click.stop
      @contextmenu.prevent
    >
      <template v-if="float.kind === 'slash'">
        <div class="fm-list">
          <div v-if="!slashRows.length" class="fm-empty">没有匹配的插入项</div>
          <template v-for="(row, i) in slashRows" :key="`${row.group}-${row.label}`">
            <div v-if="row.showGroup" class="fm-group">{{ row.group }}</div>
            <div
              class="fm-item"
              :class="{ sel: i === float.index }"
              @mouseenter="float.index = i"
              @mousedown.prevent
              @click="applySlash(row)"
            >
              <span class="fm-ic">{{ row.icon }}</span>
              <span class="fm-tx"><b>{{ row.label }}</b><small>{{ row.desc }}</small></span>
            </div>
          </template>
        </div>
        <div class="fm-foot"><span>↑↓ 选择 · ↵ 插入</span><span class="sp" /><span>Esc 关闭</span></div>
      </template>

      <template v-else>
        <div class="fm-list">
          <div class="fm-group">选择文档</div>
          <div v-if="!linkRows.length" class="fm-empty">没有匹配的文档</div>
          <div
            v-for="(link, i) in linkRows"
            :key="link.relPath"
            class="fm-item"
            :class="{ sel: i === float.index }"
            @mouseenter="float.index = i"
            @mousedown.prevent
            @click="applyLink(link)"
          >
            <span class="fm-ic">[[</span>
            <span class="fm-tx"><b>{{ link.title }}</b><small>{{ link.dir || '根目录' }}</small></span>
          </div>
        </div>
        <div class="fm-foot"><span>↑↓ 选择 · ↵ 插入链接</span><span class="sp" /><span>Esc 关闭</span></div>
      </template>
    </div>
  </div>
</template>

<style scoped>
/* 查找条要在编辑器上方独立一行，所以外面套一层纵向布局 */
.editor-root {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

/* 查找替换条：尺寸、间距照抄 UI 稿 */
.findbar {
  flex-shrink: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--line-soft);
  background: var(--hover);
}

.findbar input {
  height: 28px;
  width: 170px;
  padding: 0 8px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--paper);
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--ink);
  outline: none;
}

.findbar input:focus {
  border-color: var(--ink-3);
}

.findbar .fb-count {
  min-width: 54px;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-3);
}

.findbar .fb-btn {
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--paper);
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 11.5px;
  cursor: pointer;
  transition: all 0.14s;
}

.findbar .fb-btn:hover {
  border-color: var(--ink);
  color: var(--ink);
}

.findbar .fb-x {
  margin-left: auto;
  padding: 2px 6px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--ink-4);
  font-size: 14px;
  cursor: pointer;
}

.findbar .fb-x:hover {
  background: var(--danger);
  color: #fff;
}

.editor-wrap {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
}

.editor-host {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  background: var(--paper);
}

.editor-wrap.split .editor-host {
  border-right: 1px solid var(--line-soft);
}

.editor-host :deep(.cm-editor) {
  height: 100%;
}

/* 专注模式：只让当前行保持正常亮度。
   class 挂在 .editor-host（Vue 控制）而不是 .cm-editor：CM6 会在焦点变化、
   setState 时重建根节点类名，早期把 class 加在 .cm-editor 上会被冲掉，
   表现就是「点一下页面专注模式就失效」。放在宿主元素上 CM6 碰不到。 */
.editor-host.focus-mode :deep(.cm-line) {
  opacity: .32;
  transition: opacity .14s;
}
.editor-host.focus-mode :deep(.cm-activeLine) {
  opacity: 1;
}
.editor-host.typewriter-mode :deep(.cm-cursor) {
  border-left-width: 2px;
}

/* 文档右键菜单 */
/* 单列紧凑菜单：一级项固定几行，子菜单 hover 向右展开（贴近右边缘时向左） */
.doc-ctx {
  position: fixed;
  z-index: 320;
  width: 224px;
  overflow: visible; /* 子菜单要能溢出父容器，不能被裁掉 */
  padding: 5px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--paper);
  box-shadow: 0 12px 32px rgba(10, 15, 22, .14), 0 2px 8px rgba(10, 15, 22, .06);
  user-select: none;
}
.doc-ctx .dc-item {
  position: relative;
  display: flex;
  align-items: center;
  height: 28px;
  padding: 0 9px;
  border-radius: 5px;
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  transition: background .12s, color .12s;
}
.doc-ctx .dc-item:hover {
  background: var(--hover);
  color: var(--ink);
}
.doc-ctx .dc-hk {
  margin-left: auto;
  padding-left: 14px;
  font-family: var(--font-mono);
  font-size: 9.5px;
  color: var(--ink-4);
}
.doc-ctx .dc-ic {
  display: inline-flex;
  width: 16px;
  margin-right: 4px;
  justify-content: center;
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-4);
}
.doc-ctx .dc-item.has-sub::after {
  content: "›";
  margin-left: auto;
  padding-left: 8px;
  font-size: 15px;
  line-height: 1;
  color: var(--ink-4);
}
.doc-ctx .dc-sub {
  display: none;
  position: absolute;
  left: calc(100% - 4px);
  top: -5px;
  width: 214px;
  max-height: min(440px, calc(100vh - 24px));
  overflow-y: auto;
  padding: 5px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--paper);
  box-shadow: 0 12px 32px rgba(10, 15, 22, .14), 0 2px 8px rgba(10, 15, 22, .06);
}
.doc-ctx .dc-item.has-sub:hover > .dc-sub { display: block; }
.doc-ctx.flip .dc-sub { left: auto; right: calc(100% - 4px); }
/* 底部两个分组的子菜单向上展开，避免超出窗口 */
.doc-ctx > .dc-item.has-sub:nth-last-child(-n + 3) > .dc-sub {
  top: auto;
  bottom: -5px;
}
.doc-ctx .dc-sep {
  height: 1px;
  margin: 4px 5px;
  background: var(--line-soft);
}

/* 斜杠命令 / 双链选择器浮层 */
.float-menu {
  position: fixed;
  z-index: 330;
  width: 344px;
  max-height: 372px;
  display: flex;
  flex-direction: column;
  padding: 5px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--paper);
  box-shadow: 0 16px 40px rgba(10, 15, 22, .16), 0 2px 8px rgba(10, 15, 22, .06);
  user-select: none;
}
.float-menu.link { width: 286px; max-height: 300px; }
.float-menu .fm-list { flex: 1; min-height: 0; overflow-y: auto; }
.float-menu .fm-group {
  padding: 7px 8px 4px;
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: .08em;
  color: var(--ink-4);
}
.float-menu .fm-item {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 6px 8px;
  border-radius: 6px;
  cursor: pointer;
}
.float-menu .fm-item.sel { background: var(--hover); }
.float-menu .fm-ic {
  width: 26px;
  height: 26px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--line);
  border-radius: 5px;
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-2);
  background: var(--paper);
}
.float-menu .fm-tx { min-width: 0; display: flex; flex-direction: column; }
.float-menu .fm-tx b { font-size: 12.5px; font-weight: 500; color: var(--ink); }
.float-menu .fm-tx small {
  font-size: 11px;
  color: var(--ink-3);
  margin-top: 1px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.float-menu .fm-empty { padding: 20px; text-align: center; font-size: 12px; color: var(--ink-3); }
.float-menu .fm-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 4px;
  padding: 6px 8px 2px;
  border-top: 1px solid var(--line-soft);
  font-family: var(--font-mono);
  font-size: 9.5px;
  color: var(--ink-4);
}
.float-menu .fm-foot .sp { margin-left: auto; }

.md-preview {
  width: 50%;
  flex-shrink: 0;
  overflow: auto;
  padding: 26px 34px 80px;
  /* 与实时预览共用同一套排版令牌，两个视图才不会越改越不像 */
  font-family: var(--md-font);
  font-size: var(--md-size);
  line-height: var(--md-line);
  color: var(--ink-2);
  background: #fcfdfe;
}

.md-preview :deep(mark) {
  background: #e9edf1;
  border-radius: 3px;
  padding: 0 2px;
  color: var(--ink);
}
.md-preview :deep(u),
.md-preview :deep(ins) {
  text-decoration: underline;
}
.md-preview :deep(sup) {
  font-size: 0.75em;
  vertical-align: super;
}
.md-preview :deep(sub) {
  font-size: 0.75em;
  vertical-align: sub;
}

.md-preview :deep(.wl) {
  border-bottom: 1px dashed var(--ink-4);
  color: var(--ink);
}

.md-preview :deep(h1) {
  font-size: var(--md-h1);
  font-weight: 600;
  margin: 22px 0 8px;
  color: var(--ink);
}

.md-preview :deep(h2) {
  font-size: var(--md-h2);
  font-weight: 600;
  margin: 20px 0 8px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--line-soft);
  color: var(--ink);
}

.md-preview :deep(h3) {
  font-size: var(--md-h3);
  font-weight: 600;
  margin: 16px 0 6px;
  color: var(--ink);
}

.md-preview :deep(h4) {
  font-size: var(--md-h4);
  font-weight: 600;
  margin: 12px 0 4px;
  color: var(--ink);
}

.md-preview :deep(h5) {
  font-size: var(--md-h5);
  font-weight: 600;
  margin: 10px 0 3px;
  color: var(--ink);
}

.md-preview :deep(h6) {
  font-size: var(--md-h6);
  font-weight: 600;
  margin: 3px 0 1px;
  color: var(--ink-2);
}

.md-preview :deep(p) {
  margin-bottom: var(--md-gap);
}

.md-preview :deep(ul),
.md-preview :deep(ol) {
  margin: 0 0 14px 20px;
}

.md-preview :deep(li) {
  line-height: 1.9;
}

.md-preview :deep(blockquote) {
  border-left: 2px solid var(--ink-4);
  padding: 2px 0 2px 14px;
  margin: 16px 0;
  color: var(--ink-3);
}

.md-preview :deep(code) {
  font-family: var(--md-mono);
  font-size: var(--md-code-size);
  background: var(--line-soft);
  padding: 1px 5px;
  border-radius: 4px;
  color: var(--ink);
}

.md-preview :deep(pre:not(.md-code)) {
  background: var(--hover);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 12px 14px;
  overflow: auto;
  margin: 12px 0;
}

.md-preview :deep(pre code) {
  background: transparent;
  padding: 0;
}

.md-preview :deep(a) {
  color: var(--ink);
  text-decoration: underline;
  text-decoration-color: var(--ink-4);
  text-underline-offset: 3px;
  cursor: pointer;
}

/* 图片放大层 */
.zoom-mask {
  position: fixed;
  inset: 0;
  z-index: 400;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 44px;
  background: rgba(10, 15, 22, 0.74);
  cursor: zoom-out;
}

.zoom-mask img {
  max-width: 100%;
  max-height: 100%;
  border-radius: 8px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
}

/* Mermaid 放大层：SVG 自带内联 max-width / width，必须 !important 才能等比放大 */
.zoom-mask .zoom-svg {
  max-width: calc(100vw - 88px);
  max-height: calc(100vh - 88px);
  overflow: auto;
  padding: 24px;
  border-radius: 10px;
  background: var(--paper);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
  cursor: default;
}

.zoom-mask .zoom-svg :deep(svg) {
  display: block;
  max-width: none !important;
  width: min(90vw, 1400px) !important;
  height: auto !important;
}

.md-preview :deep(table) {
  border-collapse: collapse;
  width: 100%;
  margin: 12px 0;
  font-size: var(--md-table-size);
}

.md-preview :deep(th),
.md-preview :deep(td) {
  border: 1px solid var(--line);
  padding: 6px 10px;
}

.md-preview :deep(th) {
  background: var(--hover);
  font-weight: 600;
}

.md-preview :deep(img) {
  max-width: 100%;
  border-radius: 8px;
}

.md-preview :deep(hr) {
  border: none;
  border-top: 1px solid var(--line);
  margin: 20px 0;
}
</style>
