<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
// 只取类型，编译后会被擦除，不会把 electron 打进渲染包
import type { AppSettings, CloseBehavior } from '../../../preload'
import Select from '../components/Select.vue'
import { setAutosaveDelay, workspace } from '../composables/useWorkspace'

/**
 * M1 先接入「通用」组里真正生效的两项：关闭行为、侧栏默认状态。
 * 其余设置项要等对应功能落地（编辑器在 M3、文件在 M2），暂时只列出来。
 */
const settings = ref<AppSettings>({
  closeBehavior: 'minimize',
  sidebarCollapsed: false,
  sidebarWidth: 240,
  noteTreeWidth: 262,
  noteOutlineWidth: 200,
  recentWorkspaces: [],
  lastWorkspace: null,
  skipWorkspacePrompt: false,
  defaultWorkspaceDir: ''
})
const configPath = ref('')

// TEMP 验证用：下拉组件临时演示数据
const demo = ref('b')
const demoOpts = [
  { value: 'a', label: '恢复上次打开的页面' },
  { value: 'b', label: '工作台' },
  { value: 'c', label: '深色（未支持）', disabled: true }
]

let offChanged: (() => void) | null = null

onMounted(async () => {
  settings.value = await window.orbit.settings.get()
  configPath.value = await window.orbit.settings.path()
  offChanged = window.orbit.settings.onChanged((s) => {
    settings.value = s
  })
})

onUnmounted(() => {
  offChanged?.()
})

async function setCloseBehavior(value: CloseBehavior) {
  settings.value = await window.orbit.settings.set({ closeBehavior: value })
}

/**
 * 选择默认工作区位置。新建工作区和「打开文件夹」对话框都从这里起步，
 * 属于应用级设置，跟着这台电脑走。
 */
async function pickDefaultDir() {
  const dir = await window.orbit.workspace.pickDirectory()
  if (!dir) return
  settings.value = await window.orbit.settings.set({ defaultWorkspaceDir: dir })
}

/** 自动保存延迟：单位秒，范围 1–30，立即写进工作区的 .orbit/config.json */
async function changeAutosave(delta: number) {
  if (!workspace.root) return
  const next = Math.min(30, Math.max(1, workspace.config.autosaveDelaySec + delta))
  if (next === workspace.config.autosaveDelaySec) return
  await setAutosaveDelay(next)
}

/** 模板里拿不到 window，退出必须包一层函数 */
function quitApp() {
  window.orbit.app.quit()
}

