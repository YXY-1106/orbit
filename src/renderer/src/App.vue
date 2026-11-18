<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import TitleBar from './components/TitleBar.vue'
import SideBar from './components/SideBar.vue'
import DashboardView from './views/DashboardView.vue'
import NotesView from './views/NotesView.vue'
import ProfileView from './views/ProfileView.vue'
import SettingsView from './views/SettingsView.vue'

/** 当前视图。M1 只有路由切换，内容在后续里程碑补齐。 */
const current = ref('dashboard')

/** 侧栏收起后宽度归零，内容区自动撑满 */
const collapsed = ref(false)

/** 最大化时去掉外阴影留出的边距，让卡片贴满屏幕 */
const maximized = ref(false)

let offMaximized: (() => void) | null = null

onMounted(async () => {
  const state = await window.orbit.window.getState()
  maximized.value = state.maximized
  offMaximized = window.orbit.window.onMaximizedChanged((v) => {
    maximized.value = v
  })
})

onUnmounted(() => {
  offMaximized?.()
})

const VIEWS = {
  dashboard: DashboardView,
  notes: NotesView,
  profile: ProfileView,
  settings: SettingsView
} as const

const currentView = computed(() => VIEWS[current.value as keyof typeof VIEWS])

function go(view: string) {
  current.value = view
}
</script>

<template>
  <!-- shell 负责留出画阴影的空间；最大化时收掉 -->
  <div class="shell" :class="{ maxed: maximized }">
    <div class="app" :class="{ collapsed }">
      <TitleBar :maximized="maximized" @toggle-sidebar="collapsed = !collapsed" />

      <div class="body">
        <SideBar :current="current" @navigate="go" />

        <main class="main">
          <component :is="currentView" @navigate="go" />
        </main>
      </div>
    </div>
  </div>
</template>

<style scoped>
.shell {
  height: 100%;
  padding: 16px;
  display: flex;
  box-sizing: border-box;
  transition: padding 0.18s ease;
}

.shell.maxed {
  padding: 0;
}

.app {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--paper);
  border-radius: var(--radius);
  border: 1px solid rgba(10, 15, 22, 0.08);
  overflow: hidden;
  /* 外阴影画在 shell 的透明边距里，窗口才不会和桌面其他白窗口糊在一起 */
  box-shadow:
    0 1px 2px rgba(10, 15, 22, 0.05),
    0 8px 24px rgba(10, 15, 22, 0.10),
    0 32px 64px -24px rgba(10, 15, 22, 0.18);
  transition: border-radius 0.18s ease, box-shadow 0.18s ease;
}

.shell.maxed .app {
  border-radius: 0;
  border-color: transparent;
  box-shadow: none;
}

.body {
  flex: 1;
  display: flex;
  min-height: 0;
}

.main {
  flex: 1;
  min-width: 0;
  overflow: auto;
}
</style>
