<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'

/**
 * 全站统一日期选择器（外观对齐 .o-input + .sel-menu）
 *
 * 为什么自己写：之前用的是 antd 的 DatePicker，那是 React 组件，
 * 塞进 Vue 里渲染会直接卡死渲染进程（点开日期弹窗整个窗口就不响应）。
 * 系统原生 <input type="date"> 又改不了弹层样式，和这套黑白界面不搭，
 * 所以参照 Select.vue 的做法自己画一个。
 *
 * 值统一用 'YYYY-MM-DD' 字符串，和 store 里的 exam / date 字段一致，
 * 不走 Date 对象，避免时区把日期推前一天。
 *
 * 弹层用 Teleport 挂到 body + position:fixed：弹窗、设置页的卡片上
 * 有 overflow:hidden，留在原地会被裁掉。
 */
const props = withDefaults(
  defineProps<{
    modelValue: string | null | undefined
    /** 彻底不可用：变灰、不能点开（例如整块表单被禁用） */
    disabled?: boolean
    /**
     * 值由外部决定，用户不能改，但内容本身是有效的。
     * 与 disabled 的区别：不变灰、不降透明度，只是点不开，
     * 鼠标悬停时给「值来自别处」的提示。倒数日绑定目标后就用这个。
     */
    readonly?: boolean
    /** 悬停提示，常配合 readonly 说明值为什么改不了 */
    readonlyTip?: string
    /**
     * 尺寸：md 跟 .o-input 等高（36px），用于表单行；
     * sm 压到 30px，用于详情卡片这类紧凑位置。
     */
    size?: 'md' | 'sm'
    /** 没有值时显示的文案 */
    placeholder?: string
  }>(),
  { disabled: false, readonly: false, readonlyTip: '', size: 'md', placeholder: '选择日期' }
)

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
}>()

const btn = ref<HTMLButtonElement | null>(null)
const panel = ref<HTMLElement | null>(null)
const open = ref(false)
/** 弹层固定定位坐标，由 place() 计算 */
const pos = ref({ left: 0, top: 0, width: 236 })

const WEEK = ['一', '二', '三', '四', '五', '六', '日']

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 'YYYY-MM-DD' → 本地 0 点 Date；格式不对返回 null */
function parse(v: string | null | undefined): Date | null {
  if (!v) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v)
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return Number.isNaN(d.getTime()) ? null : d
}

