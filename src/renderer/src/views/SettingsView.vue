<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'

/** 版本号与构建日期由构建期从 package.json 注入，改版本只需改 package.json */
const appVersion = __APP_VERSION__
const buildDate = __BUILD_DATE__

/** 左侧导航：一项对应一块独立面板，不再把所有设置堆在一页里滚动定位 */
interface SettingsPane {
  group: string
  key: string
  label: string
  title: string
  desc: string
}

const PANES: SettingsPane[] = [
  { group: '应用', key: 'general', label: '通用', title: '通用',
    desc: '启动行为、主题与默认工作区位置。' },
  { group: '应用', key: 'shortcuts', label: '快捷键', title: '快捷键',
    desc: '常用操作的按键，点一下就能改，改完立即生效。' },
  { group: '应用', key: 'window', label: '窗口与小窗', title: '窗口与小窗',
    desc: '透明度和置顶层级影响桌面上的置顶小窗。' },
  { group: '应用', key: 'external', label: 'AI 与外部工具', title: 'AI 与外部工具',
    desc: '让外部工具读懂这个工作区的约定。' },
  { group: '工作区', key: 'appearance', label: '外观与排版', title: '外观与排版',
    desc: '跟着工作区文件夹走，存放在 .orbit/config.json，换电脑也在。' },
  { group: '工作区', key: 'editor', label: '编辑器', title: '编辑器',
    desc: '字体、行号、自动换行与自动保存等编辑习惯。' },
  { group: '工作区', key: 'codeblock', label: '代码块', title: '代码块',
    desc: '围栏代码的行号、默认语言、缩进与长行换行。' },
  { group: '工作区', key: 'data', label: '文件与数据', title: '文件与数据',
    desc: '附件目录、回收目录与全文搜索索引。' },
  { group: '关于', key: 'about', label: '版本与数据', title: '版本与数据',
    desc: '应用版本、在线更新与本地数据。' },
]

const GROUPS = Array.from(new Set(PANES.map(p => p.group))).map(name => ({
  name,
  items: PANES.filter(p => p.group === name),
}))

const emit = defineEmits<{ (e: 'close'): void }>()
const activePane = ref(PANES[0].key)
const contentEl = ref<HTMLElement | null>(null)
const activeMeta = computed(() => PANES.find(p => p.key === activePane.value) ?? PANES[0])

function selectPane(key: string) {
  if (!PANES.some(p => p.key === key)) return
  activePane.value = key
  contentEl.value?.scrollTo({ top: 0 })
}

function closeSettings() {
  emit('close')
}
import type { AppSettings, AutoLaunchState, FileAssocState } from '../../../preload'
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDING_ACTIONS,
  KEYBINDING_META,
  KEY_GROUP_LABEL,
  KEY_GROUP_ORDER,
  findConflict,
  formatKeys,
  hasRealKey,
  isBindingChanged,
  keyLabel,
  keyNameFromEventKey,
  normalizeKeys,
  type KeybindingAction
} from '../../../shared/keybindings'
import {
  blockKeymap,
  keymap,
  resetAllBindings,
  resetBinding,
  setBinding
} from '../composables/useKeymap'
import { setAutosaveDelay, setWorkspaceConfig, workspace } from '../composables/useWorkspace'
import { applyDefaultMode, notes } from '../stores/notes'
import type {
  WorkspaceAttachmentOpenMode,
  WorkspaceCodeLang,
  WorkspaceConfig,
  WorkspaceDefaultMode,
  WorkspaceDensity,
  WorkspaceImageDir,
  WorkspaceMonofont
} from '../../../shared/types'
import Select from '../components/Select.vue'
import {
  hasUpdateBadge,
  initAppUpdate,
  manualCheckUpdate,
  openReleasePage,
  skipUpdateVersion,
  startUpdateDownload,
  unskipUpdateVersion,
  updateSettings,
  updateState
} from '../composables/useAppUpdate'
import { flushSessionSync } from '../composables/useSession'
import { flushPersist as flushTasksPersist } from '../stores/tasks'
import { flushPomodoro } from '../stores/pomodoro'

const settings = ref<AppSettings>({
  closeBehavior: 'quit',
  sidebarCollapsed: false,
  sidebarWidth: 240,
  noteTreeWidth: 262,
  noteOutlineWidth: 200,
  recentWorkspaces: [],
  lastWorkspace: null,
  skipWorkspacePrompt: false,
  defaultWorkspaceDir: '',
  startupPage: 'restore',
  lastSession: null,
  theme: 'light',
  rememberWindowPos: true,
  windowBounds: null,
  sidebarDefaultExpanded: true,
  windowOpacity: 85,
  windowLevel: 'alwaysOnTop',
  autoLaunch: false,
  zoomLevel: 0,
  taskReminder: { enabled: false, time: '09:00' },
  update: { autoCheck: true, skippedVersion: null },
  keybindings: { ...DEFAULT_KEYBINDINGS },
})

/** 开机自启的系统真实状态：决定开关下方显示什么说明 */
const autoLaunchState = ref<AutoLaunchState>({ supported: true, enabled: false, tip: '' })

/** 文件关联（系统「打开方式」）的真实状态：同样查系统，不读本地配置 */
const fileAssocState = ref<FileAssocState>({ supported: true, registered: false, tip: '' })

let offChanged: (() => void) | null = null
/** 设置页自己吃键盘：打开期间把全局快捷键挂起，录制时也不会误触发别的动作 */
let releaseKeys: (() => void) | null = null

onMounted(async () => {
  settings.value = await window.orbit.settings.get()
  await refreshAutoLaunchState()
  await refreshFileAssoc()
  offChanged = window.orbit.settings.onChanged((s) => {
    settings.value = s
  })
  // 启动时把已保存的主题应用到 DOM
  applyTheme(settings.value.theme)
  releaseKeys = blockKeymap()
  // 捕获阶段：录制要抢在输入框、面板自己的 keydown 之前
  window.addEventListener('keydown', onRecordKeydown, true)
  document.addEventListener('keydown', onSettingsKeydown)
})

onUnmounted(() => {
  offChanged?.()
  releaseKeys?.()
  releaseKeys = null
  window.removeEventListener('keydown', onRecordKeydown, true)
  document.removeEventListener('keydown', onSettingsKeydown)
  window.clearTimeout(toastTimer)
  window.clearTimeout(kbResetTimer)
})

/** Esc 关设置；正在录制快捷键时交给录制流程自己取消 */
function onSettingsKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || kbRecording.value) return
  closeSettings()
}

/** 通用保存函数：所有设置项都走这里，选了就立即存 */
async function save(patch: Partial<AppSettings>) {
  settings.value = await window.orbit.settings.set(patch)
}

/** 读取系统启动项的真实状态；开发模式下会给出「打包后生效」的提示 */
async function refreshAutoLaunchState(): Promise<void> {
  autoLaunchState.value = await window.orbit.settings.autoLaunchState()
}

/**
 * 开机自启：主进程写系统登录项失败会抛错，这里保持开关原状并提示，
 * 不让界面显示「开」但系统里其实没生效。
 */
