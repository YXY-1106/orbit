<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import AppModal from '../components/AppModal.vue'
import Select from '../components/Select.vue'
import DatePicker from '../components/DatePicker.vue'
import { workspace } from '../composables/useWorkspace'
import { useKeyCommand } from '../composables/useKeymap'
import {
  addCountdown,
  countdownDate,
  countdownParts,
  countdownSource,
  daysUntil,
  goals,
  loadGoals,
  removeCountdown,
  sortedCountdowns,
  todayISO,
  updateCountdown,
  updateGoal
} from '../stores/goals'
import type { Countdown } from '../../../shared/types'

/**
 * 倒数日模块（v2.1）：可建多条，可绑定目标。
 * 绑定后日期与目标的目标日期双向同步：任一侧改日期，另一侧跟着变，不用维护两处。
 */
const emit = defineEmits<{ (e: 'open-workspace'): void }>()

/** 正在编辑的倒数日 id；null 表示弹窗关闭，'new' 表示新建 */
const editingId = ref<string | null>(null)

/** 弹窗表单 */
const form = reactive({
  title: '',
  date: '',
  goalId: '',
  note: ''
})

const formError = ref('')

/** 倒数日标题上限：卡片标题只展示一行，50 字足够 */
const TITLE_MAX = 50

/** 等待确认删除的倒数日；null 表示确认框关闭 */
const pendingDelete = ref<Countdown | null>(null)

/** 待删项绑定的目标：确认框里要明确说明影响范围 */
const deleteTargetGoal = computed(() => {
  const id = pendingDelete.value?.goalId
  return id ? (goals.nodes.find((n) => n.id === id) ?? null) : null
})

/** 可绑定的目标：只有填了目标日期的目标才有意义 */
const bindableGoals = computed(() =>
  goals.nodes
    .filter((n) => n.kind === 'goal' && n.exam)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
)

/** Select 组件用的绑定目标选项 */
const bindableGoalOptions = computed(() => [
  { value: '', label: '不绑定（手填日期）' },
  ...bindableGoals.value.map((g) => ({ value: g.id, label: `${g.name} · ${g.exam}` })),
])

/** 列表：按剩余天数升序，已过期排最后（需求 N05） */
const list = computed(() => sortedCountdowns())

onMounted(() => {
  void loadGoals()
})

watch(
  () => workspace.root,
  () => {
    void loadGoals(true)
  }
)

/** 打开新建弹窗：默认 30 天后，用户再改 */
function openNew(): void {
  editingId.value = 'new'
  const d = new Date()
  d.setDate(d.getDate() + 30)
  form.title = ''
  form.date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  form.goalId = ''
  form.note = ''
  formError.value = ''
}

/** Ctrl+N：打开新建弹窗（键位可在设置里改） */
useKeyCommand('app.new', () => {
  openNew()
  return true
})

/** 打开编辑弹窗 */
function openEdit(id: string): void {
  const cd = goals.countdowns.find((c) => c.id === id)
  if (!cd) return
  editingId.value = id
  // 旧数据里若有超长标题，编辑时先截到上限
  form.title = cd.title.slice(0, TITLE_MAX)
  // 先设目标（会触发下面的 watch 把日期同步成目标日期），再设兜底日期：
  // 绑定目标时 countdownDate 返回的就是目标日期，两者一致；解绑时保留手填日期。
  form.goalId = cd.goalId ?? ''
  form.date = countdownDate(cd)
  form.note = cd.note ?? ''
  formError.value = ''
}

