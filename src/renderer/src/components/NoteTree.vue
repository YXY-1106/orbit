<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import type { WorkspaceNode } from '../../../shared/types'
import type { TreeEditing } from '../types/tree'
import { parentOf } from '../stores/notes'

/**
 * 只有一层渲染逻辑的递归文件树。
 * 新建/重命名的输入框直接挂在对应目录或节点上，避免再弹一个对话框打断操作。
 */
const props = withDefaults(
  defineProps<{
    nodes: WorkspaceNode[]
    depth?: number
    selected: string | null
    expanded: Set<string>
    editing: TreeEditing | null
    /** 过滤时强制展开，保证能直接看到匹配项 */
    forceExpand?: boolean
  }>(),
  { depth: 0, forceExpand: false }
)

const emit = defineEmits<{
  (e: 'select', relPath: string): void
  (e: 'open', node: WorkspaceNode): void
  /** Ctrl / Cmd + 单击文件：在新标签打开（当前标签保留） */
  (e: 'open-new-tab', node: WorkspaceNode): void
  (e: 'toggle', relPath: string): void
  (e: 'contextmenu', node: WorkspaceNode, event: MouseEvent): void
  (e: 'move', sourceRel: string, targetDirRel: string): void
  (e: 'commit', name: string): void
  (e: 'cancel'): void
}>()

const draftName = ref('')
const listEl = ref<HTMLUListElement | null>(null)
const dragOverRel = ref<string | null>(null)
/** Enter 提交后组件会被移除，blur 可能再触发一次，这里保证只提交一次 */
let finished = false

watch(
  () => props.editing,
  (editing) => {
    if (editing) {
      finished = false
      draftName.value = editing.initial
      void nextTick(() => listEl.value?.querySelector('input')?.focus())
    }
  },
  { immediate: true }
)

function showCreateInput(parentRel: string): boolean {
  return (
    !!props.editing &&
    (props.editing.mode === 'create-note' || props.editing.mode === 'create-folder') &&
    props.editing.parentRel === parentRel
  )
}

function isExpanded(relPath: string): boolean {
  return props.forceExpand || props.expanded.has(relPath)
}

function submit() {
  if (finished) return
  finished = true
  const name = draftName.value.trim()
  if (!name) {
    emit('cancel')
    return
  }
  emit('commit', name)
}

function cancel() {
  if (finished) return
  finished = true
  emit('cancel')
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter') {
    e.preventDefault()
    submit()
  } else if (e.key === 'Escape') {
    e.preventDefault()
    cancel()
  }
}

function onClick(node: WorkspaceNode, e: MouseEvent) {
  emit('select', node.relPath)
  if (node.type === 'dir') emit('toggle', node.relPath)
  else if (e.ctrlKey || e.metaKey) emit('open-new-tab', node)
  else emit('open', node)
}

function onDragStart(e: DragEvent, node: WorkspaceNode) {
  e.dataTransfer?.setData('text/plain', node.relPath)
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
}

function onDragOver(e: DragEvent, node: WorkspaceNode) {
  e.preventDefault()
  if (node.type === 'dir') dragOverRel.value = node.relPath
}

function onDrop(e: DragEvent, node: WorkspaceNode) {
  e.preventDefault()
  dragOverRel.value = null
  const source = e.dataTransfer?.getData('text/plain')
  if (!source || source === node.relPath) return
  emit('move', source, node.type === 'dir' ? node.relPath : parentOf(node.relPath))
}
</script>

<template>
  <ul ref="listEl" class="nt" :style="{ paddingLeft: props.depth ? '12px' : '0' }">
    <!-- 根目录的新建输入 -->
    <li v-if="showCreateInput('')" class="input-row">
      <input
        v-model="draftName"
        :placeholder="editing?.mode === 'create-folder' ? '文件夹名' : '笔记名'"
        spellcheck="false"
        @keydown="onKeydown"
        @blur="submit"
      />
    </li>

    <li v-for="node in props.nodes" :key="node.relPath">
      <!-- 行内重命名 -->
      <div v-if="props.editing?.mode === 'rename' && props.editing.relPath === node.relPath" class="input-row">
        <input
          v-model="draftName"
          spellcheck="false"
          @keydown="onKeydown"
          @blur="submit"
        />
      </div>

      <template v-else>
        <div
          class="row"
          :class="{
            sel: node.relPath === props.selected,
            dir: node.type === 'dir',
            over: dragOverRel === node.relPath
          }"
          tabindex="0"
          draggable="true"
          @click="onClick(node, $event)"
          @dblclick="node.type === 'file' && emit('open', node)"
          @contextmenu.prevent="emit('contextmenu', node, $event)"
          @dragstart="onDragStart($event, node)"
          @dragover="onDragOver($event, node)"
          @dragleave="dragOverRel = null"
          @drop="onDrop($event, node)"
        >
          <span
            v-if="node.type === 'dir'"
            class="tw"
            :class="{ open: isExpanded(node.relPath) }"
            @click.stop="emit('toggle', node.relPath)"
            >▸</span
          >
          <span v-else class="tw" />
          <span class="nm">{{ node.name }}</span>
        </div>

        <template v-if="node.type === 'dir' && isExpanded(node.relPath)">
          <li v-if="showCreateInput(node.relPath)" class="input-row">
            <input
              v-model="draftName"
              :placeholder="editing?.mode === 'create-folder' ? '文件夹名' : '笔记名'"
              spellcheck="false"
              @keydown="onKeydown"
              @blur="submit"
            />
          </li>
          <NoteTree
            v-if="node.children?.length"
            :nodes="node.children"
            :depth="props.depth + 1"
            :selected="props.selected"
            :expanded="props.expanded"
            :editing="props.editing"
            :force-expand="props.forceExpand"
            @select="(p) => emit('select', p)"
            @open="(n) => emit('open', n)"
            @open-new-tab="(n) => emit('open-new-tab', n)"
            @toggle="(p) => emit('toggle', p)"
            @contextmenu="(n, e) => emit('contextmenu', n, e)"
            @move="(s, t) => emit('move', s, t)"
            @commit="(n) => emit('commit', n)"
            @cancel="cancel()"
          />
        </template>
      </template>
    </li>
  </ul>
</template>

<style scoped>
.nt {
  list-style: none;
  margin: 0;
  padding: 0;
}

.row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  height: calc(var(--ui-list-row) - 12px);
  padding: 0 6px;
  border-radius: 6px;
  font-size: 13px;
  color: var(--ink-2);
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  user-select: none;
  transition: background 0.12s, color 0.12s;
}

.row:hover {
  background: var(--hover);
  color: var(--ink);
}

.row.sel {
  background: var(--active);
  color: var(--ink);
  font-weight: 600;
}

.row.over {
  box-shadow: inset 0 0 0 1px var(--ink-3);
}

.row.dir {
  color: var(--ink-2);
}

.tw {
  width: 12px;
  flex-shrink: 0;
  text-align: center;
  color: var(--ink-4);
  font-size: 9px;
  transition: transform 0.15s;
}

.tw.open {
  transform: rotate(90deg);
}

.nm {
  overflow: hidden;
  text-overflow: ellipsis;
}

.input-row {
  padding: 2px 6px;
}

.input-row input {
  width: 100%;
  height: 26px;
  border: 1px solid var(--ink-3);
  border-radius: 5px;
  background: var(--paper);
  padding: 0 6px;
  font-family: var(--font-sans);
  font-size: 12.5px;
  color: var(--ink);
  outline: none;
}
</style>
