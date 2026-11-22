<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import AppModal from '../components/AppModal.vue'
import { workspace } from '../composables/useWorkspace'
import {
  addLabel,
  createGoal,
  createGoalsFromDirs,
  createGroup,
  daysUntil,
  deleteLabel,
  findNode,
  goals,
  labelOf,
  labelUseCount,
  loadGoals,
  moveNode,
  noteCountUnder,
  removeNode,
  renameNode,
  setFilter,
  setSort,
  setView,
  sortSiblings,
  updateGoal,
  updateLabel,
  visibleChildren,
  type GoalDraft
} from '../stores/goals'
import type { DirCheckResult, GoalLabel, GoalNode, LabelTone } from '../../../shared/types'

/**
 * 目标模块（v2.1）：多层树 + 网格两种视图、目标详情、标记字典、检查目录。
 *
 * 数据全部来自 stores/goals，整棵树每次改动后整份落盘到 meta/goals.json。
 * 这里只负责界面状态：展开、选中、拖拽落点、弹窗表单。
 */
const emit = defineEmits<{
  (e: 'navigate', key: string): void
  (e: 'open-workspace'): void
}>()

/** 折叠的分组：默认全部展开，只记录被手动收起的分组 */
const collapsed = ref<Set<string>>(new Set())

/** 拖拽状态：dragId 为被拖节点，dropTarget 为当前落点与区域 */
const dragId = ref<string | null>(null)
const dropTarget = ref<{ id: string; zone: 'top' | 'bottom' | 'into' } | null>(null)

/** 工具栏下拉：筛选 / 排序 / 详情「⋯」 */
const filterOpen = ref(false)
const sortOpen = ref(false)
const moreOpen = ref(false)

/** 详情是否处于就地编辑（需求 S16：默认只读） */
const editing = ref(false)

/** 编辑态「＋ 标签」的候选浮层 */
const labelPickerOpen = ref(false)

/** 各弹窗的开关 */
const goalModal = ref(false)
const groupModal = ref(false)
const labelModal = ref(false)
const batchModal = ref(false)
const checkModal = ref(false)
const pendingDelete = ref<GoalNode | null>(null)

/** 弹窗里的错误提示（提交失败时显示，不弹系统提示框） */
const modalError = ref('')

/** 新建目标表单 */
const goalForm = reactive({
  name: '',
  parentId: '',
  path: '',
  /** 用户是否手动改过路径：没改过就跟着名称自动填 courses/名称 */
  pathTouched: false,
  labels: [] as string[],
  exam: '',
  note: '',
  createDir: true
})

/** 新建分组表单 */
const groupForm = reactive({ name: '', parentId: '' })

/** 重命名弹窗：分组与目标共用（目标的改名也走这里以外的地方） */
const renameTarget = ref<GoalNode | null>(null)
const renameValue = ref('')

/** 就地编辑表单 */
const editForm = reactive({ name: '', exam: '', note: '', labels: [] as string[] })

/** 新标记草稿 */
const newLabel = reactive({ name: '', tone: 't2' as LabelTone })

/** 检查目录结果 */
const dirCheck = ref<DirCheckResult | null>(null)
const dirCheckBusy = ref(false)

/** 批量建目标的候选目录与勾选项 */
const dirList = ref<string[]>([])
const dirPicked = ref<Set<string>>(new Set())
const dirFilter = ref('')
/** 候选目录的排序方式：同级目录按名称升序或降序排列 */
const dirSort = ref<'asc' | 'desc'>('asc')
/** 被手动收起的候选目录（默认全展开：层级最多三层，展开反而更好找） */
const dirCollapsed = ref<Set<string>>(new Set())

/** 「同时删除关联目录」的选择：记住上次（需求 S03） */
const deleteWithDir = ref(localStorage.getItem('orbit.goals.deleteDir') === '1')
const deleteDirOptions = computed(() => {
  const node = pendingDelete.value
  if (!node) return [] as string[]
  // 删分组时，子目标各自的目录都保留，只提示会被删的那个
  return node.kind === 'goal' && node.path ? [node.path] : []
})

/* ------------------------------------------------------------------
   读取与状态
   ------------------------------------------------------------------ */

onMounted(() => {
  void loadGoals()
  offChanged = window.orbit.goals.onChanged(() => {
    // 其他窗口改了目标：重新读一遍，保持三处一致
    void loadGoals(true)
  })
})

onUnmounted(() => {
  offChanged?.()
})

let offChanged: (() => void) | null = null

// 换工作区后重新读取（App 会把新状态写进 workspace 单例）
watch(
  () => workspace.root,
  () => {
    collapsed.value = new Set()
    editing.value = false
    void loadGoals(true)
  }
)

/* ------------------------------------------------------------------
   树与网格
   ------------------------------------------------------------------ */

