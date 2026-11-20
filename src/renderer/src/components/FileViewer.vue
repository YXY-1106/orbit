<script setup lang="ts">
import { computed, ref } from 'vue'
import { orbitUrl } from '../editor/assets'

/**
 * 只读文件查看器：PDF 用 Chromium 自带阅读器，图片按窗口适配。
 * 为什么单独做一块而不是塞进编辑器：PDF 阅读器有自己的滚动与缩放，
 * 放进 CM6 会顶走文档滚动位置，点击坐标也会错，见 design 里「点击定位」一节。
 */
const props = defineProps<{ relPath: string }>()

/** 图片是否按原始尺寸显示（默认适应窗口） */
const actualSize = ref(false)

const url = computed(() => orbitUrl(props.relPath))

const ext = computed(() => props.relPath.split('.').pop()?.toLowerCase() ?? '')

const kind = computed<'pdf' | 'image' | 'other'>(() => {
  if (ext.value === 'pdf') return 'pdf'
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico'].includes(ext.value)) return 'image'
  return 'other'
})

/** 交给系统默认程序打开（只在工作区内文件上可用，主进程会再校验一次） */
function openWithSystem(): void {
  void window.orbit.notes.openPath(props.relPath)
}
</script>

<template>
  <div class="file-viewer">
    <embed v-if="kind === 'pdf'" class="pdf" :src="url" type="application/pdf" :title="relPath" />

    <template v-else-if="kind === 'image'">
      <div class="img-wrap" :class="{ actual: actualSize }">
        <img :src="url" :alt="relPath" />
      </div>
      <div class="img-bar">
        <button @click="actualSize = !actualSize">
          {{ actualSize ? '适应窗口' : '原始尺寸' }}
        </button>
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

.pdf {
  flex: 1;
  width: 100%;
  min-height: 0;
  border: none;
  background: var(--hover);
}

.img-wrap {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: auto;
  padding: 24px;
}

.img-wrap img {
  max-width: 100%;
  max-height: 100%;
  border-radius: 6px;
  box-shadow: 0 2px 10px rgba(10, 15, 22, 0.08);
}

/* 原始尺寸：不缩不放，超出就滚动查看 */
.img-wrap.actual {
  align-items: flex-start;
  justify-content: flex-start;
}

.img-wrap.actual img {
  max-width: none;
  max-height: none;
}

.img-bar {
  flex-shrink: 0;
  display: flex;
  justify-content: flex-end;
  padding: 6px 14px;
  border-top: 1px solid var(--line-soft);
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

.img-bar button:hover,
.other button:hover {
  border-color: var(--ink);
  color: var(--ink);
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
