<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  getDocument,
  GlobalWorkerOptions,
  PasswordException,
  TextLayer,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy
} from 'pdfjs-dist'

/**
 * 应用内 PDF 阅读器。
 *
 * 为什么不用 Chromium 自带的 <embed>：它的工具栏是浏览器自己的深灰样式，
 * 既改不了颜色也放不进 Orbit 的底栏，和全站的单色风格完全割裂。
 * 这里只把 pdf.js 当渲染引擎，页面排版、底栏、缩放、翻页全部自己画，
 * 与图片查看器共用同一套按钮尺寸和颜色令牌。
 *
 * 渲染策略：连续滚动 + 按需渲染。用 IntersectionObserver 只渲染视口附近
 * 几百像素内的页，滚远了就释放 canvas，几百页的 PDF 也不会把内存吃满。
 */
const props = defineProps<{ relPath: string; url: string }>()

/** 与图片查看器一致的缩放范围与步进 */
const MIN_SCALE = 0.25
const MAX_SCALE = 6
const ZOOM_STEP = 1.2
/** 页面四周留白（与 .pdf-scroll 的 padding 对应） */
const PAGE_PAD = 24
const scrollRef = ref<HTMLElement | null>(null)
const fileName = computed(() => props.relPath.split('/').pop() ?? props.relPath)

/* ---------------- 文档状态 ---------------- */

interface PageMeta {
  /** 未旋转时的原始宽高（PDF 点单位） */
  rawW: number
  rawH: number
  /** PDF 自带的页面旋转角 */
  rotate: number
}

const status = ref<'loading' | 'ready' | 'error'>('loading')
const errorMsg = ref('')
const pagesMeta = ref<PageMeta[]>([])
const currentPage = ref(0)
const rotation = ref(0)

let doc: PDFDocumentProxy | null = null
let loadingTask: PDFDocumentLoadingTask | null = null
let disposed = false
/** 每次换文档 / 重新加载递增，旧的异步结果看到不一致就直接丢弃 */
let loadSeq = 0

/* ---------------- 视图状态 ---------------- */

const viewport = ref({ w: 0, h: 0 })
const fitMode = ref<'width' | 'page' | 'none'>('width')
const manualScale = ref(1)

/** 当前旋转下的页面尺寸（未缩放） */
function displaySize(meta: PageMeta): { w: number; h: number } {
  const total = (meta.rotate + rotation.value) % 360
  const swap = total % 180 === 90
  return swap ? { w: meta.rawH, h: meta.rawW } : { w: meta.rawW, h: meta.rawH }
}

/** 文档里最宽 / 最高的页面，适应宽度与整页都按它算，翻页时比例不会忽大忽小 */
const bounds = computed(() => {
  let w = 1
  let h = 1
  for (const meta of pagesMeta.value) {
    const d = displaySize(meta)
    if (d.w > w) w = d.w
    if (d.h > h) h = d.h
  }
  return { w, h }
})

const fitWidthScale = computed(() => {
  const avail = Math.max(80, viewport.value.w - PAGE_PAD * 2)
  return clamp(avail / bounds.value.w, MIN_SCALE, MAX_SCALE)
})

const fitPageScale = computed(() => {
  const availW = Math.max(80, viewport.value.w - PAGE_PAD * 2)
  const availH = Math.max(80, viewport.value.h - PAGE_PAD * 2)
  return clamp(Math.min(availW / bounds.value.w, availH / bounds.value.h), MIN_SCALE, MAX_SCALE)
})

const scale = computed(() => {
  if (fitMode.value === 'width') return fitWidthScale.value
  if (fitMode.value === 'page') return fitPageScale.value
  return manualScale.value
})

const zoomPercent = computed(() => Math.round(scale.value * 100))

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function pageStyle(meta: PageMeta): Record<string, string> {
  const d = displaySize(meta)
  const s = scale.value
  return {
    width: `${Math.max(1, Math.floor(d.w * s))}px`,
    height: `${Math.max(1, Math.floor(d.h * s))}px`
  }
}

