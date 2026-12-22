<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { orbitUrl } from '../editor/assets'
import { isImagePath } from '../../../shared/fileKinds'
import PdfViewer from './PdfViewer.vue'

/**
 * 只读文件查看器：PDF 用自绘的 PdfViewer（pdf.js 渲染），图片支持缩放与同目录切换。
 * 为什么单独做一块而不是塞进编辑器：PDF 阅读器有自己的滚动与缩放，
 * 放进 CM6 会顶走文档滚动位置，点击坐标也会错，见 design 里「点击定位」一节。
 */
const props = withDefaults(defineProps<{ relPath: string; siblings?: string[] }>(), {
  siblings: () => []
})

const emit = defineEmits<{
  /** 图片查看器里切到同目录的另一张图片 */
  (e: 'open', relPath: string): void
}>()

const url = computed(() => orbitUrl(props.relPath))

const fileName = computed(() => props.relPath.split('/').pop() ?? props.relPath)

const kind = computed<'pdf' | 'image' | 'other'>(() => {
  if (/\.pdf$/i.test(props.relPath)) return 'pdf'
  if (isImagePath(props.relPath)) return 'image'
  return 'other'
})

/* ---------------- 图片缩放 ---------------- */

/** 缩放范围：10% ~ 800%，与常见图片查看器一致 */
const MIN_SCALE = 0.1
const MAX_SCALE = 8
/** 按钮每按一次放大 / 缩小的倍率 */
const BUTTON_ZOOM_STEP = 1.25

const wrapRef = ref<HTMLElement | null>(null)
const imgRef = ref<HTMLImageElement | null>(null)
/** 图片原始像素尺寸，load 后才知道 */
const natural = ref({ w: 0, h: 0 })
/** 查看区域内容盒尺寸，跟随窗口 / 侧栏变化 */
const viewport = ref({ w: 0, h: 0 })
/** 是否适应窗口：默认开启，手动缩放后关闭 */
const fitMode = ref(true)
/** 手动缩放时的比例（1 = 100%） */
const manualScale = ref(1)
/** 图片是否已经解码完成，完成前隐藏避免闪一下原始大图 */
const loaded = ref(false)

/** 适应窗口的比例：小图不放大，大图等比缩到装得下 */
const fitScale = computed(() => {
  const { w, h } = natural.value
  const { w: vw, h: vh } = viewport.value
  if (!w || !h || !vw || !vh) return 1
  return Math.min(1, vw / w, vh / h)
})

/** 当前实际显示比例 */
const scale = computed(() => (fitMode.value ? fitScale.value : manualScale.value))
const zoomPercent = computed(() => Math.round(scale.value * 100))
const isActual = computed(() => !fitMode.value && Math.abs(manualScale.value - 1) < 0.001)

/** 用显式宽高渲染图片：缩放后滚动条长度才跟着变，不会裁切 */
const imgStyle = computed(() => {
  const { w, h } = natural.value
  if (!w || !h) return {}
  return { width: `${w * scale.value}px`, height: `${h * scale.value}px` }
})

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))
}

/**
 * 缩放到指定比例，并尽量让光标（或视图中心）下的那一点保持不动。
 * anchor 是相对查看区域左上角的坐标；不传则按视图中心缩放。
 */
function zoomTo(next: number, anchor?: { x: number; y: number }): void {
  const wrap = wrapRef.value
  const { w, h } = natural.value
  if (!w || !h) return
  const prev = scale.value
  const target = clampScale(next)

  if (!wrap || target === prev) {
    manualScale.value = target
    fitMode.value = false
    return
  }

  const style = getComputedStyle(wrap)
  const padL = parseFloat(style.paddingLeft) || 0
  const padT = parseFloat(style.paddingTop) || 0
  const viewW = viewport.value.w
  const viewH = viewport.value.h

  // 光标落在图片上的原始像素坐标
  const ax = anchor?.x ?? wrap.clientWidth / 2
  const ay = anchor?.y ?? wrap.clientHeight / 2
  const prevOffsetX = Math.max(0, (viewW - w * prev) / 2)
  const prevOffsetY = Math.max(0, (viewH - h * prev) / 2)
  const px = (wrap.scrollLeft + ax - padL - prevOffsetX) / prev
  const py = (wrap.scrollTop + ay - padT - prevOffsetY) / prev

  manualScale.value = target
  fitMode.value = false

  // 等新尺寸落到 DOM 上再修正滚动位置
  void nextTick(() => {
    const el = wrapRef.value
    if (!el) return
    const nextOffsetX = Math.max(0, (viewW - w * target) / 2)
    const nextOffsetY = Math.max(0, (viewH - h * target) / 2)
    el.scrollLeft = px * target + padL + nextOffsetX - ax
    el.scrollTop = py * target + padT + nextOffsetY - ay
  })
}

