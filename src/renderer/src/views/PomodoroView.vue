<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import Select from '../components/Select.vue'
import type { SelectOption } from '../components/Select.vue'
import * as P from '../stores/pomodoro'
import { MODE_LABEL, pm, pmSecond, notifyToast } from '../stores/pomodoro'
import * as T from '../stores/tasks'
import type { PomodoroMode, PomodoroSettings } from '../../../shared/types'

/**
 * 番茄钟（v3.1）：专注 / 短休息 / 长休息。
 * 页面结构、文案与类名对齐 ui.html；样式在 styles/pomodoro.css。
 */

const RING = 2 * Math.PI * 108

/** 依赖 pmSecond 触发每秒重绘，避免 250ms tick 反复刷新整个组件 */
const left = computed(() => {
  void pmSecond.value
  return P.remaining()
})
const total = computed(() => P.duration(pm.state.mode))
const timeText = computed(() => P.fmt(left.value))
const progress = computed(() => Math.max(0, Math.min(1, left.value / total.value)))
const ringOffset = computed(() => RING * (1 - progress.value))
const phaseText = computed(() => {
  if (pm.state.mode === 'focus') {
    return `第 ${(pm.state.completed % pm.settings.longEvery) + 1} / ${pm.settings.longEvery} 个番茄`
  }
  return `当前为${MODE_LABEL[pm.state.mode]} · 之后回到专注`
})
const toggleLabel = computed(() => {
  if (pm.state.running) return '暂停'
  if (left.value < total.value && left.value > 0) return '继续'
  return pm.state.mode === 'focus' ? '开始专注' : '开始休息'
})
const dots = computed(() => ({
  count: pm.settings.longEvery,
  done: pm.state.mode === 'long' ? pm.settings.longEvery : pm.state.completed % pm.settings.longEvery
}))

/** 可绑定的未完成任务：清单名 · 任务名 */
const taskOptions = computed<SelectOption[]>(() => [
  { value: '', label: '不关联任务（自由专注）' },
  ...T.allItems()
    .filter((i) => i.task.status !== 'done')
    .map((i) => ({ value: i.task.id, label: `${i.list.name} · ${i.task.title}` }))
])

const todayCount = computed(() => {
  void pmSecond.value
  return P.todayRecords.value.length
})
const todayMin = computed(() => {
  void pmSecond.value
  return P.todayMinutes.value
})
const totalCount = computed(() => {
  void pmSecond.value
  return pm.records.length
})
const streak = computed(() => {
  void pmSecond.value
  return P.streak.value
})
const week = computed(() => {
  void pmSecond.value
  return P.weekDays.value
})
const weekMax = computed(() => Math.max(1, ...week.value.map((d) => d.count)))
const goalPct = computed(() => Math.min(100, (todayCount.value / pm.settings.goal) * 100))
const goalText = computed(() =>
  todayCount.value >= pm.settings.goal
    ? `今日目标 ${todayCount.value} / ${pm.settings.goal} · 已达成`
    : `今日目标 ${todayCount.value} / ${pm.settings.goal} · 还差 ${pm.settings.goal - todayCount.value} 个`
)

/* ------------------------------------------------------------------
   全屏倒计时 / 系统置顶小窗
   两者都是主进程创建的系统窗口，用系统默认窗口栏，页面里不再自绘。
   ------------------------------------------------------------------ */

async function openFull(): Promise<void> {
  await window.orbit.pomodoro.openFull()
  void P.syncPip()
}

async function openPip(): Promise<void> {
  await window.orbit.pomodoro.openPip()
  void P.syncPip()
}

/* ------------------------------------------------------------------
   设置
   ------------------------------------------------------------------ */

const numberSettings: { id: string; key: keyof PomodoroSettings; min: number; max: number; label: string; unit: string }[] = [
  { id: 'pmSetFocus', key: 'focus', min: 1, max: 180, label: '专注', unit: '分钟' },
  { id: 'pmSetShort', key: 'short', min: 1, max: 60, label: '短休息', unit: '分钟' },
  { id: 'pmSetLong', key: 'long', min: 1, max: 90, label: '长休息', unit: '分钟' },
  { id: 'pmSetLongEvery', key: 'longEvery', min: 2, max: 12, label: '长休息间隔', unit: '个番茄' },
  { id: 'pmSetGoal', key: 'goal', min: 1, max: 24, label: '每日目标', unit: '个' }
]