/* ---------------- 页面 DOM 引用 ---------------- */

const pageRefs: (HTMLElement | null)[] = []
const canvasRefs: (HTMLCanvasElement | null)[] = []
const textRefs: (HTMLDivElement | null)[] = []

function setPageRef(i: number, el: HTMLElement | null): void {
  pageRefs[i] = el
}
function setCanvasRef(i: number, el: HTMLCanvasElement | null): void {
  canvasRefs[i] = el
}
function setTextRef(i: number, el: HTMLDivElement | null): void {
  textRefs[i] = el
}

/* ---------------- 按需渲染 ---------------- */

/** 每次缩放 / 旋转 / 换文档递增，用来让进行中的旧渲染失效 */
let epoch = 0
/** 当前在视口附近（含预渲染余量）的页索引 */
const visible = new Set<number>()
/** 已完成渲染的页：索引 → epoch */
const rendered = new Map<number, number>()
/** 正在渲染的任务：索引 → { task, epoch } */
const rendering = new Map<number, { task: { cancel: () => void }; epoch: number }>()
let queue: number[] = []
let pumping = false
let observer: IntersectionObserver | null = null
let resizeObserver: ResizeObserver | null = null

/** 放进渲染队列；同一页不重复排队，按页码从小到大渲染 */
function enqueue(index: number): void {
  if (!queue.includes(index)) {
    queue.push(index)
    queue.sort((a, b) => a - b)
  }
  void pump()
}

async function pump(): Promise<void> {
  if (pumping) return
  pumping = true
  try {
    while (queue.length) {
      const index = queue.shift()!
      if (!visible.has(index)) continue
      if (rendered.get(index) === epoch) continue
      await renderPage(index, epoch)
    }
  } finally {
    pumping = false
  }
}

/** 清掉一页的 canvas 与文字层，释放内存；滚回来时会按需重画 */
function releasePage(index: number): void {
  const task = rendering.get(index)
  if (task) {
    try {
      task.task.cancel()
    } catch {
      // 任务可能刚好结束，取消失败不影响后续清理
    }
    rendering.delete(index)
  }
  rendered.delete(index)
  const canvas = canvasRefs[index]
  if (canvas) {
    canvas.width = 0
    canvas.height = 0
  }
  const text = textRefs[index]
  if (text) text.innerHTML = ''
}

async function renderPage(index: number, myEpoch: number): Promise<void> {
  const document = doc
  if (!document || myEpoch !== epoch) return
  const canvas = canvasRefs[index]
  const textDiv = textRefs[index]
  const pageEl = pageRefs[index]
  if (!canvas || !textDiv || !pageEl) return

  let page
  try {
    page = await document.getPage(index + 1)
  } catch {
    return
  }
  if (myEpoch !== epoch || !visible.has(index)) return

  const viewportAtScale = page.getViewport({
    scale: scale.value,
    rotation: (page.rotate + rotation.value) % 360
  })

  // 高 DPI 屏按设备像素比放大画布，再限制单边尺寸，避免大页面超出浏览器 canvas 上限
  let dpr = Math.min(window.devicePixelRatio || 1, 2.5)
  const maxSide = 8192
  const longest = Math.max(viewportAtScale.width, viewportAtScale.height)
  if (longest * dpr > maxSide) dpr = Math.max(1, maxSide / longest)

  canvas.width = Math.max(1, Math.floor(viewportAtScale.width * dpr))
  canvas.height = Math.max(1, Math.floor(viewportAtScale.height * dpr))

  const task = page.render({
    canvas,
    viewport: viewportAtScale,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined
  })
  rendering.set(index, { task, epoch: myEpoch })

  try {
    await task.promise
  } catch (err) {
    const name = (err as { name?: string } | null)?.name
    if (name !== 'RenderingCancelledException') console.warn('[pdf] 页面渲染失败', err)
    if (rendering.get(index)?.epoch === myEpoch) rendering.delete(index)
    return
  }
  if (rendering.get(index)?.epoch === myEpoch) rendering.delete(index)
  if (myEpoch !== epoch || !visible.has(index)) return

  // 文字层：让正文可选中、可复制，透明文字盖在 canvas 上
  textDiv.innerHTML = ''
  textDiv.style.setProperty('--total-scale-factor', String(viewportAtScale.scale))
  textDiv.style.setProperty('--scale-round-x', '1px')
  textDiv.style.setProperty('--scale-round-y', '1px')
  try {
    const textLayer = new TextLayer({
      textContentSource: page.streamTextContent({
        includeMarkedContent: true,
        disableNormalization: true
      }),
      container: textDiv,
      viewport: viewportAtScale
    })
    await textLayer.render()
  } catch (err) {
    const name = (err as { name?: string } | null)?.name
    if (name !== 'AbortException' && name !== 'RenderingCancelledException') {
      console.warn('[pdf] 文字层渲染失败', err)
    }
  }
  if (myEpoch !== epoch || !visible.has(index)) {
    textDiv.innerHTML = ''
    return
  }
  rendered.set(index, myEpoch)
}