function fmt(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function today(): Date {
  const d = new Date()
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

const selected = computed(() => parse(props.modelValue))

/** 面板当前显示的年月；点开时跳到选中日期所在月 */
const view = ref({ y: today().getFullYear(), m: today().getMonth() })

/**
 * 面板当前视图：日 / 月 / 年。
 * 点标题（「2026 年 12 月」）进月份视图，再点标题（「2026 年」）进年份视图，
 * 选完年份自动退到月份视图，选完月份退到日视图 —— 和系统日历的操作路径一致。
 */
const mode = ref<'day' | 'month' | 'year'>('day')

/**
 * 年份视图一屏显示 12 年，按 3×4 排列。
 * 窗口以当前显示年份为中心（前后各 6 年），这样当前年一定落在屏幕中间，
 * 不用翻页就能看到；左右箭头一次翻 12 年。
 */
const YEAR_PAGE = 12
/** 年份窗口的起始年 */
const yearBase = ref(0)

/** 进入年份视图时，把窗口对齐到当前年居中 */
function centerYearWindow(y: number): void {
  yearBase.value = y - Math.floor(YEAR_PAGE / 2)
}

const years = computed(() =>
  Array.from({ length: YEAR_PAGE }, (_, i) => yearBase.value + i)
)

/** 月份视图的 12 个格子 */
const MONTHS = ['1 月', '2 月', '3 月', '4 月', '5 月', '6 月', '7 月', '8 月', '9 月', '10 月', '11 月', '12 月']

/** 标题文案：日视图显示年月，月视图显示年，年视图显示年份区间 */
const titleText = computed(() => {
  const { y, m } = view.value
  if (mode.value === 'year') return `${yearBase.value} — ${yearBase.value + YEAR_PAGE - 1}`
  if (mode.value === 'month') return `${y} 年`
  return `${y} 年 ${m + 1} 月`
})

/** 点标题：日 → 月 → 年，年视图再点退回日 */
function cycleMode(): void {
  if (mode.value === 'day') {
    mode.value = 'month'
  } else if (mode.value === 'month') {
    centerYearWindow(view.value.y)
    mode.value = 'year'
  } else {
    mode.value = 'day'
  }
}

/** 月视图选月：定下月份后退回日视图 */
function pickMonth(m: number): void {
  view.value = { y: view.value.y, m }
  mode.value = 'day'
}

/** 年视图选年：定下年份后退回月视图，让用户接着选月 */
function pickYear(y: number): void {
  view.value = { y, m: view.value.m }
  mode.value = 'month'
}

/** 面板头部左右箭头：按当前视图翻月 / 翻年 / 翻 12 年 */
function step(dir: -1 | 1): void {
  if (mode.value === 'year') {
    yearBase.value += dir * YEAR_PAGE
    return
  }
  if (mode.value === 'month') {
    view.value = { y: view.value.y + dir, m: view.value.m }
    return
  }
  const { y, m } = view.value
  const d = new Date(y, m + dir, 1)
  view.value = { y: d.getFullYear(), m: d.getMonth() }
}

/** 今天的年 / 月，用来在月视图、年视图里做「当前」标记 */
const todayY = computed(() => today().getFullYear())
const todayM = computed(() => today().getMonth())

/**
 * 当月格子：前面补上个月的尾部日期凑满整周（周一起始），
 * 一共 6 行 42 格，月份切换时高度不跳动。
 */
const cells = computed(() => {
  const { y, m } = view.value
  const first = new Date(y, m, 1)
  // getDay(): 周日 0 … 周六 6，换算成周一起始的偏移
  const lead = (first.getDay() + 6) % 7
  const start = new Date(y, m, 1 - lead)
  const list: { key: string; day: number; date: Date; outside: boolean }[] = []
  for (let i = 0; i < 42; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
    list.push({
      key: fmt(d),
      day: d.getDate(),
      date: d,
      outside: d.getMonth() !== m
    })
  }
  return list
})

const todayKey = computed(() => fmt(today()))
const selectedKey = computed(() => (selected.value ? fmt(selected.value) : ''))

/** 控件上显示的文案：2026-12-07 周一 */
const display = computed(() => {
  const d = selected.value
  if (!d) return ''
  const w = WEEK[(d.getDay() + 6) % 7]
  return `${fmt(d)} 周${w}`
})

/** 定位弹层：宽度固定，下方放不下就翻到上方 */
function place(): void {
  const el = btn.value
  if (!el) return
  const r = el.getBoundingClientRect()
  const width = 236
  const h = panel.value?.offsetHeight ?? 280
  const below = r.bottom + 6
  const flip = below + h > window.innerHeight - 8
  pos.value = {
    width,
    left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)),
    top: flip ? Math.max(8, r.top - 6 - h) : below
  }
}

async function openPanel(): Promise<void> {
  if (props.disabled || props.readonly || open.value) return
  const base = selected.value ?? today()
  view.value = { y: base.getFullYear(), m: base.getMonth() }
  // 每次打开都从日视图开始，不记住上次停在哪一级
  mode.value = 'day'
  open.value = true
  await nextTick()
  place()
}

function closePanel(refocus = false): void {
  if (!open.value) return
  open.value = false
  if (refocus) btn.value?.focus()
}

function pick(d: Date): void {
  emit('update:modelValue', fmt(d))
  closePanel(true)
}

/** 清空：只在不允许为空时由调用方自己兜底 */
function clear(): void {
  emit('update:modelValue', '')
  closePanel(true)
}

/** 键盘：Esc 收起；年视图里 Esc 先退回月视图，月视图退回日视图 */
function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    if (open.value && mode.value !== 'day') {
      mode.value = mode.value === 'year' ? 'month' : 'day'
      return
    }
    return closePanel()
  }
  if (!open.value && ['Enter', ' ', 'ArrowDown'].includes(e.key)) {
    e.preventDefault()
    void openPanel()
  }
}

/** 点控件和弹层以外的地方收起 */
function onPointerDown(e: PointerEvent): void {
  if (!open.value) return
  const t = e.target as Node
  if (btn.value?.contains(t) || panel.value?.contains(t)) return
  closePanel()
}

// 弹层是 fixed 定位，不会跟着内容滚，滚动/缩放/失焦时直接收起
function onScroll(): void {
  closePanel()
}