function onNumberChange(key: keyof PomodoroSettings, e: Event, min: number, max: number): void {
  const input = e.target as HTMLInputElement
  const fallback = Number(pm.settings[key]) || min
  const value = Math.max(min, Math.min(max, Number(input.value) || fallback))
  input.value = String(value)
  P.setSetting(key, value as never)
}

const switches: { key: keyof PomodoroSettings; label: string }[] = [
  { key: 'autoBreak', label: '专注结束自动休息' },
  { key: 'autoFocus', label: '休息结束自动专注' },
  { key: 'sound', label: '结束时提示音' },
  { key: 'notify', label: '系统通知' }
]

function toggleSwitch(key: keyof PomodoroSettings): void {
  const value = !pm.settings[key]
  P.setSetting(key, value as never)
  if (key === 'notify' && value) P.requestNotifyPermission()
}

/* ------------------------------------------------------------------
   记录
   ------------------------------------------------------------------ */

function clearRecords(): void {
  if (!pm.records.length) {
    toastLocal.value = '暂无记录'
    return
  }
  if (!window.confirm('确定清空全部番茄钟记录吗？此操作不可撤销。')) return
  P.clearRecords()
  toastLocal.value = '记录已清空'
}

/** 工作台等地方触发的一次性提示 */
const toastLocal = ref('')
watch(notifyToast, (v) => {
  if (v) {
    toastLocal.value = v
    notifyToast.value = ''
  }
})
let toastTimer = 0
watch(toastLocal, (v) => {
  window.clearTimeout(toastTimer)
  if (v) toastTimer = window.setTimeout(() => (toastLocal.value = ''), 2400)
})

