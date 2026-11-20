<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { clampPanelWidth, PANEL_LIMITS, type PanelKey } from '../../../shared/layout'

/**
 * 竖向分隔条：拖动改变相邻面板的宽度。
 * 只负责交互与视觉，宽度本身由父组件持有（v-model），
 * 落盘时机用 commit 事件通知父组件，避免拖动过程中每帧都写设置文件。
 */
const props = defineProps<{
  /** 被调整面板的当前像素宽度 */
  modelValue: number
  /** 被调整面板在分隔条哪一侧：left 在左侧，right 在右侧（如大纲） */
  side: 'left' | 'right'
  /** 面板标识，决定钳制区间与双击复位的默认值 */
  panel: PanelKey
  /** 无障碍名称，例如「调整文件树宽度」 */
  label: string
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: number): void
  (e: 'commit', value: number): void
  (e: 'dragging', value: boolean): void
}>()

const active = ref(false)

/**
 * 本地镜像宽度。
 * v-model 回写要等父组件重渲染，pointermove 里直接读 props 会拿到上一帧的旧值，
 * 所以拖动期间以这里为准，松手时再提交它。
 */
let currentWidth = props.modelValue
let startX = 0
let startWidth = 0

watch(
  () => props.modelValue,
  (value) => {
    if (!active.value) currentWidth = value
  }
)

/** 钳制后通知父组件更新宽度，返回实际生效值 */
function applyWidth(next: number): number {
  const value = clampPanelWidth(props.panel, next, window.innerWidth)
  currentWidth = value
  if (value !== props.modelValue) emit('update:modelValue', value)
  return value
}

function start(e: PointerEvent): void {
  if (e.button !== 0) return
  e.preventDefault()
  ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
  startX = e.clientX
  startWidth = currentWidth
  active.value = true
  emit('dragging', true)
  // 拖动期间锁定光标与文本选择，划过编辑器时不会误选中正文
  document.body.classList.add('col-resizing')
}

function move(e: PointerEvent): void {
  if (!active.value) return
  const dx = e.clientX - startX
  // 大纲在分隔条右侧，往左拖才是变宽，所以取反
  applyWidth(startWidth + (props.side === 'right' ? -dx : dx))
}

function end(): void {
  if (!active.value) return
  active.value = false
  emit('dragging', false)
  document.body.classList.remove('col-resizing')
  emit('commit', currentWidth)
}

/** 键盘微调：方向键 8px，Shift 加速到 32px；「向面板外侧」等于变宽 */
function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
  e.preventDefault()
  const step = e.shiftKey ? 32 : 8
  const grow = props.side === 'right' ? e.key === 'ArrowLeft' : e.key === 'ArrowRight'
  emit('commit', applyWidth(currentWidth + (grow ? step : -step)))
}

/** 双击回到默认宽度，和浏览器里分隔条的直觉一致 */
function reset(): void {
  emit('commit', applyWidth(PANEL_LIMITS[props.panel].default))
}

// 大纲关闭等场景会让手柄在拖动中被卸载，顺手清掉 body 上的拖动状态
onBeforeUnmount(() => {
  document.body.classList.remove('col-resizing')
})
</script>

<template>
  <div
    class="split-handle"
    :class="{ active }"
    role="separator"
    aria-orientation="vertical"
    :aria-label="label"
    :aria-valuenow="modelValue"
    :aria-valuemin="PANEL_LIMITS[panel].min"
    :aria-valuemax="PANEL_LIMITS[panel].max"
    tabindex="0"
    @pointerdown="start"
    @pointermove="move"
    @pointerup="end"
    @pointercancel="end"
    @dblclick="reset"
    @keydown="onKeydown"
  />
</template>

<style scoped>
.split-handle {
  position: relative;
  flex: 0 0 6px;
  align-self: stretch;
  z-index: 5;
  cursor: col-resize;
  background: transparent;
  outline: none;
  /* 触屏拖动时不触发页面滚动 */
  touch-action: none;
  /* 不能落在窗口拖动区里，否则按下时变成拖窗口 */
  -webkit-app-region: no-drag;
}

/* 静止只画一条细线，hover / 拖动时加深，和全站灰阶一致 */
.split-handle::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: 1px;
  transform: translateX(-50%);
  background: var(--line-soft);
  transition: background 0.14s ease;
}

.split-handle:hover::before,
.split-handle.active::before {
  background: var(--ink-4);
}

.split-handle:focus-visible::before {
  width: 2px;
  background: var(--ink-3);
}

.split-handle.active {
  background: rgba(10, 15, 22, 0.03);
}
</style>