/** 树视图的行：按当前筛选与折叠状态摊平，depth 用来缩进 */
const rows = computed(() => {
  const out: { node: GoalNode; depth: number; hasKids: boolean; open: boolean }[] = []
  const walk = (parent: string | null, depth: number): void => {
    for (const node of visibleChildren(parent)) {
      const hasKids = node.kind === 'group' && visibleChildren(node.id).length > 0
      const open = hasKids && !collapsed.value.has(node.id)
      out.push({ node, depth, hasKids, open })
      if (open) walk(node.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
})

/** 网格视图：当前筛选下的所有目标，按默认规则排序 */
const gridGoals = computed(() => {
  const flat = goals.nodes.filter((n) => n.kind === 'goal')
  return sortSiblings(flat)
})

/** 所有分组，用于弹窗里的"父分组"下拉；depth 用来做缩进 */
const groupOptions = computed(() => {
  const out: { id: string; label: string }[] = []
  const walk = (parent: string | null, depth: number): void => {
    for (const node of sortSiblings(childrenOf(parent))) {
      if (node.kind !== 'group') continue
      out.push({ id: node.id, label: `${'　'.repeat(depth)}${node.name}` })
      walk(node.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
})

/** 当前选中节点；数据被替换后重新计算，避免拿到旧对象 */
const selected = computed(() => findNode(goals.selectedId))

/** 选中的是分组还是目标 */
const selectedIsGroup = computed(() => selected.value?.kind === 'group')

/** 选中目标在列表里的笔记数（详情与卡片共用） */
const selectedNoteCount = computed(() => noteCountUnder(selected.value?.path))

/** 选中的分组下的直接子节点 */
const selectedChildren = computed(() =>
  selected.value ? sortSiblings(childrenOf(selected.value.id)) : []
)

/** 分组详情里的目标 / 子分组数量 */
const groupStats = computed(() => {
  const kids = selectedChildren.value
  return {
    goals: kids.filter((n) => n.kind === 'goal').length,
    groups: kids.filter((n) => n.kind === 'group').length
  }
})

/** 距今天数（详情卡片用） */
const selectedDays = computed(() => daysUntil(selected.value?.exam))

/** 分组的子节点需要 childrenOf，单独包一层避免模板里到处写 store 调用 */
function childrenOf(parentId: string | null): GoalNode[] {
  return goals.nodes.filter((n) => n.parent === parentId)
}

function toggleGroup(id: string): void {
  if (collapsed.value.has(id)) collapsed.value.delete(id)
  else collapsed.value.add(id)
  // 直接改 Set 不会触发响应，重新赋值一份
  collapsed.value = new Set(collapsed.value)
}

function select(node: GoalNode): void {
  goals.selectedId = node.id
  editing.value = false
  moreOpen.value = false
}

/** 网格里点卡片：切回树视图并选中，详情才有地方显示 */
function openFromGrid(node: GoalNode): void {
  setView('tree')
  select(node)
}

/* ------------------------------------------------------------------
   拖拽：上下＝调整顺序，分组中部＝移入分组（需求 S04/S10）
   ------------------------------------------------------------------ */

function onDragStart(e: DragEvent, node: GoalNode): void {
  dragId.value = node.id
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', node.id)
  }
}

function onDragOver(e: DragEvent, node: GoalNode): void {
  if (!dragId.value || dragId.value === node.id) return
  e.preventDefault()
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const ratio = (e.clientY - rect.top) / rect.height
  let zone: 'top' | 'bottom' | 'into'
  if (node.kind === 'group' && ratio > 0.28 && ratio < 0.72) zone = 'into'
  else zone = ratio < 0.5 ? 'top' : 'bottom'
  dropTarget.value = { id: node.id, zone }
}

function onDragLeave(node: GoalNode): void {
  if (dropTarget.value?.id === node.id) dropTarget.value = null
}

async function onDrop(node: GoalNode): Promise<void> {
  const sourceId = dragId.value
  const target = dropTarget.value
  dragId.value = null
  dropTarget.value = null
  if (!sourceId || !target) return

  if (target.zone === 'into') {
    // 移入分组：放在该分组子节点的最后
    await moveNode(sourceId, node.id, sortSiblings(childrenOf(node.id)).length)
    collapsed.value.delete(node.id)
    return
  }

  // 调整顺序：落到目标行的前面或后面，保持和这一层的兄弟编号一致
  const parent = node.parent
  const list = sortSiblings(childrenOf(parent)).filter((n) => n.id !== sourceId)
  const idx = list.findIndex((n) => n.id === node.id)
  if (idx === -1) return
  await moveNode(sourceId, parent, target.zone === 'bottom' ? idx + 1 : idx)
}

/* ------------------------------------------------------------------
   弹窗：新建 / 编辑 / 删除 / 标记 / 批量 / 检查目录
   ------------------------------------------------------------------ */

/** 打开新建目标弹窗；parentId 可选，从分组详情进入时带上 */
function openGoalModal(parentId: string | null = null): void {
  goalForm.name = ''
  goalForm.parentId = parentId ?? ''
  goalForm.path = ''
  goalForm.pathTouched = false
  goalForm.labels = []
  goalForm.exam = ''
  goalForm.note = ''
  goalForm.createDir = true
  modalError.value = ''
  goalModal.value = true
}

/** 名称变动时，如果用户没手动改过路径，就跟着改成 courses/名称 */
watch(
  () => goalForm.name,
  (name) => {
    if (goalForm.pathTouched) return
    goalForm.path = name.trim() ? `courses/${name.trim()}` : ''
  }
)

async function pickGoalPath(): Promise<void> {
  try {
    const rel = await window.orbit.goals.pickDir(goalForm.path || undefined)
    if (rel) {
      goalForm.path = rel
      goalForm.pathTouched = true
    }
  } catch (err) {
    modalError.value = err instanceof Error ? err.message : '选择目录失败'
  }
}

async function submitGoal(): Promise<void> {
  modalError.value = ''
  const draft: GoalDraft = {
    name: goalForm.name,
    parentId: goalForm.parentId || null,
    path: goalForm.path.trim() || null,
    labels: goalForm.labels,
    exam: goalForm.exam || null,
    note: goalForm.note,
    createDir: goalForm.createDir && !!goalForm.path.trim()
  }
  const ok = await createGoal(draft)
  if (!ok) {
    modalError.value = goals.error || '新建目标失败'
    return
  }
  goalModal.value = false
  // 新建后确保它在父分组里可见
  if (draft.parentId) collapsed.value.delete(draft.parentId)
}

function openGroupModal(parentId: string | null = null): void {
  groupForm.name = ''
  groupForm.parentId = parentId ?? ''
  modalError.value = ''
  groupModal.value = true
}

async function submitGroup(): Promise<void> {
  modalError.value = ''
  const ok = await createGroup(groupForm.name, groupForm.parentId || null)
  if (!ok) {
    modalError.value = goals.error || '新建分组失败'
    return
  }
  groupModal.value = false
  if (groupForm.parentId) collapsed.value.delete(groupForm.parentId)
}

/** 打开重命名弹窗 */
function openRename(node: GoalNode): void {
  modalError.value = ''
  moreOpen.value = false
  renameTarget.value = node
  renameValue.value = node.name
}

/** 提交重命名：稳定 ID 不变，笔记与关联都不受影响 */
async function submitRename(): Promise<void> {
  const node = renameTarget.value
  if (!node) return
  const ok = await renameNode(node.id, renameValue.value)
  if (!ok) {
    modalError.value = goals.error || '重命名失败'
    return
  }
  renameTarget.value = null
}

/** 进入就地编辑：把当前值抄进表单（需求 S16） */
function startEdit(): void {
  const node = selected.value
  if (!node || node.kind !== 'goal') return
  editForm.name = node.name
  editForm.exam = node.exam || ''
  editForm.note = node.note || ''
  editForm.labels = [...(node.labels ?? [])]
  editing.value = true
  moreOpen.value = false
  labelPickerOpen.value = false
}

/** 结束编辑：标题、日期、备注、标记、目录一次写回 */
async function finishEdit(): Promise<void> {
  const id = selected.value?.id
  if (!id) return
  const ok = await updateGoal(id, {
    exam: editForm.exam,
    note: editForm.note,
    labels: editForm.labels
  })
  if (editForm.name.trim() && editForm.name.trim() !== selected.value?.name) {
    await renameNode(id, editForm.name)
  }
  if (!ok) modalError.value = goals.error || '保存失败'
  editing.value = false
  labelPickerOpen.value = false
}

function cancelEdit(): void {
  editing.value = false
  labelPickerOpen.value = false
  modalError.value = ''
}

/** 编辑态里还没挂上的标记：浮层只列这些，避免重复点 */
const unusedEditLabels = computed(() =>
  goals.labels.filter((label) => !editForm.labels.includes(label.id))
)

/** 编辑态切换标记；点候选后把浮层收起来，点 ✕ 只移除 */
function toggleEditLabel(id: string): void {
  const i = editForm.labels.indexOf(id)
  if (i === -1) editForm.labels.push(id)
  else editForm.labels.splice(i, 1)
  labelPickerOpen.value = false
}

/** 更换关联目录（只改 path，ID 与其它属性不变） */
async function changePath(): Promise<void> {
  const node = selected.value
  if (!node || node.kind !== 'goal') return
  moreOpen.value = false
  try {
    const rel = await window.orbit.goals.pickDir(node.path || undefined)
    if (rel) await updateGoal(node.id, { path: rel })
  } catch (err) {
    goals.error = err instanceof Error ? err.message : '选择目录失败'
  }
}

/** 清除关联：目录和里面的笔记都保留，只是目标不再指向它 */
async function clearPath(): Promise<void> {
  const node = selected.value
  if (!node) return
  moreOpen.value = false
  await updateGoal(node.id, { path: null })
}

/** 删除入口：先弹二次确认，确认框里可勾选同时删除目录 */
function askDelete(node: GoalNode | null = selected.value): void {
  moreOpen.value = false
  if (!node) return
  pendingDelete.value = node
}

async function confirmDelete(): Promise<void> {
  const node = pendingDelete.value
  pendingDelete.value = null
  if (!node) return
  const withDir = deleteWithDir.value && node.kind === 'goal' && !!node.path
  const ok = await removeNode(node.id, withDir)
  if (!ok && goals.error) modalError.value = goals.error
}

/** 删除勾选项立即记住，下次打开沿用 */
watch(deleteWithDir, (value) => {
  localStorage.setItem('orbit.goals.deleteDir', value ? '1' : '0')
})

/* ---------- 标记管理 ---------- */

function openLabels(): void {
  newLabel.name = ''
  newLabel.tone = 't2'
  labelModal.value = true
}

async function submitNewLabel(): Promise<void> {
  if (!newLabel.name.trim()) return
  await addLabel(newLabel.name, newLabel.tone)
  newLabel.name = ''
}

/** 行内改名 / 改档位：改完立刻落盘，所有引用处同步 */
async function saveLabelRow(label: GoalLabel): Promise<void> {
  await updateLabel(label.id, label.name, label.tone)
}

async function removeLabelRow(label: GoalLabel): Promise<void> {
  await deleteLabel(label.id)
}

/* ---------- 批量选择目录 ---------- */

async function openBatch(): Promise<void> {
  modalError.value = ''
  dirFilter.value = ''
  dirSort.value = 'asc'
  dirCollapsed.value = new Set()
  dirPicked.value = new Set()
  batchModal.value = true
  try {
    const list = await window.orbit.goals.listDirs()
    const claimed = new Set(goals.nodes.filter((n) => n.kind === 'goal' && n.path).map((n) => n.path))
    // 已经是目标的目录不再列出，避免重复建
    dirList.value = list.filter((dir) => !claimed.has(dir))
  } catch (err) {
    modalError.value = err instanceof Error ? err.message : '读取目录失败'
    dirList.value = []
  }
}

/** 候选目录树的节点：name 只用于展示，path 才是身份 */
interface DirNode {
  name: string
  path: string
  children: DirNode[]
}

/**
 * 过滤后仍要保留命中项的所有祖先，否则树会缺层级、看不出目录在哪。
 * 返回空集表示没在过滤（交给调用方按"全显示"处理）。
 */
const dirVisibleSet = computed<Set<string>>(() => {
  const q = dirFilter.value.trim().toLowerCase()
  if (!q) return new Set<string>()
  const keep = new Set<string>()
  for (const dir of dirList.value) {
    if (!dir.toLowerCase().includes(q)) continue
    const parts = dir.split('/')
    // 命中项自身 + 每一级祖先都保留
    for (let i = 1; i <= parts.length; i++) keep.add(parts.slice(0, i).join('/'))
  }
  return keep
})

/** 把扁平路径列表拼成树，同一层的兄弟节点按当前排序规则排列 */
const dirTree = computed<DirNode[]>(() => {
  const root: DirNode = { name: '', path: '', children: [] }
  const byPath = new Map<string, DirNode>([['', root]])
  const visible = dirVisibleSet.value

  for (const dir of dirList.value) {
    if (visible.size && !visible.has(dir)) continue
    const parts = dir.split('/')
    let parent = root
    for (let i = 0; i < parts.length; i++) {
      const path = parts.slice(0, i + 1).join('/')
      let node = byPath.get(path)
      if (!node) {
        node = { name: parts[i], path, children: [] }
        byPath.set(path, node)
        parent.children.push(node)
      }
      parent = node
    }
  }

  // 逐层排序：中文按拼音，数字按数值（ch2 排在 ch10 前面）
  const direction = dirSort.value === 'asc' ? 1 : -1
  const sortTree = (nodes: DirNode[]): void => {
    nodes.sort((a, b) => direction * a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }))
    nodes.forEach((n) => sortTree(n.children))
  }
  sortTree(root.children)
  return root.children
})

/** 是否正在过滤：过滤时全部强制展开，折叠箭头也一并隐藏 */
const dirFiltering = computed(() => dirFilter.value.trim().length > 0)

/** 树摊平成可渲染的行；过滤时强制展开，保证命中项一定看得见 */
const dirRows = computed(() => {
  const filtering = !!dirVisibleSet.value.size
  const out: { node: DirNode; depth: number; hasKids: boolean; open: boolean }[] = []

  const walk = (nodes: DirNode[], depth: number): void => {
    for (const node of nodes) {
      const hasKids = node.children.length > 0
      const open = hasKids && (filtering || !dirCollapsed.value.has(node.path))
      out.push({ node, depth, hasKids, open })
      if (open) walk(node.children, depth + 1)
    }
  }

  walk(dirTree.value, 0)
  return out
})

/** 展开 / 收起某一级目录 */
function toggleDirOpen(path: string): void {
  if (dirCollapsed.value.has(path)) dirCollapsed.value.delete(path)
  else dirCollapsed.value.add(path)
  // 直接改 Set 不触发响应，重新赋值一份
  dirCollapsed.value = new Set(dirCollapsed.value)
}

function toggleDirPick(dir: string): void {
  if (dirPicked.value.has(dir)) dirPicked.value.delete(dir)
  else dirPicked.value.add(dir)
  dirPicked.value = new Set(dirPicked.value)
}

async function submitBatch(): Promise<void> {
  const picked = [...dirPicked.value]
  if (!picked.length) return
  const ok = await createGoalsFromDirs(picked, null)
  if (!ok) {
    modalError.value = goals.error || '批量新建失败'
    return
  }
  batchModal.value = false
}

/* ---------- 检查目录：路径按层级展示 ---------- */

interface PathTreeNode {
  name: string
  path: string
  children: PathTreeNode[]
}

/**
 * 把一组目录路径摊平成带缩进的行（检查目录的三个分组共用）。
 * 参数 paths：工作区相对路径数组。
 * 返回：按名称排序（数字按数值）、全部展开的行，depth 用于缩进。
 */
function pathRows(paths: string[]): { name: string; path: string; depth: number }[] {
  const root: PathTreeNode = { name: '', path: '', children: [] }
  const byPath = new Map<string, PathTreeNode>([['', root]])

  for (const dir of paths) {
    const parts = dir.split('/')
    let parent = root
    for (let i = 0; i < parts.length; i++) {
      const path = parts.slice(0, i + 1).join('/')
      let node = byPath.get(path)
      if (!node) {
        node = { name: parts[i], path, children: [] }
        byPath.set(path, node)
        parent.children.push(node)
      }
      parent = node
    }
  }

  const out: { name: string; path: string; depth: number }[] = []
  const walk = (nodes: PathTreeNode[], depth: number): void => {
    nodes.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }))
    for (const node of nodes) {
      out.push({ name: node.name, path: node.path, depth })
      walk(node.children, depth + 1)
    }
  }
  walk(root.children, 0)
  return out
}

