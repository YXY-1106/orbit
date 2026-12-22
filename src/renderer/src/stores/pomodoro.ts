import { computed, reactive, ref } from 'vue'
import type {
  PomodoroData,
  PomodoroMode,
  PomodoroPipView,
  PomodoroRecord,
  PomodoroSettings,
  PomodoroState
} from '../../../shared/types'
import { findTask } from './tasks'

/**
 * 番茄钟计时核心。
 *
 * 计时基于绝对时间戳 endAt，而不是每秒 self-decrement：
 * 窗口最小化、系统休眠、切到别的模块时 setInterval 会被节流，
 * 用 Date.now() 差值才能做到"回来一看时间是对的"。
 * 到点后即使应用关过一次，重启也会补记这一次完成。
 */

export const MODE_LABEL: Record<PomodoroMode, string> = {
  focus: '专注',
  short: '短休息',
  long: '长休息'
}

const DEFAULT_SETTINGS: PomodoroSettings = {
  focus: 25,
  short: 5,
  long: 15,
  longEvery: 4,
  goal: 8,
  autoBreak: true,
  autoFocus: false,
  sound: true,
  notify: false
}

function defaultState(): PomodoroState {
  return {
    mode: 'focus',
    remaining: DEFAULT_SETTINGS.focus * 60000,
    running: false,
    endAt: null,
    completed: 0,
    taskId: '',
    taskLabel: ''
  }
}

function defaults(): PomodoroData {
  return { version: 1, settings: { ...DEFAULT_SETTINGS }, records: [], state: defaultState() }
}

export const pm = reactive<PomodoroData>(defaults())

/** 数据是否从磁盘读回来了：没读完之前不要启动计时 */
export const pmLoaded = ref(false)

/** 每秒自增一次，视图的 computed 依赖它做节流后的重绘 */
export const pmSecond = ref(0)

let audio: AudioContext | null = null
let timer = 0
let lastSecond = -1

/* ------------------------------------------------------------------
   读写
   ------------------------------------------------------------------ */