function closeModal(): void {
  editingId.value = null
  formError.value = ''
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 绑定的目标改了日期时，这里实时显示的就是目标日期 */
const boundGoalDate = computed(() => {
  if (!form.goalId) return null
  const goal = goals.nodes.find((n) => n.id === form.goalId)
  return goal?.exam ?? null
})

/**
 * 日期控件直接读写 form.date——它始终保存当前要用的日期（绑定目标时初始化为目标日期）。
 * 用户在这里改了日期，保存时会同步写回绑定的目标，不再让控件只读。
 */
const dateField = computed({
  get: () => form.date,
  set: (v: string) => {
    form.date = v
  }
})

/** 换绑目标时，日期框跟着切到新目标的目标日期；解绑则保留当前手填日期 */
watch(
  () => form.goalId,
  (gid) => {
    if (!gid) return
    const goal = goals.nodes.find((n) => n.id === gid)
    if (goal?.exam) form.date = goal.exam
  }
)

async function submit(): Promise<void> {
  formError.value = ''
  if (!form.title.trim()) {
    formError.value = '标题不能为空'
    return
  }
  // 输入框已限制 50 字，这里再截一刀，防止旧数据或粘贴带进超长标题
  form.title = form.title.trim().slice(0, TITLE_MAX)

  const date = form.date || todayISO()

  // 在这里改了日期：若绑定了目标，把新日期同步写回目标，保证两处一致。
  // 只在日期确实变化时写，避免无谓地触发目标树保存。
  if (form.goalId && boundGoalDate.value !== date) {
    const ok = await updateGoal(form.goalId, { exam: date })
    if (!ok) {
      formError.value = goals.error || '同步目标日期失败'
      return
    }
  }

  if (editingId.value === 'new') {
    const ok = await addCountdown({
      title: form.title,
      date,
      goalId: form.goalId || null,
      note: form.note
    })
    if (!ok) {
      formError.value = goals.error || '新建失败'
      return
    }
  } else if (editingId.value) {
    const ok = await updateCountdown(editingId.value, {
      title: form.title,
      date,
      goalId: form.goalId || null,
      note: form.note
    })
    if (!ok) {
      formError.value = goals.error || '保存失败'
      return
    }
  }

  closeModal()
}

/** 删除入口：卡片上的 × 和编辑弹窗里的删除都先走二次确认 */
function askDeleteCountdown(cd: Countdown): void {
  closeModal()
  pendingDelete.value = cd
}

/** 从编辑弹窗删除：先拿到当前那条，再关掉编辑弹窗弹确认框 */
function askDeleteCurrent(): void {
  const cd = goals.countdowns.find((c) => c.id === editingId.value)
  if (cd) askDeleteCountdown(cd)
}

function cancelDelete(): void {
  pendingDelete.value = null
}

async function confirmDelete(): Promise<void> {
  const cd = pendingDelete.value
  pendingDelete.value = null
  if (!cd) return
  await removeCountdown(cd.id)
}

/** 卡片上的大数字与单位：过期显示「已过 N 天」（需求 N05） */
const numOf = countdownParts

/** 备注固定单行省略，全文由独立的 .cd-memo-tip 在悬停时显示 */

/** 卡片状态：7 天内加粗边框，已过期变浅灰 */
function cardClass(date: string): string {
  const d = daysUntil(date)
  if (d === null) return ''
  if (d < 0) return 'past'
  return d <= 7 ? 'soon' : ''
}
</script>

<template>
  <div class="cd-view">
    <div class="cd-head">
      <h1>倒数日</h1>
      <span class="cnt">{{ list.length }} 条</span>
      <button class="o-btn dark" :disabled="!workspace.root" @click="openNew">新建倒数日</button>
    </div>

    <p class="cd-note">
      倒数日可以手填日期，也可以绑定一个目标——绑定后日期与目标的目标日期双向同步，任一侧改期另一侧跟着变，不用维护两处。
    </p>

    <div v-if="!workspace.root" class="cd-empty">
      还没有打开工作区。<br />
      <button class="o-btn" style="margin-top: 12px" @click="emit('open-workspace')">打开工作区</button>
    </div>

        <div v-else-if="list.length" class="cd-grid">
          <div
            v-for="cd in list"
            :key="cd.id"
            class="cd-card"
            :class="cardClass(countdownDate(cd))"
            @click="openEdit(cd.id)"
          >
            <div class="cd-card-top" :data-tip="cd.goalId ? countdownSource(cd) : null">
              <span class="cd-title">{{ cd.title }}</span>
              <button
                class="cd-del"
                data-tip="删除"
                aria-label="删除"
                @click.stop="askDeleteCountdown(cd)"
              >
                ×
              </button>
            </div>
            <div class="cd-num">
              <span v-if="numOf(countdownDate(cd)).pre" class="u">{{ numOf(countdownDate(cd)).pre }}</span>
              <span class="n">{{ numOf(countdownDate(cd)).n }}</span>
              <span class="u">{{ numOf(countdownDate(cd)).u }}</span>
            </div>
            <div class="cd-date">{{ countdownDate(cd) }}</div>
            <div v-if="cd.note" class="cd-memo" :data-note="cd.note">
              {{ cd.note }}
            </div>
          </div>

          <!-- 最后一张卡片后面的空位：平时透明，悬停时露出虚线新建入口 -->
          <button
            type="button"
            class="cd-add-card"
            aria-label="新建倒数日"
            @click="openNew"
          >
            <span class="cd-add-icon">+</span>
            <span class="cd-add-label">新建倒数日</span>
          </button>
        </div>

    <div v-else-if="workspace.root" class="cd-empty">
      还没有倒数日。<br />
      手填一个日期，或绑定一个目标自动取它的目标日期。
    </div>

    <!-- 新建 / 编辑 -->
    <AppModal
      v-if="editingId"
      :title="editingId === 'new' ? '新建倒数日' : '编辑倒数日'"
      @close="closeModal"
    >
      <div class="o-row">
        <div class="k">标题</div>
        <div class="v">
          <input
            v-model="form.title"
            class="o-input"
            :maxlength="TITLE_MAX"
            placeholder="例如：项目上线"
            autofocus
          />
        </div>
      </div>

      <div class="o-row">
        <div class="k">绑定目标</div>
        <div class="v">
          <Select v-model="form.goalId" :options="bindableGoalOptions" />
          <div class="o-hint">
            只有填了目标日期的目标可以绑定。绑定后日期与目标双向同步：这里改日期会写回目标，目标改期这里也会跟着变。
          </div>
        </div>
      </div>

      <div class="o-row">
        <div class="k">日期</div>
        <div class="v">
          <DatePicker v-model="dateField" placeholder="选择日期" />
          <div v-if="boundGoalDate" class="o-hint">
            这里改日期会同步更新绑定目标的目标日期，两处始终一致。当前目标日期：{{ boundGoalDate }}
          </div>
        </div>
      </div>

      <div class="o-row">
        <div class="k">备注</div>
        <div class="v">
          <textarea v-model="form.note" class="o-input" placeholder="可选" />
        </div>
      </div>

      <div v-if="formError" class="err">{{ formError }}</div>

      <template #foot>
        <button v-if="editingId !== 'new'" class="o-btn danger" @click="askDeleteCurrent">
          删除
        </button>
        <button class="o-btn" @click="closeModal">取消</button>
        <button class="o-btn dark" @click="submit">保存</button>
      </template>
    </AppModal>

    <!-- 删除确认：绑定目标时单独说明影响范围 -->
    <AppModal v-if="pendingDelete" title="删除倒数日" @close="cancelDelete">
      <p class="del-title">删除倒数日「{{ pendingDelete.title }}」</p>
      <p class="del-sub">仅删除这条倒数日，目标与笔记不受影响；删除后不可恢复。</p>
      <div v-if="deleteTargetGoal" class="del-bound">
        已绑定目标 <strong>{{ deleteTargetGoal.name }}</strong>：目标保留，此倒数日不再跟随它的日期。
      </div>

      <template #foot>
        <button class="o-btn" @click="cancelDelete">取消</button>
        <button class="o-btn danger" @click="confirmDelete">删除</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
/* 宽度跟随主区域铺满，最大化时不再在右侧留白 */
.cd-view {
  padding: 36px 44px 60px;
  box-sizing: border-box;
  height: 100%;
  overflow: auto;
}

.cd-head {
  display: flex;
  align-items: baseline;
  gap: 12px;
  margin-bottom: 6px;
}

.cd-head h1 {
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: var(--ink);
}

.cd-head .cnt {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-3);
  letter-spacing: 0.04em;
}