/** 三个分组的树形行：缺失的目录、还没登记的目录、被多个目标共用的目录 */
const missingRows = computed(() => pathRows((dirCheck.value?.missing ?? []).map((m) => m.path)))
const untrackedRows = computed(() => pathRows(dirCheck.value?.untracked ?? []))
const sharedRows = computed(() => pathRows((dirCheck.value?.shared ?? []).map((s) => s.path)))

/** 只有真正缺失的那一级才给「重新选择」，它的祖先只是用来还原层级 */
function isMissingLeaf(path: string): boolean {
  return (dirCheck.value?.missing ?? []).some((m) => m.path === path)
}

/** 共用目录被哪些目标指向 */
function sharedNames(path: string): string {
  return (dirCheck.value?.shared ?? []).find((s) => s.path === path)?.names.join(' / ') ?? ''
}

/** 按路径修一条缺失的目标：id 由路径查回来，模板里就不必写非空断言 */
async function repairMissingByPath(path: string): Promise<void> {
  const id = (dirCheck.value?.missing ?? []).find((m) => m.path === path)?.id
  if (id) await repairMissing(id)
}

/* ---------- 检查目录 ---------- */

async function openCheck(): Promise<void> {
  // 上一次保存失败的提示不该带到这次弹窗里
  modalError.value = ''
  dirCheck.value = null
  dirCheckBusy.value = true
  checkModal.value = true
  try {
    const payload = goals.nodes
      .filter((n) => n.kind === 'goal' && n.path)
      .map((n) => ({ id: n.id, name: n.name, path: n.path as string }))
    // payload 由普通对象拼成，但目标可能仍带响应式引用，这里再脱一次代理保险
    dirCheck.value = await window.orbit.goals.checkDirs(JSON.parse(JSON.stringify(payload)))
  } catch (err) {
    modalError.value = err instanceof Error ? err.message : '检查目录失败'
  } finally {
    dirCheckBusy.value = false
  }
}

/** 检查目录里"找不到的文件夹"：重新选一个目录修好这条目标 */
async function repairMissing(id: string): Promise<void> {
  try {
    const rel = await window.orbit.goals.pickDir()
    if (!rel) return
    await updateGoal(id, { path: rel })
    await openCheck()
  } catch (err) {
    modalError.value = err instanceof Error ? err.message : '修复失败'
  }
}

/** 检查目录里"还没成为目标的文件夹"：直接建一条目标（不动目录内容） */
async function claimUntracked(path: string): Promise<void> {
  await createGoalsFromDirs([path], null)
  await openCheck()
}

/* ------------------------------------------------------------------
   其它
   ------------------------------------------------------------------ */

/** 筛选下拉里的选项：全部 + 标记字典 */
const filterOptions = computed(() => [
  { id: 'all', name: '全部' },
  ...goals.labels.map((l) => ({ id: l.id, name: l.name }))
])

function applyFilter(id: string): void {
  setFilter(id)
  filterOpen.value = false
}

function applySort(mode: 'name' | 'date'): void {
  setSort(mode)
  sortOpen.value = false
}

function closeMenus(): void {
  filterOpen.value = false
  sortOpen.value = false
  moreOpen.value = false
  labelPickerOpen.value = false
}

/** 卡片/详情里的倒计时文案 */
function daysText(date: string | null | undefined): { num: string; unit: string } {
  const d = daysUntil(date)
  if (d === null) return { num: '—', unit: '未设日期' }
  if (d < 0) return { num: String(Math.abs(d)), unit: '天前（已过期）' }
  if (d === 0) return { num: '0', unit: '今天到期' }
  return { num: String(d), unit: '天后' }
}

/** 数字标记被几个目标引用 */
function useCount(id: string): number {
  return labelUseCount(id)
}

/** 就地编辑时按 Esc 退出，等同于放弃本次修改（ui 稿没有「取消」按钮） */
function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && editing.value) cancelEdit()
}