export async function loadPomodoro(): Promise<void> {
  try {
    const data = await window.orbit.pomodoro.load()
    pm.settings = data.settings
    pm.records = data.records
    pm.state = data.state
  } catch {
    // 读取失败也照常启动，用默认值，不让界面卡死
  }
  pmLoaded.value = true
  // 上次运行期间已经到点：补记一次完成
  if (pm.state.running && pm.state.endAt && Date.now() >= pm.state.endAt) {
    void complete()
  }
  startTimer()
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export async function savePomodoro(): Promise<void> {
  try {
    const saved = await window.orbit.pomodoro.save(
      plain({ version: pm.version, settings: pm.settings, records: pm.records, state: pm.state })
    )
    pm.settings = saved.settings
    pm.records = saved.records
    pm.state = saved.state
  } catch {
    // 落盘失败不影响计时继续跑
  }
}

/** 关窗前同步一次：异步 IPC 在页面卸载时可能来不及，这里不等待，仅尽力 */
export function flushPomodoro(): void {
  void savePomodoro()
}

/* ------------------------------------------------------------------
   时间工具
   ------------------------------------------------------------------ */

export function duration(mode: PomodoroMode): number {
  return (pm.settings[mode] || 25) * 60000
}

export function dayKey(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function todayKey(): string {
  return dayKey(Date.now())
}

export function fmt(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000))
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`
}

export function remaining(): number {
  const st = pm.state
  return st.running && st.endAt ? Math.max(0, st.endAt - Date.now()) : st.remaining
}

/* ------------------------------------------------------------------
   当前任务
   ------------------------------------------------------------------ */

export function currentTask(): string {
  if (pm.state.taskLabel) return pm.state.taskLabel
  if (pm.state.taskId) {
    const found = findTask(pm.state.taskId)
    if (found) return found.task.title
  }
  return '自由专注'
}

export function selectTask(id: string): void {
  pm.state.taskId = id
  pm.state.taskLabel = ''
  void savePomodoro()
}

export function setCustomTask(label: string): void {
  pm.state.taskLabel = label.trim()
  if (pm.state.taskLabel) pm.state.taskId = ''
  void savePomodoro()
}

/* ------------------------------------------------------------------
   计时控制
   ------------------------------------------------------------------ */

function unlockAudio(): void {
  if (!pm.settings.sound || audio) return
  try {
    audio = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)()
  } catch {
    audio = null
  }
  if (audio?.state === 'suspended') void audio.resume().catch(() => {})
}

export function start(): void {
  const st = pm.state
  if (st.running) return
  if (st.remaining <= 0) st.remaining = duration(st.mode)
  st.endAt = Date.now() + st.remaining
  st.running = true
  lastSecond = -1
  unlockAudio()
  void savePomodoro()
  syncPip()
}

export function pause(): void {
  const st = pm.state
  if (!st.running) return
  st.remaining = remaining()
  st.running = false
  st.endAt = null
  lastSecond = -1
  void savePomodoro()
  syncPip()
}

export function toggle(): void {
  if (pm.state.running) pause()
  else start()
}

export function reset(silent = false): void {
  const st = pm.state
  st.running = false
  st.endAt = null
  st.remaining = duration(st.mode)
  lastSecond = -1
  void savePomodoro()
  syncPip()
  if (!silent) notifyToast.value = '已重置当前计时'
}

export function setMode(mode: PomodoroMode, autoStart = false): void {
  if (!['focus', 'short', 'long'].includes(mode)) return
  const st = pm.state
  st.mode = mode
  st.running = false
  st.endAt = null
  st.remaining = duration(mode)
  lastSecond = -1
  if (autoStart) start()
  else {
    void savePomodoro()
    syncPip()
  }
}

/** 跳过：专注不计入统计，按当前轮次切到下一段 */
export function skip(): void {
  const st = pm.state
  if (st.mode === 'focus') {
    notifyToast.value = '已跳过本次专注，未计入统计'
    const next: PomodoroMode = st.completed % pm.settings.longEvery === pm.settings.longEvery - 1
      ? 'long'
      : 'short'
    setMode(next)
  } else {
    notifyToast.value = '已跳过休息'
    setMode('focus')
  }
}

async function complete(): Promise<void> {
  const st = pm.state
  const wasFocus = st.mode === 'focus'
  st.running = false
  st.endAt = null
  st.remaining = 0

  if (wasFocus) {
    const record: PomodoroRecord = {
      id: `p${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
      at: Date.now(),
      minutes: pm.settings.focus,
      task: currentTask(),
      // 记录绑定的任务 id：任务详情据此统计「已专注几个番茄」，自定义任务名时不写
      taskId: st.taskId || undefined
    }
    pm.records.unshift(record)
    if (pm.records.length > 1000) pm.records.length = 1000
    st.completed += 1
    const next: PomodoroMode = st.completed % pm.settings.longEvery === 0 ? 'long' : 'short'
    setMode(next, pm.settings.autoBreak)
    sendNotify('专注完成 🍅', `已完成 ${pm.settings.focus} 分钟 · ${MODE_LABEL[next]} ${pm.settings[next]} 分钟`)
    notifyToast.value = '完成一个番茄，休息一下'
  } else {
    setMode('focus', pm.settings.autoFocus)
    sendNotify('休息结束', '准备开始下一个番茄吧')
  }
  beep()
  void savePomodoro()
}

/** 两声短促的正弦提示音 */
function beep(): void {
  if (!pm.settings.sound || !audio) return
  try {
    for (const delay of [0, 180]) {
      const osc = audio.createOscillator()
      const gain = audio.createGain()
      osc.type = 'sine'
      osc.frequency.value = 880
      gain.gain.setValueAtTime(0.0001, audio.currentTime + delay / 1000)
      gain.gain.exponentialRampToValueAtTime(0.12, audio.currentTime + delay / 1000 + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + delay / 1000 + 0.16)
      osc.connect(gain)
      gain.connect(audio.destination)
      osc.start(audio.currentTime + delay / 1000)
      osc.stop(audio.currentTime + delay / 1000 + 0.18)
    }
  } catch {
    // 音频设备不可用时静默降级
  }
}

function sendNotify(title: string, body: string): void {
  if (!pm.settings.notify) return
  try {
    if (typeof Notification === 'undefined') return
    if (Notification.permission === 'granted') new Notification(title, { body })
    else if (Notification.permission === 'denied') return
    else void Notification.requestPermission().catch(() => {})
  } catch {
    // Electron 某些版本不支持 Notification 构造，提示音仍能兜底
  }
}

/** 轻量 toast：视图层 watch 这个 ref 显示 */
export const notifyToast = ref('')

export function requestNotifyPermission(): void {
  if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
    void Notification.requestPermission().catch(() => {})
  }
}

/* ------------------------------------------------------------------
   设置
   ------------------------------------------------------------------ */

/** 渲染层也夹一遍：主进程会兜底，但保存失败时内存里不该留非法值 */
const SETTING_RANGE: Partial<Record<keyof PomodoroSettings, [number, number]>> = {
  focus: [1, 180],
  short: [1, 60],
  long: [1, 90],
  longEvery: [2, 12],
  goal: [1, 24]
}