.cd-head .o-btn {
  margin-left: auto;
}

.cd-note {
  font-size: 12.5px;
  color: var(--ink-3);
  line-height: 1.8;
  margin: 0 0 22px;
  max-width: 620px;
}

.cd-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(clamp(208px, 16vw, 260px), 1fr));
  gap: calc(var(--ui-list-row) * 0.28);
}

.cd-card {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--paper);
  padding: calc(var(--ui-row-pad-y) + 5px) 17px calc(var(--ui-row-pad-y) + 4px);
  display: flex;
  flex-direction: column;
  gap: 9px;
  cursor: pointer;
  transition: border-color 0.16s;
}

.cd-card:hover {
  border-color: var(--ink-4);
}

/* 最后一张卡片后的空位：平时完全透明，鼠标移上去才显示虚线新建入口 */
.cd-add-card {
  min-height: 120px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 9px;
  padding: 15px 17px 14px;
  border: 1px dashed transparent;
  border-radius: var(--radius);
  background: transparent;
  color: var(--ink-3);
  font-family: var(--font-sans);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.14s, border-color 0.14s, background 0.14s, color 0.14s;
}

.cd-add-card:hover,
.cd-add-card:focus-visible {
  opacity: 1;
  border-color: var(--ink-4);
  background: var(--hover);
  color: var(--ink);
  outline: none;
}

