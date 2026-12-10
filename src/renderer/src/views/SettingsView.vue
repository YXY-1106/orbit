<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'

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
    desc: '常用操作的按键；改完立即保存，下次启动生效。' },
  { group: '应用', key: 'window', label: '窗口与小窗', title: '窗口与小窗',
    desc: '透明度和置顶层级影响桌面上的置顶小窗。' },
  { group: '应用', key: 'external', label: 'AI 与外部工具', title: 'AI 与外部工具',
    desc: '让外部工具读懂这个工作区的约定。' },
  { group: '工作区', key: 'appearance', label: '外观与排版', title: '外观与排版',
    desc: '跟着工作区文件夹走，存放在 .orbit/config.json，换电脑也在。' },
  { group: '工作区', key: 'editor', label: '编辑器', title: '编辑器',
    desc: '字体、行号、自动换行与自动保存等编辑习惯。' },
  { group: '工作区', key: 'data', label: '文件与数据', title: '文件与数据',
    desc: '附件目录、回收目录与全文搜索索引。' },
  { group: '关于', key: 'about', label: '版本与数据', title: '版本与数据',
    desc: '既不属于应用也不属于某个工作区。' },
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
import type { AppSettings } from '../../../preload'
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDING_ACTIONS,
  KEYBINDING_META,
  KEY_MODIFIERS,
  formatKeys,
  type KeybindingAction,
  type Keybindings
} from '../../../shared/keybindings'
import { setAutosaveDelay, workspace } from '../composables/useWorkspace'
import Select from '../components/Select.vue'

const settings = ref<AppSettings>({
  closeBehavior: 'minimize',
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
  sidebarDefaultExpanded: true,
  windowOpacity: 85,
  windowLevel: 'alwaysOnTop',
  autoLaunch: false,
  keybindings: { ...DEFAULT_KEYBINDINGS },
})

let offChanged: (() => void) | null = null

onMounted(async () => {
  settings.value = await window.orbit.settings.get()
  offChanged = window.orbit.settings.onChanged((s) => {
    settings.value = s
  })
  // 启动时把已保存的主题应用到 DOM
  applyTheme(settings.value.theme)
  document.addEventListener('keydown', onRecordKeydown)
  document.addEventListener('keydown', onSettingsKeydown)
})

onUnmounted(() => {
  offChanged?.()
  document.removeEventListener('keydown', onRecordKeydown)
  document.removeEventListener('keydown', onSettingsKeydown)
  window.clearTimeout(toastTimer)
})

/** Esc 关设置；快捷键弹窗正在用时交给它自己处理 */
function onSettingsKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || recording.value || showKeybindings.value) return
  closeSettings()
}

/** 通用保存函数：所有设置项都走这里，选了就立即存 */
async function save(patch: Partial<AppSettings>) {
  settings.value = await window.orbit.settings.set(patch)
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

/** 本工作区设置暂用本地状态占位，等后续接入工作区 config */
const selects = ref({
  density: 'normal',
  monofont: 'cascadia',
  editFontSize: 13,
  tabWidth: 2,
  defaultMode: 'edit',
  imageDir: 'assets',
  recycleKeepDays: 30,
})

const steppers = ref({
  bodyFontSize: 14,
  lineHeight: 1.6,
})

const toggles = ref({
  autoWrap: true,
  syncScroll: true,
  showLineNumbers: false,
})

/* ------------------------------------------------------------------
   快捷键：设置页只读展示 + 编辑弹窗 + 录制弹窗
   与 ui.html 设置页保持一致；改动落到应用级 settings.json
   ------------------------------------------------------------------ */
const keyRows = computed(() =>
  KEYBINDING_ACTIONS.map((action) => ({
    action,
    ...KEYBINDING_META[action],
    keys: settings.value.keybindings?.[action] ?? DEFAULT_KEYBINDINGS[action],
  }))
)

const showKeybindings = ref(false)
const recording = ref<KeybindingAction | null>(null)
const recordedKeys = ref<string[]>([])
const recordError = ref('')

const toastText = ref('')
let toastTimer = 0

function showToast(message: string) {
  toastText.value = message
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (toastText.value = ''), 2400)
}