onMounted(() => {
  document.addEventListener('pointerdown', closeMenus)
  document.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  document.removeEventListener('pointerdown', closeMenus)
  document.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div class="goals">
    <!-- ---------- 工具条 ---------- -->
    <div class="bar">
      <button
        class="icon-tool"
        :data-tip="goals.view === 'tree' ? '切换到网格视图' : '切换到树视图'"
        aria-label="切换树 / 网格视图"
        @click="setView(goals.view === 'tree' ? 'grid' : 'tree')"
      >
        <svg v-if="goals.view === 'tree'" width="15" height="15" viewBox="0 0 16 16" fill="none">
          <path
            d="M2.8 3.4h10.4M5.5 8h7.7M5.5 12.6h7.7"
            stroke="currentColor"
            stroke-width="1.3"
            stroke-linecap="round"
          />
          <circle cx="3.1" cy="8" r=".85" fill="currentColor" />
          <circle cx="3.1" cy="12.6" r=".85" fill="currentColor" />
        </svg>
        <svg v-else width="15" height="15" viewBox="0 0 16 16" fill="none">
          <rect x="2.6" y="2.6" width="4.4" height="4.4" rx="1.1" stroke="currentColor" stroke-width="1.3" />
          <rect x="9" y="2.6" width="4.4" height="4.4" rx="1.1" stroke="currentColor" stroke-width="1.3" />
          <rect x="2.6" y="9" width="4.4" height="4.4" rx="1.1" stroke="currentColor" stroke-width="1.3" />
          <rect x="9" y="9" width="4.4" height="4.4" rx="1.1" stroke="currentColor" stroke-width="1.3" />
        </svg>
      </button>

      <div class="pop-wrap">
        <button
          class="icon-tool"
          :class="{ on: goals.filter !== 'all' }"
          data-tip="按标记筛选"
          aria-label="按标记筛选"
          @pointerdown.stop
          @click.stop="filterOpen = !filterOpen"
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
            <path
              d="M2.6 3.4h10.8L9.4 8.2v4.1l-2.8 1.4V8.2z"
              stroke="currentColor"
              stroke-width="1.3"
              stroke-linejoin="round"
            />
          </svg>
        </button>
        <div v-if="filterOpen" class="pop">
          <button
            v-for="opt in filterOptions"
            :key="opt.id"
            class="pop-item"
            :class="{ on: goals.filter === opt.id }"
            @click="applyFilter(opt.id)"
          >
            {{ opt.name }}
          </button>
        </div>
      </div>

      <div class="pop-wrap">
        <button
          class="icon-tool"
          data-tip="排序方式"
          aria-label="排序方式"
          @pointerdown.stop
          @click.stop="sortOpen = !sortOpen"
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
            <path
              d="M2.6 4.2h6.6M2.6 8h4.8M2.6 11.8h3"
              stroke="currentColor"
              stroke-width="1.3"
              stroke-linecap="round"
            />
            <path
              d="M12.1 4.6v7M9.8 9.3l2.3 2.3 2.3-2.3"
              stroke="currentColor"
              stroke-width="1.3"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
        <div v-if="sortOpen" class="pop">
          <button class="pop-item" :class="{ on: goals.sort === 'name' }" @click="applySort('name')">
            按名称
          </button>
          <button class="pop-item" :class="{ on: goals.sort === 'date' }" @click="applySort('date')">
            按目标日期
          </button>
        </div>
      </div>

      <span class="vd" />

      <button class="icon-tool" data-tip="新建分组" aria-label="新建分组" @click="openGroupModal()">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
          <path
            d="M2.5 4.7c0-.6.5-1.1 1.1-1.1h2.1l1.3 1.5h5.3c.6 0 1.1.5 1.1 1.1v5.3c0 .6-.5 1.1-1.1 1.1H3.6c-.6 0-1.1-.5-1.1-1.1z"
            stroke="currentColor"
            stroke-width="1.3"
            stroke-linejoin="round"
          />
          <path d="M8 7v3.2M6.4 8.6h3.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
        </svg>
      </button>

      <button class="icon-tool" data-tip="新建目标" aria-label="新建目标" @click="openGoalModal()">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
          <circle cx="8" cy="8" r="5.2" stroke="currentColor" stroke-width="1.3" />
          <path d="M8 5.6v4.8M5.6 8h4.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
        </svg>
      </button>

      <span class="cnt">{{ goals.nodes.filter((n) => n.kind === 'goal').length }} 个目标</span>

      <div class="bar-right">
        <button class="o-btn" @click="openLabels">标签管理</button>
        <button class="o-btn" @click="openCheck">检查目录</button>
      </div>
    </div>

    <!-- ---------- 未打开工作区 ---------- -->
    <div v-if="!workspace.root" class="empty full">
      <div class="mk">◎</div>
      <h3>还没有打开工作区</h3>
      <p>目标是工作区里的一份数据（meta/goals.json）。先打开或新建一个工作区，再来建目标。</p>
      <div class="ebtns">
        <button @click="emit('open-workspace')">打开工作区</button>
      </div>
    </div>

    <!-- ---------- 主体 ---------- -->
    <div v-else class="body" :class="goals.view === 'tree' ? 'tree-mode' : 'grid-mode'">
      <!-- 树 -->
      <aside v-if="goals.view === 'tree'" class="tree">
        <div class="st-list">
          <div
            v-for="row in rows"
            :key="row.node.id"
            class="st-row"
            :class="[
              row.node.kind,
              {
                sel: goals.selectedId === row.node.id,
                open: row.open,
                dragging: dragId === row.node.id,
                'drop-top': dropTarget?.id === row.node.id && dropTarget.zone === 'top',
                'drop-bottom': dropTarget?.id === row.node.id && dropTarget.zone === 'bottom',
                'drop-into': dropTarget?.id === row.node.id && dropTarget.zone === 'into'
              }
            ]"
            :style="{ paddingLeft: `${6 + row.depth * 14}px` }"
            draggable="true"
            @click="select(row.node)"
            @dragstart="onDragStart($event, row.node)"
            @dragover="onDragOver($event, row.node)"
            @dragleave="onDragLeave(row.node)"
            @drop.prevent="onDrop(row.node)"
            @dragend="dragId = null"
          >
            <!-- 折叠箭头：只有分组才显示，点它不改变选中 -->
            <span
              v-if="row.node.kind === 'group'"
              class="tw"
              @click.stop="toggleGroup(row.node.id)"
            >
              ›
            </span>
            <span v-else class="tw-dot" />

            <span class="nm">{{ row.node.name }}</span>

            <span v-if="row.node.kind === 'goal'" class="st-meta">
              <span
                v-for="id in row.node.labels ?? []"
                :key="id"
                class="lb"
                :class="labelOf(id).tone"
                >{{ labelOf(id).name }}</span
              >
            </span>
          </div>

          <div v-if="!rows.length" class="st-empty">
            <template v-if="goals.loading">读取中…</template>
            <template v-else>
              还没有目标。<br />
              新建一个目标，或扫描工作区里已有的目录。
            </template>
          </div>
        </div>

        <div class="tree-foot">
          <span>meta/goals.json</span>
          <span class="live"><span class="d" />已同步</span>
        </div>
      </aside>

      <!-- 详情 -->
      <div v-if="goals.view === 'tree'" class="detail">
        <!-- 没有选中：空状态引导（需求 S18） -->
        <div v-if="!selected" class="empty">
          <div class="mk">◎</div>
          <h3>先从左侧选一个目标</h3>
          <p>也可以直接新建目标，或扫描工作区里已有的目录批量建目标。</p>
          <div class="ebtns">
            <button @click="openGoalModal()">新建目标</button>
            <button class="sec" @click="openBatch">扫描已有目录</button>
          </div>
        </div>

        <!-- 分组详情 -->
        <template v-else-if="selectedIsGroup && selected">
          <div class="sd-head">
            <div class="sd-title-row">
              <span class="sd-title">{{ selected.name }}</span>
              <button class="sd-more" data-tip="更多操作" aria-label="更多操作" @pointerdown.stop @click.stop="moreOpen = !moreOpen">
                ⋯
              </button>
              <div v-if="moreOpen" class="more-menu" @pointerdown.stop>
                <button class="pop-item" @click="openRename(selected)">重命名</button>
                <button class="pop-item" @click="openGroupModal(selected.id)">新建子分组</button>
                <button class="pop-item" @click="openGoalModal(selected.id)">在此分组新建目标</button>
                <button class="pop-item danger" @click="askDelete()">删除分组</button>
              </div>
            </div>
            <div class="sd-path">{{ groupStats.goals }} 个目标 · {{ groupStats.groups }} 个子分组</div>
          </div>

          <div class="sd-counts">
            <div class="c"><span class="n">{{ groupStats.goals }}</span><span class="l">个目标</span></div>
            <div class="c"><span class="n">{{ groupStats.groups }}</span><span class="l">个子分组</span></div>
          </div>

          <div class="sd-sec">
            <h3>内容</h3>
            <div v-if="selectedChildren.length" class="list">
              <div
                v-for="child in selectedChildren"
                :key="child.id"
                class="list-row"
                @click="select(child)"
              >
                <span class="t">{{ child.name }}</span>
                <span class="p">{{ child.kind === 'group' ? '分组' : child.path || '未关联目录' }}</span>
                <span class="go">›</span>
              </div>
            </div>
            <div v-else class="empty inline">
              <h3>这个分组还是空的</h3>
              <p>分组只用来归类。目标可以先建好，目录稍后再关联。</p>
              <div class="ebtns">
                <button @click="openGoalModal(selected?.id ?? null)">新建目标</button>
                <button class="sec" @click="openGroupModal(selected?.id ?? null)">新建子分组</button>
              </div>
            </div>
          </div>
        </template>

        <!-- 目标详情 -->
        <template v-else-if="selected">
          <div class="sd-head">
            <div class="sd-title-row">
              <input
                v-if="editing"
                v-model="editForm.name"
                class="sd-title-input"
                placeholder="目标名称"
              />
              <span v-else class="sd-title">{{ selected.name }}</span>

              <!-- 编辑态只留「完成」，改完点它退出；Esc 也能退出（需求 S16） -->
              <button v-if="editing" class="o-btn dark sd-done-btn" @click="finishEdit">完成</button>
              <button
                v-else
                class="sd-more"
                data-tip="更多操作"
                aria-label="更多操作"
                @pointerdown.stop
                @click.stop="moreOpen = !moreOpen"
              >
                ⋯
              </button>

              <div v-if="moreOpen && !editing" class="more-menu" @pointerdown.stop>
                <button class="pop-item" @click="startEdit">编辑</button>
                <button class="pop-item" @click="openRename(selected)">重命名</button>
                <button class="pop-item" @click="changePath">更换关联目录</button>
                <button v-if="selected.path" class="pop-item" @click="clearPath">清除关联</button>
                <button class="pop-item danger" @click="askDelete()">删除目标</button>
              </div>
            </div>

            <!-- 关联目录只读展示；更换 / 清除走「⋯」菜单，不混进就地编辑 -->
            <div class="sd-dir">
              <span v-if="selected.path" class="sd-path">{{ selected.path }}</span>
              <span v-else class="sd-path none">未关联目录</span>
            </div>

            <div class="sd-labels">
              <template v-if="editing">
                <span v-for="id in editForm.labels" :key="id" class="lb" :class="labelOf(id).tone">
                  {{ labelOf(id).name }}
                  <button class="lb-x" aria-label="移除标记" @click="toggleEditLabel(id)">✕</button>
                </span>
                <button
                  class="lb-add"
                  @pointerdown.stop
                  @click.stop="labelPickerOpen = !labelPickerOpen"
                >
                  ＋ 标签
                </button>
                <!-- 标记选择：只列还没挂上的，避免重复点 -->
                <div v-if="labelPickerOpen" class="lb-picker" @pointerdown.stop>
                  <button
                    v-for="label in unusedEditLabels"
                    :key="label.id"
                    class="pop-item"
                    @click="toggleEditLabel(label.id)"
                  >
                    {{ label.name }}
                  </button>
                  <div v-if="!unusedEditLabels.length" class="pop-item none">没有可添加的标记</div>
                </div>
              </template>
              <template v-else>
                <span
                  v-for="id in selected.labels ?? []"
                  :key="id"
                  class="lb"
                  :class="labelOf(id).tone"
                  >{{ labelOf(id).name }}</span
                >
                <span v-if="!(selected.labels ?? []).length" class="none-text">还没有标记</span>
              </template>
            </div>
          </div>

          <div class="sd-cards">
            <div class="sd-card">
              <div class="cap">目标日期</div>
              <input v-if="editing" v-model="editForm.exam" type="date" class="sd-date" />
              <div v-else class="val">{{ selected.exam || '—' }}</div>
              <div class="sub">
                {{ selectedDays === null ? '未设目标日期' : `距今 ${selectedDays} 天` }}
              </div>
            </div>
            <div class="sd-card na">
              <div class="cap">覆盖度<span class="chip">v2.2</span></div>
              <div class="val">—</div>
              <div class="sub">章节勾选后显示</div>
            </div>
            <div class="sd-card na">
              <div class="cap">掌握度<span class="chip">v2.2</span></div>
              <div class="val">—</div>
              <div class="sub">复习卡片后计算</div>
            </div>
          </div>

          <!-- 数量统计：笔记数现算，导图与错题要等对应模块落地 -->
          <div class="sd-counts">
            <div class="c"><span class="n">{{ selectedNoteCount }}</span><span class="l">篇笔记</span></div>
            <div class="c"><span class="n">—</span><span class="l">张导图</span></div>
            <div class="c"><span class="n">—</span><span class="l">道错题</span></div>
          </div>

          <div class="sd-sec">
            <h3>备注</h3>
            <textarea
              v-if="editing"
              v-model="editForm.note"
              class="sd-note-input"
              placeholder="点击添加备注…"
            />
            <p v-else class="sd-note" :class="{ empty: !selected.note }">
              {{ selected.note || '还没有备注' }}
            </p>
          </div>

          <div class="sd-sec">
            <h3>
              倒数日
              <span class="more" @click="emit('navigate', 'countdowns')">查看全部 ›</span>
            </h3>
            <div class="cd-line">
              <span class="n">{{ daysText(selected.exam).num }}</span>
              <span class="u">{{ daysText(selected.exam).unit }}</span>
              <span class="p">{{ selected.exam || '在详情里设置目标日期后显示' }}</span>
            </div>
          </div>

          <div v-if="modalError" class="err">{{ modalError }}</div>
        </template>
      </div>

      <!-- 网格 -->
      <div v-else class="grid">
        <div v-for="goal in gridGoals" :key="goal.id" class="sg-card" @click="openFromGrid(goal)">
          <div>
            <div class="sg-name">{{ goal.name }}</div>
            <div class="sg-code">{{ goal.path || '未关联目录' }}</div>
          </div>
          <div class="sg-labels">
            <span v-for="id in goal.labels ?? []" :key="id" class="lb" :class="labelOf(id).tone">
              {{ labelOf(id).name }}
            </span>
          </div>
          <div class="sg-cd">
            <span class="n">{{ daysText(goal.exam).num }}</span>
            <span class="u">{{ daysText(goal.exam).unit }}</span>
          </div>
          <div class="sg-foot"><span>{{ noteCountUnder(goal.path) }} 篇笔记</span></div>
        </div>

        <div v-if="!gridGoals.length" class="empty inline">
          <h3>还没有目标</h3>
          <p>新建一个目标，或扫描工作区里已有的目录。</p>
          <div class="ebtns">
            <button @click="openGoalModal()">新建目标</button>
            <button class="sec" @click="openBatch">扫描已有目录</button>
          </div>
        </div>
      </div>
    </div>

    <!-- ---------- 新建目标 ---------- -->
    <AppModal v-if="goalModal" title="新建目标" wide @close="goalModal = false">
      <div class="o-row">
        <div class="k">名称</div>
        <div class="v"><input v-model="goalForm.name" class="o-input" placeholder="例如：高等数学" autofocus /></div>
      </div>
      <div class="o-row">
        <div class="k">所属分组</div>
        <div class="v">
          <select v-model="goalForm.parentId" class="o-input">
            <option value="">顶层</option>
            <option v-for="g in groupOptions" :key="g.id" :value="g.id">{{ g.label }}</option>
          </select>
        </div>
      </div>
      <div class="o-row">
        <div class="k">关联目录</div>
        <div class="v">
          <div class="path-field">
            <input
              v-model="goalForm.path"
              class="o-input"
              placeholder="留空即不关联"
              @input="goalForm.pathTouched = true"
            />
            <button class="o-btn" @click="pickGoalPath">浏览…</button>
          </div>
          <div class="o-hint">目录只表示笔记放哪，不影响目标本身；关联已有目录不会改动其中任何文件。</div>
        </div>
      </div>
      <div v-if="goalForm.path" class="o-row">
        <div class="k" />
        <div class="v">
          <label class="check">
            <input v-model="goalForm.createDir" type="checkbox" />
            目录不存在时自动创建
          </label>
        </div>
      </div>
      <div class="o-row">
        <div class="k">标记</div>
        <div class="v">
          <div class="lb-pick">
            <button
              v-for="label in goals.labels"
              :key="label.id"
              class="lb pick"
              :class="[label.tone, { on: goalForm.labels.includes(label.id) }]"
              @click="
                goalForm.labels.includes(label.id)
                  ? goalForm.labels.splice(goalForm.labels.indexOf(label.id), 1)
                  : goalForm.labels.push(label.id)
              "
            >
              {{ label.name }}
            </button>
          </div>
          <div class="o-hint">标记在「标签管理」里增删改，改一次所有目标同步。</div>
        </div>
      </div>
      <div class="o-row">
        <div class="k">目标日期</div>
        <div class="v"><input v-model="goalForm.exam" type="date" class="o-input" /></div>
      </div>
      <div class="o-row">
        <div class="k">备注</div>
        <div class="v"><textarea v-model="goalForm.note" class="o-input" placeholder="可选" /></div>
      </div>
      <div v-if="modalError" class="err">{{ modalError }}</div>

      <template #foot>
        <button class="o-btn" @click="goalModal = false">取消</button>
        <button class="o-btn dark" @click="submitGoal">创建</button>
      </template>
    </AppModal>

    <!-- ---------- 新建分组 ---------- -->
    <AppModal v-if="groupModal" title="新建分组" @close="groupModal = false">
      <div class="o-row">
        <div class="k">名称</div>
        <div class="v"><input v-model="groupForm.name" class="o-input" placeholder="例如：理工类" autofocus /></div>
      </div>
      <div class="o-row">
        <div class="k">上级分组</div>
        <div class="v">
          <select v-model="groupForm.parentId" class="o-input">
            <option value="">顶层</option>
            <option v-for="g in groupOptions" :key="g.id" :value="g.id">{{ g.label }}</option>
          </select>
        </div>
      </div>
      <div class="o-hint">分组只用来归类，可以任意嵌套，不带目标元数据。</div>
      <div v-if="modalError" class="err">{{ modalError }}</div>

      <template #foot>
        <button class="o-btn" @click="groupModal = false">取消</button>
        <button class="o-btn dark" @click="submitGroup">创建</button>
      </template>
    </AppModal>

    <!-- ---------- 标签管理 ---------- -->
    <AppModal v-if="labelModal" title="标签管理" wide @close="labelModal = false">
      <div v-if="goals.labels.length" class="lb-list">
        <div v-for="label in goals.labels" :key="label.id" class="lb-row">
          <input v-model="label.name" class="o-input nm-input" @change="saveLabelRow(label)" />
          <select v-model="label.tone" class="o-input tone-input" @change="saveLabelRow(label)">
            <option value="t1">深</option>
            <option value="t2">中</option>
            <option value="t3">浅</option>
          </select>
          <span class="use">{{ useCount(label.id) }} 个目标</span>
          <button class="o-btn" @click="removeLabelRow(label)">删除</button>
        </div>
      </div>
      <div v-else class="st-empty">还没有标记。名称与档位都只用灰阶，不用彩色。</div>

      <div class="lb-add-row">
        <input v-model="newLabel.name" class="o-input" placeholder="新标记名称" @keyup.enter="submitNewLabel" />
        <select v-model="newLabel.tone" class="o-input tone-input">
          <option value="t1">深</option>
          <option value="t2">中</option>
          <option value="t3">浅</option>
        </select>
        <button class="o-btn dark" @click="submitNewLabel">添加</button>
      </div>
      <div class="o-hint">改名或删除一处生效，所有引用它的目标同步变化。</div>

      <template #foot>
        <button class="o-btn" @click="labelModal = false">关闭</button>
      </template>
    </AppModal>

    <!-- ---------- 批量选择目录 ---------- -->
    <AppModal v-if="batchModal" title="批量选择目录" wide @close="batchModal = false">
      <div class="batch-bar">
        <input v-model="dirFilter" class="o-input" placeholder="过滤目录…" />
        <select v-model="dirSort" class="o-input sort-select" aria-label="排序方式">
          <option value="asc">名称 A → Z</option>
          <option value="desc">名称 Z → A</option>
        </select>
      </div>

      <!-- 目录按层级缩进展示：父级可以收起，勾选只针对目录本身，不会连带子目录 -->
      <div v-if="dirRows.length" class="dir-tree">
        <div
          v-for="row in dirRows"
          :key="row.node.path"
          class="dir-row"
          :style="{ paddingLeft: `${4 + row.depth * 16}px` }"
        >
          <button
            v-if="row.hasKids && !dirFiltering"
            type="button"
            class="tw"
            :class="{ open: row.open }"
            :data-tip="row.open ? '收起' : '展开'"
            :aria-label="row.open ? '收起' : '展开'"
            @click="toggleDirOpen(row.node.path)"
          >
            ›
          </button>
          <span v-else class="tw-dot" />

          <label class="pick">
            <input
              type="checkbox"
              :checked="dirPicked.has(row.node.path)"
              @change="toggleDirPick(row.node.path)"
            />
            <span class="nm" :data-tip="row.node.path">{{ row.node.name }}</span>
          </label>
        </div>
      </div>
      <div v-else class="st-empty">
        <template v-if="dirList.length">没有匹配的目录。</template>
        <template v-else>
          工作区里没有可登记的目录。<br />已经是目标的目录不会重复列出。
        </template>
      </div>
      <div class="o-hint">名称取目录末段，目录内容原样不动，只写一条目标记录。</div>
      <div v-if="modalError" class="err">{{ modalError }}</div>

      <template #foot>
        <button class="o-btn" @click="batchModal = false">取消</button>
        <button class="o-btn dark" :disabled="!dirPicked.size" @click="submitBatch">
          建为 {{ dirPicked.size }} 个目标
        </button>
      </template>
    </AppModal>

    <!-- ---------- 检查目录 ---------- -->
    <!-- 底部已有「关闭」入口，这里不再放右上角 ✕ -->
    <AppModal
      v-if="checkModal"
      title="检查目录"
      wide
      :closable="false"
      @close="checkModal = false"
    >
      <div class="check-lead">
        只读检查：目标与磁盘目录是否对得上，不会改动任何文件。
        <span class="chip">只读</span>
      </div>

      <div v-if="dirCheckBusy" class="st-empty">检查中…</div>
      <template v-else-if="dirCheck">
        <div class="check-group">
          <h4>找不到的文件夹（{{ dirCheck.missing.length }}）</h4>
          <div v-if="missingRows.length" class="dir-tree short">
            <div
              v-for="row in missingRows"
              :key="row.path"
              class="dir-row"
              :style="{ paddingLeft: `${4 + row.depth * 16}px` }"
            >
              <span class="tw-dot" />
              <span class="nm" :data-tip="row.path">{{ row.name }}</span>
              <button
                v-if="isMissingLeaf(row.path)"
                class="o-btn"
                @click="repairMissingByPath(row.path)"
              >
                重新选择
              </button>
            </div>
          </div>
          <div v-else class="check-none">没有差异</div>
        </div>

        <div class="check-group">
          <h4>还没成为目标的文件夹（{{ dirCheck.untracked.length }}）</h4>
          <div v-if="untrackedRows.length" class="dir-tree short">
            <div
              v-for="row in untrackedRows"
              :key="row.path"
              class="dir-row"
              :style="{ paddingLeft: `${4 + row.depth * 16}px` }"
            >
              <span class="tw-dot" />
              <span class="nm" :data-tip="row.path">{{ row.name }}</span>
              <button class="o-btn" @click="claimUntracked(row.path)">建为目标</button>
            </div>
          </div>
          <div v-else class="check-none">没有差异</div>
        </div>

        <div class="check-group">
          <h4>被多个目标指向的文件夹（{{ dirCheck.shared.length }}）</h4>
          <div v-if="sharedRows.length" class="dir-tree short">
            <div
              v-for="row in sharedRows"
              :key="row.path"
              class="dir-row"
              :style="{ paddingLeft: `${4 + row.depth * 16}px` }"
            >
              <span class="tw-dot" />
              <span class="nm" :data-tip="row.path">{{ row.name }}</span>
              <span class="tag">{{ sharedNames(row.path) }}</span>
            </div>
          </div>
          <div v-else class="check-none">没有差异</div>
        </div>
      </template>
      <div v-if="modalError" class="err">{{ modalError }}</div>

      <template #foot>
        <button class="o-btn" @click="checkModal = false">关闭</button>
      </template>
    </AppModal>

    <!-- ---------- 重命名 ---------- -->
    <AppModal v-if="renameTarget" title="重命名" @close="renameTarget = null">
      <div class="o-row">
        <div class="k">名称</div>
        <div class="v">
          <input v-model="renameValue" class="o-input" autofocus @keyup.enter="submitRename" />
        </div>
      </div>
      <div v-if="modalError" class="err">{{ modalError }}</div>

      <template #foot>
        <button class="o-btn" @click="renameTarget = null">取消</button>
        <button class="o-btn dark" @click="submitRename">保存</button>
      </template>
    </AppModal>

    <!-- ---------- 删除确认 ---------- -->
    <AppModal v-if="pendingDelete" title="删除目标" @close="pendingDelete = null">
      <p class="del-lead">
        将删除「{{ pendingDelete.name }}」{{ pendingDelete.kind === 'group' ? '及其子节点' : '' }}。
        默认只删目标记录，不碰磁盘上的文件。
      </p>

      <label v-if="deleteDirOptions.length" class="check block">
        <input v-model="deleteWithDir" type="checkbox" />
        同时删除关联目录（移入回收目录，不真删除）
        <span v-for="p in deleteDirOptions" :key="p" class="p">{{ p }}</span>
      </label>

      <template #foot>
        <button class="o-btn" @click="pendingDelete = null">取消</button>
        <button class="o-btn danger" @click="confirmDelete">删除</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.goals {
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* ---------- 工具条 ---------- */
.bar {
  height: 52px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 20px;
  border-bottom: 1px solid var(--line-soft);
}

.bar .cnt {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-3);
  letter-spacing: 0.04em;
}

.bar-right {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
}

.vd {
  width: 1px;
  height: 18px;
  background: var(--line);
  margin: 0 2px;
  flex-shrink: 0;
}

.icon-tool {
  width: 30px;
  height: 30px;
  padding: 0;
  flex-shrink: 0;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-3);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.14s;
}

