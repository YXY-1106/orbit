<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { workspace } from '../composables/useWorkspace'
import {
  countdownDate,
  countdownParts,
  daysUntil,
  goals,
  isChecked,
  labelOf,
  loadGoals,
  noteCountUnder,
  relativeTime,
  setFilter,
  sortedCountdowns,
  todayISO,
  toggleCheckin
} from '../stores/goals'
import { notes } from '../stores/notes'
import * as T from '../stores/tasks'
import * as P from '../stores/pomodoro'
import { MODE_LABEL, pm, pmSecond } from '../stores/pomodoro'
import type { Countdown, LabelTone, RecentNote, WorkspaceNode } from '../../../shared/types'

/** 数据里的 tone 值 → CSS class（与 GoalsView 一致） */
const tagClass = (tone: LabelTone): string => `tone-${tone}`

/**
 * 工作台（v2.0 前的内容都在这一页）：问候、今日快览、最近笔记、
 * 目标速览、倒数日与快速开始。
 *
 * 数据来源：笔记用主进程扫描出的最近修改时间，目标与倒数日用 stores/goals，
 * 数字一律现算，不写死示例值。
 */
const emit = defineEmits<{
  (e: 'navigate', key: string): void
  (e: 'open-workspace'): void
}>()

/** 最近编辑的笔记（W02，5 篇） */
const recent = ref<RecentNote[]>([])

/** 工作台自己的目标筛选（不影响目标页里的筛选） */
const goalFilter = ref('all')

let offGoals: (() => void) | null = null
let offTasks: (() => void) | null = null

onMounted(() => {
  clockTimer = window.setInterval(() => {
    now.value = new Date()
  }, 30_000)
  void loadGoals()
  void loadRecent()
  void T.loadTasks()
  offGoals = window.orbit.goals.onChanged(() => void loadGoals(true))
  offTasks = window.orbit.tasks.onChanged((file) => {
    if (file) T.applyRemote(file)
  })
})

onUnmounted(() => {
  if (clockTimer !== undefined) window.clearInterval(clockTimer)
  offGoals?.()
  offTasks?.()
})

// 换工作区后：笔记与目标都要重读
watch(
  () => workspace.root,
  () => {
    void loadGoals(true)
    void loadRecent()
    void T.loadTasks(true)
  }
)

async function loadRecent(): Promise<void> {
  if (!workspace.root) {
    recent.value = []
    return
  }
  try {
    recent.value = await window.orbit.notes.recent(5)
  } catch {
    recent.value = []
  }
}

/* ------------------------------------------------------------------
   问候与统计
   ------------------------------------------------------------------ */

/** 当前时间：每 30 秒刷新一次，跨时段/跨天时问候语和日期会自动跟着变 */
const now = ref(new Date())
let clockTimer: number | undefined

/** 按当前小时给问候语，避免"早上好"出现在晚上 */
const greeting = computed(() => {
  const h = now.value.getHours()
  if (h < 6) return '夜深了'
  if (h < 11) return '早上好'
  if (h < 14) return '中午好'
  if (h < 18) return '下午好'
  return '晚上好'
})