function openKeybindings() {
  showKeybindings.value = true
}

function startRecord(action: KeybindingAction) {
  recording.value = action
  recordedKeys.value = []
  recordError.value = ''
  showKeybindings.value = false
}

/** 取消 / ✕ / Esc 都回到快捷键列表 */
function closeRecord() {
  recording.value = null
  recordedKeys.value = []
  recordError.value = ''
  showKeybindings.value = true
}

/** 录制中的组合键是否可用：得有非修饰键，且不能和别的动作撞 */
const canConfirm = computed(
  () => recordedKeys.value.length > 0 && !recordError.value
)

/** 把 KeyboardEvent 转成界面上显示的键名，与 ui.html 的 getKeyName 一致 */
function friendlyKey(e: KeyboardEvent): string {
  const keyMap: Record<string, string> = {
    ' ': 'Space',
    Escape: 'Esc',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
  }
  const key = e.key
  if (/^F\d{1,2}$/.test(key)) return key
  if (keyMap[key]) return keyMap[key]
  if (key.length === 1) return key.toUpperCase()
  return key
}

function onRecordKeydown(e: KeyboardEvent) {
  if (!recording.value) return
  e.preventDefault()
  e.stopPropagation()
  if (e.key === 'Escape') {
    closeRecord()
    return
  }

  const keys: string[] = []
  if (e.ctrlKey) keys.push('Ctrl')
  if (e.shiftKey) keys.push('Shift')
  if (e.altKey) keys.push('Alt')
  if (e.metaKey) keys.push('Cmd')
  const key = friendlyKey(e)
  if (key && !['Control', 'Shift', 'Alt', 'Meta'].includes(key)) keys.push(key)
  recordedKeys.value = keys

  if (!keys.some((k) => !KEY_MODIFIERS.includes(k))) {
    recordError.value = '请按下一个包含字母、数字或功能键的组合'
    return
  }

  const combo = formatKeys(keys)
  const conflict = KEYBINDING_ACTIONS.find(
    (action) =>
      action !== recording.value &&
      formatKeys(settings.value.keybindings?.[action] ?? DEFAULT_KEYBINDINGS[action]) === combo
  )
  recordError.value = conflict ? `与「${KEYBINDING_META[conflict].name}」冲突，请换一个` : ''
}

async function confirmRecord() {
  if (!recording.value || !canConfirm.value) return
  const combo = formatKeys(recordedKeys.value)
  const next: Keybindings = {
    ...settings.value.keybindings,
    [recording.value]: [...recordedKeys.value],
  }
  await save({ keybindings: next })
  showToast(`已保存快捷键：${combo}`)
  closeRecord()
}

async function resetKeybindings() {
  await save({ keybindings: { ...DEFAULT_KEYBINDINGS } })
  showToast('快捷键已恢复默认')
}

/** 文件与数据：搜索索引可从工作区文件完全重建 */
async function rebuildIndex() {
  const ok = await window.orbit.search.rebuild()
  showToast(ok ? '搜索索引已重建' : '重建失败：还没有打开工作区')
}
</script>