.icon-tool:hover {
  border-color: var(--ink-3);
  color: var(--ink);
}

.icon-tool.on {
  background: var(--active);
  border-color: var(--line);
  color: var(--ink);
}

.icon-tool svg {
  display: block;
}

/* 下拉菜单 */
.pop-wrap {
  position: relative;
}

.pop {
  position: absolute;
  top: 34px;
  left: 0;
  z-index: 40;
  min-width: 132px;
  padding: 5px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  box-shadow: 0 12px 28px rgba(10, 15, 22, 0.14);
}

.pop-item {
  display: block;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
}

.pop-item:hover {
  background: var(--hover);
  color: var(--ink);
}

.pop-item.on {
  background: var(--active);
  color: var(--ink);
  font-weight: 600;
}

.pop-item.danger {
  color: var(--ink);
}

/* ---------- 主体 ---------- */
.body {
  flex: 1;
  min-height: 0;
  display: flex;
}

.tree {
  width: 308px;
  flex-shrink: 0;
  border-right: 1px solid var(--line-soft);
  display: flex;
  flex-direction: column;
}

.st-list {
  flex: 1;
  overflow: auto;
  padding: 8px 8px 16px;
}

.st-list::-webkit-scrollbar {
  width: 8px;
}

.st-list::-webkit-scrollbar-thumb {
  background: var(--line);
  border-radius: 8px;
  border: 2px solid var(--paper);
}