function historyTime(at: number): string {
  const d = new Date(at)
  return `${P.dayKey(at).slice(5)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/* ------------------------------------------------------------------
   快捷键
   ------------------------------------------------------------------ */

function onKeydown(e: KeyboardEvent): void {
  if (!document.getElementById('view-pomodoro')) return
  const el = e.target as HTMLElement | null
  const tag = (el?.tagName || '').toLowerCase()
  if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button' || el?.isContentEditable) {
    return
  }
  if (e.code === 'Space') {
    e.preventDefault()
    P.toggle()
  } else if (e.key === 'r' || e.key === 'R') {
    e.preventDefault()
    P.reset()
  } else if (e.key === 's' || e.key === 'S') {
    e.preventDefault()
    P.skip()
  } else if (e.key === 'f' || e.key === 'F') {
    e.preventDefault()
    void openFull()
  } else if (e.key === 'p' || e.key === 'P') {
    e.preventDefault()
    void openPip()
  }
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown)
  void T.loadTasks()
})
onUnmounted(() => {
  document.removeEventListener('keydown', onKeydown)
  window.clearTimeout(toastTimer)
})
</script>

<template>
  <div id="view-pomodoro" class="pm-wrap pm-root" :data-mode="pm.state.mode">
    <div class="pm-head">
      <div>
        <h1>番茄钟</h1>
        <p>一次只做一件事。专注一段时间，然后好好休息。</p>
      </div>
      <div class="pm-head-stat">
        <div class="pm-head-num">{{ streak }}</div>
        <div class="pm-head-lab">连续专注天数</div>
      </div>
    </div>

    <div class="pm-layout">
      <!-- 左：计时器 -->
      <div class="pm-card pm-timer-card">
        <div class="pm-modes seg">
          <button
            v-for="mode in ['focus', 'short', 'long']"
            :key="mode"
            :class="{ on: pm.state.mode === mode }"
            @click="P.setMode(mode as PomodoroMode)"
          >
            {{ MODE_LABEL[mode as PomodoroMode] }}
          </button>
        </div>

        <div class="pm-dial">
          <svg viewBox="0 0 240 240" aria-hidden="true">
            <circle class="pm-ring-bg" cx="120" cy="120" r="108"></circle>
            <circle class="pm-ring" id="pmRing" cx="120" cy="120" r="108" :style="{ strokeDashoffset: ringOffset }"></circle>
          </svg>
          <div class="pm-dial-inner">
            <div class="pm-time" id="pmTime">{{ timeText }}</div>
            <div class="pm-phase" id="pmPhase">{{ phaseText }}</div>
            <div class="pm-dots" id="pmDots">
              <i v-for="n in dots.count" :key="n" :class="{ on: n <= dots.done }"></i>
            </div>
          </div>
        </div>

        <div class="pm-task">
          <div class="pm-task-label">这次专注</div>
          <Select
            id="pmTaskSelect"
            :model-value="pm.state.taskId"
            :options="taskOptions"
            @update:model-value="P.selectTask($event)"
          />
          <input
            class="input"
            type="text"
            :value="pm.state.taskLabel"
            maxlength="60"
            placeholder="或写下一件具体的事（留空则不关联）"
            @input="P.setCustomTask(($event.target as HTMLInputElement).value)"
          />
        </div>

        <div class="pm-controls">
          <button class="btn pm-toggle" @click="P.toggle()">{{ toggleLabel }}</button>
          <button class="btn" @click="P.reset()">重置</button>
          <button class="btn" @click="P.skip()">跳过</button>
        </div>
        <div class="pm-extra">
          <button class="btn" @click="openPip()">悬浮小窗</button>
          <button class="btn" @click="openFull()">全屏倒计时</button>
        </div>
        <div class="pm-shortcuts">空格 开始/暂停 · R 重置 · S 跳过 · F 全屏 · P 悬浮窗</div>
      </div>

      <!-- 右：今日进度 + 设置 -->
      <div class="pm-side">
        <div class="pm-card">
          <div class="pm-card-title">今日进度 <span class="pm-card-date">{{ P.todayKey() }}</span></div>
          <div class="pm-today-nums">
            <div><b>{{ todayCount }}</b><span>个番茄</span></div>
            <div><b>{{ todayMin }}</b><span>分钟专注</span></div>
            <div><b>{{ totalCount }}</b><span>累计番茄</span></div>
          </div>
          <div class="pm-goal-bar"><i :style="{ width: `${goalPct}%` }"></i></div>
          <div class="pm-goal-text">{{ goalText }}</div>
        </div>

        <div class="pm-card">
          <div class="pm-card-title">时长与目标</div>
          <div v-for="s in numberSettings" :key="s.key" class="pm-setting">
            <span>{{ s.label }}</span>
            <span class="pm-num">
              <input
                type="number"
                :min="s.min"
                :max="s.max"
                :value="pm.settings[s.key] as number"
                @change="onNumberChange(s.key, $event, s.min, s.max)"
              />
              {{ s.unit }}
            </span>
          </div>

          <div class="pm-card-sub">自动流转</div>
          <div v-for="s in switches.slice(0, 2)" :key="s.key" class="pm-setting">
            <span>{{ s.label }}</span>
            <button
              class="pm-switch"
              :class="{ on: !!pm.settings[s.key] }"
              :aria-pressed="!!pm.settings[s.key] ? 'true' : 'false'"
              @click="toggleSwitch(s.key)"
            >
              <i></i>
            </button>
          </div>

          <div class="pm-card-sub">提醒</div>
          <div v-for="s in switches.slice(2)" :key="s.key" class="pm-setting">
            <span>{{ s.label }}</span>
            <button
              class="pm-switch"
              :class="{ on: !!pm.settings[s.key] }"
              :aria-pressed="!!pm.settings[s.key] ? 'true' : 'false'"
              @click="toggleSwitch(s.key)"
            >
              <i></i>
            </button>
          </div>
          <div class="pm-hint">设置与记录保存在本机，刷新或重启都不会丢。</div>
        </div>
      </div>
    </div>

    <div class="sec-head" style="margin-top: 32px">
      <h2>最近记录</h2>
      <span class="more" style="cursor: pointer" @click="clearRecords">清空记录</span>
    </div>
    <div class="pm-card">
      <div class="pm-week">
        <div v-for="d in week" :key="d.key" class="pm-week-day" :class="{ today: d.today }">
          <div class="pm-week-track">
            <div
              class="pm-week-bar"
              :class="{ has: d.count }"
              :style="{ height: `${d.count ? Math.max(6, (d.count / weekMax) * 78) : 2}px` }"
              :data-tip="`${d.key}：${d.count} 个`"
            ></div>
          </div>
          <span>{{ d.label }}</span>
        </div>
      </div>
      <div class="pm-history">
        <div v-if="pm.records.length" class="pm-history-list">
          <div v-for="r in pm.records.slice(0, 12)" :key="r.id" class="pm-history-row">
            <span class="d">{{ historyTime(r.at) }}</span>
            <span class="t">{{ r.task }}</span>
            <span class="m">{{ r.minutes }} 分钟</span>
          </div>
        </div>
        <div v-else class="pm-empty">还没有记录。完成一次专注后，这里会留下痕迹。</div>
      </div>
    </div>
  </div>

  <!-- 轻量提示 -->
  <div class="tk-toast" :class="{ show: !!toastLocal }">{{ toastLocal }}</div>
</template>