export function setSetting<K extends keyof PomodoroSettings>(key: K, value: PomodoroSettings[K]): void {
  const range = SETTING_RANGE[key]
  const next = range && typeof value === 'number'
    ? (Math.max(range[0], Math.min(range[1], Math.round(value))) as PomodoroSettings[K])
    : value
  pm.settings[key] = next
  // 改的是当前模式的时长且没在跑：立刻重置剩余时间，让圆环和设置对得上
  if (!pm.state.running && ['focus', 'short', 'long'].includes(key) && key === pm.state.mode) {
    pm.state.remaining = duration(pm.state.mode)
  }
  void savePomodoro()
  syncPip()
}

export function clearRecords(): void {
  pm.records = []
  pm.state.completed = 0
  void savePomodoro()
}

/* ------------------------------------------------------------------
   统计
   ------------------------------------------------------------------ */

export const todayRecords = computed(() => pm.records.filter((r) => dayKey(r.at) === todayKey()))

export const todayMinutes = computed(() =>
  todayRecords.value.reduce((n, r) => n + Number(r.minutes || 0), 0)
)

/** 连续专注天数：今天没做就从昨天开始数，避免一大早显示 0 让人误以为断了 */
export const streak = computed(() => {
  const have = new Set(pm.records.map((r) => dayKey(r.at)))
  let n = 0
  const d = new Date()
  d.setHours(12, 0, 0, 0)
  if (!have.has(dayKey(d.getTime()))) d.setDate(d.getDate() - 1)
  while (have.has(dayKey(d.getTime()))) {
    n += 1
    d.setDate(d.getDate() - 1)
  }
  return n
})

export interface WeekDay {
  key: string
  label: string
  count: number
  today: boolean
}

export const weekDays = computed<WeekDay[]>(() => {
  const days: WeekDay[] = []
  for (let i = 6; i >= 0; i--) {
    const d = new Date()
    d.setHours(12, 0, 0, 0)
    d.setDate(d.getDate() - i)
    const key = dayKey(d.getTime())
    days.push({
      key,
      label: ['日', '一', '二', '三', '四', '五', '六'][d.getDay()],
      count: pm.records.filter((r) => dayKey(r.at) === key).length,
      today: i === 0
    })
  }
  return days
})

/* ------------------------------------------------------------------
   计时循环 / 小窗同步
   ------------------------------------------------------------------ */

function pipView(): PomodoroPipView {
  const left = remaining()
  const total = duration(pm.state.mode)
  const ratio = Math.max(0, Math.min(1, left / total))
  const mode = pm.state.mode
  return {
    mode,
    modeLabel: MODE_LABEL[mode],
    time: fmt(left),
    task: currentTask(),
    progress: (1 - ratio) * 100,
    remainingRatio: ratio,
    running: pm.state.running,
    label: pm.state.running ? `${MODE_LABEL[mode]}中` : '已暂停',
    phase:
      mode === 'focus'
        ? `第 ${(pm.state.completed % pm.settings.longEvery) + 1} / ${pm.settings.longEvery} 个番茄`
        : `当前为${MODE_LABEL[mode]} · 之后回到专注`,
    toggleLabel: pm.state.running
      ? '暂停'
      : left < total && left > 0
        ? '继续'
        : mode === 'focus'
          ? '开始专注'
          : '开始休息',
    dots: {
      count: pm.settings.longEvery,
      done: mode === 'long' ? pm.settings.longEvery : pm.state.completed % pm.settings.longEvery
    }
  }
}

export function syncPip(): void {
  void window.orbit.pomodoro.syncPip(pipView())
}

function tick(): void {
  if (!pmLoaded.value || !pm.state.running) return
  const left = remaining()
  pm.state.remaining = left
  const sec = Math.ceil(left / 1000)
  if (sec !== lastSecond) {
    lastSecond = sec
    pmSecond.value += 1
    syncPip()
  }
  if (left <= 0) void complete()
}

function startTimer(): void {
  if (timer) return
  timer = window.setInterval(tick, 250)
  document.addEventListener('visibilitychange', onVisible)
}

function onVisible(): void {
  if (!document.hidden) tick()
}

/** 监听小窗控制指令（App.vue 挂载时订阅，卸载时退订） */
export function handlePipAction(action: 'toggle' | 'reset' | 'skip'): void {
  if (action === 'toggle') toggle()
  else if (action === 'reset') reset()
  else if (action === 'skip') skip()
}
