<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import type { RecentWorkspace } from '../../../shared/types'

/**
 * 顶栏的工作区入口：文件夹名 + 下拉。
 * 下拉本身不直接调 IPC，全部抛给 App.vue，保证打开流程只有一处。
 */
const props = defineProps<{
  name: string | null
  root: string | null
  recent: RecentWorkspace[]
}>()

const emit = defineEmits<{
  (e: 'switch'): void
  (e: 'create'): void
  (e: 'open-recent', path: string): void
  (e: 'open-in-explorer'): void
}>()

const open = ref(false)
const wrap = ref<HTMLElement | null>(null)

function toggle() {
  open.value = !open.value
}

function pick(action: 'explorer' | 'switch' | 'create') {
  open.value = false
  if (action === 'explorer') emit('open-in-explorer')
  else if (action === 'switch') emit('switch')
  else emit('create')
}

function pickRecent(path: string) {
  open.value = false
  emit('open-recent', path)
}

/** 点下拉外面任意位置就收起；用 pointerdown 以便和菜单项点击顺序一致 */
function onPointerDown(e: PointerEvent) {
  if (!open.value) return
  if (wrap.value && !wrap.value.contains(e.target as Node)) open.value = false
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') open.value = false
}

onMounted(() => {
  document.addEventListener('pointerdown', onPointerDown)
  document.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  document.removeEventListener('pointerdown', onPointerDown)
  document.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div ref="wrap" class="ws-wrap">
    <button
      class="ws-btn"
      :class="{ empty: !props.name }"
      :data-tip="props.name ? `工作区：${props.name}` : '选择工作区'"
      @click.stop="toggle"
    >
      <span class="ws-name">{{ props.name || '未打开工作区' }}</span>
      <svg class="ws-caret" width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path
          d="M3 4.6L6 7.6l3-3"
          stroke="currentColor"
          stroke-width="1.3"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </button>

    <div v-if="open" class="ws-menu" role="menu">
      <div v-if="props.root" class="menu-head">
        <span class="n">{{ props.name }}</span>
        <span class="p">{{ props.root }}</span>
      </div>

      <button class="mi" :disabled="!props.root" @click="pick('explorer')">
        在文件管理器中打开
      </button>
      <button class="mi" @click="pick('switch')">切换工作区…</button>
      <button class="mi" @click="pick('create')">新建工作区…</button>

      <template v-if="props.recent.length">
        <div class="sep" />
        <div class="cap">最近</div>
        <button
          v-for="r in props.recent"
          :key="r.path"
          class="mi recent"
          :class="{ picked: r.path === props.root }"
          @click="pickRecent(r.path)"
        >
          <span class="rn">{{ r.name }}</span>
          <span class="hk">{{ r.path }}</span>
        </button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.ws-wrap {
  position: relative;
  flex-shrink: 0;
  margin-left: 2px;
  /* 标题栏整体可拖动，这里必须显式退出拖拽区，否则点不到 */
  -webkit-app-region: no-drag;
}

.ws-btn {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  max-width: 220px;
  padding: 0 8px;
  border: none;
  background: transparent;
  border-radius: 6px;
  color: var(--ink-2);
  cursor: pointer;
  font-family: var(--font-sans);
  font-size: 12.5px;
  transition: background 0.14s, color 0.14s;
}

.ws-btn:hover {
  background: var(--line-soft);
  color: var(--ink);
}

.ws-btn.empty .ws-name {
  color: var(--ink-4);
}

.ws-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ws-caret {
  color: var(--ink-4);
  flex-shrink: 0;
}

.ws-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  min-width: 238px;
  max-width: 320px;
  padding: 5px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(10, 15, 22, 0.12), 0 2px 6px rgba(10, 15, 22, 0.06);
  z-index: 120;
}

.menu-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px 6px;
}

.menu-head .n {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
}

.menu-head .p {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mi {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border: none;
  background: transparent;
  border-radius: 5px;
  font-family: var(--font-sans);
  font-size: 12.5px;
  color: var(--ink-2);
  text-align: left;
  cursor: pointer;
}

.mi:hover:not(:disabled) {
  background: var(--hover);
  color: var(--ink);
}

.mi:disabled {
  color: var(--ink-4);
  cursor: default;
}

.mi.picked {
  background: var(--active);
  color: var(--ink);
  font-weight: 600;
}

.mi.recent {
  justify-content: space-between;
}

.mi .rn {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mi .hk {
  margin-left: auto;
  padding-left: 12px;
  max-width: 55%;
  font-family: var(--font-mono);
  font-size: 9.5px;
  color: var(--ink-4);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 400;
}

.sep {
  height: 1px;
  background: var(--line-soft);
  margin: 4px 6px;
}

.cap {
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--ink-4);
  padding: 6px 10px 4px;
}
</style>
