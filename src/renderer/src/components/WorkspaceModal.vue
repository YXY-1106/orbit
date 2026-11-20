<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { RecentWorkspace } from '../../../shared/types'

/**
 * 工作区弹窗，四种视图共用一个壳：
 * - startup：启动时的默认工作区 / 最近列表 / 不再询问
 * - switch：切换工作区（最近列表 + 打开文件夹）
 * - create：新建工作区（名称 + 路径预览）
 * - claim：所选目录不是工作区，确认是否写入标记
 */
const props = defineProps<{
  mode: 'startup' | 'switch' | 'create' | 'claim'
  currentName: string | null
  currentRoot: string | null
  recent: RecentWorkspace[]
  last: string | null
  defaultDir: string
  claim: { root: string; dirName: string } | null
  busy: boolean
  error: string
  skipPrompt: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'open-recent', path: string): void
  (e: 'open-default'): void
  (e: 'pick-folder'): void
  (e: 'new-workspace'): void
  (e: 'create', name: string, parent: string): void
  (e: 'claim-confirm'): void
  (e: 'set-skip', value: boolean): void
}>()

const nameInput = ref('')
const nameEl = ref<HTMLInputElement | null>(null)
/** 新建工作区的存放位置，默认取设置里的默认位置，可用文件夹图标改 */
const parentDir = ref('')
const picking = ref(false)

/** 启动视图的「默认工作区」：上次用的那条，找不到就退回最近第一条 */
const defaultEntry = computed<RecentWorkspace | null>(() => {
  if (props.last) {
    const hit = props.recent.find((r) => r.path === props.last)
    if (hit) return hit
  }
  return props.recent[0] ?? null
})

/** 目标位置：用户没挑过时用默认位置，末尾斜杠去掉避免拼出双斜杠 */
const targetDir = computed(() => {
  const base = parentDir.value || props.defaultDir
  return base.replace(/[\\/]+$/, '')
})

const createPreview = computed(() => `${targetDir.value}\\${nameInput.value.trim() || '…'}`)

/** 位置比较：Windows 路径大小写与尾斜杠不敏感 */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/** 最近列表里没有默认位置时，切换视图也提供「默认工作区」入口 */
const showDefaultRow = computed(() => !props.recent.some((r) => samePath(r.path, props.defaultDir)))

function formatDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function openRecent(path: string) {
  if (props.busy) return
  emit('open-recent', path)
}

function submitCreate() {
  if (props.busy) return
  const name = nameInput.value.trim()
  if (!name) return
  emit('create', name, targetDir.value)
}

/** 打开系统目录选择框，换新建工作区的存放位置 */
async function chooseParent() {
  if (props.busy || picking.value) return
  picking.value = true
  try {
    const dir = await window.orbit.workspace.pickDirectory(parentDir.value || props.defaultDir)
    if (dir) parentDir.value = dir
  } finally {
    picking.value = false
  }
}

/** 启动视图的回车：有上次工作区就进它，没有就进系统默认位置 */
function enterDefault() {
  if (props.busy) return
  if (defaultEntry.value) emit('open-recent', defaultEntry.value.path)
  else emit('open-default')
}

function toggleSkip(e: Event) {
  emit('set-skip', (e.target as HTMLInputElement).checked)
}

/** 启动视图：回车直接进入默认工作区，和 ui.html 一致 */
function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault()
    emit('close')
    return
  }
  if (props.mode === 'startup' && e.key === 'Enter') {
    e.preventDefault()
    enterDefault()
  }
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  document.removeEventListener('keydown', onKeydown)
})

// 进入新建视图时清空输入、位置回到默认并聚焦，避免上一次的选择残留
watch(
  () => props.mode,
  async (mode) => {
    if (mode !== 'create') return
    nameInput.value = ''
    parentDir.value = props.defaultDir
    await nextTick()
    nameEl.value?.focus()
  }
)
</script>