function zoomIn(): void {
  zoomTo(scale.value * BUTTON_ZOOM_STEP)
}

function zoomOut(): void {
  zoomTo(scale.value / BUTTON_ZOOM_STEP)
}

/** 恢复 100% 原始尺寸 */
function resetActual(): void {
  zoomTo(1)
}

/** 适应窗口：回到默认状态，同时把滚动位置归零 */
function fitToWindow(): void {
  fitMode.value = true
  manualScale.value = 1
  void nextTick(() => {
    if (wrapRef.value) {
      wrapRef.value.scrollLeft = 0
      wrapRef.value.scrollTop = 0
    }
  })
}

function onImgLoad(): void {
  const img = imgRef.value
  if (!img) return
  natural.value = { w: img.naturalWidth, h: img.naturalHeight }
  loaded.value = true
  fitMode.value = true
  manualScale.value = 1
}

/** 双击图片在「适应窗口」与「100%」之间切换 */
function toggleFitActual(): void {
  if (isActual.value) fitToWindow()
  else resetActual()
}

/**
 * Ctrl/⌘ + 滚轮缩放图片。
 * App.vue 的字号滚轮在 document 捕获阶段，它会跳过 [data-image-zoom] 区域，
 * 事件冒泡到这里后再由我们接管，不会去改正文字号或触发页面缩放。
 */
function onWheel(e: WheelEvent): void {
  if (kind.value !== 'image') return
  if (!e.ctrlKey && !e.metaKey) return
  e.preventDefault()
  e.stopPropagation()
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1
  const delta = e.deltaY * unit
  if (!delta) return
  const wrap = wrapRef.value
  const rect = wrap?.getBoundingClientRect()
  const anchor = rect ? { x: e.clientX - rect.left, y: e.clientY - rect.top } : undefined
  // 指数映射：鼠标滚轮一格约 ±18%，触控板小幅滑动也能平滑缩放
  zoomTo(scale.value * Math.exp(-delta * 0.0018), anchor)
}

/* ---------------- 同目录图片切换 ---------------- */

const imageIndex = computed(() => props.siblings.indexOf(props.relPath))
const canSwitch = computed(() => props.siblings.length > 1 && imageIndex.value >= 0)

/** delta = -1 上一张，+1 下一张；到头循环 */
function stepSibling(delta: number): void {
  const list = props.siblings
  if (list.length < 2 || imageIndex.value < 0) return
  const next = list[(imageIndex.value + delta + list.length) % list.length]
  if (next && next !== props.relPath) emit('open', next)
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return !!target.closest('input, textarea, select, [contenteditable="true"]')
}

/** 方向键切换同目录图片：← ↑ 上一张，→ ↓ 下一张 */
function onKeydown(e: KeyboardEvent): void {
  if (kind.value !== 'image') return
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'ArrowUp' && e.key !== 'ArrowDown') {
    return
  }
  if (isTypingTarget(e.target)) return
  // 有确认框 / 命令面板盖在上面时不抢方向键
  if (document.querySelector('.confirm-mask, .palette-mask')) return
  if (!canSwitch.value) return
  e.preventDefault()
  e.stopPropagation()
  const prev = e.key === 'ArrowLeft' || e.key === 'ArrowUp'
  stepSibling(prev ? -1 : 1)
}

/* ---------------- 生命周期 ---------------- */

let resizeObserver: ResizeObserver | null = null

watch(
  wrapRef,
  (el) => {
    resizeObserver?.disconnect()
    resizeObserver = null
    if (!el) return
    resizeObserver = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (rect) viewport.value = { w: rect.width, h: rect.height }
    })
    resizeObserver.observe(el)
  },
  { flush: 'post' }
)

// 切换文件：缩放、滚动位置、加载状态全部回到默认
watch(
  () => props.relPath,
  () => {
    fitMode.value = true
    manualScale.value = 1
    natural.value = { w: 0, h: 0 }
    loaded.value = false
    void nextTick(() => {
      if (wrapRef.value) {
        wrapRef.value.scrollLeft = 0
        wrapRef.value.scrollTop = 0
      }
    })
  }
)

