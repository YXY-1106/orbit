<script setup lang="ts">
import { onMounted, onUnmounted, onBeforeUnmount, ref } from 'vue'
import type { PomodoroPipAction, PomodoroPipView } from '../../../shared/types'

/**
 * 番茄钟全屏倒计时：独立系统窗口，跑在 #full hash 下。
 * 窗口本身用系统默认栏，进入全屏后铺满整块屏幕（含任务栏上方区域）。
 * 这里只画内容，不画自绘标题栏；计时仍由主窗口负责，本窗口只订阅状态。
 */

const RING = 2 * Math.PI * 180

const view = ref<PomodoroPipView>({
  mode: 'focus',
  modeLabel: '专注',
  time: '25:00',
  task: '自由专注',
  progress: 0,
  remainingRatio: 1,
  running: false,
  label: '已暂停',
  phase: '第 1 / 4 个番茄',
  toggleLabel: '开始专注',
  dots: { count: 4, done: 0 }
})

let off: (() => void) | null = null

onMounted(() => {
  off = window.orbit.pomodoro.onView((next) => {
    view.value = next
    document.title = `${next.time} · ${next.modeLabel} | Orbit`
  })
  window.addEventListener('keydown', onKeydown)
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
onUnmounted(() => off?.())

function act(action: PomodoroPipAction): void {
  window.orbit.pomodoro.action(action)
}

async function closeFull(): Promise<void> {
  await window.orbit.pomodoro.closeFull()
}

async function switchToPip(): Promise<void> {
  await window.orbit.pomodoro.closeFull()
  await window.orbit.pomodoro.openPip()
}

function onKeydown(e: KeyboardEvent): void {
  const el = e.target as HTMLElement | null
  const tag = (el?.tagName || '').toLowerCase()
  if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button') return
  if (e.code === 'Space') {
    e.preventDefault()
    act('toggle')
  } else if (e.key === 'r' || e.key === 'R') {
    e.preventDefault()
    act('reset')
  } else if (e.key === 's' || e.key === 'S') {
    e.preventDefault()
    act('skip')
  } else if (e.key === 'Escape') {
    e.preventDefault()
    void window.orbit.pomodoro.closeFull()
  }
}
</script>

<template>
  <div class="pm-full open" :data-mode="view.mode">
    <button class="pm-full-close" data-tip="退出全屏" aria-label="退出全屏" @click="closeFull">✕</button>
    <div class="pm-full-body">
      <div class="pm-full-modes">
        <button
          v-for="mode in ['focus', 'short', 'long']"
          :key="mode"
          :class="{ on: view.mode === mode }"
          @click="act(`mode:${mode}` as PomodoroPipAction)"
        >
          {{ mode === 'focus' ? '专注' : mode === 'short' ? '短休息' : '长休息' }}
        </button>
      </div>

      <div class="pm-full-dial">
        <svg viewBox="0 0 400 400" aria-hidden="true">
          <circle class="pm-full-ring-bg" cx="200" cy="200" r="180"></circle>
          <circle
            class="pm-full-ring"
            cx="200"
            cy="200"
            r="180"
            :style="{ strokeDashoffset: RING * (1 - view.remainingRatio) }"
          ></circle>
        </svg>
        <div class="pm-full-inner">
          <div class="pm-full-label">{{ view.label }}</div>
          <div class="pm-full-time">{{ view.time }}</div>
          <div class="pm-full-phase">{{ view.phase }}</div>
          <div class="pm-full-dots">
            <i v-for="n in view.dots.count" :key="n" :class="{ on: n <= view.dots.done }"></i>
          </div>
        </div>
      </div>

      <div class="pm-full-task">{{ view.task }}</div>
      <div class="pm-full-controls">
        <button class="pm-full-btn main" @click="act('toggle')">{{ view.toggleLabel }}</button>
        <button class="pm-full-btn" @click="act('reset')">重置</button>
        <button class="pm-full-btn" @click="act('skip')">跳过</button>
        <button class="pm-full-btn" @click="switchToPip">悬浮小窗</button>
      </div>
      <div class="pm-full-hint">空格 开始/暂停 · R 重置 · S 跳过 · Esc 退出全屏</div>
    </div>
  </div>
</template>

<style>
html,
body,
#app {
  margin: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
}
/* .pm-full 的本体样式在 styles/pomodoro.css；这里只保证独立窗口铺满 */
.pm-full.open {
  width: 100vw;
  height: 100vh;
}
.pm-full-close {
  position: fixed;
  top: 18px;
  right: 20px;
  z-index: 2;
  width: 34px;
  height: 34px;
  border: 1px solid rgba(247, 237, 232, 0.16);
  border-radius: 8px;
  background: transparent;
  color: rgba(247, 237, 232, 0.6);
  font-size: 13px;
  cursor: pointer;
  transition: all 0.15s;
}
.pm-full-close:hover {
  border-color: var(--pm-accent);
  color: #fff;
  background: rgba(224, 122, 95, 0.12);
}
</style>
