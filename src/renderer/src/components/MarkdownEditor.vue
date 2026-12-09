<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { EditorState, Compartment, Prec } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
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
import { markdown } from '@codemirror/lang-markdown'
import { autocompletion, type CompletionSource } from '@codemirror/autocomplete'
import { livePreview } from '../editor/livePreview'
import { hydrateMermaid, renderMarkdown } from '../editor/markdownPipeline'
import { buildPrintableHtml } from '../editor/exportHtml'
import { dirOf } from '../editor/assets'
import { editorStates, caret, getText, notes } from '../stores/notes'
import { workspace } from '../composables/useWorkspace'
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
}>()

const host = ref<HTMLDivElement | null>(null)
const previewEl = ref<HTMLDivElement | null>(null)
/** 双击图片后的放大层：null 表示没打开 */
const zoom = ref<{ src: string; alt: string } | null>(null)

/** 关掉图片放大层 */
function closeZoom(): void {
  zoom.value = null
}

/** 预览装饰用 Compartment 单独管理，切模式只重配这一块 */
const previewCompartment = new Compartment()
/** 字体主题也走 Compartment：切模式时和装饰一起换，避免两套规则打架 */
const fontCompartment = new Compartment()

let view: EditorView | null = null
let renderTimer: ReturnType<typeof setTimeout> | null = null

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
  '.cm-gutters': { display: 'none', background: 'transparent', border: 'none' },
  '.cm-activeLine': { background: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor': { borderLeftColor: 'var(--ink)', borderLeftWidth: '1.5px' },
  '.cm-selectionBackground, & ::selection': { background: '#e3e7ec !important' },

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
    fontFamily: 'var(--font-mono)',
    fontSize: '13.5px',
    lineHeight: '1.9'
  }
})

const previewFontTheme = EditorView.theme({
  '& .cm-scroller': {
    fontFamily: 'var(--md-font)',
    fontSize: 'var(--md-size)',
    lineHeight: 'var(--md-line)'
  }
})

/** 按模式挑选字体主题 */
function fontTheme(mode: 'live' | 'source' | 'split') {
  return mode === 'source' ? sourceFontTheme : previewFontTheme
}

/** 工作区里所有 Markdown 笔记的标题，供 [[ 补全使用 */
function noteTitles(): string[] {
  const out: string[] = []
  const walk = (nodes: WorkspaceNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'dir') walk(node.children ?? [])
      else if (/\.md$/i.test(node.name)) out.push(node.name.replace(/\.md$/i, ''))
    }
  }
  walk(workspace.tree)
  return out
}

/** [[ 触发的双链补全 */
const wikiLinkSource: CompletionSource = (context) => {
  const before = context.matchBefore(/\[\[[^\]\n]*$/)
  if (!before) return null
  if (before.from === before.to && !context.explicit) return null
  const typed = context.state.sliceDoc(before.from + 2, context.pos)
  const lower = typed.toLowerCase()
  return {
    from: before.from + 2,
    options: noteTitles()
      .filter((name) => name.toLowerCase().includes(lower))
      .slice(0, 30)
      .map((name) => ({ label: name, apply: `${name}]]` })),
    validFor: /^[^\]\n]*$/
  }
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

function previewExtensions() {
  if (props.mode === 'source') return []
  return livePreview({
    noteRel: props.relPath,
    onOpenFrontmatter: () => emit('open-frontmatter'),
    onOpenFile: (target) => emit('open-file', target),
    onZoomImage: (src, alt) => {
      zoom.value = { src, alt }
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

/** 分屏预览前先去掉 frontmatter，并把笔记语法转成可视元素 */
function renderPreview(text: string): string {
  let body = text
  if (/^---\r?\n/.test(body)) {
    const end = body.indexOf('\n---', 3)
    if (end !== -1) body = body.slice(end + 4)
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
  return renderMarkdown(body, dirOf(props.relPath))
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
  if (props.mode !== 'split' || !view || !previewEl.value) return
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

function createState(relPath: string): EditorState {
  return EditorState.create({
    doc: getText(relPath),
    extensions: [
      basicSetup,
      markdown(),
      EditorView.lineWrapping,
      editorTheme,
      fontCompartment.of(fontTheme(props.mode)),
      autocompletion({ override: [wikiLinkSource] }),
      previewCompartment.of(previewExtensions()),
      // 搜索状态与高亮：面板换成隐藏空壳，真正的界面是 .findbar
      search({
        createPanel: () => {
          const dom = document.createElement('div')
          dom.style.display = 'none'
          return { dom, top: true }
        }
      }),
      // Ctrl+F 交给我们：CM 默认会打开它自带的面板
      Prec.highest(
        keymap.of([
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
      })
    ]
  })
}

onMounted(() => {
  const cached = editorStates.get(props.relPath)
  view = new EditorView({
    parent: host.value as HTMLElement,
    state: cached ?? createState(props.relPath)
  })
  view.scrollDOM.addEventListener('scroll', syncScroll, { passive: true })
  view.scrollDOM.addEventListener('scroll', rememberScroll, { passive: true })
  if (props.mode === 'split') renderNow(view.state.doc.toString())
  view.focus()
  // 启动恢复：快照里的光标位置可能比编辑器先到，这里补上
  applyPendingCursor()
})

onBeforeUnmount(() => {
  if (renderTimer) clearTimeout(renderTimer)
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
    // 换了笔记，上一轮的查找词和高亮都没意义了，先收起查找条
    closeFind()
    if (prev) editorStates.set(prev, view.state)
    const cached = editorStates.get(next)
    view.setState(cached ?? createState(next))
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
    view.dispatch({
      effects: [
        fontCompartment.reconfigure(fontTheme(mode)),
        previewCompartment.reconfigure(previewExtensions())
      ]
    })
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

/** 打开查找条：带出当前选中的单行文字，并把焦点收到输入框 */
function openFind(): void {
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
      <div ref="host" class="editor-host" />
      <div v-if="props.mode === 'split'" ref="previewEl" class="md-preview" v-html="rendered" @click="onPreviewClick" />

      <!-- 图片放大层：点任意处关闭 -->
      <div v-if="zoom" class="zoom-mask" @click="closeZoom">
        <img :src="zoom.src" :alt="zoom.alt" />
      </div>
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
  font-family: var(--font-mono);
  font-size: 12.5px;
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

.md-preview :deep(table) {
  border-collapse: collapse;
  width: 100%;
  margin: 12px 0;
  font-size: 13px;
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