<template>
  <div class="modal" @click.self="!props.busy && emit('close')">
    <div class="box" :class="{ wide: props.mode !== 'create' }">
      <div class="head">
        <h3>
          {{
            props.mode === 'startup'
              ? '打开工作区'
              : props.mode === 'switch'
                ? '切换工作区'
                : props.mode === 'create'
                  ? '新建工作区'
                  : '不是 Orbit 工作区'
          }}
        </h3>
        <button class="mx" :disabled="props.busy" @click="emit('close')">✕</button>
      </div>

      <div class="body">
        <!-- 启动：默认工作区居中，回车进入 -->
        <template v-if="props.mode === 'startup'">
          <button
            v-if="defaultEntry"
            class="default-card"
            :disabled="props.busy"
            @click="openRecent(defaultEntry.path)"
          >
            <span class="cap">默认工作区 · 回车进入</span>
            <span class="dn">{{ defaultEntry.name }}</span>
            <span class="dp">{{ defaultEntry.path }}</span>
            <span class="dm">上次打开 {{ formatDate(defaultEntry.lastOpenedAt) }}</span>
          </button>
          <!-- 没有历史工作区时，默认选项指向系统默认位置，回车直接创建并进入 -->
          <button v-else class="default-card" :disabled="props.busy" @click="emit('open-default')">
            <span class="cap">默认工作区 · 回车进入</span>
            <span class="dn">默认工作区</span>
            <span class="dp">{{ props.defaultDir }}</span>
            <span class="dm">首次使用会在这里初始化</span>
          </button>

          <div class="actions">
            <button class="sbtn" :disabled="props.busy" @click="emit('pick-folder')">
              打开文件夹…
            </button>
            <button class="sbtn" :disabled="props.busy" @click="emit('new-workspace')">
              新建工作区
            </button>
          </div>

          <div v-if="props.recent.length" class="recent">
            <div class="cap">最近</div>
            <button
              v-for="r in props.recent"
              :key="r.path"
              class="rec"
              :disabled="props.busy"
              @click="openRecent(r.path)"
            >
              <span class="rn">{{ r.name }}</span>
              <span class="rp">{{ r.path }}</span>
            </button>
          </div>

          <label class="skip">
            <input type="checkbox" :checked="props.skipPrompt" :disabled="props.busy" @change="toggleSkip" />
            <span>启动时不再询问，直接打开上次的工作区</span>
          </label>
        </template>

        <!-- 切换 -->
        <template v-else-if="props.mode === 'switch'">
          <div v-if="props.currentRoot" class="current">
            <span class="cap">当前</span>
            <span class="dn">{{ props.currentName }}</span>
            <span class="dp">{{ props.currentRoot }}</span>
          </div>

          <div class="actions">
            <button class="sbtn" :disabled="props.busy" @click="emit('pick-folder')">
              打开文件夹…
            </button>
            <button class="sbtn" :disabled="props.busy" @click="emit('new-workspace')">
              新建工作区
            </button>
          </div>

          <div class="recent">
            <div class="cap">最近</div>
            <button v-if="showDefaultRow" class="rec" :disabled="props.busy" @click="emit('open-default')">
              <span class="rn">默认工作区</span>
              <span class="rp">{{ props.defaultDir }}</span>
            </button>
            <button
              v-for="r in props.recent"
              :key="r.path"
              class="rec"
              :class="{ picked: r.path === props.currentRoot }"
              :disabled="props.busy"
              @click="openRecent(r.path)"
            >
              <span class="rn">{{ r.name }}</span>
              <span class="rp">{{ r.path }}</span>
            </button>
          </div>
        </template>

        <!-- 新建 -->
        <form v-else-if="props.mode === 'create'" @submit.prevent="submitCreate">
          <div class="mrow">
            <label class="mk" for="ws-name">名称</label>
            <div class="mv">
              <input
                id="ws-name"
                ref="nameEl"
                v-model="nameInput"
                class="input"
                type="text"
                placeholder="例如：学习库"
                spellcheck="false"
                :disabled="props.busy"
              />
              <div class="hint">会作为文件夹名，不能包含 \ / : * ? " &lt; &gt; |</div>
            </div>
          </div>
          <div class="mrow">
            <span class="mk">位置</span>
            <div class="mv">
              <!-- 位置字段：文字只读，右侧文件夹图标用来改存放位置 -->
              <div class="path-field">
                <span class="path-text" :data-tip="targetDir">{{ targetDir }}</span>
                <button
                  type="button"
                  class="pick"
                  :disabled="props.busy || picking"
                  data-tip="选择存放位置"
                  aria-label="选择存放位置"
                  @click="chooseParent"
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <path
                      d="M1.8 4.4a1.4 1.4 0 0 1 1.4-1.4h2.2l1.4 1.6h5.4a1.4 1.4 0 0 1 1.4 1.4v5.6a1.4 1.4 0 0 1-1.4 1.4H3.2a1.4 1.4 0 0 1-1.4-1.4V4.4Z"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linejoin="round"
                    />
                  </svg>
                </button>
              </div>
              <div class="hint">将创建：{{ createPreview }}</div>
            </div>
          </div>
          <div class="actions end">
            <button type="button" class="sbtn" :disabled="props.busy" @click="emit('close')">
              取消
            </button>
            <button type="submit" class="sbtn dark" :disabled="props.busy || !nameInput.trim()">
              {{ props.busy ? '创建中…' : '创建并打开' }}
            </button>
          </div>
        </form>

        <!-- 认领确认 -->
        <template v-else>
          <div class="claim">
            <span class="dn">「{{ props.claim?.dirName }}」</span>
            <p>
              这个文件夹还不是 Orbit 工作区。要在这里创建工作区吗？
              只会在其中写入 <code>.orbit/workspace.json</code>，不会改动任何已有文件。
            </p>
            <div class="dp">{{ props.claim?.root }}</div>
          </div>
          <div class="actions end">
            <button class="sbtn" :disabled="props.busy" @click="emit('close')">取消</button>
            <button class="sbtn dark" :disabled="props.busy" @click="emit('claim-confirm')">
              {{ props.busy ? '处理中…' : '创建工作区' }}
            </button>
          </div>
        </template>

        <div v-if="props.error" class="err">{{ props.error }}</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal {
  /* 挂在应用卡片内部，遮罩只覆盖卡片、跟随圆角裁切，不再盖住窗口外的阴影区 */
  position: absolute;
  inset: 0;
  z-index: 300;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(10, 15, 22, 0.26);
}