/** 今天的中文日期 + 星期，展示在问候区右侧 */
const dateText = computed(() => {
  const d = now.value
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()]
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${week}`
})

/** 工作区里的 Markdown 笔记总数（从已扫描的文件树数，不额外读磁盘） */
const noteTotal = computed(() => {
  let count = 0
  const walk = (nodes: WorkspaceNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'file') {
        if (/\.md$/i.test(node.name)) count += 1
      } else {
        walk(node.children ?? [])
      }
    }
  }
  walk(workspace.tree)
  return count
})

/** 目标总数 */
const goalTotal = computed(() => goals.nodes.filter((n) => n.kind === 'goal').length)

/** 今日打卡：工作台只显示数字，具体勾选留在目标页做 */
const today = computed(() => todayISO())
const checkedToday = computed(() =>
  goals.nodes.filter((n) => n.kind === 'goal' && isChecked(n.id, today.value)).length
)
const pendingToday = computed(() => Math.max(0, goalTotal.value - checkedToday.value))

/** 速览卡片上直接打卡，点了立刻落盘、卡片状态跟着变 */
async function quickCheckin(id: string): Promise<void> {
  await toggleCheckin(id, today.value)
}

/** 未完成待办数（工作台真实数据，不再写死） */
const todoTotal = computed(
  () => T.allItems().filter((i) => i.task.status !== 'done').length
)

/* ------------------------------------------------------------------
   工作台专注卡片
   ------------------------------------------------------------------ */

/** 依赖 pmSecond 每秒刷新；切走再回来时时间也是对的 */
const pmLeft = computed(() => {
  void pmSecond.value
  return P.remaining()
})
const pmTotal = computed(() => P.duration(pm.state.mode))
const pmTime = computed(() => P.fmt(pmLeft.value))
const pmProgress = computed(() =>
  Math.max(0, Math.min(100, (1 - pmLeft.value / pmTotal.value) * 100))
)

/** 近 7 天打卡：和番茄钟页共用同一份 weekDays 统计 */
const pmWeek = computed(() => P.weekDays.value)
const pmWeekTotal = computed(() => pmWeek.value.reduce((n, d) => n + d.count, 0))

/** 快速开始：新建任务进清单，开始番茄钟进页面并立刻计时 */
function quickTask(): void {
  emit('navigate', 'tasks')
}
function quickPomodoro(): void {
  emit('navigate', 'pomodoro')
  P.start()
}

/* ------------------------------------------------------------------
   目标速览
   ------------------------------------------------------------------ */

/** 筛选条：全部 + 标记字典 */
const filterOptions = computed(() => [
  { id: 'all', name: '全部', tone: 'gray' as LabelTone },
  ...goals.labels.map((l) => ({ id: l.id, name: l.name, tone: l.tone }))
])

/** 速览卡片：按筛选收窄后取前 4 个目标 */
const dashGoals = computed(() => {
  const list = goals.nodes.filter(
    (n) =>
      n.kind === 'goal' &&
      (goalFilter.value === 'all' || (n.labels ?? []).includes(goalFilter.value))
  )
  // 有目标日期的排前面，日期近的优先
  return list
    .sort((a, b) => {
      const da = daysUntil(a.exam)
      const db = daysUntil(b.exam)
      if (da === null && db === null) return a.name.localeCompare(b.name, 'zh-Hans-CN')
      if (da === null) return 1
      if (db === null) return -1
      return da - db
    })
    .slice(0, 4)
})

/* ------------------------------------------------------------------
   倒数日
   ------------------------------------------------------------------ */

/** 工作台只放最靠前的三条 */
const dashCountdowns = computed(() => sortedCountdowns().slice(0, 3))

/* ------------------------------------------------------------------
   交互
   ------------------------------------------------------------------ */

/** 点最近笔记：切到笔记页并直接打开这一篇 */
function openNote(relPath: string): void {
  notes.pendingOpen = relPath
  emit('navigate', 'notes')
}

/** 点目标卡片：切到目标页，并把这一条选中 */
function openGoal(id: string): void {
  goals.selectedId = id
  setFilter('all')
  emit('navigate', 'goals')
}

/** 目标卡片上的倒计时：还剩几天 / 未设日期（倒数日卡片走 countdownParts） */
function numOf(date: string | null | undefined): { n: string; u: string } {
  const d = daysUntil(date)
  if (d === null) return { n: '—', u: '未设日期' }
  if (d < 0) return { n: String(Math.abs(d)), u: '天前（已过期）' }
  if (d === 0) return { n: '0', u: '今天' }
  return { n: String(d), u: '天后' }
}

/** 倒数日卡片的三段数字，和倒数日页共用一份文案 */
const cdNum = (cd: Countdown): ReturnType<typeof countdownParts> =>
  countdownParts(countdownDate(cd))

/** 倒数日备注固定单行省略，全文由独立的 .cd-memo-tip 在悬停时显示 */

/** 笔记所在目录：顶层文件没有目录，显示「根目录」 */
function dirText(dir: string): string {
  return dir || '根目录'
}
</script>

<template>
  <div class="dash">
    <!-- 问候 -->
    <div class="greet">
      <h1>{{ greeting }}</h1>
      <div class="meta">
        {{ dateText }}<br />
        <template v-if="workspace.root">{{ workspace.name }} · {{ goalTotal }} 个目标</template>
        <template v-else>还没有打开工作区</template>
      </div>
    </div>

    <!-- 今日快览 -->
    <div class="stats">
      <div class="stat">
        <div class="cap">目标</div>
        <div class="num">{{ goalTotal }}<span class="unit">个</span></div>
      </div>
      <div class="stat">
        <div class="cap">今日打卡</div>
        <div class="num">{{ checkedToday }}<span class="unit">/ {{ goalTotal }}</span></div>
        <div class="stat-sub">{{ pendingToday ? `还有 ${pendingToday} 个待打卡` : '今天都打过了' }}</div>
      </div>
      <div class="stat">
        <div class="cap">笔记</div>
        <div class="num">{{ noteTotal }}<span class="unit">篇</span></div>
      </div>
      <div class="stat">
        <div class="cap">待办</div>
        <div class="num">{{ todoTotal }}<span class="unit">项</span></div>
      </div>
      <div class="stat">
        <div class="cap">番茄</div>
        <div class="num">{{ pm.records.length }}<span class="unit">个</span></div>
      </div>
    </div>

    <!-- 专注状态 -->
    <div class="sec-head">
      <h2>专注状态</h2>
      <span class="more" @click="emit('navigate', 'pomodoro')">进入番茄钟 ›</span>
    </div>
    <div
      class="pm-dash"
      style="margin-bottom: 42px"
      :data-mode="pm.state.mode"
      @click="emit('navigate', 'pomodoro')"
    >
      <div class="pm-dash-main">
        <div class="pm-dash-info">
          <div class="pm-dash-phase">
            {{ MODE_LABEL[pm.state.mode] }}{{ pm.state.running ? ' · 进行中' : '' }}
          </div>
          <div class="pm-dash-task">{{ P.currentTask() }}</div>
          <div class="pm-dash-bar"><i :style="{ width: `${pmProgress}%` }"></i></div>
        </div>
        <div class="pm-dash-time">{{ pmTime }}</div>
        <button class="btn" @click.stop="P.toggle()">{{ pm.state.running ? '暂停' : '开始' }}</button>
      </div>

      <!-- 近 7 天打卡：进度条下面的一行，避免卡片右侧空着 -->
      <div class="pm-dash-week">
        <span class="wk-cap">近 7 天</span>
        <div class="wk-days">
          <div
            v-for="d in pmWeek"
            :key="d.key"
            class="wk-day"
            :class="{ today: d.today, on: d.count > 0 }"
            :data-tip="`${d.key}：${d.count} 个番茄`"
          >
            <i class="wk-dot" />
            <span class="wk-lb">{{ d.label }}</span>
            <span v-if="d.count" class="wk-n">{{ d.count }}</span>
          </div>
        </div>
        <span class="wk-sum">共 {{ pmWeekTotal }} 个</span>
      </div>
    </div>

    <!-- 最近笔记 -->
    <div class="sec-head">
      <h2>最近笔记</h2>
      <span class="more" @click="emit('navigate', 'notes')">查看全部 ›</span>
    </div>

    <div v-if="recent.length" class="recent">
      <div v-for="item in recent" :key="item.relPath" class="row" @click="openNote(item.relPath)">
        <div class="title">{{ item.title }}</div>
        <div class="path">{{ dirText(item.dir) }}</div>
        <div class="time">{{ relativeTime(item.mtimeMs) }}</div>
        <div class="go">›</div>
      </div>
    </div>
    <div v-else class="empty-line">
      {{ workspace.root ? '这个工作区里还没有 Markdown 笔记。' : '打开一个工作区后，这里会列出最近编辑的笔记。' }}
    </div>

    <!-- 目标速览 -->
    <div class="sec-head">
      <h2>目标速览</h2>
      <span class="more" @click="emit('navigate', 'goals')">查看全部 ›</span>
    </div>

    <div v-if="goals.labels.length" class="lb-pick">
      <span
        v-for="opt in filterOptions"
        :key="opt.id"
        class="lb"
        :class="[tagClass(opt.tone), { on: goalFilter === opt.id }]"
        @click="goalFilter = opt.id"
        >{{ opt.name }}</span
      >
    </div>

    <div v-if="dashGoals.length" class="dash-subj-grid">
      <div v-for="goal in dashGoals" :key="goal.id" class="sg-card" @click="openGoal(goal.id)">
        <div>
          <div class="sg-name">{{ goal.name }}</div>
          <div class="sg-code">{{ goal.path || '未关联目录' }}</div>
        </div>
        <div class="sg-labels">
          <span v-for="id in goal.labels ?? []" :key="id" class="lb" :class="tagClass(labelOf(id).tone)">
            {{ labelOf(id).name }}
          </span>
        </div>
        <div class="sg-cd">
          <span class="n">{{ numOf(goal.exam).n }}</span>
          <span class="u">{{ numOf(goal.exam).u }}</span>
        </div>
        <div class="sg-foot">
          <span>{{ noteCountUnder(goal.path) }} 篇笔记</span>
          <button
            class="sg-ck"
            :class="{ done: isChecked(goal.id, today) }"
            type="button"
            @click.stop="quickCheckin(goal.id)"
          >{{ isChecked(goal.id, today) ? '已打卡' : '打卡' }}</button>
        </div>
      </div>
    </div>
    <div v-else class="empty-line">
      {{ workspace.root ? '还没有目标。到「目标」页新建一个，或扫描已有目录。' : '打开工作区后可以在这里看到目标进度。' }}
    </div>

    <!-- 倒数日 -->
    <div class="sec-head">
      <h2>倒数日</h2>
      <span class="more" @click="emit('navigate', 'countdowns')">查看全部 ›</span>
    </div>

    <div v-if="dashCountdowns.length" class="cd-grid">
      <div
        v-for="cd in dashCountdowns"
        :key="cd.id"
        class="cd-card"
        :class="{
          past: (daysUntil(countdownDate(cd)) ?? 0) < 0,
          soon: (daysUntil(countdownDate(cd)) ?? 99) <= 7 && (daysUntil(countdownDate(cd)) ?? 0) >= 0
        }"
        @click="emit('navigate', 'countdowns')"
      >
        <div class="cd-title">{{ cd.title }}</div>
        <div class="cd-num">
          <span v-if="cdNum(cd).pre" class="u">{{ cdNum(cd).pre }}</span>
          <span class="n">{{ cdNum(cd).n }}</span>
          <span class="u">{{ cdNum(cd).u }}</span>
        </div>
        <div class="cd-date">{{ countdownDate(cd) }}</div>
        <div v-if="cd.note" class="cd-memo" :data-note="cd.note">
          {{ cd.note }}
        </div>
      </div>
    </div>
    <div v-else class="empty-line">还没有倒数日。到「倒数日」页新建一条，或绑定一个目标。</div>

    <!-- 快速开始 -->
    <div class="sec-head"><h2>快速开始</h2></div>

    <div class="actions">
      <button class="btn" @click="emit('navigate', 'notes')">新建笔记</button>
      <button class="btn ghost" disabled>新建脑图<span class="tag">v2.0</span></button>
      <button class="btn" @click="quickTask">新建任务</button>
      <button class="btn" @click="quickPomodoro">开始番茄钟</button>
    </div>
  </div>
</template>

<style scoped>
.dash {
  padding: 44px 56px 56px;
}

.greet {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 24px;
  padding-bottom: 26px;
  border-bottom: 1px solid var(--line-soft);
  margin-bottom: 30px;
}

.greet h1 {
  font-size: 31px;
  font-weight: 600;
  letter-spacing: -0.022em;
  line-height: 1.2;
  color: var(--ink);
}

.greet .meta {
  text-align: right;
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--ink-3);
  letter-spacing: 0.04em;
  line-height: 1.8;
  white-space: nowrap;
}

.stats {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 14px;
  margin-bottom: 42px;
}

.stat-sub {
  margin-top: 6px;
  font-size: 10.5px;
  color: var(--ink-4);
}

.stat {
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 20px 20px 18px;
  transition: border-color 0.18s;
}

.stat:hover {
  border-color: var(--ink-4);
}

.stat .cap {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--ink-3);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.stat .cap .chip {
  font-size: 9px;
  letter-spacing: 0.04em;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--line-soft);
  color: var(--ink-3);
  text-transform: none;
}

.stat .num {
  margin-top: 14px;
  font-family: var(--font-mono);
  font-size: 36px;
  font-weight: 500;
  line-height: 1;
  letter-spacing: -0.03em;
  color: var(--ink);
}

.stat .num .unit {
  font-family: var(--font-sans);
  font-size: 13px;
  color: var(--ink-3);
  margin-left: 4px;
  letter-spacing: 0;
}

.stat.dim .num {
  color: var(--ink-4);
}

.sec-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 14px;
}

.sec-head h2 {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--ink);
}

.sec-head .more {
  font-size: 12px;
  color: var(--ink-3);
  cursor: pointer;
  transition: color 0.15s;
}

.sec-head .more:hover {
  color: var(--ink);
}

.recent {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  overflow: hidden;
  margin-bottom: 42px;
}

.row {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: calc(var(--ui-row-pad-y) + 5px) 20px;
  border-bottom: 1px solid var(--line-soft);
  cursor: pointer;
  transition: background 0.14s;
}

.row:last-child {
  border-bottom: none;
}

.row:hover {
  background: var(--hover);
}

.row .title {
  font-size: 14.5px;
  font-weight: 500;
  flex-shrink: 0;
  min-width: 180px;
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row .path {
  flex: 1;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
  letter-spacing: 0.02em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row .time {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
  white-space: nowrap;
}

.row .go {
  color: var(--ink-4);
  font-size: 14px;
  transition: transform 0.15s, color 0.15s;
}

.row:hover .go {
  transform: translateX(3px);
  color: var(--ink);
}

.empty-line {
  padding: 22px 20px;
  margin-bottom: 42px;
  border: 1px dashed var(--line);
  border-radius: var(--radius);
  font-size: 12.5px;
  color: var(--ink-3);
  text-align: center;
  line-height: 1.8;
}

/* 标记 chip 与筛选条：与目标页保持同一套柔和彩色 */
.lb {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
  line-height: 1;
  padding: 3px 7px;
  border-radius: 5px;
  white-space: nowrap;
  border: 1px solid transparent;
  background: var(--tag-bg, var(--line-soft));
  color: var(--tag-fg, var(--ink-2));
}
.lb.tone-red    { --tag-bg: #fbe9e7; --tag-fg: #b3261e; --tag-bd: #f3cfcb; }
.lb.tone-orange { --tag-bg: #fff0e2; --tag-fg: #9a4c00; --tag-bd: #f7dcc0; }
.lb.tone-amber  { --tag-bg: #fdf2dc; --tag-fg: #8a5a00; --tag-bd: #f0dfb4; }
.lb.tone-green  { --tag-bg: #e8f5ec; --tag-fg: #1b6e3c; --tag-bd: #cfe8d7; }
.lb.tone-teal   { --tag-bg: #e4f4f1; --tag-fg: #0e6b62; --tag-bd: #c4e5e0; }
.lb.tone-blue   { --tag-bg: #e8f0fd; --tag-fg: #1e4fa3; --tag-bd: #ccddf5; }
.lb.tone-violet { --tag-bg: #f1e9fb; --tag-fg: #6b34a8; --tag-bd: #dfcff1; }
.lb.tone-pink   { --tag-bg: #fcebf1; --tag-fg: #a82860; --tag-bd: #f4cfdf; }
.lb.tone-gray   { --tag-bg: #eef1f5; --tag-fg: #4e5a6b; --tag-bd: #dde3ea; }
.lb[class*='tone-'] {
  border-color: var(--tag-bd, transparent);
}

.lb-pick {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.lb-pick .lb {
  cursor: pointer;
  padding: 5px 9px;
  font-size: 11px;
  opacity: 0.6;
  transition: all 0.14s;
}

.lb-pick .lb:hover {
  opacity: 1;
}

.lb-pick .lb.on {
  opacity: 1;
  background: var(--active);
  border-color: var(--ink-4);
  font-weight: 600;
}

.dash-subj-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 12px;
  margin-bottom: 42px;
}

.sg-card {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  cursor: pointer;
  transition: border-color 0.16s;
}

.sg-card:hover {
  border-color: var(--ink-4);
}

.sg-name {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--ink);
  line-height: 1.35;
}

.sg-code {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-4);
  margin-top: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sg-labels {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
  min-height: 16px;
}

.sg-cd {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.sg-cd .n {
  font-family: var(--font-mono);
  font-size: 25px;
  color: var(--ink);
  line-height: 1;
  letter-spacing: -0.03em;
}

.sg-cd .u {
  font-size: 11.5px;
  color: var(--ink-3);
}

.sg-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 11px;
  border-top: 1px solid var(--line-soft);
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-3);
}

.sg-ck {
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-3);
  font-size: 10px;
  padding: 3px 8px;
  cursor: pointer;
}
.sg-ck:hover { border-color: var(--ink-3); color: var(--ink); }
.sg-ck.done { background: var(--ink); border-color: var(--ink); color: var(--paper); }

.cd-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(208px, 1fr));
  gap: 12px;
  margin-bottom: 42px;
}

.cd-card {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--paper);
  padding: 15px 17px 14px;
  display: flex;
  flex-direction: column;
  gap: 9px;
  cursor: pointer;
  transition: border-color 0.16s;
}

.cd-card:hover {
  border-color: var(--ink-4);
}

.cd-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cd-num {
  display: flex;
  align-items: baseline;
  gap: 5px;
}

.cd-num .n {
  font-family: var(--font-mono);
  font-size: 29px;
  line-height: 1;
  letter-spacing: -0.03em;
  color: var(--ink);
}

.cd-num .u {
  font-size: 11.5px;
  color: var(--ink-3);
}

.cd-date {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-3);
}

/* 备注固定单行省略，全文由独立的白底 tooltip 显示 */
.cd-memo {
  font-size: 12px;
  line-height: 1.65;
  color: var(--ink-2);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 1;
  overflow: hidden;
  cursor: help;
  word-break: break-word;
}

.cd-card.soon {
  border-color: var(--ink-3);
}

.cd-card.past .cd-num .n,
.cd-card.past .cd-num .u {
  color: var(--ink-4);
}

.actions {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 12px;
}

.btn {
  height: 46px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--paper);
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 13.5px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  transition: all 0.16s;
}

.btn:hover {
  border-color: var(--ink);
  background: var(--ink);
  color: var(--paper);
}

.btn.ghost {
  color: var(--ink-4);
  cursor: default;
}

.btn.ghost:hover {
  border-color: var(--line);
  background: var(--paper);
  color: var(--ink-4);
}

.btn .tag {
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: 0.05em;
  opacity: 0.75;
}

@media (max-width: 1180px) {
  .dash {
    padding: 32px 28px 48px;
  }

  .stats {
    grid-template-columns: repeat(2, 1fr);
  }

  .actions {
    grid-template-columns: repeat(2, 1fr);
  }

  .dash-subj-grid {
    grid-template-columns: repeat(2, 1fr);
  }
}
</style>
