<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
// 只取类型，编译后会被擦除，不会把 electron 打进渲染包
import type { AppSettings, CloseBehavior } from '../../../preload'

/**
 * M1 先接入「通用」组里真正生效的两项：关闭行为、侧栏默认状态。
 * 其余设置项要等对应功能落地（编辑器在 M3、文件在 M2），暂时只列出来。
 */
const settings = ref<AppSettings>({ closeBehavior: 'minimize', sidebarCollapsed: false })
const configPath = ref('')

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
          设置文件位置
          <div class="sd">应用级设置，不随工作区变化</div>
        </div>
        <div class="sv grow">
          <div class="pathbox">{{ configPath || '读取中…' }}</div>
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