<template>
  <!-- 设置弹窗：左侧按类型导航，右侧只显示当前面板 -->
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
            >{{ pane.label }}</button>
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

        <div ref="contentEl" class="settings-content">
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
        <div class="sk">关闭窗口时<div class="sd">点 ✕ 之后的行为</div></div>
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
    </div>

    </section>

    <!-- 快捷键 -->
    <section v-if="activePane === 'shortcuts'" class="settings-pane">
    <div class="st-sec">
      <h2>快捷键</h2>
      <div v-for="row in keyRows" :key="row.action" class="krow">
        <span class="kn">{{ row.name }}<span class="ksub">{{ row.desc }}</span></span>
        <span class="kbd"><i v-for="key in row.keys" :key="key">{{ key }}</i></span>
      </div>
      <div class="krow">
        <span class="kn">自定义快捷键<span class="ksub">修改后立即保存，下次启动生效</span></span>
        <div class="kedit">
          <button class="sbtn" @click="openKeybindings">编辑</button>
          <button class="sbtn" @click="resetKeybindings">恢复默认</button>
        </div>
      </div>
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
        <div class="sk">开机自动启动</div>
        <div class="sv">
          <div class="toggle" :class="{ on: settings.autoLaunch }"
            @click="save({ autoLaunch: !settings.autoLaunch })"></div>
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
    <div class="pane-intro">跟着工作区文件夹走，存放在 <code>.orbit/config.json</code>，换电脑也在。</div>
    <div class="st-sec">
      <h2>外观与排版</h2>

      <div class="srow">
        <div class="sk">正文字号</div>
        <div class="sv">
          <div class="stepper">
            <button>−</button><span class="val">{{ steppers.bodyFontSize }}</span><button>+</button>
          </div>
          <span style="font-size: 12px; color: var(--ink-3)">px</span>
        </div>
      </div>

      <div class="srow">
        <div class="sk">行高</div>
        <div class="sv">
          <div class="stepper">
            <button>−</button><span class="val">{{ steppers.lineHeight }}</span><button>+</button>
          </div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">界面密度<div class="sd">紧凑会把列表行高从 42 收到 36</div></div>
        <div class="sv">
          <Select
            v-model="selects.density"
            :options="[
              { value: 'normal',  label: '标准' },
              { value: 'compact', label: '紧凑' },
              { value: 'loose',   label: '宽松' },
            ]"
          />
        </div>
      </div>
    </div>

    </section>

    <!-- 编辑器 -->
    <section v-if="activePane === 'editor'" class="settings-pane">
    <div class="st-sec">
      <h2>编辑器</h2>

      <div class="srow">
        <div class="sk">等宽字体</div>
        <div class="sv">
          <Select
            v-model="selects.monofont"
            :options="[
              { value: 'cascadia',   label: 'Cascadia Code' },
              { value: 'jetbrains',  label: 'JetBrains Mono' },
              { value: 'consolas',   label: 'Consolas' },
            ]"
          />
        </div>
      </div>

      <div class="srow">
        <div class="sk">编辑字号</div>
        <div class="sv">
          <div class="stepper">
            <button>−</button><span class="val">{{ selects.editFontSize }}</span><button>+</button>
          </div>
          <span style="font-size: 12px; color: var(--ink-3)">px</span>
        </div>
      </div>

      <div class="srow">
        <div class="sk">制表符宽度</div>
        <div class="sv">
          <div class="stepper">
            <button>−</button><span class="val">{{ selects.tabWidth }}</span><button>+</button>
          </div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">显示行号</div>
        <div class="sv"><div class="toggle"></div></div>
      </div>

      <div class="srow">
        <div class="sk">自动换行<div class="sd">长行是否折行显示</div></div>
        <div class="sv"><div class="toggle" :class="{ on: toggles.autoWrap }" @click="toggles.autoWrap = !toggles.autoWrap"></div></div>
      </div>

      <div class="srow">
        <div class="sk">自动保存延迟<div class="sd">停止输入后多久落盘</div></div>
        <div class="sv">
          <div class="stepper" :class="{ disabled: !workspace.root }">
            <button :disabled="!workspace.root" @click="changeAutosave(-1)">−</button>
            <span class="val">{{ workspace.config.autosaveDelaySec }}</span>
            <button :disabled="!workspace.root" @click="changeAutosave(1)">+</button>
          </div>
          <span style="font-size: 12px; color: var(--ink-3)">秒</span>
        </div>
      </div>

      <div class="srow">
        <div class="sk">预览同步滚动<div class="sd">编辑区和预览区滚动联动</div></div>
        <div class="sv"><div class="toggle" :class="{ on: toggles.syncScroll }" @click="toggles.syncScroll = !toggles.syncScroll"></div></div>
      </div>

      <div class="srow">
        <div class="sk">默认模式<div class="sd">打开笔记时先进入编辑还是阅读</div></div>
        <div class="sv">
          <Select
            v-model="selects.defaultMode"
            :options="[
              { value: 'edit', label: '编辑' },
              { value: 'read', label: '阅读' },
            ]"
          />
        </div>
      </div>
    </div>

    </section>

    <!-- 文件与数据 -->
    <section v-if="activePane === 'data'" class="settings-pane">
    <div class="st-sec">
      <h2>文件与数据</h2>

      <div class="srow">
        <div class="sk">图片存放<div class="sd">粘贴图片的默认目录</div></div>
        <div class="sv">
          <Select
            v-model="selects.imageDir"
            :options="[
              { value: 'assets', label: '工作区 / assets' },
              { value: 'same',   label: '笔记同目录 / assets' },
            ]"
          />
        </div>
      </div>

      <div class="srow">
        <div class="sk">回收目录保留<div class="sd">删除的文件先放这里，到期清理</div></div>
        <div class="sv">
          <div class="stepper">
            <button>−</button><span class="val">{{ selects.recycleKeepDays }}</span><button>+</button>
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
    <div class="pane-intro">既不属于应用也不属于某个工作区。</div>
    <div class="st-sec">
      <h2>版本与数据</h2>
      <div class="srow">
        <div class="sk">版本</div>
        <div class="sv version">v1.1.0 · 构建 2026-12-10</div>
      </div>
    </div>
    </section>
        </div>
      </div>
    </div>
  </div>

  <!-- 快捷键编辑弹窗：Teleport 到 .app，避免被设置页滚动容器裁切 -->
  <Teleport to=".app">
    <div v-if="showKeybindings" class="kb-modal" @click.self="showKeybindings = false">
      <div class="kb-box">
        <div class="kb-head">
          <h3>自定义快捷键</h3>
          <button class="mx" aria-label="关闭" @click="showKeybindings = false">✕</button>
        </div>
        <div class="kb-body">
          <div class="kb-list">
            <div v-for="row in keyRows" :key="row.action" class="kb-row">
              <div class="kb-name">
                {{ row.name }}
                <div class="ksub">{{ row.desc }}</div>
              </div>
              <span class="kb-current kbd"><i v-for="key in row.keys" :key="key">{{ key }}</i></span>
              <button class="sbtn" @click="startRecord(row.action)">修改</button>
            </div>
          </div>
          <div class="mhint">
            修改后立即保存，下次启动生效。<code>Esc</code> 可取消录制。
          </div>
        </div>
        <div class="kb-foot">
          <button class="sbtn" @click="resetKeybindings">恢复默认</button>
          <button class="sbtn" @click="showKeybindings = false">关闭</button>
        </div>
      </div>
    </div>

    <!-- 录制弹窗：盖在列表弹窗上 -->
    <div v-if="recording" class="kb-modal record">
      <div class="kb-box small">
        <div class="kb-head">
          <h3>修改快捷键</h3>
          <button class="mx" aria-label="关闭" @click="closeRecord">✕</button>
        </div>
        <div class="kb-body centered">
          <p class="record-action">修改「{{ KEYBINDING_META[recording].name }}」的快捷键</p>
          <div class="record-label">请按下新快捷键</div>
          <div class="record-display">
            <span v-if="recordedKeys.length" class="kbd">
              <i v-for="key in recordedKeys" :key="key">{{ key }}</i>
            </span>
            <span v-else>—</span>
          </div>
          <div v-if="recordError" class="record-error">{{ recordError }}</div>
          <p class="record-hint">
            支持 Ctrl、Shift、Alt、Cmd 修饰键与字母、数字、F1-F12、特殊键。<br>
            至少按下一个非修饰键；不能与已有快捷键冲突。
          </p>
        </div>
        <div class="kb-foot">
          <button class="sbtn" @click="closeRecord">取消</button>
          <button class="sbtn dark" :disabled="!canConfirm" @click="confirmRecord">确认</button>
        </div>
      </div>
    </div>

    <div v-if="toastText" class="toast-kb">{{ toastText }}</div>
  </Teleport>
