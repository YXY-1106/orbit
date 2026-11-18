<script setup lang="ts">
import { computed, ref } from 'vue'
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

const VEINS = {
  dashboard: DashboardView,
  notes: NotesView,
  profile: ProfileView,
  settings: SettingsView
} as const

const currentView = computed(() => VEINS[current.value as keyof typeof VEINS])

function go(view: string) {
  current.value = view
}
</script>

<template>
  <div class="app" :class="{ collapsed }">
    <TitleBar @toggle-sidebar="collapsed = !collapsed" />

    <div class="body">
      <SideBar :current="current" @navigate="go" />

      <main class="main">
        <component :is="currentView" @navigate="go" />
      </main>
    </div>
  </div>
</template>

<style scoped>
.app {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--paper);
  border-radius: var(--radius);
  border: 1px solid rgba(10, 15, 22, 0.08);
  overflow: hidden;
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