document.addEventListener('pointerdown', onPointerDown)
window.addEventListener('scroll', onScroll, true)
window.addEventListener('resize', onScroll)
window.addEventListener('blur', onScroll)

onUnmounted(() => {
  document.removeEventListener('pointerdown', onPointerDown)
  window.removeEventListener('scroll', onScroll, true)
  window.removeEventListener('resize', onScroll)
  window.removeEventListener('blur', onScroll)
})

// 外部改了值（比如绑定目标后自动取目标日期）时，面板跳到新的月份
watch(
  () => props.modelValue,
  (v) => {
    const d = parse(v)
    if (d) view.value = { y: d.getFullYear(), m: d.getMonth() }
  }
)
</script>

<template>
  <div class="dp">
    <button
      ref="btn"
      type="button"
      class="dp-btn"
      :class="{ open, empty: !display, ro: readonly, sm: size === 'sm' }"
      :disabled="disabled"
      :data-tip="readonly && readonlyTip ? readonlyTip : null"
      :aria-readonly="readonly || undefined"
      aria-haspopup="dialog"
      :aria-expanded="open"
      @click="open ? closePanel() : openPanel()"
      @keydown="onKeydown"
    >
      <span class="dp-label">{{ display || placeholder }}</span>
      <svg class="dp-ico" width="13" height="13" viewBox="0 0 16 16" fill="none">
        <rect x="2.2" y="3.4" width="11.6" height="10.4" rx="1.6" stroke="currentColor" stroke-width="1.2" />
        <path d="M2.2 6.6h11.6M5.4 1.9v2.6M10.6 1.9v2.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
      </svg>
    </button>

    <Teleport to="body">
      <div
        v-if="open"
        ref="panel"
        class="dp-panel"
        role="dialog"
        :style="{ left: `${pos.left}px`, top: `${pos.top}px`, width: `${pos.width}px` }"
      >
        <div class="dp-head">
          <button type="button" class="dp-nav" data-tip="上一页" aria-label="上一页" @click="step(-1)">
            <svg width="6" height="10" viewBox="0 0 6 10" fill="none">
              <path d="M5 1L1 5l4 4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
          <button type="button" class="dp-title" :class="{ link: mode !== 'year' }" @click="cycleMode">
            {{ titleText }}
            <svg
              v-if="mode !== 'year'"
              class="dp-title-caret"
              width="8"
              height="5"
              viewBox="0 0 8 5"
              fill="none"
            >
              <path d="M1 1l3 3 3-3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
          <button type="button" class="dp-nav" data-tip="下一页" aria-label="下一页" @click="step(1)">
            <svg width="6" height="10" viewBox="0 0 6 10" fill="none">
              <path d="M1 1l4 4-4 4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
        </div>

        <!-- 日视图 -->
        <template v-if="mode === 'day'">
          <div class="dp-week">
            <span v-for="w in WEEK" :key="w">{{ w }}</span>
          </div>

          <div class="dp-grid">
            <button
              v-for="c in cells"
              :key="c.key"
              type="button"
              class="dp-day"
              :class="{
                outside: c.outside,
                today: c.key === todayKey,
                picked: c.key === selectedKey
              }"
              @click="pick(c.date)"
            >
              {{ c.day }}
            </button>
          </div>
        </template>

        <!-- 月份视图 -->
        <div v-else-if="mode === 'month'" class="dp-grid dp-grid-month">
          <button
            v-for="(label, i) in MONTHS"
            :key="label"
            type="button"
            class="dp-cell"
            :class="{
              today: view.y === todayY && i === todayM,
              picked: selected && view.y === selected.getFullYear() && i === selected.getMonth()
            }"
            @click="pickMonth(i)"
          >
            {{ label }}
          </button>
        </div>

        <!-- 年份视图 -->
        <div v-else class="dp-grid dp-grid-month">
          <button
            v-for="y in years"
            :key="y"
            type="button"
            class="dp-cell"
            :class="{
              today: y === todayY,
              picked: selected && y === selected.getFullYear()
            }"
            @click="pickYear(y)"
          >
            {{ y }}
          </button>
        </div>

        <div class="dp-foot">
          <button type="button" class="dp-act" @click="pick(today())">今天</button>
          <button v-if="selected" type="button" class="dp-act" @click="clear">清空</button>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.dp {
  display: inline-flex;
  width: 100%;
}

