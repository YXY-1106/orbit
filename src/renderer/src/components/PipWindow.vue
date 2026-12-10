<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import type { PomodoroPipAction, PomodoroPipView } from '../../../shared/types'

/**
 * 番茄钟系统置顶小窗。
 * 跑在主渲染入口的 #pip hash 下，不启动工作区流程，只订阅主窗口推来的状态。
 * 窗口栏交给系统默认（close + maximize），这里不再自绘标题栏。
 */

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
  })
})

onUnmounted(() => off?.())

function act(action: PomodoroPipAction): void {
  window.orbit.pomodoro.action(action)
}
</script>

<template>
  <div class="pip" :data-mode="view.mode">
    <div class="p">
      <span>{{ view.modeLabel }}</span>
      <div class="pa">
        <button class="pmx" data-tip="最大化" aria-label="最大化" @click="act('maximize')">⤢</button>
        <button class="px" data-tip="关闭" aria-label="关闭" @click="act('close')">×</button>
      </div>
    </div>
    <div class="b">
      <div class="m">{{ view.modeLabel }}</div>
      <div class="t">{{ view.time }}</div>
      <div class="k">{{ view.task }}</div>
      <div class="g"><i :style="{ width: `${view.progress}%` }"></i></div>
      <div class="c">
        <button @click="act('toggle')">{{ view.toggleLabel }}</button>
        <button @click="act('reset')">重置</button>
        <button @click="act('skip')">跳过</button>
      </div>
    </div>
  </div>
</template>

<style>
/* 小窗是独立窗口，但和主窗口共用同一份渲染入口与样式表：
   这里每条规则都必须挂在 .pip（或 html.pip-win）下，否则会漏进主窗口。
   教训：早先裸写 .p{background:var(--soft)}，主窗口里凡是用 .p 的地方
   （工作区弹窗的路径、目标列表的路径…）都被染上了一层浅橙底。 */
html.pip-win body {
  font-family: "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  background: linear-gradient(160deg, #fffbf8, #fdf4f0);
  color: #0a0f16;
}

.pip {
  --a: #c45742;
  --d: #a84332;
  --soft: #fdf4f0;
  --tint: #fbeee3;
  --line: #e9c8bc;
  --rest: #87998d;
  /* 铺满窗口并自绘暖色底：body 的背景是主窗口的，不能在这里动 */
  position: fixed;
  inset: 0;
  overflow: hidden;
  background: linear-gradient(160deg, #fffbf8, #fdf4f0);
  color: #0a0f16;
  font-family: "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
}
.pip[data-mode="short"],
.pip[data-mode="long"] {
  --a: #87998d;
  --d: #5e7064;
  --tint: #e4eae5;
  --soft: #f2f5f2;
  --line: #dce5dd;
}
/* 自绘标题栏：系统默认栏会带 File/Edit/View/Window 菜单和最小化按钮，
   这里只放「最大化 / 关闭」两个按钮，并承担窗口拖拽。 */
.pip .p {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 28px;
  padding: 0 6px 0 10px;
  background: var(--soft);
  border-bottom: 1px solid var(--line);
  -webkit-app-region: drag;
  user-select: none;
}
.pip .p span {
  font-size: 11px;
  font-weight: 600;
  color: var(--d);
}
.pip .pa {
  display: flex;
  gap: 2px;
  -webkit-app-region: no-drag;
}
.pip .pa button {
  width: 22px;
  height: 22px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: #7e8a9d;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}
.pip .pa button:hover {
  background: var(--tint);
  color: var(--d);
}
.pip .pa .px:hover {
  background: #c62828;
  color: #fff;
}
.pip .b {
  padding: 10px 14px 12px;
}
.pip .m {
  font-size: 11px;
  font-weight: 600;
  color: var(--d);
  text-align: center;
  margin-bottom: 2px;
}
.pip .t {
  font-family: Consolas, "SF Mono", monospace;
  font-size: 32px;
  font-weight: 500;
  text-align: center;
  letter-spacing: -0.04em;
  color: var(--d);
}
.pip .k {
  font-size: 11px;
  color: #7e8a9d;
  text-align: center;
  margin-top: 3px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pip .g {
  height: 4px;
  border-radius: 4px;
  background: var(--tint);
  overflow: hidden;
  margin-top: 11px;
}
.pip .g i {
  display: block;
  height: 100%;
  width: 0;
  background: var(--a);
}
.pip .c {
  display: flex;
  gap: 8px;
  margin-top: 11px;
}
.pip .c button {
  flex: 1;
  height: 28px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: #fff;
  color: #4e5a6b;
  font-size: 12px;
  cursor: pointer;
}
.pip .c button:first-child {
  background: var(--a);
  border-color: var(--a);
  color: #fff;
}
</style>