.box {
  width: 420px;
  max-width: 100%;
  max-height: 100%;
  overflow: auto;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 24px 64px rgba(10, 15, 22, 0.22);
}

.box.wide {
  width: 468px;
}

.head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 16px 22px;
  border-bottom: 1px solid var(--line-soft);
}

.head h3 {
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

.body {
  padding: 20px 22px;
}

.cap {
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--ink-3);
}

.default-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  padding: 20px 22px 18px;
  border: 1px solid var(--ink);
  border-radius: var(--radius);
  background: transparent;
  text-align: left;
  cursor: pointer;
  transition: background 0.14s;
}

.default-card:hover {
  background: var(--hover);
}

.dn {
  font-size: 19px;
  font-weight: 600;
  color: var(--ink);
  margin-top: 2px;
}

.dp {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dm {
  font-size: 11.5px;
  color: var(--ink-3);
  margin-top: 6px;
}

.actions {
  display: flex;
  gap: 8px;
  margin-top: 14px;
}

.actions.end {
  justify-content: flex-end;
}

.actions .sbtn {
  flex: 1;
  height: 34px;
}

.actions.end .sbtn {
  flex: none;
  min-width: 88px;
}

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
}

.sbtn:hover:not(:disabled) {
  border-color: var(--ink);
  color: var(--ink);
}

.sbtn:disabled {
  opacity: 0.5;
  cursor: default;
}

.sbtn.dark {
  background: var(--ink);
  border-color: var(--ink);
  color: #fff;
}

.recent {
  margin-top: 16px;
}

.recent .cap {
  padding: 6px 0 4px;
}

.rec {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border: none;
  background: transparent;
  border-radius: 6px;
  font-family: var(--font-sans);
  font-size: 12.5px;
  color: var(--ink-2);
  cursor: pointer;
  text-align: left;
}

.rec:hover {
  background: var(--hover);
  color: var(--ink);
}

.rec.picked {
  background: var(--active);
  color: var(--ink);
  font-weight: 600;
}

.rec .rn {
  flex-shrink: 0;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rec .rp {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: 9.5px;
  color: var(--ink-4);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.skip {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 16px;
  font-size: 12px;
  color: var(--ink-3);
  cursor: pointer;
  user-select: none;
}

.skip input {
  accent-color: var(--ink);
  cursor: pointer;
}

.current {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 14px 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}

.mrow {
  display: flex;
  gap: 14px;
  margin-bottom: 14px;
}

.mk {
  width: 48px;
  flex-shrink: 0;
  font-size: 13px;
  color: var(--ink-3);
  padding-top: 9px;
}

.mv {
  flex: 1;
  min-width: 0;
}

.input {
  width: 100%;
  height: 36px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--paper);
  padding: 0 10px;
  font-family: var(--font-sans);
  font-size: 13.5px;
  color: var(--ink);
  outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}

.input:focus {
  border-color: var(--ink-3);
  box-shadow: 0 0 0 3px var(--line-soft);
}

.hint {
  font-size: 11px;
  color: var(--ink-3);
  margin-top: 6px;
  line-height: 1.6;
}

/* 位置字段：外观与输入框一致，右侧文件夹图标负责选择目录 */
.path-field {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 4px 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--paper);
  transition: border-color 0.15s;
}

.path-field:hover {
  border-color: var(--ink-4);
}

.path-text {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pick {
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  border-radius: 5px;
  color: var(--ink-3);
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
}

.pick:hover:not(:disabled) {
  background: var(--hover);
  color: var(--ink);
}

.pick:disabled {
  opacity: 0.4;
  cursor: default;
}

.claim p {
  font-size: 12.5px;
  color: var(--ink-2);
  line-height: 1.8;
  margin: 10px 0;
}

.claim code {
  font-family: var(--font-mono);
  font-size: 11px;
  background: var(--line-soft);
  padding: 1px 4px;
  border-radius: 3px;
}

.err {
  margin-top: 14px;
  padding: 9px 12px;
  border: 1px solid var(--ink);
  border-radius: 6px;
  font-size: 12px;
  color: var(--ink);
  font-weight: 600;
  line-height: 1.6;
}
</style>