</template>

<style scoped>
/* 设置弹窗：结构与 ui.html 一致，遮罩只覆盖应用卡片 */
.settings-overlay {
  position: absolute;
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

/* 快捷键表：直接铺在卡片里，不再套一层描边盒子 */
.krow {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 13px 20px;
  border-bottom: 1px solid var(--line-soft);
  font-size: 13px;
  color: var(--ink-2);
  transition: background 0.14s;
}
.krow:hover {
  background: var(--hover);
}
.krow:last-child {
  border-bottom: none;
}
.krow .kn {
  flex: 1;
  min-width: 0;
}
.krow .ksub {
  display: block;
  font-size: 11px;
  color: var(--ink-3);
  margin-top: 3px;
  line-height: 1.5;
}
.krow .kedit {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}
.kbd {
  display: inline-flex;
  align-items: center;
  font-family: var(--font-mono);
  font-size: 11px;
  white-space: nowrap;
  flex-shrink: 0;
}
.kbd i {
  font-style: normal;
  background: var(--hover);
  border: 1px solid var(--line);
  border-bottom-width: 2px;
  border-radius: 5px;
  padding: 3px 7px;
  color: var(--ink-2);
}
.kbd i + i::before {
  content: '+';
  color: var(--ink-4);
  margin: 0 6px;
}
.krow:hover .kbd i {
  background: var(--paper);
}

.version {
  font-family: var(--font-mono);
  font-size: 12.5px;
  color: var(--ink-2);
}

/* ---------- 快捷键编辑 / 录制弹窗 ---------- */
.kb-modal {
  position: absolute;
  inset: 0;
  z-index: 300;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(10, 15, 22, 0.26);
}
.kb-modal.record {
  z-index: 310;
}
.kb-box {
  width: 640px;
  max-width: 100%;
  max-height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 24px 64px rgba(10, 15, 22, 0.22);
}
.kb-box.small {
  width: 480px;
}
.kb-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 16px 22px;
  border-bottom: 1px solid var(--line-soft);
  flex-shrink: 0;
}
.kb-head h3 {
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
}
.mx {
  margin-left: auto;
  border: none;
  background: transparent;
  color: var(--ink-4);
  cursor: pointer;
  font-size: 15px;
  line-height: 1;
  padding: 3px 7px;
  border-radius: 5px;
}
.mx:hover {
  background: var(--line-soft);
  color: var(--ink);
}
.kb-body {
  padding: 20px 22px;
  overflow: auto;
  min-height: 0;
}
.kb-body.centered {
  text-align: center;
}
.kb-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 14px 22px;
  border-top: 1px solid var(--line-soft);
  flex-shrink: 0;
}
.kb-list {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  overflow: hidden;
}
.kb-row {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--line-soft);
}
.kb-row:last-child {
  border-bottom: none;
}
.kb-row .kb-name {
  width: 200px;
  flex-shrink: 0;
  font-size: 13px;
  color: var(--ink);
  font-weight: 500;
  text-align: left;
}
.kb-row .kb-name .ksub {
  font-size: 11px;
  color: var(--ink-3);
  font-weight: 400;
  margin-top: 3px;
  line-height: 1.5;
}
.kb-row .kb-current {
  flex: 1;
  min-width: 0;
}
.kb-row .sbtn {
  height: 30px;
  padding: 0 10px;
  font-size: 12px;
  flex-shrink: 0;
}
.mhint {
  font-size: 11px;
  color: var(--ink-3);
  margin-top: 16px;
  line-height: 1.6;
  text-align: left;
}
.mhint code,
.record-hint code {
  font-family: var(--font-mono);
  font-size: 10px;
  border: 1px solid var(--line);
  border-radius: 3px;
  padding: 0 3px;
}
.record-action {
  font-size: 13px;
  color: var(--ink-2);
  margin-bottom: 24px;
}
.record-label {
  font-size: 11px;
  color: var(--ink-3);
  margin-bottom: 8px;
}
.record-display {
  font-size: 28px;
  font-family: var(--font-mono);
  color: var(--ink);
  font-weight: 600;
  padding: 20px;
  background: var(--hover);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  min-height: 60px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.record-display .kbd i {
  font-size: 20px;
  padding: 6px 12px;
  background: var(--paper);
  border-radius: 7px;
}
.record-error {
  font-size: 11.5px;
  color: var(--ink);
  font-weight: 600;
  margin-top: 14px;
}
.record-hint {
  font-size: 11px;
  color: var(--ink-3);
  margin-top: 16px;
  line-height: 1.6;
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
