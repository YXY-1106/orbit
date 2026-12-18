<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { CheckinAlertPayload, GoalsSnapshot } from '../../../shared/types'

/**
 * 系统级打卡提醒窗口（#alert 路由，独立 BrowserWindow）。
 *
 * 原生系统通知没有可用按钮（Windows / Linux 上 Electron Notification 的
 * actions 不被支持），所以到点/点击通知后弹这个无边框置顶小窗：
 * 它是独立于主窗口的系统窗口，应用收进托盘照样显示在桌面上，
 * 并且带「忽略 / 稍后提醒 / 立即打卡」三个真正能点的按钮。
 */
const payload = ref<CheckinAlertPayload | null>(null)
const goalNames = ref<{ id: string; name: string; checked: boolean }[]>([])
const snooze = ref(10)

/**
 * 只显示这条提醒作用范围内的目标：
 * - 针对某个目标的提醒 → 只列那一个，一眼看出是哪个目标的提醒；
 * - 全局提醒（scope='all'）→ 才列出所有目标。
 */
const visibleGoals = computed(() => {
  const scope = payload.value?.scope
  if (!scope || scope === 'all') return goalNames.value
  return goalNames.value.filter((g) => g.id === scope)
})

const isGlobal = computed(() => !payload.value || payload.value.scope === 'all')

const targetText = computed(() => {
  if (!payload.value) return ''
  if (payload.value.scope === 'all') return '全部目标'
  return goalNames.value.find((g) => g.id === payload.value?.scope)?.name ?? '目标打卡'
})

async function load(): Promise<void> {
  try {
    const snapshot = await window.orbit.goals.load()
    if (!snapshot) return
    const snap = snapshot as GoalsSnapshot
    snooze.value = snap.reminders?.snooze ?? 10
    const today = localToday()
    const goals = snap.goals.nodes.filter((n) => n.kind === 'goal')
    const days = snap.checkins?.days ?? {}
    goalNames.value = goals.map((g) => ({
      id: g.id,
      name: g.name,
      checked: (days[g.id] ?? []).includes(today)
    }))
  } catch {
    // 读不到就只显示通用文案，按钮仍然可用
  }
}

function localToday(): string {
  const d = new Date()
  return (
    d.getFullYear() +
    '-' +
    String(d.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(d.getDate()).padStart(2, '0')
  )
}

async function act(action: 'ignore' | 'later' | 'checkin'): Promise<void> {
  await window.orbit.goals.alertAction(action, snooze.value)
}

let offPayload: (() => void) | null = null

onMounted(async () => {
  // 先主动拉一次：主窗口可能在本页 Vue 挂载前就推送了载荷，避免漏掉
  const current = await window.orbit.goals.alertState()
  if (current) payload.value = current
  offPayload = window.orbit.goals.onAlertPayload((p) => {
    payload.value = p
  })
  await load()
})

// 目标数量确定后让窗口收紧高度；载荷晚到导致数量变化时也会重新调整
watch(visibleGoals, (list) => {
  if (list.length) window.orbit.goals.alertResize(list.length)
})

onBeforeUnmount(() => offPayload?.())
</script>

<template>
  <div class="alert-win">
    <div class="aw-head">
      <span class="aw-ico">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="5.6" stroke="currentColor" stroke-width="1.3" />
          <path d="M8 5.2v3l2 1.3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
        </svg>
      </span>
      <span class="aw-app">Orbit · 打卡提醒</span>
      <span class="aw-time">{{ payload?.time }}</span>
      <button
        class="aw-x"
        type="button"
        :title="`关闭后在 ${snooze} 分钟后再次提醒`"
        aria-label="关闭"
        @click="act('later')"
      >✕</button>
    </div>

    <div class="aw-body">
      <div class="aw-title">该打卡了吗？</div>
      <p class="aw-desc">
        {{ targetText }} · {{ payload?.time }} 的提醒到了， {{ isGlobal ? '今天的目标打卡了吗？' : '今天打卡了吗？' }}
      </p>
      <div v-if="visibleGoals.length" class="aw-list">
        <div v-for="g in visibleGoals" :key="g.id" class="aw-li">
          <span class="aw-dot" :class="{ done: g.checked }" />
          <span class="aw-nm">{{ g.name }}</span>
          <span v-if="g.checked" class="aw-done">已打卡</span>
        </div>
      </div>
    </div>

    <div class="aw-foot">
      <button class="aw-btn" type="button" @click="act('ignore')">忽略</button>
      <button class="aw-btn" type="button" @click="act('later')">稍后 {{ snooze }} 分钟</button>
      <button class="aw-btn dark" type="button" @click="act('checkin')">立即打卡</button>
    </div>
  </div>
</template>

<style scoped>
html,
body {
  margin: 0;
}
.alert-win {
  width: 100%;
  height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 20px 56px rgba(10, 15, 22, 0.3);
  overflow: hidden;
  user-select: none;
}
.aw-head {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 12px 15px;
  border-bottom: 1px solid var(--line-soft);
}
.aw-ico {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--ink);
  color: var(--paper);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.aw-app { font-size: 11.5px; color: var(--ink-2); }
.aw-time { margin-left: auto; font-family: var(--font-mono); font-size: 10.5px; color: var(--ink-4); }
.aw-x {
  border: none;
  background: transparent;
  color: var(--ink-4);
  cursor: pointer;
  font-size: 13px;
  padding: 2px 5px;
  border-radius: 4px;
  line-height: 1;
}
.aw-x:hover { background: var(--line-soft); color: var(--ink); }

.aw-body { padding: 16px 16px 4px; flex: 1; min-height: 0; overflow: hidden; }
.aw-title { font-size: 17px; font-weight: 600; color: var(--ink); margin-bottom: 6px; }
.aw-desc { font-size: 12px; color: var(--ink-3); line-height: 1.6; margin: 0; }
.aw-list {
  margin-top: 14px;
  border: 1px solid var(--line);
  border-radius: 9px;
  overflow: hidden;
  max-height: 110px;
  overflow-y: auto;
}
.aw-li {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line-soft);
  font-size: 12.5px;
  color: var(--ink-2);
}
.aw-li:last-child { border-bottom: none; }
.aw-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 1px solid var(--ink-4);
  flex-shrink: 0;
}
.aw-dot.done { background: var(--ink); border-color: var(--ink); }
.aw-nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.aw-done { font-size: 10px; color: var(--ink-4); flex-shrink: 0; }

.aw-foot { display: flex; gap: 8px; padding: 14px 16px 16px; border-top: 1px solid var(--line-soft); }
.aw-btn {
  flex: 1;
  height: 34px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--paper);
  color: var(--ink-2);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.aw-btn:hover { border-color: var(--ink-3); }
.aw-btn.dark { background: var(--ink); border-color: var(--ink); color: var(--paper); }
</style>
