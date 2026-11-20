<script setup lang="ts">
import WorkspaceSwitcher from './WorkspaceSwitcher.vue'
import type { RecentWorkspace } from '../../../shared/types'

defineProps<{
  maximized: boolean
  workspaceName: string | null
  workspaceRoot: string | null
  recentWorkspaces: RecentWorkspace[]
}>()

const emit = defineEmits<{
  (e: 'toggle-sidebar'): void
  (e: 'switch-workspace'): void
  (e: 'create-workspace'): void
  (e: 'open-recent', path: string): void
  (e: 'open-in-explorer'): void
}>()

function minimize() {
  window.orbit.window.minimize()
}

async function toggleMaximize() {
  await window.orbit.window.toggleMaximize()
}

function close() {
  window.orbit.window.close()
}

/** 模板里转发子组件的选中项，避免在模板写隐式 any 的箭头函数 */
function forwardRecent(path: string) {
  emit('open-recent', path)
}
</script>

<template>
  <header class="titlebar">
    <button
      class="icon-btn"
      data-tip="收起 / 展开侧栏"
      aria-label="收起 / 展开侧栏"
      @click="$emit('toggle-sidebar')"
    >
      <!-- 侧栏图标：矩形 + 左侧竖线 -->
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
        <rect
          x="1.6"
          y="2.6"
          width="12.8"
          height="10.8"
          rx="2.2"
          stroke="currentColor"
          stroke-width="1.3"
        />
        <line
          class="side-line"
          x1="6.2"
          y1="2.6"
          x2="6.2"
          y2="13.4"
          stroke="currentColor"
          stroke-width="1.3"
        />
      </svg>
    </button>

    <span class="brand">Orbit</span>

    <!-- 工作区入口：文件夹名 + 下拉切换 -->
    <WorkspaceSwitcher
      :name="workspaceName"
      :root="workspaceRoot"
      :recent="recentWorkspaces"
      @switch="$emit('switch-workspace')"
      @create="$emit('create-workspace')"
      @open-recent="forwardRecent"
      @open-in-explorer="$emit('open-in-explorer')"
    />

    <span class="spacer" />

    <div class="controls">
      <button class="win-btn" data-tip="最小化" aria-label="最小化" @click="minimize">
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
          <line x1="2.4" y1="6" x2="9.6" y2="6" stroke="currentColor" stroke-width="1.2" />
        </svg>
      </button>

      <button
        class="win-btn"
        :data-tip="maximized ? '向下还原' : '最大化'"
        :aria-label="maximized ? '向下还原' : '最大化'"
        @click="toggleMaximize"
      >
        <!-- 已最大化时显示"还原"图标：两个错开的方框 -->
        <svg v-if="maximized" width="12" height="12" viewBox="0 0 12 12" fill="none">
          <rect
            x="1.4"
            y="3.8"
            width="6.8"
            height="6.8"
            rx="1.2"
            stroke="currentColor"
            stroke-width="1.2"
          />
          <path
            d="M3.8 3.8V2.6a1.2 1.2 0 0 1 1.2-1.2h4.4a1.2 1.2 0 0 1 1.2 1.2v4.4a1.2 1.2 0 0 1-1.2 1.2h-1.2"
            stroke="currentColor"
            stroke-width="1.2"
          />
        </svg>

        <!-- 未最大化时显示单方框 -->
        <svg v-else width="12" height="12" viewBox="0 0 12 12" fill="none">
          <rect
            x="1.8"
            y="1.8"
            width="8.4"
            height="8.4"
            rx="1.4"
            stroke="currentColor"
            stroke-width="1.2"
          />
        </svg>
      </button>

      <button class="win-btn close" data-tip="关闭" aria-label="关闭" @click="close">
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
          <path
            d="M2.6 2.6l6.8 6.8M9.4 2.6l-6.8 6.8"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linecap="round"
          />
        </svg>
      </button>
    </div>
  </header>
</template>

<style scoped>
.titlebar {
  height: var(--titlebar-h);
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 6px 0 10px;
  border-bottom: 1px solid var(--line-soft);
  /* 整条标题栏可拖动 */
  -webkit-app-region: drag;
}

.icon-btn,
.win-btn {
  -webkit-app-region: no-drag;
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--ink-3);
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 0.15s, color 0.15s;
}

.icon-btn {
  width: 34px;
  height: 34px;
}

.icon-btn:hover {
  background: var(--line-soft);
  color: var(--ink);
}

.brand {
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--ink-3);
  margin-left: 2px;
}

.spacer {
  flex: 1;
}

.controls {
  display: flex;
  gap: 2px;
}

.win-btn {
  width: 36px;
  height: 32px;
}

.win-btn:hover {
  background: var(--line-soft);
  color: var(--ink);
}

.win-btn.close:hover {
  background: var(--ink);
  color: var(--paper);
}

.side-line {
  transition: opacity 0.2s;
}

/* 侧栏收起时，图标里的竖线淡出，暗示当前状态。
   .app 是 App.vue 里的祖先元素，scoped 只为最后一节加属性，所以能命中。 */
.app.collapsed .side-line {
  opacity: 0.18;
}
</style>
