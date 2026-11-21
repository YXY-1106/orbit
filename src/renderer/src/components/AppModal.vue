<script setup lang="ts">
/**
 * 通用弹窗壳：遮罩 + 标题栏 + 内容 + 底部按钮。
 *
 * 目标、标记、倒数日这些模块的弹窗结构完全一样，
 * 抽一个壳出来，样式只维护一份；内容与底部按钮通过插槽交给调用方。
 */
defineProps<{
  /** 标题栏文字 */
  title: string
  /** 宽版（目标新建、检查目录等表单较多的弹窗） */
  wide?: boolean
}>()

const emit = defineEmits<{ (e: 'close'): void }>()
</script>

<template>
  <div class="modal" @pointerdown.self="emit('close')">
    <div class="box" :class="{ wide }">
      <div class="head">
        <h3>{{ title }}</h3>
        <button class="mx" data-tip="关闭" aria-label="关闭" @click="emit('close')">✕</button>
      </div>

      <div class="body">
        <slot />
      </div>

      <div v-if="$slots.foot" class="foot">
        <slot name="foot" />
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 挂在应用卡片内部：遮罩覆盖整个窗口内容区，跟随圆角裁切 */
.modal {
  position: fixed;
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
  overflow: auto;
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
}

.foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 14px 22px;
  border-top: 1px solid var(--line-soft);
}
</style>
