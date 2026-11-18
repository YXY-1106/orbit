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
      <button
        class="avatar"
        :class="{ active: current === 'profile' }"
        title="个人主页"
        aria-label="个人主页"
        @click="$emit('navigate', 'profile')"
      >
        杨
      </button>
      <button
        class="foot-btn"
        :class="{ active: current === 'settings' }"
        title="设置"
        aria-label="设置"
        @click="$emit('navigate', 'settings')"
      >
        <!-- 滑块式设置图标，与设计稿一致 -->
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path
            d="M2.6 4.6h1M7.5 4.6h5.9M2.6 11.4h5.9M12.5 11.4h.9"
            stroke="currentColor"
            stroke-width="1.3"
            stroke-linecap="round"
          />
          <circle cx="5.6" cy="4.6" r="1.9" stroke="currentColor" stroke-width="1.3" />
          <circle cx="10.6" cy="11.4" r="1.9" stroke="currentColor" stroke-width="1.3" />
        </svg>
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

/* 左下角：头像靠左、设置图标靠右，横排 */
.foot {
  padding: 12px;
  border-top: 1px solid var(--line-soft);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  /* 收起时侧栏宽度归零，这里必须撑住，否则底部两个按钮会被压扁 */
  min-width: var(--sidebar-w);
  box-sizing: border-box;
}

.avatar {
  width: 36px;
  height: 36px;
  flex-shrink: 0;
  border-radius: 50%;
  border: none;
  background: var(--ink);
  color: #fff;
  font-family: var(--font-sans);
  font-size: 14px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: opacity 0.15s;
}

.avatar:hover {
  opacity: 0.85;
}

.avatar.active {
  outline: 2px solid var(--ink);
  outline-offset: 2px;
}

/* 设置：只留图标，尺寸与头像对齐 */
.foot-btn {
  width: 36px;
  height: 36px;
  padding: 0;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  border-radius: var(--radius-sm);
  color: var(--ink-3);
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}

.foot-btn:hover {
  background: var(--hover);
  color: var(--ink);
}

.foot-btn.active {
  background: var(--active);
  color: var(--ink);
}

.foot-btn svg {
  flex-shrink: 0;
}
</style>