/** 缩放 / 旋转后：取消进行中的渲染、清空画布，再把视口附近的页重新排队 */
function rerender(): void {
  epoch += 1
  for (const { task } of rendering.values()) {
    try {
      task.cancel()
    } catch {
      // 同上
    }
  }
  rendering.clear()
  rendered.clear()
  queue = []
  for (let i = 0; i < pageRefs.length; i++) {
    const canvas = canvasRefs[i]
    if (canvas) {
      canvas.width = 0
      canvas.height = 0
    }
    const text = textRefs[i]
    if (text) text.innerHTML = ''
  }
  for (const index of [...visible].sort((a, b) => a - b)) enqueue(index)
}

function setupObserver(): void {
  observer?.disconnect()
  const root = scrollRef.value
  if (!root) return
  observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const index = Number((entry.target as HTMLElement).dataset.page) - 1
        if (!Number.isFinite(index) || index < 0) continue
        if (entry.isIntersecting) {
          visible.add(index)
          enqueue(index)
        } else {
          visible.delete(index)
          releasePage(index)
        }
      }
    },
    // 视口上下各多渲染 600px，快速滚动时下一页基本已经画好
    { root, rootMargin: '600px 0px' }
  )
  for (const el of pageRefs) {
    if (el) observer.observe(el)
  }
}

/* ---------------- 缩放与翻页 ---------------- */

/**
 * 缩放到指定比例，并尽量让光标（或视口中心）下的那一点保持不动。
 * 锚点记在「哪一页的百分之几」上，缩放后页面高度变了也能对准。
 */
function zoomTo(next: number, client?: { x: number; y: number }): void {
  const root = scrollRef.value
  if (!root) return
  const target = clamp(next, MIN_SCALE, MAX_SCALE)
  const prev = scale.value
  if (Math.abs(target - prev) < 0.001 && fitMode.value === 'none') return

  const rootRect = root.getBoundingClientRect()
  const vx = client ? client.x - rootRect.left : root.clientWidth / 2
  const vy = client ? client.y - rootRect.top : root.clientHeight / 2

  let anchor: { index: number; rx: number; ry: number } | null = null
  for (let i = 0; i < pageRefs.length; i++) {
    const el = pageRefs[i]
    if (!el) continue
    const rect = el.getBoundingClientRect()
    const top = rect.top - rootRect.top
    if (top <= vy && top + rect.height >= vy && rect.width > 0 && rect.height > 0) {
      anchor = {
        index: i,
        rx: (vx - (rect.left - rootRect.left)) / rect.width,
        ry: (vy - top) / rect.height
      }
      break
    }
  }

  fitMode.value = 'none'
  manualScale.value = target

  void nextTick(() => {
    const scroller = scrollRef.value
    if (!scroller || !anchor) return
    const el = pageRefs[anchor.index]
    if (!el) return
    const scRect = scroller.getBoundingClientRect()
    const rect = el.getBoundingClientRect()
    const pageLeft = rect.left - scRect.left + scroller.scrollLeft
    const pageTop = rect.top - scRect.top + scroller.scrollTop
    scroller.scrollLeft = pageLeft + anchor.rx * rect.width - vx
    scroller.scrollTop = pageTop + anchor.ry * rect.height - vy
  })
}

