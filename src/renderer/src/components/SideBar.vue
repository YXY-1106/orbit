<script setup lang="ts">
interface NavItem {
  key: string
  label: string
  /** 未就绪的模块标上版本号，同时禁用点击 */
  version?: string
}

defineProps<{ current: string }>()
const emit = defineEmits<{ (e: 'navigate', key: string): void }>()

const items: NavItem[] = [
  { key: 'dashboard', label: '工作台' },
  { key: 'subject', label: '科目', version: 'v2.1' },
  { key: 'notes', label: '笔记' },
  { key: 'mindmap', label: '脑图', version: 'v2.0' },
  { key: 'tasks', label: '清单', version: 'v3.0' },
  { key: 'pomodoro', label: '番茄钟', version: 'v3.1' }
]

/** 未就绪的模块不响应点击，避免跳到不存在的视图 */
function onItem(item: NavItem) {
  if (item.version) return
  emit('navigate', item.key)
}
</script>

<template>
  <aside class="sidebar">
    <nav class="nav">
      <button
        v-for="item in items"
        :key="item.key"
        class="nav-item"
        :class="{ active: current === item.key, disabled: !!item.version }"
        :disabled="!!item.version"
        @click="onItem(item)"
      >
        <span class="label">{{ item.label }}</span>
        <span v-if="item.version" class="tag">{{ item.version }}</span>
      </button>
    </nav>

    <div class="foot">
      <button class="avatar" title="个人主页" @click="$emit('navigate', 'profile')">杨</button>
      <button class="foot-btn" @click="$emit('navigate', 'settings')">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
          <circle cx="8" cy="8" r="2.4" stroke="currentColor" stroke-width="1.3" />
          <path
            d="M8 1.6v1.6M8 12.8v1.6M1.6 8h1.6M12.8 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1"
            stroke="currentColor"
            stroke-width="1.3"
            stroke-linecap="round"
          />
        </svg>
        <span>设置</span>
      </button>
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  width: var(--sidebar-w);
  flex-shrink: 0;
  border-right: 1px solid var(--line-soft);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: width 0.26s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.18s ease;
}

/* 收起：宽度归零，完全隐藏 */
.app.collapsed .sidebar {
  width: 0;
  opacity: 0;
  border-right-color: transparent;
  pointer-events: none;
}

.nav {
  flex: 1;
  padding: 14px 12px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: var(--sidebar-w);
}

.nav-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 42px;
  padding: 0 12px;
  border: none;
  background: transparent;
  border-radius: var(--radius-sm);
  cursor: pointer;
  color: var(--ink-3);
  font-family: var(--font-sans);
  font-size: 14px;
  text-align: left;
  white-space: nowrap;
  transition: background 0.15s, color 0.15s;
}

.nav-item:hover {
  background: var(--hover);
  color: var(--ink-2);
}

.nav-item.active {
  background: var(--active);
  color: var(--ink);
  font-weight: 600;
}

.nav-item.active::before {
  content: '';
  position: absolute;
  left: 0;
  top: 10px;
  bottom: 10px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--ink);
}

.nav-item.disabled {
  color: var(--ink-4);
  cursor: default;
}

.nav-item.disabled:hover {
  background: transparent;
  color: var(--ink-4);
}

.label {
  flex: 1;
}

.tag {
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.06em;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--line-soft);
  color: var(--ink-4);
}

.foot {
  padding: 12px 12px 14px;
  border-top: 1px solid var(--line-soft);
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: var(--sidebar-w);
}

.avatar {
  width: 36px;
  height: 36px;
  margin-left: 8px;
  border-radius: 50%;
  border: none;
  background: var(--ink);
  color: var(--paper);
  font-family: var(--font-sans);
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 0.15s;
}

.avatar:hover {
  opacity: 0.85;
}

.foot-btn {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 38px;
  padding: 0 10px;
  border: none;
  background: transparent;
  border-radius: var(--radius-sm);
  color: var(--ink-3);
  font-family: var(--font-sans);
  font-size: 13.5px;
  cursor: pointer;
  text-align: left;
  transition: background 0.15s, color 0.15s;
}

.foot-btn:hover {
  background: var(--hover);
  color: var(--ink);
}
</style>
