<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue'

/**
 * 通用弹窗壳：遮罩 + 标题栏 + 内容 + 底部按钮。
 *
 * 目标、标记、倒数日这些模块的弹窗结构完全一样，
 * 抽一个壳出来，样式只维护一份；内容与底部按钮通过插槽交给调用方。
 *
 * 遮罩用 Teleport 挂到 .app 上，而不是留在视图里：
 * 视图所在的 .main 是可滚动容器，遮罩留在里面会被裁切、
 * 并且 fixed 定位会盖住窗口外那圈透明阴影区，看起来比软件本体还大。
 */
// closable 默认为 true：只有底部已有「关闭」入口的弹窗才显式关掉右上角的 ✕
withDefaults(
  defineProps<{
    /** 标题栏文字 */
    title: string
    /** 宽版（目标新建、检查目录等表单较多的弹窗） */
    wide?: boolean
    /** 是否显示右上角关闭按钮；底部已有明确关闭入口的弹窗可以关掉它 */
    closable?: boolean
  }>(),
  { wide: false, closable: true }
)

const emit = defineEmits<{ (e: 'close'): void }>()

/** 关闭弹窗：✕、遮罩空白处、Esc 三处入口都走这里 */
function close(): void {
  emit('close')
}

/** Esc 关闭：键盘操作时不用再去找 ✕ */
function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') close()
}

onMounted(() => document.addEventListener('keydown', onKeydown))
onUnmounted(() => document.removeEventListener('keydown', onKeydown))
</script>

<template>
  <Teleport to=".app">
    <div class="modal" @click.self="close">
      <div class="box" :class="{ wide }">
        <div class="head">
          <h3>{{ title }}</h3>
          <button
            v-if="closable"
            type="button"
            class="mx"
            data-tip="关闭"
            aria-label="关闭"
            @click.stop="close"
          >
            ✕
          </button>
        </div>

        <div class="body">
          <slot />
        </div>

        <div v-if="$slots.foot" class="foot">
          <slot name="foot" />
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* 挂在应用卡片内部：遮罩只覆盖卡片、跟随圆角裁切，不盖住窗口外的阴影区 */
.modal {
  position: absolute;
  inset: 0;
  z-index: 300;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(10, 15, 22, 0.26);
}

.box {
  width: 460px;
  max-width: 100%;
  max-height: 100%;
  /* 头尾固定、只有内容区滚动：检查目录、扫描目录这类长列表滚动时标题不跟着跑 */
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 24px 64px rgba(10, 15, 22, 0.22);
}

.box.wide {
  width: 560px;
}

.head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 16px 22px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--line-soft);
}

.head h3 {
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
}

.mx {
  margin-left: auto;
  border: none;
  background: transparent;
  color: var(--ink-4);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  padding: 4px 8px;
  border-radius: 5px;
}

.mx:hover {
  background: var(--line-soft);
  color: var(--ink);
}

.body {
  padding: 20px 22px;
  flex: 1;
  /* min-height: 0 才能让 flex 子项真正滚动，否则内容会把弹窗撑高 */
  min-height: 0;
  overflow: auto;
}

.foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 14px 22px;
  flex-shrink: 0;
  border-top: 1px solid var(--line-soft);
}
</style>