async function toggleAutoLaunch(): Promise<void> {
  // 已支持的系统上以系统启动项的真实状态为准，避免系统里被手动关掉后界面还显示「开」
  const current = autoLaunchState.value.supported
    ? autoLaunchState.value.enabled
    : settings.value.autoLaunch
  const next = !current
  try {
    await save({ autoLaunch: next })
    await refreshAutoLaunchState()
  } catch (err) {
    console.warn('设置开机自启失败', err)
    showToast('设置开机自启失败，请检查系统权限')
    await refreshAutoLaunchState()
  }
}

/** 读取「打开方式」的真实状态 */
async function refreshFileAssoc(): Promise<void> {
  fileAssocState.value = await window.orbit.app.fileAssoc.state()
}

/**
 * 开关「打开方式」：主进程写注册表失败会抛错，这里提示并回读真实状态，
 * 不让开关显示「开」而系统里其实没写进去。
 */
async function toggleFileAssoc(): Promise<void> {
  if (!fileAssocState.value.supported) {
    showToast(fileAssocState.value.tip)
    return
  }
  const next = !fileAssocState.value.registered
  try {
    fileAssocState.value = await window.orbit.app.fileAssoc.set(next)
    showToast(next ? '已加入 .md 的「打开方式」' : '已从「打开方式」移除')
  } catch (err) {
    console.warn('设置文件关联失败', err)
    showToast('设置失败，请检查系统权限')
    await refreshFileAssoc()
  }
}

/** 应用主题到 DOM，通过 HTML 根元素的 data-theme 属性切换 CSS 变量 */
function applyTheme(theme: string) {
  if (theme === 'dark') {
    document.documentElement.setAttribute('data-theme', 'dark')
  } else {
    document.documentElement.removeAttribute('data-theme')
  }
}

// 主题变更时实时应用
watch(() => settings.value.theme, applyTheme)

/** 步进器：修改并立即保存 */
async function changeWindowOpacity(delta: number) {
  const next = Math.min(100, Math.max(0, settings.value.windowOpacity + delta))
  if (next === settings.value.windowOpacity) return
  await save({ windowOpacity: next })
}

/** 自动保存延迟（工作区设置，走 workspace API） */
async function changeAutosave(delta: number) {
  if (!workspace.root) return
  const next = Math.min(30, Math.max(1, workspace.config.autosaveDelaySec + delta))
  if (next === workspace.config.autosaveDelaySec) return
  await setAutosaveDelay(next)
}

async function pickDefaultDir() {
  const dir = await window.orbit.workspace.pickDirectory()
  if (!dir) return
  await save({ defaultWorkspaceDir: dir })
}

/* ------------------------------------------------------------------
   工作区设置：外观与排版 / 编辑器
   读写 .orbit/config.json，主进程落盘后广播；改完立即作用到当前窗口。
   ------------------------------------------------------------------ */
const hasWorkspace = computed(() => !!workspace.root)

const NUMBER_RANGES = {
  bodyFontSize: { min: 12, max: 20, step: 1 },
  lineHeight: { min: 1.2, max: 2.4, step: 0.1 },
  editFontSize: { min: 11, max: 20, step: 1 },
  tabWidth: { min: 1, max: 8, step: 1 },
  codeIndentWidth: { min: 1, max: 8, step: 1 }
} as const

type NumberKey = keyof typeof NUMBER_RANGES

async function changeConfig(patch: Partial<WorkspaceConfig>): Promise<void> {
  if (!workspace.root) {
    showToast('请先打开一个工作区')
    return
  }
  try {
    await setWorkspaceConfig(patch)
  } catch (err) {
    console.warn('保存工作区设置失败', err)
    showToast('保存失败，请重试')
  }
}

/** 步进器：范围与主进程清洗规则一致，到边界就禁用按钮 */
async function changeNumber(key: NumberKey, delta: number): Promise<void> {
  const range = NUMBER_RANGES[key]
  const current = workspace.config[key]
  const next = Math.min(range.max, Math.max(range.min, current + delta))
  const rounded = Math.round(next * 10) / 10
  if (rounded === current) return
  await changeConfig({ [key]: rounded } as Partial<WorkspaceConfig>)
}

function numberDisabled(key: NumberKey, delta: number): boolean {
  const range = NUMBER_RANGES[key]
  const value = workspace.config[key] + delta
  return !hasWorkspace.value || value < range.min || value > range.max
}

async function toggleConfig(
  key: 'showLineNumbers' | 'autoWrap' | 'syncScroll' | 'codeShowLineNumbers' | 'codeWrap'
): Promise<void> {
  await changeConfig({ [key]: !workspace.config[key] } as Partial<WorkspaceConfig>)
}

async function setDensity(value: string): Promise<void> {
  await changeConfig({ density: value as WorkspaceDensity })
}

async function setMonofont(value: string): Promise<void> {
  await changeConfig({ monofont: value as WorkspaceMonofont })
}

async function setDefaultMode(value: string): Promise<void> {
  await changeConfig({ defaultMode: value as WorkspaceDefaultMode })
  // 没开笔记时才立刻切视图；已经打开的笔记保留用户当前选的模式
  if (!notes.tabs.length) await applyDefaultMode()
}

async function setCodeDefaultLang(value: string): Promise<void> {
  await changeConfig({ codeDefaultLang: value as WorkspaceCodeLang })
}

/** 附件打开方式：与笔记里确认框的「记住这次选择」共用同一份配置 */
async function setAttachmentOpenMode(value: string): Promise<void> {
  await changeConfig({ attachmentOpenMode: value as WorkspaceAttachmentOpenMode })
}

async function setImageDir(value: string): Promise<void> {
  await changeConfig({ imageDir: value as WorkspaceImageDir })
}

async function changeRecycleKeepDays(delta: number): Promise<void> {
  const next = Math.min(365, Math.max(1, workspace.config.recycleKeepDays + delta))
  if (next === workspace.config.recycleKeepDays) return
  await changeConfig({ recycleKeepDays: next })
}

/* ------------------------------------------------------------------
   快捷键
   一行一条命令，点右侧键帽就地录制：按下组合即保存，Backspace 清除，
   Esc 取消。键位真源在 composables/useKeymap，改完立刻生效。
   ------------------------------------------------------------------ */
const kbQuery = ref('')
const kbRecording = ref<KeybindingAction | null>(null)
const kbDraft = ref<string[]>([])
const kbError = ref('')
/** 「全部重置」点一次先变成确认，3 秒内再点才真的重置 */
const kbResetArmed = ref(false)
let kbResetTimer = 0

const toastText = ref('')
let toastTimer = 0

function showToast(message: string) {
  toastText.value = message
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (toastText.value = ''), 2400)
}

/** 按分组整理后的行；搜索时按名称、说明、键位一起匹配 */
const kbGroups = computed(() => {
  const q = kbQuery.value.trim().toLowerCase()
  const rows = KEYBINDING_ACTIONS.map((action) => ({
    action,
    meta: KEYBINDING_META[action],
    keys: keymap.bindings[action] ?? []
  })).filter((row) => {
    if (!q) return true
    const hay = [
      row.meta.name,
      row.meta.desc ?? '',
      KEY_GROUP_LABEL[row.meta.group],
      formatKeys(row.keys)
    ]
      .join(' ')
      .toLowerCase()
    return hay.includes(q)
  })

  return KEY_GROUP_ORDER.map((group) => ({
    key: group,
    label: KEY_GROUP_LABEL[group],
    rows: rows.filter((row) => row.meta.group === group)
  })).filter((group) => group.rows.length > 0)
})