function zoomIn(): void {
  zoomTo(scale.value * ZOOM_STEP)
}

function zoomOut(): void {
  zoomTo(scale.value / ZOOM_STEP)
}

function fitToWidth(): void {
  fitMode.value = 'width'
  manualScale.value = 1
}

function fitToPage(): void {
  fitMode.value = 'page'
  manualScale.value = 1
}

function resetActual(): void {
  zoomTo(1)
}

function rotate(): void {
  rotation.value = (rotation.value + 90) % 360
}

/** 跳转到指定页（从 1 开始），对齐到滚动容器顶部 */
function goToPage(pageNumber: number): void {
  const scroller = scrollRef.value
  const total = pagesMeta.value.length
  if (!scroller || total === 0) return
  const index = clamp(Math.round(pageNumber) - 1, 0, total - 1)
  const el = pageRefs[index]
  if (!el) return
  const scRect = scroller.getBoundingClientRect()
  const top = el.getBoundingClientRect().top - scRect.top + scroller.scrollTop - 12
  scroller.scrollTo({ top: Math.max(0, top) })
  currentPage.value = index
}

function stepPage(delta: number): void {
  goToPage(currentPage.value + 1 + delta)
}

/** 页码输入框：回车或失焦时跳转，非法输入回落到当前页 */
function commitPageInput(e: Event): void {
  const input = e.target as HTMLInputElement
  const value = Number(input.value)
  if (Number.isFinite(value) && value >= 1) {
    goToPage(value)
  }
  input.value = String(currentPage.value + 1)
}

/** 滚轮：Ctrl/⌘ + 滚轮缩放，普通滚轮交给容器滚动 */
function onWheel(e: WheelEvent): void {
  if (status.value !== 'ready') return
  if (!e.ctrlKey && !e.metaKey) return
  e.preventDefault()
  e.stopPropagation()
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1
  const delta = e.deltaY * unit
  if (!delta) return
  zoomTo(scale.value * Math.exp(-delta * 0.0018), { x: e.clientX, y: e.clientY })
}

let scrollRaf = 0
function onScroll(): void {
  if (scrollRaf) return
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0
    const scroller = scrollRef.value
    if (!scroller || pagesMeta.value.length === 0) return
    const scRect = scroller.getBoundingClientRect()
    // 以视口上方 40% 处作为判断线：长页面刚滚到一半时就算翻到了下一页
    const line = scRect.top + scroller.clientHeight * 0.4
    let current = 0
    for (let i = 0; i < pageRefs.length; i++) {
      const el = pageRefs[i]
      if (!el) continue
      const rect = el.getBoundingClientRect()
      if (rect.top <= line) current = i
      else break
    }
    currentPage.value = current
  })
}

/* ---------------- 加载与销毁 ---------------- */

function describeError(err: unknown): string {
  if (err instanceof PasswordException) return '这个 PDF 已加密，请在系统程序里打开。'
  const name = (err as { name?: string } | null)?.name ?? ''
  if (name === 'InvalidPDFException') return 'PDF 文件已损坏，或者格式不受支持。'
  if (name === 'MissingPDFException') return '找不到这个 PDF 文件，可能已被移动或删除。'
  return 'PDF 加载失败，请重试或用系统程序打开。'
}