const groups = [
  { name: '编辑器', count: 8, version: 'M3' },
  { name: '文件与数据', count: 6, version: 'M2' },
  { name: '快捷键', count: 7, version: 'M4' },
  { name: '课程与复习', count: 3, version: 'v2.2' },
  { name: '窗口与小窗', count: 3, version: 'v3.0' },
  { name: 'AI 与外部工具', count: 2, version: 'v4.0' }
]
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>设置</h1>
      <p>只放「应用怎么运行」，不放「内容是什么」。内容归工作区的文件管。</p>
    </div>

    <!-- 通用 -->
    <div class="sec-title">通用</div>

    <div class="card mb">
      <div class="srow">
        <div class="sk">
          点击关闭时
          <div class="sd">点标题栏的 ✕ 之后做什么</div>
        </div>
        <div class="sv">
          <div class="seg">
            <button
              :class="{ on: settings.closeBehavior === 'minimize' }"
              @click="setCloseBehavior('minimize')"
            >
              最小化
            </button>
            <button
              :class="{ on: settings.closeBehavior === 'quit' }"
              @click="setCloseBehavior('quit')"
            >
              退出应用
            </button>
          </div>
        </div>
      </div>

      <div class="srow">
        <div class="sk">
          退出应用
          <div class="sd">改成「最小化」后，这是唯一的退出入口</div>
        </div>
        <div class="sv">
          <button class="sbtn" @click="quitApp">立即退出</button>
        </div>
      </div>

      <div class="srow">
        <div class="sk">
          默认工作区位置
          <div class="sd">新建工作区与「打开文件夹」从这里起步</div>
        </div>
        <div class="sv grow">
          <div class="pathbox">{{ settings.defaultWorkspaceDir || '读取中…' }}</div>
          <button class="sbtn" @click="pickDefaultDir">选择文件夹</button>
        </div>
      </div>

      <div class="srow">
        <div class="sk">
          设置文件位置
          <div class="sd">应用级设置，不随工作区变化</div>
        </div>
        <div class="sv grow">
          <div class="pathbox">{{ configPath || '读取中…' }}</div>
        </div>
      </div>
      <div class="srow">
        <div class="sk">
          下拉演示
          <div class="sd">临时验证用，验证后删除</div>
        </div>
        <div class="sv">
          <Select v-model="demo" :options="demoOpts" />
        </div>
      </div>
    </div>

    <!-- 本工作区 -->
    <div class="sec-title">本工作区</div>

    <div class="card mb">
      <div class="srow">
        <div class="sk">
          自动保存延迟
          <div class="sd">停止输入后多久落盘，单位秒；存于 .orbit/config.json</div>
        </div>
        <div class="sv">
          <div class="stepper" :class="{ disabled: !workspace.root }">
            <button :disabled="!workspace.root" @click="changeAutosave(-1)">−</button>
            <span class="val">{{ workspace.config.autosaveDelaySec }}</span>
            <button :disabled="!workspace.root" @click="changeAutosave(1)">+</button>
          </div>
          <span class="unit">秒</span>
        </div>
      </div>
      <div v-if="!workspace.root" class="srow">
        <div class="sk">提示</div>
        <div class="sv">
          <span class="hint">打开一个工作区后，这里才会显示该工作区的编辑器设置。</span>
        </div>
      </div>
    </div>

    <!-- 未接入的分组 -->
    <div class="sec-title">后续接入</div>

    <div class="card">
      <div v-for="g in groups" :key="g.name" class="srow compact">
        <span class="gname">{{ g.name }}</span>
        <span class="gcount">{{ g.count }} 项</span>
        <span class="gver">{{ g.version }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mb {
  margin-bottom: 34px;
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
.srow.compact {
  align-items: center;
  padding: 13px 20px;
}

.sk {
  width: 200px;
  flex-shrink: 0;
  font-size: 13.5px;
  color: var(--ink);
  line-height: 1.5;
}

.sd {
  font-size: 11.5px;
  color: var(--ink-3);
  margin-top: 4px;
  line-height: 1.6;
  font-weight: 400;
}

.sv {
  margin-left: auto;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
}

.sv.grow {
  margin-left: 0;
  flex: 1;
  min-width: 0;
}

.stepper {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--line);
  border-radius: 6px;
  overflow: hidden;
  height: 32px;
}

.stepper button {
  width: 30px;
  height: 100%;
  border: none;
  background: var(--paper);
  color: var(--ink-3);
  cursor: pointer;
  font-size: 14px;
}

.stepper button:hover:not(:disabled) {
  background: var(--hover);
  color: var(--ink);
}

.stepper button:disabled {
  color: var(--ink-4);
  cursor: default;
}

.stepper .val {
  width: 44px;
  text-align: center;
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--ink);
}

.stepper.disabled {
  opacity: 0.6;
}

.unit {
  font-size: 12px;
  color: var(--ink-3);
}

.seg {
  display: flex;
  border: 1px solid var(--line);
  border-radius: 6px;
  overflow: hidden;
}

.seg button {
  height: 30px;
  padding: 0 14px;
  border: none;
  background: var(--paper);
  color: var(--ink-3);
  font-family: var(--font-sans);
  font-size: 12.5px;
  cursor: pointer;
  transition: all 0.14s;
}
.seg button + button {
  border-left: 1px solid var(--line);
}
.seg button:hover {
  background: var(--hover);
  color: var(--ink);
}
.seg button.on {
  background: var(--ink);
  color: var(--paper);
}

.sbtn {
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 12.5px;
  cursor: pointer;
  transition: all 0.15s;
}
.sbtn:hover {
  border-color: var(--ink);
  color: var(--ink);
}

.pathbox {
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--ink-2);
  background: var(--hover);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 8px 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gname {
  flex: 1;
  font-size: 14px;
  font-weight: 500;
}

.gcount {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
}

.gver {
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.06em;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--line-soft);
  color: var(--ink-4);
  min-width: 46px;
  text-align: center;
}
</style>
