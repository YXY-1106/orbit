<script setup lang="ts">
import { hasUpdateBadge, initAppUpdate } from '../composables/useAppUpdate'

initAppUpdate()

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
  { key: 'goals', label: '目标' },
  { key: 'countdowns', label: '倒数日' },
  { key: 'notes', label: '笔记' },
  { key: 'mindmap', label: '脑图', version: 'v2.0' },
  { key: 'tasks', label: '清单' },
  { key: 'pomodoro', label: '番茄钟' }
]

/** 未就绪的模块不响应点击，避免跳到不存在的视图 */
function onItem(item: NavItem) {
  if (item.version) return
  emit('navigate', item.key)
}
</script>

<template>
  <aside class="sidebar">
    <div class="sidebar-inner">
      <nav class="nav">
        <button
          v-for="item in items"
          :key="item.key"
          class="nav-item"
          :class="{ active: current === item.key, disabled: !!item.version }"
          :disabled="!!item.version"
          @click="onItem(item)"
        >
          <!-- 导航图标：20 栅格线性图标，与 ui.html 设计稿一致 -->
          <svg class="nav-ico" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <template v-if="item.key === 'dashboard'">
              <rect x="2.8" y="2.8" width="6.2" height="6.2" rx="1.2" stroke="currentColor" stroke-width="1.2" />
              <rect x="11" y="2.8" width="6.2" height="6.2" rx="1.2" stroke="currentColor" stroke-width="1.2" />
              <rect x="2.8" y="11" width="6.2" height="6.2" rx="1.2" stroke="currentColor" stroke-width="1.2" />
              <rect x="11" y="11" width="6.2" height="6.2" rx="1.2" stroke="currentColor" stroke-width="1.2" />
            </template>
            <template v-else-if="item.key === 'goals'">
              <circle cx="10" cy="10" r="6.6" stroke="currentColor" stroke-width="1.2" />
              <circle cx="10" cy="10" r="3.1" stroke="currentColor" stroke-width="1.2" />
              <circle cx="10" cy="10" r=".9" fill="currentColor" />
            </template>
            <template v-else-if="item.key === 'countdowns'">
              <rect x="3" y="4.4" width="14" height="12.2" rx="2" stroke="currentColor" stroke-width="1.2" />
              <path d="M3.4 8.2h13.2M7 2.8v3.2M13 2.8v3.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
              <path d="M7.2 12.2l1.8 1.8 3.8-4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
            </template>
            <template v-else-if="item.key === 'notes'">
              <path d="M5 2.8h7l3 3v11.4H5z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />
              <path d="M12 2.8v3.2h3M7.3 9.3h5.4M7.3 12.2h5.4M7.3 15.1h3.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
            </template>
            <template v-else-if="item.key === 'mindmap'">
              <circle cx="4.4" cy="10" r="2" stroke="currentColor" stroke-width="1.2" />
              <circle cx="15.6" cy="5" r="2" stroke="currentColor" stroke-width="1.2" />
              <circle cx="15.6" cy="15" r="2" stroke="currentColor" stroke-width="1.2" />
              <path d="M6.3 9.2l7.3-3.1M6.3 10.8l7.3 3.1" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
            </template>
            <template v-else-if="item.key === 'tasks'">
              <path d="M3.2 5.4l1.4 1.4L7 4.4M3.2 11l1.4 1.4L7 10M3.2 16.6l1.4 1.4L7 15.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
              <path d="M9.4 6h7.2M9.4 11.6h7.2M9.4 17.2h7.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
            </template>
            <template v-else-if="item.key === 'pomodoro'">
              <circle cx="10" cy="11.2" r="6.2" stroke="currentColor" stroke-width="1.2" />
              <path d="M10 7.6v3.8l2.4 1.6M8 2.8h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
              <path d="M14.6 5.6l1.2-1.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
            </template>
          </svg>
          <span class="label">{{ item.label }}</span>
          <span v-if="item.version" class="tag">{{ item.version }}</span>
        </button>
      </nav>

      <!-- 左下角只留设置入口，个人中心已随设计稿移除 -->
      <div class="sidebar-foot">
        <button
          class="settings-btn"
          :class="{ active: current === 'settings' }"
          aria-label="设置"
          @click="$emit('navigate', 'settings')"
        >
          <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <circle cx="10" cy="10" r="2.7" stroke="currentColor" stroke-width="1.25" />
            <path
              d="M10 2.5v2.1M10 15.4v2.1M2.5 10h2.1M15.4 10h2.1M4.7 4.7l1.5 1.5M13.8 13.8l1.5 1.5M15.3 4.7l-1.5 1.5M6.2 13.8l-1.5 1.5"
              stroke="currentColor"
              stroke-width="1.25"
              stroke-linecap="round"
            />
          </svg>
          <span>设置</span>
          <span
            v-if="hasUpdateBadge"
            class="upd-dot"
            :title="`发现新版本，点进设置查看更新`"
            aria-label="有新版本可更新"
          ></span>
        </button>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  width: var(--sidebar-w);
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: width 0.26s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.18s ease;
}