function resetDoc(): void {
  epoch += 1
  observer?.disconnect()
  observer = null
  for (const { task } of rendering.values()) {
    try {
      task.cancel()
    } catch {
      // 忽略
    }
  }
  rendering.clear()
  rendered.clear()
  visible.clear()
  queue = []
  for (const canvas of canvasRefs) {
    if (canvas) {
      canvas.width = 0
      canvas.height = 0
    }
  }
  for (const text of textRefs) {
    if (text) text.innerHTML = ''
  }
  pageRefs.length = 0
  canvasRefs.length = 0
  textRefs.length = 0
  pagesMeta.value = []
  currentPage.value = 0
  rotation.value = 0
  fitMode.value = 'width'
  manualScale.value = 1
  // 文档本身没有 destroy，销毁 loadingTask 会连同 worker 里的文档一起释放
  doc = null
  const oldTask = loadingTask
  loadingTask = null
  if (oldTask) {
    void oldTask.destroy().catch(() => {})
  }
}

async function loadDoc(): Promise<void> {
  resetDoc()
  const mySeq = ++loadSeq
  status.value = 'loading'
  errorMsg.value = ''

  // 与图片查看器共用 orbit-asset 协议读文件；pdf.js 的 worker / CMap / 字体走 orbit-pdfjs
  GlobalWorkerOptions.workerSrc = 'orbit-pdfjs://static/pdf.worker.min.mjs'
  const task = getDocument({
    url: props.url,
    cMapUrl: 'orbit-pdfjs://static/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: 'orbit-pdfjs://static/standard_fonts/',
    wasmUrl: 'orbit-pdfjs://static/wasm/',
    iccUrl: 'orbit-pdfjs://static/iccs/'
  })
  loadingTask = task

  try {
    const document = await task.promise
    if (disposed || mySeq !== loadSeq) return
    doc = document

    // 先拿到每页尺寸再显示页面容器：滚动条高度从一开始就是准的，不会滚到一半乱跳
    const total = document.numPages
    const meta: PageMeta[] = new Array(total)
    const batch = 12
    for (let start = 0; start < total; start += batch) {
      const end = Math.min(total, start + batch)
      const pages = await Promise.all(
        Array.from({ length: end - start }, (_, offset) => document.getPage(start + offset + 1))
      )
      if (disposed || mySeq !== loadSeq) return
      for (let i = 0; i < pages.length; i++) {
        const page = pages[i]
        const view = page.view
        meta[start + i] = {
          rawW: Math.abs(view[2] - view[0]) || 595,
          rawH: Math.abs(view[3] - view[1]) || 842,
          rotate: page.rotate || 0
        }
      }
    }
    if (disposed || mySeq !== loadSeq) return
    pagesMeta.value = meta
    status.value = 'ready'
    await nextTick()
    if (disposed || mySeq !== loadSeq) return
    measureViewport()
    setupObserver()
    onScroll()
  } catch (err) {
    if (disposed || mySeq !== loadSeq) return
    status.value = 'error'
    errorMsg.value = describeError(err)
  }
}

function retry(): void {
  void loadDoc()
}

function measureViewport(): void {
  const el = scrollRef.value
  if (!el) return
  viewport.value = { w: el.clientWidth, h: el.clientHeight }
}

/** 交给系统默认程序打开（只在工作区内文件上可用，主进程会再校验一次） */
function openWithSystem(): void {
  void window.orbit.notes.openPath(props.relPath)
}

// 容器尺寸变化（侧栏开关、窗口缩放）时更新视口尺寸，适应宽度 / 整页会自动跟着变
watch(
  scrollRef,
  (el) => {
    resizeObserver?.disconnect()
    resizeObserver = null
    if (!el) return
    resizeObserver = new ResizeObserver(() => {
      viewport.value = { w: el.clientWidth, h: el.clientHeight }
    })
    resizeObserver.observe(el)
  },
  { flush: 'post' }
)

