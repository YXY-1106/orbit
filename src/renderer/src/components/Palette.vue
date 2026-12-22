<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { SearchHit } from '../../../shared/types'
import { searchIndex } from '../composables/useSearchIndex'
import * as T from '../stores/tasks'

/**
 * 通用命令面板：
 * - search：全文搜索（主进程索引，中文二元组）
 * - quick：Ctrl+O 快速切换，按文件名模糊匹配
 */
const props = defineProps<{
  mode: 'search' | 'quick'
  /** 快速切换用的笔记列表 */
  notes: { relPath: string; title: string }[]
  /** 打开时预填的关键词（点标签 #xx 时带过来），预填后 watch 会自动触发查询 */
  initialQuery?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'open', relPath: string, line?: number): void
  /** 在搜索结果里选中一条任务：跳到清单页并打开它的详情 */
  (e: 'open-task', taskId: string): void
}>()

const keyword = ref('')
const results = ref<SearchHit[]>([])
const active = ref(0)

/** 任务搜索结果：标题 / 备注 / 标签 / 子任务 / 清单名，最多 8 条，排在笔记结果之后 */
const taskHits = computed(() => {
  if (props.mode !== 'search') return []
  const q = keyword.value.trim().toLowerCase()
  if (!q) return []
  return T.allItems()
    .filter((item) => {
      const t = item.task
      const hay = [t.title, t.note, item.list.name, ...t.tags, ...t.subtasks.map((s) => s.title)]
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })
    .slice(0, 8)
})

const totalHits = computed(() => results.value.length + taskHits.value.length)
const inputEl = ref<HTMLInputElement | null>(null)
let timer: ReturnType<typeof setTimeout> | null = null

const placeholder = computed(() =>
  props.mode === 'search' ? '搜索正文…（Ctrl+Shift+F）' : '输入笔记名…（Ctrl+O）'
)

/** 子序列匹配：每个字符按顺序出现即可命中，用于快速切换 */
function fuzzyScore(title: string, query: string): number {
  const t = title.toLowerCase()
  const q = query.toLowerCase()
  const direct = t.indexOf(q)
  if (direct >= 0) return direct
  let ti = 0
  for (const ch of q) {
    ti = t.indexOf(ch, ti)
    if (ti === -1) return -1
    ti += 1
  }
  return 50
}

function updateQuick(): void {
  const q = keyword.value.trim()
  if (!q) {
    results.value = props.notes.slice(0, 30).map((n) => ({
      relPath: n.relPath,
      title: n.title,
      snippet: '',
      line: 1
    }))
    active.value = 0
    return
  }
  const scored = props.notes
    .map((n) => ({ n, score: fuzzyScore(n.title, q) }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => a.score - b.score)
    .slice(0, 30)
  results.value = scored.map((x) => ({ relPath: x.n.relPath, title: x.n.title, snippet: '', line: 1 }))
  active.value = 0
}

async function updateSearch(): Promise<void> {
  const q = keyword.value.trim()
  if (!q) {
    results.value = []
    return
  }
  // 索引还在后台分片构建：此时查询返回空，给出明确状态而不是「没有匹配结果」
  if (!searchIndex.ready) {
    results.value = []
    return
  }
  results.value = await window.orbit.search.query(q, 30)
  active.value = 0
}

function schedule(): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    if (props.mode === 'quick') updateQuick()
    else void updateSearch()
  }, 140)
}

function move(delta: number): void {
  const total = totalHits.value
  if (!total) return
  active.value = (active.value + delta + total) % total
}

function openCurrent(): void {
  if (active.value < results.value.length) {
    const hit = results.value[active.value]
    if (!hit) return
    emit('open', hit.relPath, hit.line > 1 ? hit.line : undefined)
    return
  }
  const task = taskHits.value[active.value - results.value.length]
  if (task) emit('open-task', task.task.id)
}

function openAt(index: number): void {
  const hit = results.value[index]
  if (hit) emit('open', hit.relPath, hit.line > 1 ? hit.line : undefined)
}