/* 收起：宽度归零，完全隐藏 */
.app.collapsed .sidebar {
  width: 0;
  opacity: 0;
  pointer-events: none;
}

.sidebar-inner {
  width: var(--sidebar-w);
  height: 100%;
  display: flex;
  flex-direction: column;
}

.nav {
  flex: 1;
  padding: 12px 10px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  /* 收起时侧栏宽度归零，内部仍按原宽度排布，避免文字逐字换行跳动 */
  min-width: var(--sidebar-w);
  box-sizing: border-box;
}

.nav-item {
  position: relative;
  flex: 0 0 auto;
  height: 42px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 11px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  cursor: pointer;
  color: var(--ink-3);
  font-family: var(--font-sans);
  font-size: 13.5px;
  text-align: left;
  white-space: nowrap;
  transition: background 0.15s, color 0.15s, border-color 0.15s;
  user-select: none;
}

.nav-ico {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  color: var(--ink-4);
  transition: color 0.15s;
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

.nav-item:hover {
  background: var(--hover);
  color: var(--ink-2);
  border-color: var(--line-soft);
}

.nav-item:hover .nav-ico {
  color: var(--ink-2);
}

.nav-item.active {
  background: var(--active);
  color: var(--ink);
  font-weight: 600;
  border-color: var(--line-soft);
}

.nav-item.active .nav-ico {
  color: var(--ink);
}

.nav-item.active::before {
  content: '';
  position: absolute;
  left: 0;
  top: 9px;
  bottom: 9px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--ink);
}

.nav-item.disabled {
  color: var(--ink-4);
  cursor: default;
  border-color: transparent;
}

.nav-item.disabled:hover {
  background: transparent;
  color: var(--ink-4);
  border-color: transparent;
}

.nav-item.disabled .nav-ico,
.nav-item.disabled:hover .nav-ico {
  color: var(--ink-4);
}

/* 左下角：设置入口占满侧栏宽度 */
.sidebar-foot {
  padding: 10px;
  border-top: 1px solid var(--line-soft);
  min-width: var(--sidebar-w);
  box-sizing: border-box;
}

.settings-btn {
  width: 100%;
  height: 38px;
  padding: 0 10px;
  display: flex;
  align-items: center;
  gap: 10px;
  border: 1px solid transparent;
  background: transparent;
  border-radius: 8px;
  color: var(--ink-3);
  font-family: var(--font-sans);
  font-size: 13.5px;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s, color 0.15s, border-color 0.15s;
}

.settings-btn:hover {
  background: var(--hover);
  color: var(--ink);
  border-color: var(--line-soft);
}

.settings-btn.active {
  background: var(--active);
  color: var(--ink);
  border-color: var(--line-soft);
}

.settings-btn svg {
  width: 17px;
  height: 17px;
  flex-shrink: 0;
}

/* 新版本提示绿点：不打扰主题配色，仅作状态标记 */
.upd-dot {
  margin-left: auto;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #2f9e5b;
  flex-shrink: 0;
}
</style>