onMounted(() => window.addEventListener('keydown', onKeydown))
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  resizeObserver?.disconnect()
})

/** 交给系统默认程序打开（只在工作区内文件上可用，主进程会再校验一次） */
function openWithSystem(): void {
  void window.orbit.notes.openPath(props.relPath)
}
</script>

<template>
  <div
    class="file-viewer"
    :data-image-zoom="kind !== 'other' ? '' : undefined"
    @wheel="onWheel"
  >
    <PdfViewer v-if="kind === 'pdf'" :rel-path="relPath" :url="url" />

    <template v-else-if="kind === 'image'">
      <div ref="wrapRef" class="img-wrap" @dblclick.self="toggleFitActual">
        <div class="img-stage" @dblclick="toggleFitActual">
          <img
            ref="imgRef"
            :key="relPath"
            :src="url"
            :alt="relPath"
            :class="{ loaded, ready: loaded && natural.w > 0 }"
            :style="imgStyle"
            draggable="false"
            @load="onImgLoad"
          />
        </div>
      </div>

      <div class="img-bar">
        <div v-if="siblings.length > 1" class="img-nav">
          <button class="nav-btn" title="上一张（← / ↑）" aria-label="上一张" @click="stepSibling(-1)">
            ‹
          </button>
          <span class="img-count">{{ imageIndex + 1 }} / {{ siblings.length }}</span>
          <button class="nav-btn" title="下一张（→ / ↓）" aria-label="下一张" @click="stepSibling(1)">
            ›
          </button>
        </div>
        <span class="img-title" :title="relPath">{{ fileName }}</span>
        <div class="img-tools">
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
          <button class="text-btn" :class="{ on: fitMode }" @click="fitToWindow">适应窗口</button>
          <button class="text-btn" :class="{ on: isActual }" @click="resetActual">原始尺寸</button>
        </div>
      </div>
    </template>

    <div v-else class="other">
      <p>该类型不能在应用内预览。</p>
      <button @click="openWithSystem">用系统程序打开</button>
    </div>
  </div>
</template>

<style scoped>
.file-viewer {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--paper);
}

.img-wrap {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: auto;
  padding: 24px;
  overscroll-behavior: contain;
}

/* margin:auto 居中；放大到超出容器时自动退化为从左上开始滚动，不会裁掉起始边 */
.img-stage {
  margin: auto;
  flex: 0 0 auto;
  line-height: 0;
}

.img-stage img {
  display: block;
  max-width: 100%;
  max-height: 100%;
  border-radius: 6px;
  box-shadow: 0 2px 10px rgba(10, 15, 22, 0.08);
  user-select: none;
  -webkit-user-drag: none;
}

/* 加载完成前先隐藏，避免闪一下未缩放的大图 */
.img-stage img:not(.loaded) {
  visibility: hidden;
}

/* 加载完成后尺寸由脚本按缩放比例写死，不再受容器宽高限制 */
.img-stage img.ready {
  max-width: none;
  max-height: none;
}

.img-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 14px;
  border-top: 1px solid var(--line-soft);
  min-height: 26px;
}

.img-nav {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.img-count {
  min-width: 44px;
  text-align: center;
  font-size: 11.5px;
  color: var(--ink-3);
  font-variant-numeric: tabular-nums;
}

.img-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  color: var(--ink-3);
}

.img-tools {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.img-bar button,
.other button {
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

.img-bar button:hover:not(:disabled),
.other button:hover {
  border-color: var(--ink);
  color: var(--ink);
}

.img-bar button:disabled {
  opacity: 0.4;
  cursor: default;
}

.img-bar .nav-btn,
.img-bar .tool-btn {
  width: 26px;
  padding: 0;
  font-size: 15px;
  line-height: 1;
}

.img-bar .nav-btn {
  font-size: 17px;
}

.img-bar .pct-btn {
  min-width: 56px;
  padding: 0 6px;
  font-variant-numeric: tabular-nums;
}

.img-bar .sep {
  width: 1px;
  height: 14px;
  margin: 0 2px;
  background: var(--line);
}

.img-bar .text-btn.on {
  border-color: var(--ink);
  color: var(--ink);
  background: var(--hover);
}

.other {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--ink-3);
  font-size: 12.5px;
}
</style>