function openTaskAt(index: number): void {
  const task = taskHits.value[index]
  if (task) emit('open-task', task.task.id)
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault()
    emit('close')
  } else if (e.key === 'ArrowDown') {
    e.preventDefault()
    move(1)
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    move(-1)
  } else if (e.key === 'Enter') {
    e.preventDefault()
    openCurrent()
  }
}

onMounted(async () => {
  // 任务可能还没被任何页面加载过：搜索前先补读一次，加载完 computed 会自动更新
  if (!T.tasks.loaded) void T.loadTasks()
  // 预填关键词：watch(keyword) 会走正常的防抖查询流程，这里只负责赋值
  if (props.initialQuery) keyword.value = props.initialQuery
  else if (props.mode === 'quick') updateQuick()
  await nextTick()
  inputEl.value?.focus()
})

onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
})

watch(keyword, schedule)

// 索引就绪时重跑一次搜索：面板可能在索引还在建的时候就打开了
watch(
  () => searchIndex.ready,
  (ready) => {
    if (ready && props.mode === 'search') void updateSearch()
  }
)
</script>

<template>
  <div class="palette-mask" @click.self="emit('close')">
    <div class="palette" @keydown="onKeydown">
      <input
        ref="inputEl"
        v-model="keyword"
        class="palette-input"
        :placeholder="placeholder"
        spellcheck="false"
      />

      <div class="palette-list">
        <button
          v-for="(hit, i) in results"
          :key="`${hit.relPath}-${i}`"
          class="hit"
          :class="{ on: i === active }"
          @click="openAt(i)"
          @mouseenter="active = i"
        >
          <span class="hit-title">{{ hit.title }}</span>
          <span v-if="mode === 'search'" class="hit-snippet">{{ hit.snippet }}</span>
          <span class="hit-path">{{ hit.relPath }}</span>
        </button>
        <button
          v-for="(item, i) in taskHits"
          :key="`task-${item.task.id}`"
          class="hit task-hit"
          :class="{ on: active === results.length + i }"
          @click="openTaskAt(i)"
          @mouseenter="active = results.length + i"
        >
          <span class="hit-kind">任务</span>
          <span class="hit-title">{{ item.task.title }}</span>
          <span class="hit-path">{{ item.list.name }}{{ item.task.due ? ` · ${T.shortDate(item.task.due)}` : '' }}</span>
        </button>
        <div v-if="!totalHits" class="palette-empty">
          {{
            mode === 'search' && !searchIndex.ready
              ? '正在建立全文索引，稍候即可搜索…'
              : keyword.trim()
                ? '没有匹配结果'
                : mode === 'search'
                  ? '输入关键词搜索正文'
                  : '输入笔记名快速切换'
          }}
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.palette-mask {
  position: absolute;
  inset: 0;
  z-index: 280;
  background: rgba(10, 15, 22, 0.22);
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 72px 24px;
}

.palette {
  width: 580px;
  max-width: 100%;
  max-height: 70%;
  display: flex;
  flex-direction: column;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 24px 64px rgba(10, 15, 22, 0.22);
  overflow: hidden;
}

.palette-input {
  height: 48px;
  border: none;
  border-bottom: 1px solid var(--line-soft);
  padding: 0 18px;
  font-family: var(--font-sans);
  font-size: 14px;
  color: var(--ink);
  outline: none;
}

.palette-input::placeholder {
  color: var(--ink-4);
}

.palette-list {
  flex: 1;
  overflow: auto;
  padding: 6px;
}

.hit {
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: 100%;
  padding: 9px 12px;
  border: none;
  border-radius: 6px;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.hit.on {
  background: var(--active);
}

.hit-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
}

.hit-snippet {
  font-size: 11.5px;
  color: var(--ink-3);
  line-height: 1.6;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hit-path {
  font-family: var(--font-mono);
  font-size: 9.5px;
  color: var(--ink-4);
}

.palette-empty {
  padding: 26px;
  text-align: center;
  font-size: 12.5px;
  color: var(--ink-3);
}

.task-hit {
  display: flex;
  align-items: center;
  gap: 8px;
}
.hit-kind {
  flex-shrink: 0;
  font-size: 10.5px;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 4px;
  border: 1px solid var(--line);
  color: var(--ink-3);
}
</style>