.cd-add-icon {
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid currentColor;
  border-radius: 50%;
  font-size: 18px;
  font-weight: 300;
  line-height: 1;
}

.cd-add-label {
  font-size: 12px;
}

.cd-card-top {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.cd-title {
  flex: 1;
  min-width: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 删除按钮平时不打扰，hover 才出现 */
.cd-del {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  padding: 0;
  border: none;
  background: transparent;
  border-radius: 4px;
  color: var(--ink-4);
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
  opacity: 0;
  transition: opacity 0.12s, background 0.12s, color 0.12s;
}

.cd-card:hover .cd-del {
  opacity: 1;
}

.cd-del:hover {
  background: var(--danger);
  color: #fff;
}

.cd-num {
  display: flex;
  align-items: baseline;
  gap: 5px;
}

.cd-num .n {
  font-family: var(--font-mono);
  font-size: 29px;
  line-height: 1;
  letter-spacing: -0.03em;
  color: var(--ink);
}

.cd-num .u {
  font-size: 11.5px;
  color: var(--ink-3);
}

.cd-date {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-3);
}

/* 备注固定单行省略，全文由独立的白底 tooltip 显示 */
.cd-memo {
  font-size: 12px;
  line-height: 1.65;
  color: var(--ink-2);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 1;
  overflow: hidden;
  cursor: help;
  word-break: break-word;
}

/* 7 天内：加粗边框提示；已过期：数字变浅灰 */
.cd-card.soon {
  border-color: var(--ink-3);
}

.cd-card.past .cd-num .n,
.cd-card.past .cd-num .u {
  color: var(--ink-4);
}

.cd-empty {
  padding: 34px;
  border: 1px dashed var(--line);
  border-radius: var(--radius);
  text-align: center;
  font-size: 12.5px;
  color: var(--ink-3);
  line-height: 1.8;
}

/* 删除确认：与 GoalsView 的目标确认框同款层次 */
.del-title {
  font-size: 13.5px;
  line-height: 1.6;
  font-weight: 600;
  color: var(--ink);
  margin-bottom: 6px;
  word-break: break-all;
}

.del-sub {
  font-size: 12.5px;
  line-height: 1.75;
  color: var(--ink-3);
  margin-bottom: 16px;
}

/* 绑定目标说明：信息性提示，不制造危险感 */
.del-bound {
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 6px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--ink-2);
}

.del-bound strong {
  color: var(--ink);
  font-weight: 600;
}

.err {
  margin-top: 10px;
  font-size: 11.5px;
  color: var(--ink);
  background: var(--line-soft);
  border-radius: 6px;
  padding: 8px 10px;
  line-height: 1.6;
}

@media (max-width: 1180px) {
  .cd-view {
    padding: 28px 28px 48px;
  }
}
</style>