// 缩放或旋转后重画当前视口附近的页
watch([scale, rotation], () => {
  if (status.value !== 'ready') return
  rerender()
})

// 换文件时重新加载
watch(
  () => [props.relPath, props.url],
  () => {
    void loadDoc()
  }
)

onMounted(() => {
  void loadDoc()
})

onBeforeUnmount(() => {
  disposed = true
  loadSeq += 1
  resizeObserver?.disconnect()
  resizeObserver = null
  if (scrollRaf) cancelAnimationFrame(scrollRaf)
  resetDoc()
})
</script>

<template>
  <div class="pdf-viewer" data-image-zoom @wheel="onWheel">
    <div v-if="status === 'loading'" class="pdf-state">正在加载 PDF…</div>

    <div v-else-if="status === 'error'" class="pdf-state error">
      <p>{{ errorMsg }}</p>
      <div class="state-actions">
        <button @click="retry">重试</button>
        <button @click="openWithSystem">用系统程序打开</button>
      </div>
    </div>

    <template v-else>
      <div ref="scrollRef" class="pdf-scroll" @scroll.passive="onScroll">
        <div class="pdf-pages">
          <div
            v-for="(meta, i) in pagesMeta"
            :key="i"
            class="pdf-page"
            :data-page="i + 1"
            :style="pageStyle(meta)"
            :ref="(el) => setPageRef(i, el as HTMLElement | null)"
          >
            <canvas :ref="(el) => setCanvasRef(i, el as HTMLCanvasElement | null)" />
            <div
              class="textLayer"
              :ref="(el) => setTextRef(i, el as HTMLDivElement | null)"
            />
          </div>
        </div>
      </div>

      <div class="pdf-bar">
        <div class="pdf-nav">
          <button
            class="nav-btn"
            title="上一页"
            aria-label="上一页"
            :disabled="currentPage <= 0"
            @click="stepPage(-1)"
          >
            ‹
          </button>
          <input
            class="page-input"
            type="text"
            inputmode="numeric"
            :value="currentPage + 1"
            aria-label="页码"
            @keydown.enter="($event.target as HTMLInputElement).blur()"
            @blur="commitPageInput"
          />
          <span class="page-total">/ {{ pagesMeta.length }}</span>
          <button
            class="nav-btn"
            title="下一页"
            aria-label="下一页"
            :disabled="currentPage >= pagesMeta.length - 1"
            @click="stepPage(1)"
          >
            ›
          </button>
        </div>

        <span class="pdf-title" :title="relPath">{{ fileName }}</span>

        <div class="pdf-tools">
          <button
            class="tool-btn"
            title="缩小（Ctrl + 滚轮向下）"
            aria-label="缩小"
            :disabled="scale <= MIN_SCALE"
            @click="zoomOut"
          >
            −
          </button>
          <button class="pct-btn" title="恢复 100%" @click="resetActual">{{ zoomPercent }}%</button>
          <button
            class="tool-btn"
            title="放大（Ctrl + 滚轮向上）"
            aria-label="放大"
            :disabled="scale >= MAX_SCALE"
            @click="zoomIn"
          >
            +
          </button>
          <span class="sep" />
          <button class="text-btn" :class="{ on: fitMode === 'width' }" @click="fitToWidth">
            适应宽度
          </button>
          <button class="text-btn" :class="{ on: fitMode === 'page' }" @click="fitToPage">
            整页
          </button>
          <button class="text-btn" title="顺时针旋转 90°" @click="rotate">旋转</button>
          <span class="sep" />
          <button class="text-btn" title="用系统程序打开" @click="openWithSystem">系统打开</button>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.pdf-viewer {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--paper);
}

.pdf-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--ink-3);
  font-size: 12.5px;
}

.pdf-state.error p {
  max-width: 320px;
  text-align: center;
  line-height: 1.7;
}

.state-actions {
  display: flex;
  gap: 8px;
}