function beginRecord(action: KeybindingAction) {
  if (KEYBINDING_META[action].fixed) return
  kbRecording.value = action
  kbDraft.value = []
  kbError.value = ''
}

function cancelRecord() {
  kbRecording.value = null
  kbDraft.value = []
  kbError.value = ''
}

/** 录制：按下即保存，不需要再点确认 */
async function onRecordKeydown(e: KeyboardEvent) {
  const action = kbRecording.value
  if (!action) return
  e.preventDefault()
  e.stopPropagation()

  if (e.key === 'Escape') {
    cancelRecord()
    return
  }
  // Backspace / Delete 清除绑定，行内留一个「—」
  if (e.key === 'Backspace' || e.key === 'Delete') {
    await setBinding(action, [])
    cancelRecord()
    showToast('已清除快捷键')
    return
  }

  const keys: string[] = []
  if (e.ctrlKey) keys.push('Ctrl')
  if (e.shiftKey) keys.push('Shift')
  if (e.altKey) keys.push('Alt')
  if (e.metaKey) keys.push('Cmd')
  const key = keyNameFromEventKey(e.key)
  if (key) keys.push(key)
  // '=' 与 '+' 归一（Shift 只是打加号的手段），存盘与显示都按 Ctrl+= 处理
  const normalized = normalizeKeys(keys)
  kbDraft.value = normalized

  if (!hasRealKey(normalized)) {
    kbError.value = '还要再按一个字母、数字或功能键'
    return
  }

  const conflict = findConflict(keymap.bindings, normalized, KEYBINDING_META[action].scope, action)
  if (conflict) {
    kbError.value = `与「${KEYBINDING_META[conflict].name}」冲突，请换一个`
    return
  }

  try {
    await setBinding(action, normalized)
  } catch (err) {
    console.warn('保存快捷键失败', err)
    kbError.value = '保存失败，请重试'
    return
  }
  cancelRecord()
  showToast(`已保存：${formatKeys(normalized)}`)
}

async function resetRow(action: KeybindingAction) {
  await resetBinding(action)
  showToast(`「${KEYBINDING_META[action].name}」已恢复默认`)
}

async function resetAll() {
  if (!kbResetArmed.value) {
    kbResetArmed.value = true
    window.clearTimeout(kbResetTimer)
    kbResetTimer = window.setTimeout(() => (kbResetArmed.value = false), 3000)
    return
  }
  window.clearTimeout(kbResetTimer)
  kbResetArmed.value = false
  await resetAllBindings()
  showToast('全部快捷键已恢复默认')
}

/** 行尾的「恢复默认」小按钮：没改过时占位隐藏，避免键帽左右跳动 */
function rowChanged(action: KeybindingAction): boolean {
  return isBindingChanged(keymap.bindings, action)
}

/** 文件与数据：搜索索引可从工作区文件完全重建 */
async function rebuildIndex() {
  const ok = await window.orbit.search.rebuild()
  showToast(ok ? '搜索索引已重建' : '重建失败：还没有打开工作区')
}

/** 通用 → 开发者工具：给找不到入口的用户一个可见的按钮 */
function openDevTools(): void {
  void window.orbit.app.toggleDevTools()
}

// ==================== 在线更新 ====================
initAppUpdate()

const manualChecking = ref(false)
const installBusy = ref(false)

const checkedTimeText = computed(() => {
  if (!updateState.checkedAt) return ''
  const d = new Date(updateState.checkedAt)
  if (Number.isNaN(d.getTime())) return ''
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
})

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return ''
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 设置页里展示的一句话更新状态 */
const updateStatusText = computed(() => {
  if (!updateState.supported && updateState.errorCode === 'DEV_MODE') {
    return '开发模式不支持在线更新，打包安装后可正常使用'
  }
  switch (updateState.status) {
    case 'checking':
      return '正在连接 GitHub 检查新版本…'
    case 'downloading':
      return `正在后台下载 v${updateState.latestVersion ?? ''}（${updateState.percent}%）${formatBytes(updateState.transferred) ? ` · ${formatBytes(updateState.transferred)} / ${formatBytes(updateState.total)}` : ''}`
    case 'downloaded':
      return `新版本 v${updateState.latestVersion} 已下载完成，可重启安装或退出时自动安装`
    case 'available':
      return updateSettings.skippedVersion === updateState.latestVersion
        ? `发现新版本 v${updateState.latestVersion}（已设为跳过自动更新）`
        : `发现新版本 v${updateState.latestVersion}，尚未下载`
    case 'not-available':
      return `已是最新版本${checkedTimeText.value ? ` · 上次检查 ${checkedTimeText.value}` : ''}`
    case 'error':
      return updateState.error || '检查更新失败，请稍后重试'
    default:
      return settings.value.update.autoCheck
        ? '已开启自动检查：启动后自动检查，新版本在后台静默下载'
        : '尚未检查过更新'
  }
})

function toggleAutoCheckUpdate(): void {
  void save({ update: { ...settings.value.update, autoCheck: !settings.value.update.autoCheck } })
}

async function checkUpdateFromSettings(): Promise<void> {
  if (manualChecking.value) return
  manualChecking.value = true
  try {
    const s = await manualCheckUpdate()
    if (!s.supported || s.errorCode === 'DEV_MODE') {
      showToast(s.error || '开发模式不支持在线更新')
    } else if (s.status === 'not-available') {
      showToast(`当前已是最新版本 v${s.currentVersion}`)
    } else if (s.status === 'downloading' || s.status === 'available') {
      showToast(`发现新版本 v${s.latestVersion}，${s.status === 'downloading' ? '已开始后台下载' : '可点击下载'}`)
    } else if (s.status === 'downloaded') {
      showToast(`新版本 v${s.latestVersion} 已下载完成`)
    } else if (s.status === 'error') {
      showToast(s.error || '检查更新失败，请稍后重试')
    }
  } finally {
    manualChecking.value = false
  }
}

async function restartInstallFromSettings(): Promise<void> {
  if (installBusy.value) return
  installBusy.value = true
  try {
    flushSessionSync()
    flushPomodoro()
    await flushTasksPersist()
  } catch {
    // 主进程关窗前还会再触发一次保存
  }
  await window.orbit.update.install()
  window.setTimeout(() => (installBusy.value = false), 3000)
}
</script>