.st-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 40px;
  padding-right: 10px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.12s;
}

.st-row:hover {
  background: var(--hover);
}

.st-row.dragging {
  opacity: 0.4;
}

.st-row.drop-top {
  box-shadow: inset 0 2px 0 var(--ink);
}

.st-row.drop-bottom {
  box-shadow: inset 0 -2px 0 var(--ink);
}

.st-row.drop-into {
  background: var(--active);
  outline: 1px dashed var(--ink-3);
  outline-offset: -1px;
}

.st-row .tw {
  width: 12px;
  flex-shrink: 0;
  text-align: center;
  color: var(--ink-4);
  font-size: 10px;
  transition: transform 0.15s;
}

.st-row.open .tw {
  transform: rotate(90deg);
}

.st-row .tw-dot {
  width: 12px;
  flex-shrink: 0;
}

.st-row .nm {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: var(--ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.st-row.group .nm {
  color: var(--ink-3);
}

.st-row.goal .nm {
  color: var(--ink);
  font-weight: 500;
}

.st-row.sel {
  background: var(--active);
}

.st-row.sel::before {
  content: '';
  position: absolute;
  left: 0;
  top: 7px;
  bottom: 7px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--ink);
}

.st-row.sel .nm {
  font-weight: 600;
  color: var(--ink);
}

.st-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.tree-foot {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  border-top: 1px solid var(--line-soft);
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-4);
}