.state-actions button {
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 11.5px;
  cursor: pointer;
}

.state-actions button:hover {
  border-color: var(--ink);
  color: var(--ink);
}

/* 滚动区：深色模式用画布底色，白纸页面浮在上面更有层次 */
.pdf-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  background: var(--canvas);
  overscroll-behavior: contain;
}

.pdf-pages {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  padding: 24px;
  min-width: min-content;
}

.pdf-page {
  position: relative;
  flex: 0 0 auto;
  background: #fff;
  box-shadow: 0 1px 3px rgba(10, 15, 22, 0.1), 0 6px 18px rgba(10, 15, 22, 0.06);
  overflow: hidden;
}

.pdf-page canvas {
  display: block;
  width: 100%;
  height: 100%;
}

/* ---------- pdf.js 文字层（精简自 pdf_viewer.css） ----------
   透明文字盖在 canvas 上负责选中与复制；字号、位置由 pdf.js 写入行内样式，
   这里只提供它依赖的布局规则和缩放变量。 */
.pdf-page :deep(.textLayer) {
  --min-font-size: 1;
  --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
  --min-font-size-inv: calc(1 / var(--min-font-size));
  position: absolute;
  inset: 0;
  overflow: clip;
  text-align: initial;
  line-height: 1;
  letter-spacing: normal;
  word-spacing: normal;
  text-size-adjust: none;
  transform-origin: 0 0;
  z-index: 2;
}

.pdf-page :deep(.textLayer :is(span, br)) {
  position: absolute;
  color: transparent;
  white-space: pre;
  cursor: text;
  transform-origin: 0% 0%;
  user-select: text;
  -webkit-user-select: text;
}

.pdf-page :deep(.textLayer > :not(.markedContent)),
.pdf-page :deep(.textLayer .markedContent span:not(.markedContent)) {
  --font-height: 0;
  --scale-x: 1;
  --rotate: 0deg;
  z-index: 1;
  font-size: calc(var(--text-scale-factor) * var(--font-height));
  transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
}

.pdf-page :deep(.textLayer .markedContent) {
  display: contents;
}

.pdf-page :deep(.textLayer ::selection) {
  background: rgba(64, 120, 220, 0.28);
  color: transparent;
}

/* ---------- 底栏：与图片查看器同一套尺寸 / 颜色 ---------- */
.pdf-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 14px;
  border-top: 1px solid var(--line-soft);
  min-height: 26px;
  background: var(--paper);
}

.pdf-nav {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.page-input {
  width: 34px;
  height: 22px;
  padding: 0 2px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 11.5px;
  text-align: center;
  font-variant-numeric: tabular-nums;
  outline: none;
}

.page-input:hover {
  border-color: var(--line);
}

.page-input:focus {
  border-color: var(--ink-3);
  background: var(--paper);
  color: var(--ink);
}

.page-total {
  font-size: 11.5px;
  color: var(--ink-3);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.pdf-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  color: var(--ink-3);
}

.pdf-tools {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.pdf-bar button {
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 11.5px;
  cursor: pointer;
}

.pdf-bar button:hover:not(:disabled) {
  border-color: var(--ink);
  color: var(--ink);
}

.pdf-bar button:disabled {
  opacity: 0.4;
  cursor: default;
}

.pdf-bar .nav-btn,
.pdf-bar .tool-btn {
  width: 26px;
  padding: 0;
  font-size: 15px;
  line-height: 1;
}

.pdf-bar .nav-btn {
  font-size: 17px;
}

.pdf-bar .pct-btn {
  min-width: 56px;
  padding: 0 6px;
  font-variant-numeric: tabular-nums;
}

.pdf-bar .sep {
  width: 1px;
  height: 14px;
  margin: 0 2px;
  background: var(--line);
}

.pdf-bar .text-btn.on {
  border-color: var(--ink);
  color: var(--ink);
  background: var(--hover);
}
</style>