<template>
  <!-- 设置弹窗：左侧按类型导航，右侧只显示当前面板；遮罩挂到 body，铺满整个窗口 -->
  <Teleport to="body">
  <div class="settings-overlay" @click.self="closeSettings">
    <div class="settings-panel">
      <aside class="settings-side">
        <div class="settings-side-title">设置</div>
        <nav class="settings-nav">
          <template v-for="group in GROUPS" :key="group.name">
            <div class="sm-group">{{ group.name }}</div>
            <button
              v-for="pane in group.items"
              :key="pane.key"
              class="sm-nav"
              :class="{ active: activePane === pane.key }"
              @click="selectPane(pane.key)"
            ><span>{{ pane.label }}</span><span v-if="pane.key === 'about' && hasUpdateBadge" class="sm-dot" aria-label="有可用更新"></span></button>
          </template>
        </nav>
        <div class="settings-side-foot">
          <span>应用级设置</span>
          <span>不写入笔记内容</span>
        </div>
      </aside>

      <div class="settings-main">
        <div class="settings-head">
          <div>
            <h2>{{ activeMeta.title }}</h2>
            <p>{{ activeMeta.desc }}</p>
          </div>
          <button class="settings-close" aria-label="关闭设置" @click="closeSettings">✕</button>
        </div>

        <div ref="contentEl" class="settings-content" :class="{ 'kb-content': activePane === 'shortcuts' }">
    <!-- 通用 -->
    <section v-if="activePane === 'general'" class="settings-pane">
    <div class="st-sec">
      <h2>通用</h2>

      <div class="srow">
        <div class="sk">启动时<div class="sd">打开应用后默认进入哪里</div></div>
        <div class="sv">
          <Select
            :model-value="settings.startupPage"
            :options="[
              { value: 'restore', label: '恢复上次打开的页面' },
              { value: 'dash',    label: '工作台' },
              { value: 'note',    label: '上次编辑的笔记' },
            ]"
            @update:model-value="save({ startupPage: $event as 'restore'|'dash'|'note' })"
          />
        </div>
      </div>

      <div class="srow">
        <div class="sk">开机自动启动<div class="sd">{{ autoLaunchState.tip || '登录系统后自动启动 Orbit' }}</div></div>
        <div class="sv">
          <div
            class="toggle"
            :class="{ on: autoLaunchState.supported ? autoLaunchState.enabled : settings.autoLaunch }"
            @click="toggleAutoLaunch"
          ></div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">关闭窗口时<div class="sd">点 ✕ 之后的行为；选托盘时窗口从任务栏收起，用托盘图标唤回</div></div>
        <div class="sv">
          <Select
            :model-value="settings.closeBehavior"
            :options="[
              { value: 'quit',     label: '退出应用' },
              { value: 'minimize', label: '最小化到托盘' },
            ]"
            @update:model-value="save({ closeBehavior: $event as 'quit'|'minimize' })"
          />
        </div>
      </div>

      <div class="srow">
        <div class="sk">记住窗口位置<div class="sd">下次打开恢复到相同位置与大小</div></div>
        <div class="sv">
          <div class="toggle" :class="{ on: settings.rememberWindowPos }"
            @click="save({ rememberWindowPos: !settings.rememberWindowPos })"></div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">侧栏默认展开<div class="sd">关闭则每次启动都是收起状态</div></div>
        <div class="sv">
          <div class="toggle" :class="{ on: settings.sidebarDefaultExpanded }"
            @click="save({ sidebarDefaultExpanded: !settings.sidebarDefaultExpanded })"></div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">主题</div>
        <div class="sv">
          <Select
            :model-value="settings.theme"
            :options="[
              { value: 'light', label: '浅色' },
              { value: 'dark',  label: '深色' },
            ]"
            @update:model-value="save({ theme: $event as 'light'|'dark' })"
          />
        </div>
      </div>

      <div class="srow">
        <div class="sk">默认工作区位置<div class="sd">新建的工作区默认放在这里</div></div>
        <div class="sv grow"><div class="pathbox">{{ settings.defaultWorkspaceDir || '(未设置)' }}</div></div>
        <button class="sbtn" @click="pickDefaultDir">更换</button>
      </div>

      <div class="srow">
        <div class="sk">开发者工具<div class="sd">调试界面用，快捷键 Ctrl + Shift + F12</div></div>
        <div class="sv grow"></div>
        <button class="sbtn" @click="openDevTools">打开</button>
      </div>
    </div>

    </section>

    <!-- 快捷键 -->
    <section v-if="activePane === 'shortcuts'" class="settings-pane kb-pane">
      <div class="kb-toolbar">
        <label class="kb-search">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="7" cy="7" r="4.4" stroke="currentColor" stroke-width="1.3" />
            <path d="M10.4 10.4L13.4 13.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
          </svg>
          <input v-model="kbQuery" type="text" placeholder="筛选命令" spellcheck="false" />
          <button v-if="kbQuery" class="kb-search-x" aria-label="清空筛选" @click="kbQuery = ''">✕</button>
        </label>
        <button
          class="sbtn"
          :class="{ 'kb-armed': kbResetArmed }"
          @click="resetAll"
        >{{ kbResetArmed ? '确认全部重置' : '全部重置' }}</button>
      </div>

      <p class="kb-tip" :class="{ err: !!kbError }">
        {{ kbError || '点击快捷键即可修改。按 Backspace 清除，按 Esc 取消。' }}
      </p>

      <div class="kb-groups">
        <div v-for="group in kbGroups" :key="group.key" class="kb-group">
          <div class="kb-group-title">{{ group.label }}</div>

          <div
            v-for="row in group.rows"
            :key="row.action"
            class="kb-item"
            :class="{ on: kbRecording === row.action }"
          >
            <div class="kb-item-text">
              <span class="kb-item-name">{{ row.meta.name }}</span>
              <span v-if="row.meta.desc" class="kb-item-desc">{{ row.meta.desc }}</span>
            </div>

            <button
              class="kb-key"
              :class="{
                recording: kbRecording === row.action,
                empty: !row.keys.length,
                fixed: row.meta.fixed
              }"
              :disabled="row.meta.fixed"
              :title="row.meta.fixed ? '鼠标组合，不可修改' : '点击修改'"
              @click="beginRecord(row.action)"
            >
              <template v-if="kbRecording === row.action">
                <span v-if="kbDraft.length" class="kb-draft">
                  <i v-for="k in kbDraft" :key="k">{{ keyLabel(k) }}</i>
                </span>
                <span v-else class="kb-ask">请按下按键…</span>
              </template>
              <template v-else-if="row.keys.length">
                <i v-for="k in row.keys" :key="k">{{ keyLabel(k) }}</i>
              </template>
              <template v-else>—</template>
            </button>

            <button
              v-if="!row.meta.fixed"
              class="kb-undo"
              :class="{ hidden: !rowChanged(row.action) }"
              title="恢复默认"
              aria-label="恢复默认"
              @click="resetRow(row.action)"
            >↺</button>
            <span v-else class="kb-undo hidden" />
          </div>
        </div>

        <p v-if="!kbGroups.length" class="kb-empty">没有匹配的命令，换个词试试。</p>
      </div>
    </section>

    <!-- 窗口与小窗 -->
    <section v-if="activePane === 'window'" class="settings-pane">
    <div class="st-sec">
      <h2>窗口与小窗<span class="chip">部分 v3.0</span></h2>

      <div class="srow">
        <div class="sk">小窗默认透明度<div class="sd">置顶小窗的初始透明度</div></div>
        <div class="sv">
          <div class="stepper">
            <button @click="changeWindowOpacity(-5)">−</button>
            <span class="val">{{ settings.windowOpacity }}</span>
            <button @click="changeWindowOpacity(5)">+</button>
          </div>
          <span style="font-size: 12px; color: var(--ink-3)">%</span>
        </div>
      </div>

      <div class="srow">
        <div class="sk">小窗置顶层级<div class="sd">决定能否盖住任务栏</div></div>
        <div class="sv">
          <Select
            :model-value="settings.windowLevel"
            :options="[
              { value: 'alwaysOnTop', label: '置顶（可盖任务栏）' },
              { value: 'normal',      label: '普通置顶' },
            ]"
            @update:model-value="save({ windowLevel: $event as 'alwaysOnTop'|'normal' })"
          />
        </div>
      </div>

      <div class="srow">
        <div class="sk">文件关联<div class="sd">{{ fileAssocState.tip }}</div></div>
        <div class="sv">
          <div class="toggle" :class="{ on: fileAssocState.registered, dim: !fileAssocState.supported }"
            @click="toggleFileAssoc"></div>
        </div>
      </div>
    </div>

    </section>

    <!-- AI 与外部工具 -->
    <section v-if="activePane === 'external'" class="settings-pane">
    <div class="st-sec">
      <h2>AI 与外部工具<span class="chip">v4.0</span></h2>

      <div class="srow">
        <div class="sk">AGENTS.md 说明书<div class="sd">供外部 AI 读取的目录与语法约定</div></div>
        <div class="sv">
          <button class="sbtn">生成 / 更新</button>
        </div>
      </div>

      <div class="srow">
        <div class="sk">MCP 服务<div class="sd">可选，不开启也不影响任何功能</div></div>
        <div class="sv"><div class="toggle dim"></div></div>
      </div>
    </div>

    </section>

    <!-- 外观与排版 -->
    <section v-if="activePane === 'appearance'" class="settings-pane">
    <div class="pane-intro">跟着工作区文件夹走，存放在 <code>.orbit/config.json</code>，换电脑也在。改动即时生效。</div>
    <div v-if="!hasWorkspace" class="no-ws-tip">当前未打开工作区，请先打开一个工作区再修改这些设置。</div>
    <div class="st-sec">
      <h2>外观与排版</h2>

      <div class="srow">
        <div class="sk">正文字号<div class="sd">实时预览与分屏阅读的字号</div></div>
        <div class="sv">
          <div class="stepper">
            <button :disabled="numberDisabled('bodyFontSize', -1)" @click="changeNumber('bodyFontSize', -1)">−</button>
            <span class="val">{{ workspace.config.bodyFontSize }}</span>
            <button :disabled="numberDisabled('bodyFontSize', 1)" @click="changeNumber('bodyFontSize', 1)">+</button>
          </div>
          <span style="font-size: 12px; color: var(--ink-3)">px</span>
        </div>
      </div>

      <div class="srow">
        <div class="sk">行高<div class="sd">正文与源码共用</div></div>
        <div class="sv">
          <div class="stepper">
            <button :disabled="numberDisabled('lineHeight', -0.1)" @click="changeNumber('lineHeight', -0.1)">−</button>
            <span class="val">{{ workspace.config.lineHeight.toFixed(1) }}</span>
            <button :disabled="numberDisabled('lineHeight', 0.1)" @click="changeNumber('lineHeight', 0.1)">+</button>
          </div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">界面密度<div class="sd">紧凑会把列表行高从 42 收到 36</div></div>
        <div class="sv">
          <Select
            :model-value="workspace.config.density"
            :disabled="!hasWorkspace"
            :options="[
              { value: 'normal',  label: '标准' },
              { value: 'compact', label: '紧凑' },
              { value: 'loose',   label: '宽松' },
            ]"
            @update:model-value="setDensity"
          />
        </div>
      </div>
    </div>

    </section>

    <!-- 编辑器 -->
    <section v-if="activePane === 'editor'" class="settings-pane">
    <div class="pane-intro">字体、行号与保存习惯都写进当前工作区的 <code>.orbit/config.json</code>。</div>
    <div v-if="!hasWorkspace" class="no-ws-tip">当前未打开工作区，请先打开一个工作区再修改这些设置。</div>
    <div class="st-sec">
      <h2>编辑器</h2>

      <div class="srow">
        <div class="sk">等宽字体<div class="sd">源码模式与代码块使用的字体</div></div>
        <div class="sv">
          <Select
            :model-value="workspace.config.monofont"
            :disabled="!hasWorkspace"
            :options="[
              { value: 'cascadia',   label: 'Cascadia Code' },
              { value: 'jetbrains',  label: 'JetBrains Mono' },
              { value: 'consolas',   label: 'Consolas' },
            ]"
            @update:model-value="setMonofont"
          />
        </div>
      </div>

      <div class="srow">
        <div class="sk">编辑字号</div>
        <div class="sv">
          <div class="stepper">
            <button :disabled="numberDisabled('editFontSize', -1)" @click="changeNumber('editFontSize', -1)">−</button>
            <span class="val">{{ workspace.config.editFontSize }}</span>
            <button :disabled="numberDisabled('editFontSize', 1)" @click="changeNumber('editFontSize', 1)">+</button>
          </div>
          <span style="font-size: 12px; color: var(--ink-3)">px</span>
        </div>
      </div>

      <div class="srow">
        <div class="sk">制表符宽度<div class="sd">按 Tab 时缩进的空格数</div></div>
        <div class="sv">
          <div class="stepper">
            <button :disabled="numberDisabled('tabWidth', -1)" @click="changeNumber('tabWidth', -1)">−</button>
            <span class="val">{{ workspace.config.tabWidth }}</span>
            <button :disabled="numberDisabled('tabWidth', 1)" @click="changeNumber('tabWidth', 1)">+</button>
          </div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">显示行号<div class="sd">在编辑区左侧显示行号</div></div>
        <div class="sv">
          <div
            class="toggle"
            :class="{ on: workspace.config.showLineNumbers, dim: !hasWorkspace }"
            @click="toggleConfig('showLineNumbers')"
          ></div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">自动换行<div class="sd">长行是否折行显示</div></div>
        <div class="sv">
          <div
            class="toggle"
            :class="{ on: workspace.config.autoWrap, dim: !hasWorkspace }"
            @click="toggleConfig('autoWrap')"
          ></div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">自动保存延迟<div class="sd">停止输入后多久落盘</div></div>
        <div class="sv">
          <div class="stepper" :class="{ disabled: !hasWorkspace }">
            <button :disabled="!hasWorkspace" @click="changeAutosave(-1)">−</button>
            <span class="val">{{ workspace.config.autosaveDelaySec }}</span>
            <button :disabled="!hasWorkspace" @click="changeAutosave(1)">+</button>
          </div>
          <span style="font-size: 12px; color: var(--ink-3)">秒</span>
        </div>
      </div>

      <div class="srow">
        <div class="sk">预览同步滚动<div class="sd">分屏时编辑区和预览区滚动联动</div></div>
        <div class="sv">
          <div
            class="toggle"
            :class="{ on: workspace.config.syncScroll, dim: !hasWorkspace }"
            @click="toggleConfig('syncScroll')"
          ></div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">默认模式<div class="sd">打开笔记时先进入编辑还是阅读</div></div>
        <div class="sv">
          <Select
            :model-value="workspace.config.defaultMode"
            :disabled="!hasWorkspace"
            :options="[
              { value: 'edit', label: '编辑' },
              { value: 'read', label: '阅读' },
            ]"
            @update:model-value="setDefaultMode"
          />
        </div>
      </div>
    </div>

    </section>

    <!-- 代码块 -->
    <section v-if="activePane === 'codeblock'" class="settings-pane">
    <div class="pane-intro">围栏代码块（```）的呈现方式，跟着工作区保存在 <code>.orbit/config.json</code>。</div>
    <div class="st-sec">
      <h2>代码块</h2>

      <div class="srow">
        <div class="sk">显示行号<div class="sd">在代码块左侧显示行号列</div></div>
        <div class="sv">
          <div
            class="toggle"
            :class="{ on: workspace.config.codeShowLineNumbers, dim: !hasWorkspace }"
            @click="toggleConfig('codeShowLineNumbers')"
          ></div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">默认语言<div class="sd">没写语言标识的围栏按哪种语言高亮</div></div>
        <div class="sv">
          <Select
            :model-value="workspace.config.codeDefaultLang"
            :disabled="!hasWorkspace"
            :options="[
              { value: 'text',       label: '纯文本（不高亮）' },
              { value: 'javascript', label: 'JavaScript' },
              { value: 'typescript', label: 'TypeScript' },
              { value: 'python',     label: 'Python' },
              { value: 'json',       label: 'JSON' },
              { value: 'html',       label: 'HTML' },
              { value: 'css',        label: 'CSS' },
              { value: 'bash',       label: 'Bash' },
              { value: 'markdown',   label: 'Markdown' },
              { value: 'java',       label: 'Java' },
              { value: 'go',         label: 'Go' },
              { value: 'rust',       label: 'Rust' },
              { value: 'sql',        label: 'SQL' },
              { value: 'yaml',       label: 'YAML' },
              { value: 'cpp',        label: 'C++' },
              { value: 'csharp',     label: 'C#' },
            ]"
            @update:model-value="setCodeDefaultLang"
          />
        </div>
      </div>

      <div class="srow">
        <div class="sk">缩进宽度<div class="sd">代码块内 Tab 对应的空格数</div></div>
        <div class="sv">
          <div class="stepper">
            <button :disabled="numberDisabled('codeIndentWidth', -1)" @click="changeNumber('codeIndentWidth', -1)">−</button>
            <span class="val">{{ workspace.config.codeIndentWidth }}</span>
            <button :disabled="numberDisabled('codeIndentWidth', 1)" @click="changeNumber('codeIndentWidth', 1)">+</button>
          </div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">长行自动换行<div class="sd">关闭后超长行横向滚动，不折断</div></div>
        <div class="sv">
          <div
            class="toggle"
            :class="{ on: workspace.config.codeWrap, dim: !hasWorkspace }"
            @click="toggleConfig('codeWrap')"
          ></div>
        </div>
      </div>
    </div>

    </section>

    <!-- 文件与数据 -->
    <section v-if="activePane === 'data'" class="settings-pane">
    <div class="pane-intro">跟着工作区文件夹走，存放在 <code>.orbit/config.json</code>，换电脑也在。</div>
    <div class="st-sec">
      <h2>文件与数据</h2>

      <div class="srow">
        <div class="sk">附件打开方式<div class="sd">点击 PDF 等附件时如何打开；笔记（.md）与图片始终在应用内打开，不受此项影响</div></div>
        <div class="sv">
          <Select
            :model-value="workspace.config.attachmentOpenMode"
            :disabled="!hasWorkspace"
            :options="[
              { value: 'ask',      label: '每次询问' },
              { value: 'internal', label: '总在应用内打开' },
              { value: 'external', label: '总用外部程序打开' },
            ]"
            @update:model-value="setAttachmentOpenMode"
          />
        </div>
      </div>

      <div class="srow">
        <div class="sk">图片存放<div class="sd">粘贴图片的默认目录</div></div>
        <div class="sv">
          <Select
            :model-value="workspace.config.imageDir"
            :disabled="!hasWorkspace"
            :options="[
              { value: 'assets', label: '工作区 / assets' },
              { value: 'same',   label: '笔记同目录 / assets' },
            ]"
            @update:model-value="setImageDir"
          />
        </div>
      </div>

      <div class="srow">
        <div class="sk">回收目录保留<div class="sd">删除的文件先放这里，到期自动清理</div></div>
        <div class="sv">
          <div class="stepper" :class="{ disabled: !hasWorkspace }">
            <button
              :disabled="!hasWorkspace || workspace.config.recycleKeepDays <= 1"
              @click="changeRecycleKeepDays(-1)"
            >−</button>
            <span class="val">{{ workspace.config.recycleKeepDays }}</span>
            <button
              :disabled="!hasWorkspace || workspace.config.recycleKeepDays >= 365"
              @click="changeRecycleKeepDays(1)"
            >+</button>
          </div>
          <span style="font-size: 12px; color: var(--ink-3)">天</span>
        </div>
      </div>

      <div class="srow">
        <div class="sk">搜索索引<div class="sd">索引可从文件完全重建</div></div>
        <div class="sv">
          <button class="sbtn" :disabled="!workspace.root" @click="rebuildIndex">重建索引</button>
        </div>
      </div>
    </div>

    </section>

    <!-- 版本与数据 -->
    <section v-if="activePane === 'about'" class="settings-pane">
    <div class="pane-intro">应用版本、在线更新与本地数据。</div>
    <div class="st-sec">
      <h2>在线更新</h2>
      <div class="srow">
        <div class="sk">自动检查更新<div class="sd">启动后 10 秒自动检查，发现新版本在后台静默下载；正常退出 Orbit 时自动完成安装</div></div>
        <div class="sv">
          <div class="toggle" :class="{ on: settings.update.autoCheck }" role="switch" :aria-checked="settings.update.autoCheck" @click="toggleAutoCheckUpdate"></div>
        </div>
      </div>
      <div class="srow">
        <div class="sk">当前状态<div class="sd upd-status-desc">{{ updateStatusText }}</div></div>
        <div class="sv upd-actions">
          <button v-if="updateState.status === 'available'" class="sbtn" @click="startUpdateDownload">立即下载</button>
          <button
            v-if="updateState.status === 'downloaded'"
            class="sbtn dark"
            :disabled="installBusy"
            @click="restartInstallFromSettings"
          >{{ installBusy ? '正在重启…' : '立即重启安装' }}</button>
          <button
            v-else
            class="sbtn"
            :disabled="manualChecking || updateState.status === 'checking'"
            @click="checkUpdateFromSettings"
          >{{ manualChecking || updateState.status === 'checking' ? '正在检查…' : '检查更新' }}</button>
          <button
            v-if="updateState.latestVersion && updateState.status !== 'checking' && (updateState.status === 'available' || updateState.status === 'downloading' || updateState.status === 'downloaded')"
            class="sbtn link-btn"
            @click="openReleasePage"
          >发布页</button>
        </div>
      </div>

      <div v-if="updateState.status === 'downloading'" class="srow">
        <div class="sk">下载进度<div class="sd">下载期间可正常使用 Orbit，不会打断当前工作</div></div>
        <div class="sv upd-progress-wrap">
          <div class="upd-bar"><div class="upd-bar-in" :style="{ width: `${updateState.percent}%` }"></div></div>
          <span class="version">{{ updateState.percent }}%</span>
        </div>
      </div>

      <div v-if="settings.update.skippedVersion" class="srow">
        <div class="sk">已跳过版本<div class="sd">v{{ settings.update.skippedVersion }} 不再自动下载和提醒；取消跳过可恢复</div></div>
        <div class="sv"><button class="sbtn" @click="unskipUpdateVersion">取消跳过</button></div>
      </div>
      <div v-else-if="updateState.status === 'downloaded' && updateState.latestVersion" class="srow">
        <div class="sk">不想升这个版本？<div class="sd">跳过后不再后台下载该版本，也不会在退出时自动安装</div></div>
        <div class="sv"><button class="sbtn" @click="skipUpdateVersion">跳过此版本</button></div>
      </div>

      <div v-if="updateState.status === 'error' && updateState.errorCode !== 'DEV_MODE'" class="srow">
        <div class="sk">手动下载兜底<div class="sd">也可以直接用浏览器下载最新安装包覆盖安装，笔记与工作区文件不受影响</div></div>
        <div class="sv"><button class="sbtn" @click="openReleasePage">前往 GitHub 发布页</button></div>
      </div>

      <div v-if="updateState.releaseNotes && updateState.status !== 'idle'" class="upd-notes-box">
        <div class="upd-notes-title">v{{ updateState.latestVersion }} 更新内容</div>
        <div class="upd-notes-body">{{ updateState.releaseNotes }}</div>
      </div>
    </div>

    <div class="st-sec">
      <h2>版本与数据</h2>
      <div class="srow">
        <div class="sk">版本</div>
        <div class="sv version">v{{ appVersion }} · 构建 {{ buildDate }}</div>
      </div>
    </div>
    </section>
        </div>
      </div>
    </div>
  </div>
  </Teleport>

  <!-- 轻量提示：挂在 .app 上，避免被设置页滚动容器裁切 -->
  <Teleport to=".app">
    <div v-if="toastText" class="toast-kb">{{ toastText }}</div>
  </Teleport>
</template>

<style scoped>
/* 设置弹窗：结构与 ui.html 一致，遮罩铺满整个窗口，不跟随应用卡片圆角裁切 */
.settings-overlay {
  position: fixed;
  inset: 0;
  z-index: 250;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 28px;
  box-sizing: border-box;
  background: rgba(10, 15, 22, 0.3);
}
.settings-panel {
  width: 980px;
  max-width: 100%;
  height: min(720px, calc(100vh - 56px));
  display: flex;
  overflow: hidden;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 28px 80px rgba(10, 15, 22, 0.24);
}
.settings-side {
  width: 180px;
  flex-shrink: 0;
  padding: 18px 12px;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--line-soft);
  background: var(--hover);
}
.settings-side-title {
  padding: 0 10px 14px;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
}
.sm-group {
  padding: 12px 10px 6px;
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--ink-4);
}
.sm-nav {
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border: none;
  background: transparent;
  border-radius: 7px;
  display: flex;
  align-items: center;
  color: var(--ink-3);
  font-family: var(--font-sans);
  font-size: 13px;
  cursor: pointer;
  text-align: left;
  transition: background 0.15s, color 0.15s;
}
.sm-nav:hover { background: var(--line-soft); color: var(--ink-2); }
.sm-nav.active {
  background: var(--paper);
  color: var(--ink);
  font-weight: 600;
  border: 1px solid var(--line-soft);
}
.sm-nav { justify-content: space-between; }
.sm-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #2f9e5b;
  flex-shrink: 0;
}
.settings-side-foot {
  margin-top: auto;
  padding: 12px 10px 2px;
  border-top: 1px solid var(--line-soft);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--ink-4);
}
.settings-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.settings-head {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  padding: 20px 28px 18px;
  border-bottom: 1px solid var(--line-soft);
}
.settings-head h2 {
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--ink);
}
.settings-head p { font-size: 12px; color: var(--ink-3); margin-top: 6px; line-height: 1.6; }
.settings-close {
  margin-left: auto;
  width: 30px;
  height: 30px;
  flex-shrink: 0;
  border: none;
  background: transparent;
  border-radius: 6px;
  color: var(--ink-4);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  transition: background 0.15s, color 0.15s;
}
.settings-close:hover { background: var(--line-soft); color: var(--ink); }
.settings-content { flex: 1; min-height: 0; overflow: auto; padding: 28px 32px 52px; }
.settings-content .st-sec { margin-top: 0; }
/* 设置弹窗里不再给每组套卡片边框，跟快捷键一样只留行分隔线 */
.settings-content .st-sec {
  border: none;
  border-radius: 0;
  background: transparent;
  overflow: visible;
}
.settings-content .srow {
  margin: 0 -8px;
  padding: 15px 12px;
  border-radius: 7px;
  transition: background 0.13s;
}
.settings-content .srow:hover {
  background: var(--hover);
}
/* 弹窗头部已显示当前分类，卡片内不再重复一条同名标题 */
.settings-content .st-sec > h2 { display: none; }
.pane-intro {
  font-size: 11.5px;
  color: var(--ink-3);
  line-height: 1.7;
  margin: -6px 0 16px;
  padding-left: 1px;
}
.pane-intro code {
  font-family: var(--font-mono);
  font-size: 11px;
  background: var(--line-soft);
  padding: 1px 4px;
  border-radius: 3px;
  color: var(--ink-2);
}
.no-ws-tip {
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--ink-3);
  background: var(--hover);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 8px 12px;
  margin: 0 0 16px;
}

.st-head {
  padding-bottom: 22px;
  border-bottom: 1px solid var(--line-soft);
  margin-bottom: 22px;
}
.st-head h1 {
  font-size: 28px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: var(--ink);
}
.st-head p {
  font-size: 13px;
  color: var(--ink-3);
  margin-top: 8px;
  line-height: 1.7;
}

/* 分组标题 */
.st-group {
  margin: 34px 0 14px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
}
.st-group:first-of-type {
  margin-top: 24px;
}
.st-group h2 {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--ink);
}
.st-group p {
  font-size: 11.5px;
  color: var(--ink-3);
  margin-top: 5px;
  line-height: 1.7;
}
.st-group code {
  font-family: var(--font-mono);
  font-size: 11px;
  background: var(--line-soft);
  padding: 1px 4px;
  border-radius: 3px;
  color: var(--ink-2);
}

/* 分组卡片 */
.st-sec {
  margin-top: 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  overflow: hidden;
  background: var(--paper);
}
.st-sec > h2 {
  display: flex;
  align-items: center;
  gap: 10px;
  font-family: var(--font-sans);
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--ink);
  background: var(--hover);
  padding: 12px 20px;
  border-bottom: 1px solid var(--line-soft);
}
.st-sec > h2 .chip {
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: 0.04em;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--paper);
  border: 1px solid var(--line);
  color: var(--ink-3);
  text-transform: none;
}

.srow {
  display: flex;
  align-items: flex-start;
  gap: 24px;
  padding: 15px 20px;
  border-bottom: 1px solid var(--line-soft);
}
.srow:last-child {
  border-bottom: none;
}
.srow .sk {
  width: 180px;
  flex-shrink: 0;
  font-size: 13.5px;
  color: var(--ink);
  line-height: 1.5;
  padding-top: 2px;
}
.srow .sd {
  font-size: 11.5px;
  color: var(--ink-3);
  margin-top: 4px;
  line-height: 1.6;
  font-weight: 400;
}
.srow .sv {
  margin-left: auto;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
}
/* 路径这类"占满剩余空间"的值：内容整体靠右，路径本身也右对齐 */
.srow .sv.grow {
  margin-left: 0;
  flex: 1;
  justify-content: flex-end;
}

/* 开关 */
.toggle {
  width: 38px;
  height: 22px;
  border-radius: 11px;
  background: #dde1e6;
  position: relative;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 0.18s;
}
.toggle::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(10, 15, 22, 0.18);
  transition: transform 0.18s;
}
.toggle.on {
  background: var(--ink);
}
.toggle.on::after {
  transform: translateX(16px);
}
.toggle.dim {
  opacity: 0.4;
  cursor: default;
}

/* 数字步进 */
.stepper {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--line);
  border-radius: 6px;
  overflow: hidden;
  height: 34px;
}
.stepper button {
  width: 30px;
  height: 100%;
  border: none;
  background: var(--paper);
  color: var(--ink-3);
  cursor: pointer;
  font-size: 14px;
  transition: background 0.15s, color 0.15s;
}
.stepper button:hover {
  background: var(--hover);
  color: var(--ink);
}
.stepper button:disabled {
  color: var(--ink-4);
  cursor: default;
}
.stepper .val {
  width: 52px;
  text-align: center;
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--ink);
}
.stepper.disabled {
  opacity: 0.6;
}

/* 小按钮 */
.sbtn {
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 12.5px;
  cursor: pointer;
  transition: all 0.15s;
  white-space: nowrap;
}
.sbtn:hover {
  border-color: var(--ink);
  color: var(--ink);
}
.sbtn.dark {
  background: var(--ink);
  border-color: var(--ink);
  color: #fff;
}
.sbtn.dark:hover {
  opacity: 0.85;
}
.sbtn:disabled {
  opacity: 0.45;
  cursor: default;
  border-color: var(--line);
  color: var(--ink-3);
}

/* 路径显示：占满可用宽度并右对齐；过长时保留尾段目录名 */
.pathbox {
  flex: 1;
  min-width: 0;
  max-width: 420px;
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--ink-2);
  background: var(--hover);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 9px 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
}

/* ---------- 快捷键面板 ----------
   结构参照「筛选 + 分组列表 + 右侧键帽」：一行一条命令，
   点键帽就地录制，不再跳二级弹窗。配色仍只有黑白灰。 */
.settings-content.kb-content {
  padding: 0;
  overflow: hidden;
  display: flex;
}
.kb-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.kb-toolbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 18px 32px 0;
}
.kb-search {
  flex: 1;
  min-width: 0;
  height: 34px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--hover);
  color: var(--ink-4);
  cursor: text;
  transition: border-color 0.15s, background 0.15s;
}
.kb-search:focus-within {
  background: var(--paper);
  border-color: var(--ink-3);
  color: var(--ink-2);
}
.kb-search input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  font-family: var(--font-sans);
  font-size: 12.5px;
  color: var(--ink);
}
.kb-search input::placeholder {
  color: var(--ink-4);
}
.kb-search-x {
  width: 18px;
  height: 18px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--ink-4);
  font-size: 10px;
  line-height: 1;
  cursor: pointer;
}
.kb-search-x:hover {
  background: var(--line-soft);
  color: var(--ink);
}
.kb-armed {
  background: var(--ink);
  border-color: var(--ink);
  color: #fff;
}
.kb-armed:hover {
  color: #fff;
  opacity: 0.85;
}

.kb-tip {
  flex-shrink: 0;
  padding: 9px 32px 10px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--ink-3);
}
.kb-tip.err {
  color: var(--ink);
  font-weight: 600;
}

.kb-groups {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 0 32px 44px;
}
.kb-group-title {
  padding: 16px 0 6px;
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--ink-4);
}
.kb-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 8px 8px 10px;
  margin: 0 -8px;
  border-bottom: 1px solid var(--line-soft);
  border-radius: 7px;
  transition: background 0.13s;
}
.kb-item:last-child {
  border-bottom: none;
}
.kb-item:hover {
  background: var(--hover);
}
.kb-item.on {
  background: var(--hover);
}
.kb-item-text {
  flex: 1;
  min-width: 0;
}
.kb-item-name {
  display: block;
  font-size: 13px;
  color: var(--ink);
  line-height: 1.5;
}
.kb-item-desc {
  display: block;
  font-size: 11px;
  color: var(--ink-3);
  line-height: 1.5;
  margin-top: 2px;
}

/* 键帽：默认透明，悬停才浮出一个可点的底 */
.kb-key {
  flex-shrink: 0;
  min-width: 154px;
  height: 30px;
  padding: 0 6px;
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-2);
  cursor: pointer;
  transition: background 0.13s, border-color 0.13s;
}
.kb-key:hover {
  background: var(--paper);
  border-color: var(--line);
}
.kb-key i {
  font-style: normal;
  background: var(--hover);
  border: 1px solid var(--line);
  border-bottom-width: 2px;
  border-radius: 5px;
  padding: 3px 7px;
  color: var(--ink-2);
  white-space: nowrap;
}
.kb-item:hover .kb-key i {
  background: var(--paper);
}
.kb-key i + i::before {
  content: '+';
  color: var(--ink-4);
  margin: 0 6px;
}
.kb-key.empty {
  color: var(--ink-4);
}
.kb-key.recording {
  background: var(--paper);
  border-color: var(--ink);
  box-shadow: 0 0 0 3px var(--line-soft);
}
.kb-key.recording .kb-ask {
  font-family: var(--font-sans);
  font-size: 12px;
  color: var(--ink);
  padding-right: 4px;
  animation: kb-blink 1.3s ease-in-out infinite;
}
@keyframes kb-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}
.kb-key.fixed {
  cursor: default;
  color: var(--ink-3);
}
.kb-key.fixed:hover {
  background: transparent;
  border-color: transparent;
}

/* 行尾「恢复默认」：没改过时只占位不显示，避免键帽左右跳 */
.kb-undo {
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--ink-4);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.kb-undo:hover {
  background: var(--line-soft);
  color: var(--ink);
}
.kb-undo.hidden {
  visibility: hidden;
}
.kb-empty {
  padding: 28px 0;
  font-size: 12px;
  color: var(--ink-3);
  text-align: center;
}

.version {
  font-family: var(--font-mono);
  font-size: 12.5px;
  color: var(--ink-2);
}

/* 在线更新状态行 */
.upd-status-desc {
  max-width: 460px;
  white-space: normal;
  line-height: 1.5;
}
.upd-actions {
  flex-wrap: wrap;
  justify-content: flex-end;
}
.upd-progress-wrap {
  gap: 10px;
}
.upd-bar {
  width: 180px;
  height: 6px;
  border-radius: 3px;
  background: var(--line-soft);
  overflow: hidden;
}
.upd-bar-in {
  height: 100%;
  background: var(--ink);
  border-radius: 3px;
  transition: width 0.2s;
}
.link-btn {
  border-color: transparent;
  background: transparent;
  color: var(--ink-3);
}
.upd-notes-box {
  margin: 12px 0 4px;
  padding: 12px 14px;
  border: 1px solid var(--line-soft);
  border-radius: 8px;
  background: var(--hover);
}
.upd-notes-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
  margin-bottom: 6px;
}
.upd-notes-body {
  font-size: 12px;
  line-height: 1.65;
  color: var(--ink-2);
  white-space: pre-line;
  max-height: 200px;
  overflow-y: auto;
  word-break: break-word;
}

/* 轻量 toast */
.toast-kb {
  position: absolute;
  left: 50%;
  bottom: 52px;
  transform: translateX(-50%);
  background: var(--ink);
  color: #fff;
  font-size: 12.5px;
  padding: 9px 16px;
  border-radius: 8px;
  z-index: 400;
  white-space: nowrap;
  pointer-events: none;
}
</style>
