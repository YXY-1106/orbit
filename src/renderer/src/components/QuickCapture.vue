<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref } from 'vue'
import type { Task, TaskList, TasksFile } from '../../../shared/types'
import { parseQuickInput, todayISO } from '../stores/tasks'

/**
 * 全局快速收集窗口（#quick 路由，独立无边框小窗）。
 *
 * 系统级快捷键 Ctrl+Shift+Space 唤起，输入一行文本回车后直接写进当前工作区的
 * 「收集箱」并自动收起，不打断当前正在做的事。语法与清单页快速添加一致。
 */

const input = ref<HTMLInputElement | null>(null)
const text = ref('')
const error = ref('')
const busy = ref(false)
let offFocus: (() => void) | null = null

function focusInput(): void {
  void nextTick(() => {
    input.value?.focus()
    input.value?.select()
  })
}

function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

function inboxList(file: TasksFile): TaskList {
  let inbox = file.lists.find((l) => l.id === 'l-inbox')
  if (!inbox) inbox = file.lists.find((l) => l.name === '收集箱' && !l.group)
  if (!inbox) {
    inbox = { id: 'l-inbox', name: '收集箱', group: '', tasks: [] }
    file.lists.unshift(inbox)
  }
  return inbox
}

async function submit(): Promise<void> {
  if (busy.value) return
  const raw = text.value.trim()
  if (!raw) {
    window.orbit.quick.close()
    return
  }
  busy.value = true
  error.value = ''
  try {
    const res = await window.orbit.tasks.load()
    if (!res) {
      error.value = '还没有打开工作区，请先在 Orbit 中打开一个工作区'
      return
    }
    if (res.corrupted) {
      error.value = '清单数据文件损坏，当前处于只读保护，暂时无法添加'
      return
    }
    const parsed = parseQuickInput(raw)
    if (!parsed.title) {
      error.value = '任务标题不能为空'
      return
    }
    const file = res.file
    const list = inboxList(file)
    const task: Task = {
      id: newId('t'),
      title: parsed.title,
      status: 'todo',
      priority: parsed.priority,
      tags: parsed.tags,
      due: parsed.due,
      start: null,
      scheduled: null,
      estimate: parsed.estimate,
      subtasks: [],
      goal: null,
      note: '',
      createdAt: todayISO(),
      doneAt: null,
      repeat: null,
      archived: false,
      blockedBy: null,
      remindAt: parsed.remindAt
    }
    list.tasks.push(task)
    await window.orbit.tasks.save(file)
    text.value = ''
    window.orbit.quick.close()
  } catch (err) {
    error.value = err instanceof Error ? err.message : '创建任务失败'
  } finally {
    busy.value = false
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault()
    window.orbit.quick.close()
  }
}

onMounted(() => {
  focusInput()
  offFocus = window.orbit.quick.onFocus(() => {
    error.value = ''
    focusInput()
  })
})

onUnmounted(() => offFocus?.())
</script>

<template>
  <div class="qc-win">
    <div class="qc-row">
      <span class="qc-dot" aria-hidden="true" />
      <input
        ref="input"
        v-model="text"
        class="qc-input"
        type="text"
        spellcheck="false"
        autocomplete="off"
        placeholder="快速收集到「收集箱」… 支持 #标签 !高 @明天 30m 半小时后"
        :disabled="busy"
        @keydown.enter.prevent="submit"
        @keydown="onKeydown"
      />
    </div>
    <div class="qc-hint" :class="{ err: !!error }">
      {{ error || '回车创建 · Esc 取消 · 语法： #标签 !高 @明天 30m 半小时后' }}
    </div>
  </div>
</template>

<style scoped>
.qc-win {
  height: 100%;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 8px;
  padding: 0 18px;
  background: var(--paper, #fff);
  color: var(--ink, #1c1e22);
  font-family: var(--font-sans, system-ui, sans-serif);
  border-radius: 12px;
  border: 1px solid rgba(10, 15, 22, 0.1);
  -webkit-app-region: drag;
}

.qc-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.qc-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent, #3b82f6);
  flex-shrink: 0;
}

.qc-input {
  flex: 1;
  min-width: 0;
  height: 34px;
  border: none;
  outline: none;
  background: transparent;
  color: var(--ink, #1c1e22);
  font-size: 15px;
  font-family: inherit;
  -webkit-app-region: no-drag;
}

.qc-input::placeholder {
  color: var(--ink-4, #9aa0a8);
}

.qc-hint {
  font-size: 11px;
  color: var(--ink-4, #9aa0a8);
  padding-left: 18px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.qc-hint.err {
  color: #d14343;
}
</style>