/* 收起态：和 .o-input 完全一致，放进表单行里不显突兀 */
.dp-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 36px;
  padding: 0 10px 0 11px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.14s;
}

.dp-btn:hover:not(:disabled) {
  border-color: var(--ink-3);
}

.dp-btn.open,
.dp-btn:focus-visible {
  outline: none;
  border-color: var(--ink-3);
}

.dp-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

/* 只读（值来自别处，如倒数日绑定目标）：保持正常文字颜色，
   只把边框和日历图标压淡，鼠标显示「不可点」，不让人误以为表单坏了 */
.dp-btn.ro:not(:disabled) {
  border-style: dashed;
  border-color: var(--line);
  cursor: default;
}

.dp-btn.ro:not(:disabled):hover {
  border-color: var(--line);
}

.dp-btn.ro:not(:disabled) .dp-ico {
  opacity: 0.4;
}

/* 紧凑尺寸：详情卡片等地方用，高度和字号各降一档 */
.dp-btn.sm {
  height: 30px;
  padding: 0 8px 0 9px;
  font-size: 12.5px;
}

.dp-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dp-btn.empty .dp-label {
  color: var(--ink-4);
}

.dp-ico {
  flex-shrink: 0;
  color: var(--ink-4);
}

/* 弹层：对齐 .sel-menu 的描边与阴影 */
.dp-panel {
  position: fixed;
  z-index: 350;
  padding: 8px 8px 4px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(10, 15, 22, 0.12), 0 2px 6px rgba(10, 15, 22, 0.06);
}

.dp-head {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 2px 8px;
}

.dp-title {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  flex: 1;
  height: 24px;
  padding: 0 6px;
  border: none;
  border-radius: 5px;
  background: transparent;
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
  letter-spacing: 0.01em;
  cursor: pointer;
  transition: background 0.12s;
}

.dp-title:hover {
  background: var(--hover);
}

/* 年份区间那级不给箭头：点它只是退回日视图，不算「展开」 */
.dp-title-caret {
  flex-shrink: 0;
  color: var(--ink-4);
}

.dp-nav {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  flex-shrink: 0;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--ink-3);
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
}

.dp-nav:hover {
  background: var(--hover);
  color: var(--ink);
}

.dp-week,
.dp-grid {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
}

.dp-week {
  padding-bottom: 4px;
  border-bottom: 1px solid var(--line-soft);
  margin-bottom: 4px;
}

.dp-week span {
  text-align: center;
  font-family: var(--font-mono);
  font-size: 9.5px;
  color: var(--ink-4);
  letter-spacing: 0.04em;
}

.dp-day {
  height: 28px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--ink-2);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
}

.dp-day:hover {
  background: var(--hover);
  color: var(--ink);
}

/* 非本月的日期：淡一档，但仍可点，方便跨月连续选 */
.dp-day.outside {
  color: var(--ink-4);
}

/* 今天：只描一圈，不抢选中态 */
.dp-day.today {
  box-shadow: inset 0 0 0 1px var(--line);
}

/* 选中：反白填充，和 .o-btn.dark 一致 */
.dp-day.picked,
.dp-day.picked:hover {
  background: var(--ink);
  color: var(--paper);
  font-weight: 600;
}

/* ---------- 月份 / 年份视图 ----------
   3 列 4 行，高度和日视图的 6 行格子基本对齐，切视图时弹层不跳 */
.dp-grid-month {
  grid-template-columns: repeat(3, 1fr);
  gap: 2px;
  padding: 2px 0;
}

.dp-cell {
  height: 44px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--ink-2);
  font-family: var(--font-mono);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
}

.dp-cell:hover {
  background: var(--hover);
  color: var(--ink);
}

/* 当前月 / 当前年：只描一圈 */
.dp-cell.today {
  box-shadow: inset 0 0 0 1px var(--line);
}

.dp-cell.picked,
.dp-cell.picked:hover {
  background: var(--ink);
  color: var(--paper);
  font-weight: 600;
}

.dp-foot {
  display: flex;
  gap: 6px;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--line-soft);
}

.dp-act {
  height: 26px;
  padding: 0 8px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--ink-3);
  font-family: var(--font-sans);
  font-size: 11.5px;
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
}

.dp-act:hover {
  background: var(--hover);
  color: var(--ink);
}
</style>
