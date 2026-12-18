<script lang="ts">
/** 下拉选项：value 走 v-model，label 是显示文案 */
export interface SelectOption {
  value: string
  label: string
  disabled?: boolean
}
</script>

<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref } from 'vue'

/**
 * 全站统一下拉选择器（外观对齐 UI 稿的 .select + .ctx 菜单）
 *
 * 为什么不用原生 <select>：系统弹层的样式改不了，箭头、行高、hover
 * 都跟这套黑白界面不搭，所以自己画一个。
 * 弹层用 Teleport 挂到 body + position:fixed：设置页的 .card 上有
 * overflow:hidden，留在原地会被卡片裁掉。
 */
const props = withDefaults(
  defineProps<{
    modelValue: string
    options: SelectOption[]
    /** 没有选中项时显示的文案 */
    placeholder?: string
    disabled?: boolean
  }>(),
  { placeholder: '请选择', disabled: false }
)

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
}>()

const btn = ref<HTMLButtonElement | null>(null)
const menu = ref<HTMLElement | null>(null)
const open = ref(false)
/** 键盘高亮的选项下标，-1 表示没有 */
const active = ref(-1)
/** 弹层的固定定位坐标，由 place() 计算 */
const pos = ref({ left: 0, top: 0, width: 148 })

const currentLabel = computed(
  () => props.options.find((o) => o.value === props.modelValue)?.label ?? props.placeholder
)

/**
 * 计算弹层位置：宽度跟控件走，下方放不下就翻到上方
 * 必须等菜单渲染完再量高度，所以调用方要先 nextTick
 */
function place() {
  const el = btn.value
  if (!el) return
  const r = el.getBoundingClientRect()
  const width = Math.max(148, r.width)
  const h = menu.value?.offsetHeight ?? 0
  const below = r.bottom + 6
  const flip = below + h > window.innerHeight - 8

  pos.value = {
    width,
    left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)),
    top: flip ? Math.max(8, r.top - 6 - h) : below
  }
}

async function openMenu() {
  if (props.disabled || open.value) return
  open.value = true
  active.value = props.options.findIndex((o) => o.value === props.modelValue)
  await nextTick()
  place()
}

function closeMenu(refocus = false) {
  if (!open.value) return
  open.value = false
  if (refocus) btn.value?.focus()
}

function pick(option: SelectOption) {
  if (option.disabled) return
  emit('update:modelValue', option.value)
  closeMenu(true)
}

/** 键盘上下移动高亮，跳过禁用项并首尾循环 */
function move(step: 1 | -1) {
  const list = props.options
  if (!list.length) return
  let i = active.value
  for (let n = 0; n < list.length; n++) {
    i = (i + step + list.length) % list.length
    if (!list[i].disabled) {
      active.value = i
      return
    }
  }
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') return closeMenu()

  if (!open.value) {
    if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault()
      void openMenu()
    }
    return
  }

  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    move(e.key === 'ArrowDown' ? 1 : -1)
  } else if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    const option = props.options[active.value]
    if (option) pick(option)
  } else if (e.key === 'Tab') {
    closeMenu()
  }
}

/** 点控件和弹层以外的地方收起；用 pointerdown 以配合菜单项点击的先后顺序 */
function onPointerDown(e: PointerEvent) {
  if (!open.value) return
  const t = e.target as Node
  if (btn.value?.contains(t) || menu.value?.contains(t)) return
  closeMenu()
}

// 弹层是 fixed 定位，不会跟着内容滚；但滚动发生在菜单自己内部时不能关，
// 否则鼠标滚轮翻选项会一下把菜单收掉，根本选不到下面的目标。
function onScroll(e: Event) {
  if (menu.value?.contains(e.target as Node)) return
  closeMenu()
}
function onBlur() {
  closeMenu()
}

document.addEventListener('pointerdown', onPointerDown)
window.addEventListener('scroll', onScroll, true)
window.addEventListener('resize', onScroll)
window.addEventListener('blur', onBlur)

onUnmounted(() => {
  document.removeEventListener('pointerdown', onPointerDown)
  window.removeEventListener('scroll', onScroll, true)
  window.removeEventListener('resize', onScroll)
  window.removeEventListener('blur', onBlur)
})
</script>

<template>
  <div class="sel">
    <button
      ref="btn"
      type="button"
      class="sel-btn"
      :class="{ open }"
      :disabled="disabled"
      aria-haspopup="listbox"
      :aria-expanded="open"
      @click="open ? closeMenu() : openMenu()"
      @keydown="onKeydown"
    >
      <span class="sel-label">{{ currentLabel }}</span>
      <svg class="sel-caret" width="10" height="6" viewBox="0 0 10 6" fill="none">
        <path
          d="M1 1l4 4 4-4"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </button>

    <Teleport to="body">
      <div
        v-if="open"
        ref="menu"
        class="sel-menu"
        role="listbox"
        :style="{ left: `${pos.left}px`, top: `${pos.top}px`, minWidth: `${pos.width}px` }"
      >
        <button
          v-for="(option, i) in options"
          :key="option.value"
          type="button"
          class="sel-opt"
          :class="{ picked: option.value === modelValue, active: i === active }"
          role="option"
          :aria-selected="option.value === modelValue"
          :disabled="option.disabled"
          @click="pick(option)"
        >
          {{ option.label }}
        </button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.sel {
  display: inline-flex;
}

/* 收起态：对齐 UI 稿的 .select —— 1px 描边、6px 圆角、右侧细箭头 */
.sel-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 150px;
  height: 34px;
  padding: 0 10px 0 12px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 13px;
  cursor: pointer;
  transition: border-color 0.15s, box-shadow 0.15s;
}

.sel-btn:hover:not(:disabled) {
  border-color: var(--ink-3);
}

.sel-btn:focus-visible {
  outline: none;
  border-color: var(--ink-3);
  box-shadow: 0 0 0 3px var(--line-soft);
}

.sel-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.sel-label {
  flex: 1;
  min-width: 0;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sel-caret {
  flex-shrink: 0;
  color: var(--ink-4);
}

/* 展开态：对齐 UI 稿的 .ctx 菜单 */
.sel-menu {
  position: fixed;
  z-index: 350;
  max-height: 320px;
  overflow: auto;
  padding: 5px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(10, 15, 22, 0.12), 0 2px 6px rgba(10, 15, 22, 0.06);
}

.sel-opt {
  display: flex;
  align-items: center;
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 12.5px;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}

.sel-opt:hover:not(:disabled),
.sel-opt.active:not(:disabled) {
  background: var(--hover);
  color: var(--ink);
}

/* 当前选中项：底色加深 + 加粗，和 UI 稿的 .ctx-item.picked 一致 */
.sel-opt.picked {
  background: var(--active);
  color: var(--ink);
  font-weight: 600;
}

.sel-opt:disabled {
  color: var(--ink-4);
  cursor: default;
}
</style>
