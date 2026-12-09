<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import type { AppSettings } from '../../../preload'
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
})

let offChanged: (() => void) | null = null

onMounted(async () => {
  settings.value = await window.orbit.settings.get()
  offChanged = window.orbit.settings.onChanged((s) => {
    settings.value = s
  })
  // 启动时把已保存的主题应用到 DOM
  applyTheme(settings.value.theme)
})

onUnmounted(() => {
  offChanged?.()
})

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
</script>


<template>
  <div class="settings">
    <!-- 页面头部 -->
    <div class="st-head">
      <h1>设置</h1>
      <p>只放「应用怎么运行」，不放「内容是什么」。所有内容归工作区的文件管。</p>
    </div>

    <!-- ===== 应用设置 ===== -->
    <div class="st-group">
      <h2>应用设置</h2>
    </div>

    <!-- 通用 -->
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
        <div class="sv grow">
          <div class="pathbox">{{ settings.defaultWorkspaceDir || '(未设置)' }}</div>
          <button class="sbtn" @click="pickDefaultDir">更换</button>
        </div>
      </div>
    </div>

    <!-- 快捷键 -->
    <div class="st-sec">
      <h2>快捷键</h2>
      <div class="keys">
        <div class="krow">
          <span class="kn">快速切换文件</span>
          <span class="kbd">Ctrl + O</span>
        </div>
        <div class="krow">
          <span class="kn">新建笔记</span>
          <span class="kbd">Ctrl + N</span>
        </div>
        <div class="krow">
          <span class="kn">在新标签打开</span>
          <span class="kbd">Ctrl + 单击</span>
        </div>
        <div class="krow">
          <span class="kn">全文搜索</span>
          <span class="kbd">Ctrl + Shift + F</span>
        </div>
        <div class="krow">
          <span class="kn">收起 / 展开侧栏</span>
          <span class="kbd">Ctrl + B</span>
        </div>
        <div class="krow">
          <span class="kn">重命名</span>
          <span class="kbd">F2</span>
        </div>
        <div class="krow">
          <span class="kn" style="color: var(--ink-3)">自定义快捷键</span>
          <button class="sbtn">编辑</button>
        </div>
      </div>
    </div>

    <!-- 窗口与小窗 -->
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

    <!-- AI 与外部工具 -->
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

    <!-- ===== 本工作区设置 ===== -->
    <div class="st-group">
      <h2>本工作区设置</h2>
      <p>跟着工作区文件夹走，存放在 <code>.orbit/config.json</code>，换电脑也在。</p>
    </div>

    <!-- 外观与排版 -->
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

    <!-- 编辑器 -->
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

    <!-- 文件与数据 -->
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
    </div>

    <!-- 版本与数据 -->
    <div class="st-sec">
      <h2>版本与数据</h2>

      <div class="srow">
        <div class="sk">应用版本</div>
        <div class="sv">v1.0.0 (Build 2024)</div>
      </div>

      <div class="srow">
        <div class="sk">检查更新</div>
        <div class="sv">
          <button class="sbtn">立即检查</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings {
  padding: 44px 56px 72px;
  max-width: 900px;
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
  border-radius: 15px;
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
.srow .sv.grow {
  margin-left: 0;
  flex: 1;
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

/* 下拉 */
.select {
  height: 34px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  padding: 0 10px;
  font-family: var(--font-sans);
  font-size: 13px;
  color: var(--ink);
  outline: none;
  cursor: pointer;
  transition: border-color 0.15s;
}
.select:focus {
  border-color: var(--ink-3);
}
.select {
  min-width: 150px;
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

/* 路径显示 */
.pathbox {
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
  max-width: 420px;
}

/* 快捷键表 */
.keys {
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  margin: 14px 20px;
}
.krow {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 13px 16px;
  border-bottom: 1px solid var(--line-soft);
  font-size: 13px;
  color: var(--ink-2);
}
.krow:last-child {
  border-bottom: none;
}
.krow .kn {
  flex: 1;
}
.kbd {
  font-family: var(--font-mono);
  font-size: 11px;
  background: var(--hover);
  border: 1px solid var(--line);
  border-bottom-width: 2px;
  border-radius: 5px;
  padding: 3px 7px;
  color: var(--ink-2);
  white-space: nowrap;
}
</style>