.tree-foot .live {
  display: flex;
  align-items: center;
  gap: 5px;
}

.tree-foot .live .d {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--ink-3);
}

/* ---------- 标记 chip ---------- */
.lb {
  font-size: 10px;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 5px;
  white-space: nowrap;
  background: var(--line-soft);
  color: var(--ink-2);
}

.lb.t1 {
  background: var(--ink);
  color: #fff;
}

.lb.t2 {
  background: #dde1e6;
  color: var(--ink);
}

.lb.t3 {
  background: var(--paper);
  color: var(--ink-3);
  border: 1px solid var(--line);
}

.lb.pick {
  cursor: pointer;
  border: 1px dashed var(--line);
  background: var(--paper);
  color: var(--ink-3);
  padding: 5px 9px;
  font-size: 11px;
}

.lb.pick.on {
  background: var(--ink);
  border-color: var(--ink);
  border-style: solid;
  color: #fff;
}

/* ---------- 详情 ---------- */
.detail {
  flex: 1;
  min-width: 0;
  overflow: auto;
  padding: 30px 40px 56px;
  position: relative;
}

.detail::-webkit-scrollbar {
  width: 8px;
}

.detail::-webkit-scrollbar-thumb {
  background: var(--line);
  border-radius: 8px;
  border: 2px solid var(--paper);
}

.sd-head {
  padding-bottom: 20px;
  border-bottom: 1px solid var(--line-soft);
}

.sd-title-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.sd-title {
  font-size: 23px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: var(--ink);
}

.sd-title-input {
  flex: 1;
  min-width: 0;
  margin-left: -6px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  padding: 2px 6px;
  font-family: var(--font-sans);
  font-size: 23px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: var(--ink);
  outline: none;
  transition: border-color 0.14s, background 0.14s, box-shadow 0.14s;
}

.sd-title-input:hover {
  border-color: var(--line);
}

.sd-title-input:focus {
  border-color: var(--ink-3);
  background: var(--paper);
  box-shadow: 0 0 0 3px var(--line-soft);
}

/* 编辑态右上角的「完成」 */
.sd-done-btn {
  margin-left: auto;
  height: 28px;
  font-size: 12px;
  padding: 0 12px;
}

.sd-more {
  margin-left: auto;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-3);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
}

.sd-more:hover {
  border-color: var(--ink-3);
  color: var(--ink);
}

.more-menu {
  position: absolute;
  right: 0;
  top: 32px;
  z-index: 40;
  min-width: 150px;
  padding: 5px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  box-shadow: 0 12px 28px rgba(10, 15, 22, 0.14);
}

.sd-dir {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  flex-wrap: wrap;
}

.sd-path {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
  letter-spacing: 0.02em;
}

.sd-path.none {
  color: var(--ink-4);
}

.sd-labels {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 14px;
  flex-wrap: wrap;
}

/* chip 上的删除叉：平时很轻，hover 才明显 */
.lb-x {
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  font-size: 10px;
  line-height: 1;
  padding: 0 0 0 4px;
  opacity: 0.55;
}

.lb-x:hover {
  opacity: 1;
}

.lb-add {
  height: 20px;
  padding: 0 8px;
  border: 1px dashed var(--line);
  border-radius: 5px;
  background: var(--paper);
  color: var(--ink-3);
  font-family: var(--font-sans);
  font-size: 11px;
  cursor: pointer;
  transition: all 0.14s;
}

.lb-add:hover {
  border-color: var(--ink-3);
  color: var(--ink);
}

.lb-picker {
  position: absolute;
  left: 0;
  top: 26px;
  z-index: 40;
  min-width: 140px;
  padding: 5px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  box-shadow: 0 12px 28px rgba(10, 15, 22, 0.14);
}

.lb-picker .pop-item.none {
  color: var(--ink-4);
  cursor: default;
}

.lb-picker .pop-item.none:hover {
  background: transparent;
  color: var(--ink-4);
}

.none-text {
  font-size: 11.5px;
  color: var(--ink-4);
}

.sd-cards {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
  margin-top: 22px;
}

.sd-card {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 16px 18px 15px;
}

.sd-card .cap {
  display: flex;
  align-items: center;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--ink-3);
}

.sd-card .cap .chip {
  font-size: 8.5px;
  letter-spacing: 0.04em;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--line-soft);
  color: var(--ink-4);
  text-transform: none;
}

