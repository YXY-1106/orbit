<script setup lang="ts">
defineEmits<{ (e: 'toggle-sidebar'): void }>()

function minimize() {
  window.orbit.window.minimize()
}

async function toggleMaximize() {
  await window.orbit.window.toggleMaximize()
}

function close() {
  window.orbit.window.close()
}
</script>

<template>
  <header class="titlebar">
    <button class="icon-btn" title="收起 / 展开侧栏" @click="$emit('toggle-sidebar')">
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
    <span class="spacer" />

    <div class="controls">
      <button class="win-btn" title="最小化" @click="minimize">—</button>
      <button class="win-btn" title="最大化" @click="toggleMaximize">□</button>
      <button class="win-btn close" title="关闭" @click="close">✕</button>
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
  width: 34px;
  height: 30px;
  font-size: 12px;
}

.win-btn:hover {
  background: var(--line-soft);
  color: var(--ink);
}

.win-btn.close:hover {
  background: var(--ink);
  color: var(--paper);
}

/* 侧栏收起时，图标里的竖线淡出，暗示当前状态 */
.app.collapsed .side-line {
  opacity: 0.18;
}
</style>
