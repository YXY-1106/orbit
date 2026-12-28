<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { findTask, fmtRemind, toggleTask } from '../stores/tasks'
import type { TaskReminderPayload } from '../../../shared/types'

/**
 * 逐任务到点提醒的「角落轻提醒」卡片（主窗口右下角）。
 *
 * 真正的到点调度在主进程（main/taskReminder.ts），到点推 tasks:reminder-due 过来；
 * 卡片不抢焦点、不遮输入，三条出路：
 * - 知道了：收起卡片，取消尚未触发的稍后提醒；
 * - 10 分钟后提醒：交给主进程挂定时器，到点再推一次；
 * - 标记完成：直接勾掉这条任务，并收起卡片。
 * 任务在别处被完成 / 删除时，卡片会自动消失。
 */
const queue = ref<TaskReminderPayload[]>([])
const error = ref('')
const SNOOZE_MIN = 10

function keyOf(p: TaskReminderPayload): string {
  return `${p.taskId}@${p.remindAt}`
}

/**
 * 队列里的对象是 Vue 的响应式 Proxy，直接丢给 ipcRenderer 会因结构化克隆失败而报错
 * （卡片按钮看起来点了没反应）。发给主进程前先拆成普通对象。
 */
function plain(p: TaskReminderPayload): TaskReminderPayload {
  return { taskId: p.taskId, title: p.title, listName: p.listName, remindAt: p.remindAt }
}

/** 只展示仍存在、还没完成的任务；别处勾完或删掉后卡片自动收起 */
const current = computed<TaskReminderPayload | null>(() => {
  for (const p of queue.value) {
    const found = findTask(p.taskId)
    if (found && found.task.status !== 'done' && !found.task.archived) return p
  }
  return null
})

function titleOf(p: TaskReminderPayload): string {
  return findTask(p.taskId)?.task.title || p.title
}

function listNameOf(p: TaskReminderPayload): string {
  return findTask(p.taskId)?.list.name || p.listName
}

function receive(payload: TaskReminderPayload | null | undefined): void {
  if (!payload || !payload.taskId) return
  const key = keyOf(payload)
  if (queue.value.some((x) => keyOf(x) === key)) return
  queue.value = [...queue.value, payload]
}

function removeFromQueue(p: TaskReminderPayload): void {
  const key = keyOf(p)
  queue.value = queue.value.filter((x) => keyOf(x) !== key)
}

function dismiss(): void {
  const p = current.value
  if (!p) return
  error.value = ''
  window.orbit.tasks.dismissReminder(plain(p))
  removeFromQueue(p)
}

function snooze(): void {
  const p = current.value
  if (!p) return
  error.value = ''
  window.orbit.tasks.snoozeReminder(plain(p), SNOOZE_MIN)
  removeFromQueue(p)
}

async function complete(): Promise<void> {
  const p = current.value
  if (!p) return
  error.value = ''
  const ok = await toggleTask(p.taskId)
  if (!ok) {
    error.value = '还有前置任务没完成，暂时不能标记完成'
    return
  }
  window.orbit.tasks.completeReminder(plain(p))
  removeFromQueue(p)
}

let offDue: (() => void) | null = null

onMounted(() => {
  // 先订阅再拉一次存量：避免「主进程已推送、组件还没挂载」时丢卡片
  offDue = window.orbit.tasks.onReminderDue(receive)
  void window.orbit.tasks
    .reminderState()
    .then((list) => {
      for (const p of list ?? []) receive(p)
    })
    .catch(() => {
      // 拉不到存量不影响后续推送
    })
})

onBeforeUnmount(() => offDue?.())
</script>

<template>
  <Teleport to="body">
    <Transition name="tr-toast">
      <div v-if="current" class="tr-toast" role="alertdialog" aria-label="待办提醒">
        <div class="tr-head">
          <span class="tr-ico">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M8 2.2a4 4 0 0 0-4 4v2.4l-1 1.9h10l-1-1.9V6.2a4 4 0 0 0-4-4Z"
                stroke="currentColor"
                stroke-width="1.3"
                stroke-linejoin="round"
              />
              <path d="M6.7 12.6a1.4 1.4 0 0 0 2.6 0" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
            </svg>
          </span>
          <span class="tr-app">Orbit · 待办提醒</span>
          <span class="tr-time">{{ fmtRemind(current.remindAt) }}</span>
          <button
            class="tr-x"
            type="button"
            data-tip="知道了，关闭提醒"
            aria-label="关闭提醒"
            @click="dismiss"
          >
            ✕
          </button>
        </div>

        <div class="tr-body">
          <div class="tr-title">待办时间到了</div>
          <div class="tr-task">{{ titleOf(current) }}</div>
          <div class="tr-desc">
            <template v-if="listNameOf(current)">来自「{{ listNameOf(current) }}」清单</template>
            <template v-else>到点提醒，记得处理一下</template>
          </div>
          <div v-if="error" class="tr-err">{{ error }}</div>
        </div>

        <div class="tr-foot">
          <button class="tr-btn" type="button" @click="dismiss">知道了</button>
          <button class="tr-btn" type="button" @click="snooze">{{ SNOOZE_MIN }} 分钟后提醒</button>
          <button class="tr-btn dark" type="button" @click="complete">标记完成</button>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.tr-toast {
  position: fixed;
  right: 22px;
  bottom: 22px;
  z-index: 8990;
  width: 372px;
  max-width: calc(100vw - 32px);
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 24px 64px rgba(10, 15, 22, 0.28);
  overflow: hidden;
}
.tr-head {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 12px 14px 11px 15px;
  border-bottom: 1px solid var(--line-soft);
}
.tr-ico {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--ink);
  color: var(--paper);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.tr-app {
  font-size: 11.5px;
  color: var(--ink-2);
}
.tr-time {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-4);
  white-space: nowrap;
}
.tr-x {
  border: none;
  background: transparent;
  color: var(--ink-4);
  cursor: pointer;
  font-size: 13px;
  padding: 2px 5px;
  border-radius: 4px;
  line-height: 1;
}
.tr-x:hover {
  background: var(--line-soft);
  color: var(--ink);
}

.tr-body {
  padding: 14px 16px 6px;
}
.tr-title {
  font-size: 11.5px;
  letter-spacing: 0.04em;
  color: var(--ink-3);
}
.tr-task {
  margin-top: 5px;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--ink);
  word-break: break-word;
}
.tr-desc {
  margin-top: 5px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--ink-3);
}
.tr-err {
  margin-top: 8px;
  font-size: 11.5px;
  color: var(--danger);
}

.tr-foot {
  display: flex;
  gap: 8px;
  padding: 12px 16px 16px;
}
.tr-btn {
  flex: 1;
  height: 34px;
  padding: 0 8px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--paper);
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color 0.14s, color 0.14s, background 0.14s;
}
.tr-btn:hover {
  border-color: var(--ink-3);
  color: var(--ink);
}
.tr-btn.dark {
  background: var(--ink);
  border-color: var(--ink);
  color: var(--paper);
}
.tr-btn.dark:hover {
  opacity: 0.88;
  color: var(--paper);
}

.tr-toast-enter-active,
.tr-toast-leave-active {
  transition: transform 0.3s cubic-bezier(0.2, 0.85, 0.2, 1), opacity 0.22s;
}
.tr-toast-enter-from,
.tr-toast-leave-to {
  transform: translateX(calc(100% + 40px));
  opacity: 0;
}
</style>