.sd-card .val {
  font-family: var(--font-mono);
  font-size: 21px;
  color: var(--ink);
  margin-top: 10px;
  line-height: 1.2;
  letter-spacing: -0.02em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sd-card .sub {
  font-size: 11.5px;
  color: var(--ink-3);
  margin-top: 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sd-card.na .val {
  color: var(--ink-4);
}

.sd-date {
  width: 100%;
  height: 30px;
  margin: 6px 0 0 -4px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  padding: 0 4px;
  font-family: var(--font-mono);
  font-size: 17px;
  color: var(--ink);
  outline: none;
  cursor: pointer;
  transition: border-color 0.14s, background 0.14s;
}

.sd-date:hover {
  border-color: var(--line);
}

.sd-date:focus {
  border-color: var(--ink-3);
  background: var(--paper);
}

/* 备注输入：默认透明，聚焦才显出边框与底色 */
.sd-note-input {
  width: calc(100% + 20px);
  min-height: 64px;
  margin-left: -10px;
  resize: vertical;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  padding: 8px 10px;
  font-family: var(--font-sans);
  font-size: 13px;
  line-height: 1.85;
  color: var(--ink-2);
  outline: none;
  transition: border-color 0.14s, background 0.14s;
}

.sd-note-input:hover {
  border-color: var(--line);
}

.sd-note-input:focus {
  border-color: var(--ink-3);
  background: var(--paper);
}

.sd-note-input::placeholder {
  color: var(--ink-4);
}

.sd-sec {
  margin-top: 26px;
}

.sd-sec > h3 {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink);
  margin-bottom: 10px;
}

.sd-sec > h3 .more {
  font-size: 11.5px;
  color: var(--ink-3);
  cursor: pointer;
  font-weight: 400;
}

.sd-sec > h3 .more:hover {
  color: var(--ink);
}

.sd-note {
  font-size: 13px;
  line-height: 1.85;
  color: var(--ink-2);
  white-space: pre-wrap;
}

.sd-note.empty {
  color: var(--ink-4);
}

.sd-counts {
  display: flex;
  gap: 26px;
  margin-top: 18px;
  padding: 14px 2px;
  border-top: 1px solid var(--line-soft);
  border-bottom: 1px solid var(--line-soft);
}

.sd-counts .c {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.sd-counts .n {
  font-family: var(--font-mono);
  font-size: 15px;
  color: var(--ink);
}

.sd-counts .l {
  font-size: 11.5px;
  color: var(--ink-3);
}

.cd-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.cd-line .n {
  font-family: var(--font-mono);
  font-size: 26px;
  line-height: 1;
  letter-spacing: -0.03em;
  color: var(--ink);
}

.cd-line .u {
  font-size: 11.5px;
  color: var(--ink-3);
}

.cd-line .p {
  margin-left: 8px;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-4);
}

/* 列表（分组内容 / 检查目录） */
.list {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  overflow: hidden;
}

.list-row {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 13px 18px;
  border-bottom: 1px solid var(--line-soft);
  cursor: pointer;
  transition: background 0.14s;
}

.list-row:last-child {
  border-bottom: none;
}

.list-row:hover {
  background: var(--hover);
}

.list-row .t {
  font-size: 13.5px;
  font-weight: 500;
  min-width: 140px;
  color: var(--ink);
}

.list-row .p {
  flex: 1;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.list-row .go {
  color: var(--ink-4);
  font-size: 13px;
}

/* ---------- 网格 ---------- */
.grid {
  flex: 1;
  overflow: auto;
  padding: 24px 32px 40px;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(228px, 1fr));
  gap: 14px;
  align-content: start;
}

.sg-card {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  cursor: pointer;
  transition: border-color 0.16s;
}

.sg-card:hover {
  border-color: var(--ink-4);
}

.sg-name {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--ink);
  line-height: 1.35;
}

.sg-code {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-4);
  margin-top: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sg-labels {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
  min-height: 16px;
}

.sg-cd {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.sg-cd .n {
  font-family: var(--font-mono);
  font-size: 25px;
  color: var(--ink);
  line-height: 1;
  letter-spacing: -0.03em;
}

.sg-cd .u {
  font-size: 11.5px;
  color: var(--ink-3);
}

.sg-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 11px;
  border-top: 1px solid var(--line-soft);
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-3);
}

/* ---------- 空状态 ---------- */
.empty {
  min-height: 100%;
  padding: 64px 40px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  text-align: center;
}

.empty.full {
  flex: 1;
}

.empty.inline {
  min-height: 0;
  padding: 26px 16px;
  border: 1px dashed var(--line);
  border-radius: var(--radius-sm);
  grid-column: 1 / -1;
}

.empty .mk {
  width: 52px;
  height: 52px;
  margin-bottom: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px dashed var(--line);
  border-radius: 50%;
  font-family: var(--font-mono);
  font-size: 26px;
  color: var(--ink-4);
}

.empty h3 {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--ink-2);
}

.empty p {
  max-width: 340px;
  font-size: 12.5px;
  color: var(--ink-3);
  line-height: 1.8;
}

.ebtns {
  display: flex;
  gap: 8px;
  margin-top: 12px;
  flex-wrap: wrap;
  justify-content: center;
}

.ebtns button {
  height: 32px;
  padding: 0 14px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 12.5px;
  cursor: pointer;
  transition: all 0.15s;
}

.ebtns button:hover {
  border-color: var(--ink);
  background: var(--ink);
  color: #fff;
}

.ebtns button.sec {
  color: var(--ink-3);
}

.ebtns button.sec:hover {
  background: var(--paper);
  border-color: var(--ink-3);
  color: var(--ink);
}

.st-empty {
  padding: 26px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--ink-3);
  line-height: 1.9;
}

/* ---------- 弹窗里的零件 ---------- */
.path-field {
  display: flex;
  align-items: center;
  gap: 8px;
}

.path-field .o-input {
  flex: 1;
  min-width: 0;
}

.check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--ink-2);
  cursor: pointer;
}

.check.block {
  flex-wrap: wrap;
  line-height: 1.7;
}

.check input {
  accent-color: var(--ink);
  cursor: pointer;
}

.check .p {
  width: 100%;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-3);
  padding-left: 22px;
  word-break: break-all;
}

.lb-list {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.lb-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 11px;
  border-bottom: 1px solid var(--line-soft);
}

.lb-row:last-child {
  border-bottom: none;
}

.nm-input {
  flex: 1;
  min-width: 0;
  height: 30px;
}

.tone-input {
  width: 74px;
  flex-shrink: 0;
  height: 30px;
}

.lb-row .use {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-4);
  white-space: nowrap;
}

.lb-add-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
}

.batch-bar {
  display: flex;
  gap: 8px;
  margin-bottom: 10px;
}

/* 过滤框吃掉剩余宽度；o-input 默认 width:100%，在 flex 里必须显式收缩 */
.batch-bar .o-input {
  flex: 1;
  min-width: 0;
}

/* 排序下拉：固定宽度，不跟过滤框抢空间 */
.sort-select {
  width: 132px;
  flex-shrink: 0;
}

/* 目录树容器：批量选择与检查目录共用 */
.dir-tree {
  max-height: 300px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  padding: 4px;
}

/* 检查目录里三组各一截，避免一组长到把别的挤出视野 */
.dir-tree.short {
  max-height: 180px;
}

.dir-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px 5px 0;
  border-radius: 5px;
  font-size: 12.5px;
  color: var(--ink-2);
}

.dir-row:hover {
  background: var(--hover);
}

/* 折叠箭头：与目标树同一套视觉语言 */
.dir-row .tw {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--ink-4);
  font-size: 10px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: transform 0.15s;
}

.dir-row .tw.open {
  transform: rotate(90deg);
}

/* 没有子目录的行用等宽占位，保证同一层名称左对齐 */
.dir-row .tw-dot {
  width: 16px;
  flex-shrink: 0;
}

.dir-row .pick {
  display: flex;
  align-items: center;
  gap: 7px;
  flex: 1;
  min-width: 0;
  cursor: pointer;
}

.dir-row .pick input {
  flex-shrink: 0;
  accent-color: var(--ink);
  cursor: pointer;
}

.dir-row .nm {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: var(--ink);
}

/* 行尾动作按钮：靠右，比工具栏按钮小一号 */
.dir-row .o-btn {
  margin-left: auto;
  height: 24px;
  font-size: 11px;
  padding: 0 8px;
}

/* 行尾说明（共用目录被哪些目标指着） */
.dir-row .tag {
  margin-left: auto;
  max-width: 55%;
  font-family: var(--font-mono);
  font-size: 9.5px;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--line-soft);
  color: var(--ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.check-lead {
  font-size: 12.5px;
  color: var(--ink-2);
  line-height: 1.8;
  margin-bottom: 12px;
}

.check-lead .chip {
  font-family: var(--font-mono);
  font-size: 9px;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--line-soft);
  color: var(--ink-3);
  margin-left: 6px;
}

.check-group + .check-group {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--line-soft);
}

.check-group h4 {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
  margin-bottom: 8px;
}

.check-none {
  font-size: 11.5px;
  color: var(--ink-4);
  padding: 2px;
}

.del-lead {
  font-size: 13px;
  line-height: 1.8;
  color: var(--ink-2);
  margin-bottom: 14px;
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

/* 窄窗口：树收窄、卡片三列变单列 */
@media (max-width: 1180px) {
  .tree {
    width: 250px;
  }

  .detail {
    padding: 24px 22px 40px;
  }

  .sd-cards {
    grid-template-columns: 1fr;
  }

  .bar {
    padding: 0 12px;
    gap: 6px;
  }

  .bar .cnt {
    display: none;
  }
}
</style>
