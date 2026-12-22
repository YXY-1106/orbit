<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import NoteTree from '../components/NoteTree.vue'
import MarkdownEditor from '../components/MarkdownEditor.vue'
import FileViewer from '../components/FileViewer.vue'
import Palette from '../components/Palette.vue'
import SplitHandle from '../components/SplitHandle.vue'
import type { NoteHistoryEntry, SearchHit, WorkspaceNode } from '../../../shared/types'
import { isImagePath, PREVIEWABLE_RE } from '../../../shared/fileKinds'
import type { TreeEditing } from '../types/tree'
import type { NoteTab } from '../stores/notes'
import { setWorkspaceConfig, workspace } from '../composables/useWorkspace'
import { searchIndex } from '../composables/useSearchIndex'
import { layout, saveLayout } from '../composables/useLayout'
import { blockKeymap, useKeyCommand } from '../composables/useKeymap'
import { notesUi } from '../composables/useNotesUi'
import { normalizeKey, slugify } from '../editor/slug'
import { go } from '../composables/useNav'
import * as T from '../stores/tasks'
import {
  notes,
  applyLocalChange,
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  createFolder,
  createNote,
  discardDraft,
  findNode,
  getText,
  moveNode,
  openFile,
  openNote,
  parentOf,
  renameNode,
  replaceText,
  resetNotes,
  restoreDraft,
  saveActiveNow,
  setActive,
  setEncoding,
  tabKindOf,
  targetParent,
  titleOf,
  trashNode
} from '../stores/notes'

/**
 * 笔记模块：文件树 + 标签 + 单窗格编辑器 + 大纲。
 * 编辑器由 MarkdownEditor 负责，这里只处理“打开什么、怎么改文件名、快捷键”。
 */
const emit = defineEmits<{
  (e: 'open-workspace'): void
  (e: 'toggle-sidebar'): void
}>()

const filter = ref('')
/**
 * 文件树展开的目录、大纲栏开关都放在 useNotesUi 里：
 * 会话快照要读写它们，放在这里 App 拿不到。
 */
const expanded = computed(() => notesUi.expanded)
const outlineOpen = computed({
  get: () => notesUi.outlineOpen,
  set: (value: boolean) => {
    notesUi.outlineOpen = value
  }
})
const editing = ref<TreeEditing | null>(null)
const treeFocused = ref(false)
const menu = ref<{ node: WorkspaceNode; x: number; y: number } | null>(null)
const pendingTrash = ref<WorkspaceNode | null>(null)
/** 双链目标不存在时，待确认新建的笔记名 */
const pendingLink = ref<string | null>(null)
/** 点击非 Markdown 附件时，待确认打开方式的文件 */
const pendingAttach = ref<WorkspaceNode | null>(null)
/** 附件打开确认框里「记住这次选择」的勾选项 */
const rememberAttach = ref(false)
const editorRef = ref<InstanceType<typeof MarkdownEditor> | null>(null)
const palette = ref<'search' | 'quick' | null>(null)
/** 搜索面板的预填词（点 #标签 时带过来） */
const paletteQuery = ref('')
/** 一次性提示（导出成功之类），几秒后自动消失 */
const flash = ref('')
/** 导出中：避免重复点按钮弹出多个保存框 */
const exporting = ref(false)
const sideTab = ref<'outline' | 'backlinks'>('outline')
const backlinks = ref<SearchHit[]>([])
/** 编辑器右上角「更多」菜单：查找替换、导出 PDF 这类低频操作收在里面，默认不占位置 */
const moreOpen = ref(false)
/** 标签页右键菜单：记录被右击的标签与鼠标位置 */
const tabMenu = ref<{ relPath: string; x: number; y: number } | null>(null)
/** 状态栏的 diff 详情弹层 */
const saveInfoOpen = ref(false)
/** 状态栏字数详情 / 编码菜单 */
const statOpen = ref(false)
const encOpen = ref(false)
/** 历史版本弹窗 */
const historyOpen = ref(false)
const historyEntries = ref<NoteHistoryEntry[]>([])
const historySel = ref<string | null>(null)
const historyContent = ref('')
const historyLoading = ref(false)
/** 当前标签在标签栏中的位置，用来判断「关闭右侧」有没有可关的标签 */
const tabMenuIndex = computed(() => {
  const rel = tabMenu.value?.relPath
  return rel ? notes.tabs.findIndex((t) => t.relPath === rel) : -1
})
/** 标签拖出状态：拖过阈值就开始后台预创建窗口，普通点击仍然只是切标签 */
interface TabDrag {
  relPath: string
  startX: number
  startY: number
  moved: boolean
  /** 指针捕获要等确认是拖拽后再做，否则点击关闭按钮会被改派到标签上 */
  pointerId: number
  el: HTMLElement
  /** 拖拽过 8px 后就开始后台加载窗口，松手时直接显示，把加载时间藏进拖拽手势 */
  prepared?: Promise<number>
}
const tabDrag = ref<TabDrag | null>(null)
const suppressTabClick = ref(false)

/** 三种视图按这个顺序循环，图标按钮点一次切到下一个 */
const MODES = [
  { key: 'live', label: '实时预览' },
  { key: 'source', label: '源码' },
  { key: 'split', label: '分屏' }
] as const

/** 当前视图的名称，用于图标按钮的提示文案 */
const modeLabel = computed(() => MODES.find((m) => m.key === notes.mode)?.label ?? MODES[0].label)

let offExternal: (() => void) | null = null

/** 当前标签是只读文件时，右侧换成文件查看器 */
const isFileTab = computed(() => tabKindOf(notes.active) === 'file')

/** 当前查看的图片所在目录里的全部图片，按文件树顺序排，供左右方向键切换 */
const siblingImages = computed<string[]>(() => {
  const active = notes.active
  if (!active || !isImagePath(active)) return []
  const parent = parentOf(active)
  const nodes = parent ? findNode(workspace.tree, parent)?.children ?? [] : workspace.tree
  return nodes.filter((n) => n.type === 'file' && isImagePath(n.name)).map((n) => n.relPath)
})

/** 图片查看器里按方向键 / 点切换按钮：沿用文件标签的打开逻辑，不触发附件询问 */
function openSiblingImage(relPath: string): void {
  expandPath(relPath)
  openFile(relPath)
}

function isNotePath(relPath: string | null | undefined): boolean {
  return !!relPath && /\.md$/i.test(relPath)
}

/** 过滤时按名称保留命中项；目录只要后代命中就保留 */
function filterNodes(nodes: WorkspaceNode[], keyword: string): WorkspaceNode[] {
  const q = keyword.trim().toLowerCase()
  if (!q) return nodes
  const out: WorkspaceNode[] = []
  for (const node of nodes) {
    if (node.type === 'file') {
      if (node.name.toLowerCase().includes(q)) out.push(node)
    } else {
      const children = filterNodes(node.children ?? [], keyword)
      if (children.length || node.name.toLowerCase().includes(q)) out.push({ ...node, children })
    }
  }
  return out
}

const visibleTree = computed(() => filterNodes(workspace.tree, filter.value))

const noteCount = computed(() => {
  const count = (nodes: WorkspaceNode[]): number =>
    nodes.reduce(
      (sum, n) =>
        sum + (n.type === 'file' ? (/\.md$/i.test(n.name) ? 1 : 0) : count(n.children ?? [])),
      0
    )
  return count(workspace.tree)
})

const quickNotes = computed(() => {
  const out: { relPath: string; title: string }[] = []
  const walk = (nodes: WorkspaceNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'dir') walk(node.children ?? [])
      else if (/\.md$/i.test(node.name)) out.push({ relPath: node.relPath, title: node.name.replace(/\.md$/i, '') })
    }
  }
  walk(workspace.tree)
  return out
})

const saveText = computed(() => {
  if (notes.saveState === 'saving') return '保存中…'
  if (notes.saveState === 'dirty') return '有未保存改动'
  return '已保存'
})

/** 字数：按非空白字符计，中文一个字算一个，英文连续字母也按字符计 */
const wordCount = computed(() => {
  void notes.contentVersion
  if (!notes.active || isFileTab.value) return 0
  return getText(notes.active).replace(/\s/g, '').length
})

const lastSavedText = computed(() => {
  const at = notes.lastSave?.at
  if (!at) return '尚未保存'
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
})

const diffSummary = computed(() => {
  const s = notes.lastSave
  if (!s) return '无保存记录'
  if (!s.writtenLines) return '仅查看 · 0 行重写'
  return `仅 ${s.writtenLines} 行 · ${s.unchangedLines} 未改`
})

/** 字数详情：字数按非空白字符算，阅读时长按 300 字/分钟估 */
const statInfo = computed(() => {
  void notes.contentVersion
  const text = notes.active && !isFileTab.value ? getText(notes.active) : ''
  const words = text.replace(/\s/g, '').length
  const paras = text.split(/\n\s*\n/).filter((s) => s.trim()).length
  return {
    words,
    chars: text.length,
    paras,
    minutes: Math.max(1, Math.round(words / 300))
  }
})

/** 状态栏编码文案 */
const encLabel = computed(
  () =>
    `${notes.encoding.bom ? 'UTF-8 BOM' : 'UTF-8'} · ${
      notes.encoding.eol === 'crlf' ? 'CRLF' : 'LF'
    }`
)

/** 打开文件时把它所在的目录链展开，树里能直接看到 */
function expandPath(relPath: string): void {
  const parts = relPath.split('/')
  parts.pop()
  let prefix = ''
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part
    expanded.value.add(prefix)
  }
}

function toggleDir(relPath: string): void {
  if (expanded.value.has(relPath)) expanded.value.delete(relPath)
  else expanded.value.add(relPath)
}

/** 附件用系统默认程序打开（主进程会再校验路径在工作区内） */
async function openAttachExternally(relPath: string): Promise<void> {
  const res = await window.orbit.notes.openPath(relPath)
  if (!res.ok) notes.error = res.error || '这个文件打不开'
}

/**
 * 附件在应用内打开：能预览的（PDF / 图片）开只读标签页；
 * 其余类型应用内没有预览器，退回系统程序，不让点击落空。
 */
function openAttachInternally(node: WorkspaceNode): void {
  if (PREVIEWABLE_RE.test(node.name)) {
    expandPath(node.relPath)
    openFile(node.relPath)
  } else {
    void openAttachExternally(node.relPath)
  }
}

async function activateNode(relPath: string): Promise<void> {
  const node = findNode(workspace.tree, relPath)
  if (!node) return
  notes.selected = relPath
  if (node.type === 'dir') {
    if (!expanded.value.has(relPath)) toggleDir(relPath)
    return
  }

  // Markdown 笔记始终在应用内编辑器打开，不参与附件的打开方式询问
  if (/\.md$/i.test(node.name)) {
    expandPath(relPath)
    await openNote(relPath)
    return
  }

  // 图片与应用内预览器一一对应，也默认在应用内打开，不算外部附件
  if (isImagePath(node.name)) {
    expandPath(relPath)
    openFile(relPath)
    return
  }

  // 其余非 Markdown 附件：按工作区配置决定。ask 弹确认，另两档直接打开。
  const mode = workspace.config.attachmentOpenMode
  if (mode === 'internal') {
    openAttachInternally(node)
    return
  }
  if (mode === 'external') {
    await openAttachExternally(relPath)
    return
  }
  // ask：重置勾选并弹出确认框，避免上一次的勾选残留到这次
  rememberAttach.value = false
  pendingAttach.value = node
}

/**
 * 附件确认框里选定方式。勾了「记住」就写入 attachmentOpenMode，
 * 与设置页共用同一份配置；没勾只影响这一次，不改配置。
 */
async function confirmAttachOpen(internal: boolean): Promise<void> {
  const node = pendingAttach.value
  if (!node) return
  pendingAttach.value = null
  if (rememberAttach.value) {
    await setWorkspaceConfig({ attachmentOpenMode: internal ? 'internal' : 'external' })
  }
  if (internal) openAttachInternally(node)
  else await openAttachExternally(node.relPath)
}

function openFromTree(node: WorkspaceNode): void {
  void activateNode(node.relPath)
}

/**
 * 其它页面要求打开某篇笔记（工作台的「最近笔记」）。
 * 写入方只设置 notes.pendingOpen，这里读完立即清空，避免重复打开。
 */
watch(
  () => notes.pendingOpen,
  (rel) => {
    if (!rel) return
    notes.pendingOpen = null
    void activateNode(rel)
  },
  // 从工作台点进来时笔记页是刚挂载的，值在挂载前就已写入，需要立即执行一次
  { immediate: true }
)

function startCreate(kind: 'note' | 'folder'): void {
  const parent = targetParent()
  if (parent) expanded.value.add(parent)
  editing.value = {
    mode: kind === 'note' ? 'create-note' : 'create-folder',
    parentRel: parent,
    relPath: parent,
    initial: ''
  }
}

function startRename(relPath: string): void {
  const node = findNode(workspace.tree, relPath)
  if (!node) return
  editing.value = { mode: 'rename', parentRel: parentOf(relPath), relPath, initial: node.name }
}

async function commitEdit(name: string): Promise<void> {
  const current = editing.value
  if (!current) return
  editing.value = null

  let ok = false
  if (current.mode === 'create-note') ok = await createNote(current.parentRel, name)
  else if (current.mode === 'create-folder') ok = await createFolder(current.parentRel, name)
  else ok = await renameNode(current.relPath, name)

  // 失败时把输入框放回去，让用户改个名字再试
  if (!ok && notes.error) editing.value = current
}

function cancelEdit(): void {
  editing.value = null
}

async function handleMove(sourceRel: string, targetDirRel: string): Promise<void> {
  if (sourceRel === targetDirRel) return
  const node = findNode(workspace.tree, sourceRel)
  if (!node) return
  await moveNode(sourceRel, targetDirRel)
}

function openMenu(node: WorkspaceNode, event: MouseEvent): void {
  notes.selected = node.relPath
  menu.value = {
    node,
    x: Math.min(event.clientX, window.innerWidth - 200),
    y: Math.min(event.clientY, window.innerHeight - 220)
  }
}

function askTrash(relPath: string): void {
  const node = findNode(workspace.tree, relPath)
  if (node) pendingTrash.value = node
}

async function confirmTrash(): Promise<void> {
  const node = pendingTrash.value
  pendingTrash.value = null
  if (node) await trashNode(node.relPath)
}

function onEditorChange(relPath: string, text: string): void {
  applyLocalChange(relPath, text)
}

function revealNode(relPath: string): void {
  void window.orbit.notes.reveal(relPath)
  menu.value = null
}

/** 关闭右键菜单：点空白处或按 Esc */
function closeMenu(): void {
  menu.value = null
  moreOpen.value = false
  tabMenu.value = null
  saveInfoOpen.value = false
  statOpen.value = false
  encOpen.value = false
}

/* ---------- 标签页右键菜单 ---------- */

/** 右键标签先切到前台，再在鼠标处弹出菜单 */
function openTabMenu(tab: NoteTab, event: MouseEvent): void {
  setActive(tab.relPath)
  tabMenu.value = {
    relPath: tab.relPath,
    x: Math.min(event.clientX, window.innerWidth - 240),
    y: Math.min(event.clientY, window.innerHeight - 310)
  }
}

function tabClose(): void {
  const rel = tabMenu.value?.relPath
  tabMenu.value = null
  if (rel) void closeTab(rel)
}

async function tabCloseOthers(): Promise<void> {
  const rel = tabMenu.value?.relPath
  tabMenu.value = null
  if (rel) await closeOtherTabs(rel)
}

async function tabCloseRight(): Promise<void> {
  const rel = tabMenu.value?.relPath
  tabMenu.value = null
  if (rel) await closeTabsToRight(rel)
}

async function tabCloseAll(): Promise<void> {
  tabMenu.value = null
  await closeAllTabs()
}

/** 复制的是工作区相对路径；Electron 里 clipboard API 不一定可用，留一个 DOM 兜底 */
async function copyText(text: string): Promise<void> {
  try {
    if (!navigator.clipboard) throw new Error('clipboard unavailable')
    await navigator.clipboard.writeText(text)
    showFlash('已复制路径')
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;'
    document.body.appendChild(ta)
    ta.select()
    try {
      document.execCommand('copy')
      showFlash('已复制路径')
    } catch {
      notes.error = '复制路径失败'
    }
    ta.remove()
  }
}

function tabCopyPath(): void {
  const rel = tabMenu.value?.relPath
  tabMenu.value = null
  if (rel) void copyText(rel)
}

function tabReveal(): void {
  const rel = tabMenu.value?.relPath
  tabMenu.value = null
  if (rel) revealNode(rel)
}

function tabRename(): void {
  const rel = tabMenu.value?.relPath
  tabMenu.value = null
  if (rel) startRename(rel)
}

function tabTrash(): void {
  const rel = tabMenu.value?.relPath
  tabMenu.value = null
  if (rel) askTrash(rel)
}

/**
 * 让主进程开一个只显示这篇笔记的窗口。
 * 拖动出来时 closeSource=true：原窗口的标签先落盘再关掉；右键菜单打开则保留原标签。
 */
async function openDetachedTab(
  relPath: string,
  x?: number,
  y?: number,
  closeSource = false
): Promise<void> {
  if (!isNotePath(relPath)) return
  const ok = await window.orbit.window.openNote(relPath, x, y)
  if (ok && closeSource) await closeTab(relPath)
}

function tabOpenDetached(): void {
  const rel = tabMenu.value?.relPath
  tabMenu.value = null
  if (rel) void openDetachedTab(rel)
}

/** 拖拽取消时回收后台预创建的窗口 */
function discardPrepared(drag: TabDrag | null): void {
  if (!drag?.prepared) return
  void drag.prepared
    .then((id) => {
      if (id) void window.orbit.window.cancelNote(id)
    })
    .catch(() => {})
}

function onTabPointerDown(tab: NoteTab, e: PointerEvent): void {
  if (e.button !== 0 || !isNotePath(tab.relPath)) return
  // 关闭按钮在标签内部：它自己的 click.stop 才能生效，这里不能先做指针捕获，
  // 否则 capture 会把 pointerup/click 的目标改派到标签 div 上，按钮点了就像没反应。
  if ((e.target as HTMLElement).closest('button')) return
  tabDrag.value = {
    relPath: tab.relPath,
    startX: e.clientX,
    startY: e.clientY,
    moved: false,
    pointerId: e.pointerId,
    el: e.currentTarget as HTMLElement
  }
}

function onTabPointerMove(e: PointerEvent): void {
  const drag = tabDrag.value
  if (!drag) return
  if (drag.moved) return
  if (Math.abs(e.clientX - drag.startX) + Math.abs(e.clientY - drag.startY) <= 8) return

  drag.moved = true
  // 确认是拖拽之后才捕获指针：普通点击（含关闭按钮）保持原来的事件目标
  drag.el.setPointerCapture?.(drag.pointerId)
  // 一确认是拖拽就后台加载窗口，把最耗时的部分和拖拽动作重叠掉
  drag.prepared = window.orbit.window.prepareNote(drag.relPath).catch(() => 0)
}

async function onTabPointerUp(e: PointerEvent): Promise<void> {
  const drag = tabDrag.value
  tabDrag.value = null
  if (!drag?.moved) return
  const distance = Math.abs(e.clientX - drag.startX) + Math.abs(e.clientY - drag.startY)
  if (distance < 64) {
    discardPrepared(drag)
    return
  }
  suppressTabClick.value = true

  // 预创建还没回来就等它；失败则回退到原来的「松手才创建」
  const preparedId = drag.prepared ? await drag.prepared : 0
  const shown = preparedId ? await window.orbit.window.showNote(preparedId, e.screenX, e.screenY) : false
  const ok = shown || (await window.orbit.window.openNote(drag.relPath, e.screenX, e.screenY))
  if (ok) await closeTab(drag.relPath)
}

function onTabPointerCancel(): void {
  discardPrepared(tabDrag.value)
  tabDrag.value = null
}

function onTabClick(tab: NoteTab): void {
  if (suppressTabClick.value) {
    suppressTabClick.value = false
    return
  }
  setActive(tab.relPath)
}

/** 切到下一个视图：实时预览 → 源码 → 分屏 → 实时预览，一个图标按钮轮转 */
function cycleMode(): void {
  const index = MODES.findIndex((m) => m.key === notes.mode)
  notes.mode = MODES[(index + 1) % MODES.length].key
}

/** 解析相对当前笔记的路径（../、./） */
function resolveRelative(fromRel: string, href: string): string | null {
  let target = href.split('#')[0].trim()
  // 标准 Markdown 链接可能写成 <路径> 或百分号编码，先还原成原始路径
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1)
  try {
    target = decodeURIComponent(target)
  } catch {
    // 编码不合法就按原文处理
  }
  if (!target || /^[a-zA-Z][\w+.-]*:/.test(target)) return null
  const parts = (parentOf(fromRel) ? parentOf(fromRel).split('/') : []).concat(target.split(/[\/]/))
  const stack: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') stack.pop()
    else stack.push(part)
  }
  return stack.join('/')
}

/**
 * 目录锚点：把不同工具生成的锚点折算成同一种 key，再匹配标题。
 *
 * 手写目录里的锚点来源很杂：Typora 去标点（`#考点三模型计算…`）、
 * GitHub/Pandoc 小写并把空格换成 `-`、也有人直接写中文原文。
 * 逐个精确比较永远对不上，所以统一走 slugify / normalizeKey 两级匹配。
 */
function jumpToHeading(anchor: string): void {
  let decoded = anchor.replace(/^#/, '')
  try {
    decoded = decodeURIComponent(decoded)
  } catch {
    // 编码不合法就按原文匹配
  }
  const target = decoded.trim()
  if (!target) return

  const slug = slugify(target)
  const key = normalizeKey(target)
  const hit =
    notes.outline.find((h) => h.slug === slug) ??
    notes.outline.find((h) => h.key === key) ??
    // 最后兜底：锚点只写了标题前半段
    (slug.length > 1 ? notes.outline.find((h) => h.slug.startsWith(slug)) : undefined) ??
    (key.length > 1 ? notes.outline.find((h) => h.key.includes(key)) : undefined)
  if (hit) editorRef.value?.focusLine(hit.line)
}

/**
 * 笔记里的 PDF / 图片卡片点「打开」。
 * 参数 target：原文里写的目标路径。
 * 交给主进程用同一套三级回退解析成真实文件，再开只读标签页；
 * 找不到就提示，避免开出一个空白页。
 */
async function handleOpenFile(target: string): Promise<void> {
  const rel = await window.orbit.notes.resolveAsset(notes.active ?? '', target)
  if (!rel) {
    notes.error = `找不到文件：${target}`
    return
  }
  expandPath(rel)
  openFile(rel)
}

/** 关掉命令面板时把预填词一起清掉，下次打开是干净的 */
/** 全局搜索里选中一条任务：跳到清单页并打开它的详情 */
function openPaletteTask(taskId: string): void {
  closePalette()
  T.setView('all')
  T.tasks.selectedId = taskId
  go('tasks')
}

function closePalette(): void {
  palette.value = null
  paletteQuery.value = ''
}

/** 点标签胶囊：在全文搜索里查这个标签 */
function handleOpenTag(name: string): void {
  const tag = String(name ?? '').trim()
  if (!tag) return
  paletteQuery.value = `#${tag}`
  palette.value = 'search'
}

/**
 * 跳到 `^块id` 所在行。
 * 参数 id：块标记（不含 ^）。只认行尾的标记，避免正文里恰好出现的同名字符串。
 */
function jumpToBlock(id: string): void {
  if (!notes.active) return
  const lines = getText(notes.active).split(/\r?\n/)
  const needle = `^${id}`
  const index = lines.findIndex((line) => line.trimEnd().endsWith(needle))
  if (index >= 0) editorRef.value?.focusLine(index + 1)
}

/** 一次性提示，2.6 秒后自动消失 */
function showFlash(text: string): void {
  flash.value = text
  setTimeout(() => {
    if (flash.value === text) flash.value = ''
  }, 2600)
}

/**
 * 导出当前笔记为 PDF。
 * 正文先由编辑器渲染成独立 HTML（含 Mermaid SVG），再交给主进程用隐藏窗口打印，
 * 这样导出的东西只包含正文，不会把侧栏、标题栏一起打印进去。
 */
async function exportPdf(): Promise<void> {
  if (!notes.active || isFileTab.value || exporting.value) return
  exporting.value = true
  try {
    const payload = await editorRef.value?.buildExportHtml()
    if (!payload) return
    const res = await window.orbit.notes.exportPdf(payload.title, payload.html)
    if (!res.ok) {
      notes.error = res.error || '导出失败'
      return
    }
    if (res.canceled) return
    showFlash(`已导出：${res.filePath ?? ''}`)
  } finally {
    exporting.value = false
  }
}

/** 普通链接：目录锚点 / 相对笔记 / 外部网址 */
async function openHref(href: string): Promise<void> {
  if (!href) return
  if (href.startsWith('#')) {
    jumpToHeading(href)
    return
  }
  if (/^https?:\/\//i.test(href)) {
    void window.orbit.app.openExternal(href)
    return
  }
  if (!notes.active) return
  const rel = resolveRelative(notes.active, href)
  if (!rel) return
  const node = findNode(workspace.tree, rel)
  if (node && node.type === 'file') {
    await activateNode(node.relPath)
  }
}

async function openPaletteHit(relPath: string, line?: number): Promise<void> {
  palette.value = null
  expandPath(relPath)
  await openNote(relPath)
  if (line && line > 1) {
    // 等编辑器把新文档挂上去再跳行
    setTimeout(() => editorRef.value?.focusLine(line), 120)
  }
}

/** 按标题（文件名去 .md）找笔记，供双链点击使用 */
function findNoteByTitle(name: string): WorkspaceNode | null {
  const key = name.replace(/\.md$/i, '').toLowerCase()
  const walk = (nodes: WorkspaceNode[]): WorkspaceNode | null => {
    for (const node of nodes) {
      if (node.type === 'dir') {
        const hit = walk(node.children ?? [])
        if (hit) return hit
      } else if (node.name.replace(/\.md$/i, '').toLowerCase() === key) {
        return node
      }
    }
    return null
  }
  return walk(workspace.tree)
}

/**
 * 点击 [[双链]]：存在就打开，不存在则询问是否新建。
 * 支持 `[[笔记#^块id]]` 这种块引用写法——先打开笔记，再跳到块标记那一行。
 */
async function openWikiLink(name: string): Promise<void> {
  const target = name.trim()
  if (!target) return

  const block = /^([^#]+)#\^(.+)$/.exec(target)
  const noteName = (block ? block[1] : target).trim()
  const blockId = block ? block[2].trim() : ''

  const node = findNoteByTitle(noteName)
  if (!node) {
    pendingLink.value = noteName
    return
  }

  await activateNode(node.relPath)
  // 等编辑器把文档挂上去再跳行，否则拿到的是上一篇的行号
  if (blockId) setTimeout(() => jumpToBlock(blockId), 120)
}

async function createLinkedNote(): Promise<void> {
  const name = pendingLink.value
  pendingLink.value = null
  if (!name) return
  await createNote(targetParent(), name)
}

async function refreshBacklinks(): Promise<void> {
  if (!notes.active || !searchIndex.ready) {
    backlinks.value = []
    return
  }
  backlinks.value = await window.orbit.search.backlinks(titleOf(notes.active))
}

/** 改编码 / 换行：立即按新格式重写一次文件 */
async function applyEncoding(patch: { bom?: boolean; eol?: 'lf' | 'crlf' }): Promise<void> {
  encOpen.value = false
  await setEncoding(patch)
  flash.value = `已按 ${encLabel.value} 重写文件`
  setTimeout(() => {
    flash.value = ''
  }, 2400)
}

function fmtTime(at: number): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  return `${(n / 1024).toFixed(1)} KB`
}

/** 打开历史版本：列出快照并默认看最新一份 */
async function openHistory(): Promise<void> {
  if (!notes.active || isFileTab.value) return
  const rel = notes.active
  historyOpen.value = true
  historyLoading.value = true
  historyEntries.value = []
  historySel.value = null
  historyContent.value = ''
  const res = await window.orbit.notes.history.list(rel)
  historyLoading.value = false
  if (!res.ok) {
    notes.error = res.error || '读取历史版本失败'
    return
  }
  historyEntries.value = res.entries ?? []
  if (historyEntries.value.length) await selectHistory(historyEntries.value[0].id)
}

async function selectHistory(id: string): Promise<void> {
  if (!notes.active) return
  historySel.value = id
  const res = await window.orbit.notes.history.read(notes.active, id)
  historyContent.value = res.ok && res.doc ? res.doc.content : ''
}

/** 恢复某个版本：主进程会先把当前内容再存一份，误点还能退回 */
async function restoreHistory(): Promise<void> {
  if (!notes.active || !historySel.value) return
  const rel = notes.active
  const id = historySel.value
  const res = await window.orbit.notes.history.restore(rel, id)
  if (!res.ok) {
    notes.error = res.error || '恢复失败'
    return
  }
  replaceText(rel, res.content ?? '', true)
  historyOpen.value = false
  flash.value = '已恢复历史版本'
  setTimeout(() => {
    flash.value = ''
  }, 2400)
  void refreshBacklinks()
}

/**
 * 只保留 Esc：它不是可配置的快捷键，而是「取消当前动作」的通用出口。
 * 其余按键都走 useKeymap 注册的命令，用户可以在设置里改。
 */
async function onKeydown(e: KeyboardEvent): Promise<void> {
  if (e.key !== 'Escape') return
  closeMenu()
  if (editing.value) cancelEdit()
}

function onTreeBlur(e: FocusEvent): void {
  const next = e.relatedTarget as HTMLElement | null
  if (!next || !(e.currentTarget as HTMLElement).contains(next)) treeFocused.value = false
}

watch(
  () => notes.active,
  () => {
    void refreshBacklinks()
  }
)

watch(
  () => notes.saveState,
  (state) => {
    if (state === 'saved') void refreshBacklinks()
  }
)

// 启动时索引在后台分片建；就绪广播到达后再拉一次反链，避免一直停在空状态
watch(
  () => searchIndex.ready,
  (ready) => {
    if (ready) void refreshBacklinks()
  }
)

watch(
  () => workspace.root,
  () => {
    resetNotes()
    expanded.value.clear()
    editing.value = null
    menu.value = null
    pendingTrash.value = null
  }
)

/* ------------------------------------------------------------------
   快捷键
   键位在 shared/keybindings.ts 里定义、可在设置里改，这里只声明行为。
   文件树上的三个动作（重命名 / 删除 / 打开）要求焦点在树里，
   否则在正文里按 Delete 会误删文件。
   ------------------------------------------------------------------ */
function switchTab(delta: number): boolean {
  const tabs = notes.tabs
  if (tabs.length < 2) return false
  const index = tabs.findIndex((t) => t.relPath === notes.active)
  if (index < 0) return false
  setActive(tabs[(index + delta + tabs.length) % tabs.length].relPath)
  return true
}

useKeyCommand('app.new', () => {
  if (!workspace.root) return false
  startCreate('note')
  return true
})

useKeyCommand('notes.new-folder', () => {
  if (!workspace.root) return false
  startCreate('folder')
  return true
})

useKeyCommand('app.search', () => {
  if (!workspace.root) return false
  palette.value = 'search'
  return true
})

useKeyCommand('app.quick-open', () => {
  if (!workspace.root) return false
  palette.value = 'quick'
  return true
})

useKeyCommand('notes.save', () => {
  if (!notes.active) return false
  void saveActiveNow()
  return true
})

useKeyCommand('notes.close-tab', () => {
  if (!notes.active) return false
  void closeTab(notes.active)
  return true
})

useKeyCommand('notes.next-tab', () => switchTab(1))
useKeyCommand('notes.prev-tab', () => switchTab(-1))

useKeyCommand('notes.rename', () => {
  if (!treeFocused.value || !notes.selected) return false
  startRename(notes.selected)
  return true
})

useKeyCommand('notes.delete', () => {
  if (!treeFocused.value || !notes.selected) return false
  askTrash(notes.selected)
  return true
})

useKeyCommand('notes.open', () => {
  if (!treeFocused.value || !notes.selected) return false
  void activateNode(notes.selected)
  return true
})

useKeyCommand('notes.toggle-outline', () => {
  notesUi.outlineOpen = !notesUi.outlineOpen
  return true
})

useKeyCommand('notes.cycle-mode', () => {
  cycleMode()
  return true
})

useKeyCommand('notes.history', () => {
  if (!notes.active) return false
  void openHistory()
  return true
})

/** 命令面板开着时挂起全局快捷键：面板自己吃方向键与 Esc */
let releasePaletteKeys: (() => void) | null = null
watch(palette, (open) => {
  if (open && !releasePaletteKeys) {
    releasePaletteKeys = blockKeymap()
  } else if (!open && releasePaletteKeys) {
    releasePaletteKeys()
    releasePaletteKeys = null
  }
})

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('click', closeMenu)
  offExternal = window.orbit.notes.onExternalChange(({ relPath, content }) => {
    const tab = notes.tabs.find((t) => t.relPath === relPath)
    // 有未保存内容时不覆盖，避免把用户正在写的东西冲掉
    if (!tab || tab.dirty) return
    replaceText(relPath, content, true)
  })
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('click', closeMenu)
  offExternal?.()
})
</script>

<template>
  <div v-if="!workspace.root" class="page">
    <div class="page-head">
      <h1>笔记</h1>
      <p>笔记直接来自工作区文件夹。先打开一个工作区，就能看到它的全部目录。</p>
    </div>

    <div class="card empty-card">
      <div class="mk">—</div>
      <p>还没有打开工作区。</p>
      <button class="open-btn" @click="emit('open-workspace')">打开工作区</button>
    </div>
  </div>

  <div v-else class="notes">
    <!-- 文件树 -->
    <aside class="tree" :style="{ width: `${layout.noteTreeWidth}px` }">
      <div class="tree-top">
        <div class="tree-actions">
          <button
            class="ta"
            data-tip="新建笔记（Ctrl+N）"
            aria-label="新建笔记"
            @click="startCreate('note')"
          >
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
              <path d="M9.2 1.9H4.4a1.4 1.4 0 0 0-1.4 1.4v9.4a1.4 1.4 0 0 0 1.4 1.4h7.2a1.4 1.4 0 0 0 1.4-1.4V5.5L9.2 1.9Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />
              <path d="M9 2v3.6h3.6M8 8v4M6 10h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
            </svg>
          </button>
          <button
            class="ta"
            data-tip="新建文件夹（Ctrl+Shift+N）"
            aria-label="新建文件夹"
            @click="startCreate('folder')"
          >
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
              <path d="M1.8 4.6a1.4 1.4 0 0 1 1.4-1.4h2.2l1.4 1.6h5.4a1.4 1.4 0 0 1 1.4 1.4v5.4a1.4 1.4 0 0 1-1.4 1.4H3.2a1.4 1.4 0 0 1-1.4-1.4V4.6Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />
            </svg>
          </button>
          <button
            class="ta"
            data-tip="全文搜索（Ctrl+Shift+F）"
            aria-label="全文搜索"
            @click="palette = 'search'"
          >
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
              <circle cx="7.1" cy="7.1" r="4.4" stroke="currentColor" stroke-width="1.2" />
              <path d="M10.4 10.4l3 3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
            </svg>
          </button>
        </div>
        <input v-model="filter" class="tree-filter" placeholder="按名称过滤" spellcheck="false" />
      </div>

      <div
        class="tree-list"
        tabindex="0"
        @focusin="treeFocused = true"
        @focusout="onTreeBlur"
        @dragover.prevent
        @drop.prevent="handleMove($event.dataTransfer?.getData('text/plain') || '', '')"
      >
        <NoteTree
          v-if="visibleTree.length || editing"
          :nodes="visibleTree"
          :selected="notes.selected"
          :expanded="expanded"
          :editing="editing"
          :force-expand="!!filter.trim()"
          @select="(p) => (notes.selected = p)"
          @open="openFromTree"
          @open-new-tab="openFromTree"
          @toggle="toggleDir"
          @contextmenu="openMenu"
          @move="handleMove"
          @commit="commitEdit"
          @cancel="cancelEdit"
        />
        <div v-else class="tree-empty">{{ filter ? '没有匹配的笔记' : '这个工作区还是空的' }}</div>
      </div>

      <div class="tree-foot">
        <span class="live"><i class="d" />{{ workspace.name }}</span>
        <span>{{ noteCount }} 篇</span>
      </div>
    </aside>

    <!-- 文件树 / 编辑区之间的分隔条：拖动改变文件树宽度 -->
    <SplitHandle
      :model-value="layout.noteTreeWidth"
      panel="noteTree"
      side="left"
      label="调整文件树宽度"
      @update:model-value="layout.noteTreeWidth = $event"
      @commit="saveLayout({ noteTreeWidth: $event })"
    />

    <!-- 工作区 -->
    <section class="workspace">
      <div v-if="notes.tabs.length" class="tabs">
        <div class="tabs-scroll">
          <div
            v-for="tab in notes.tabs"
            :key="tab.relPath"
            class="tab"
            :class="{ active: tab.relPath === notes.active, dragging: tabDrag?.relPath === tab.relPath && tabDrag.moved }"
            :data-tip="tab.relPath"
            @click="onTabClick(tab)"
            @contextmenu.prevent="openTabMenu(tab, $event)"
            @pointerdown="onTabPointerDown(tab, $event)"
            @pointermove="onTabPointerMove"
            @pointerup="onTabPointerUp"
            @pointercancel="onTabPointerCancel"
          >
            <span class="tn">{{ tab.title }}</span>
            <span v-if="tab.dirty" class="dot" />
            <button
              class="x"
              data-tip="关闭（Ctrl+W）"
              aria-label="关闭标签"
              @click.stop="closeTab(tab.relPath)"
            >
              ×
            </button>
          </div>
        </div>
      </div>

      <template v-if="notes.active">
        <div class="editor-bar">
          <span class="crumb">{{ notes.active }}</span>
          <div class="eb-right">
            <template v-if="!isFileTab">
              <!-- 视图切换：只显示当前模式的图标，点一下换下一种 -->
              <button
                class="eb-icon"
                :data-tip="`${modeLabel}（点击切换）`"
                :aria-label="`当前视图：${modeLabel}，点击切换`"
                @click="cycleMode"
              >
                <!-- 实时预览：笔 -->
                <svg v-if="notes.mode === 'live'" width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M2.9 12.3l.5-2.2 5.9-5.9a1.55 1.55 0 0 1 2.2 0l.8.8a1.55 1.55 0 0 1 0 2.2l-5.9 5.9-2.2.5z"
                    stroke="currentColor"
                    stroke-width="1.3"
                    stroke-linejoin="round"
                  />
                  <path d="M8.9 5.2l2.4 2.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
                </svg>
                <!-- 源码：代码括号 -->
                <svg v-else-if="notes.mode === 'source'" width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M5.7 5.3L2.7 8l3 2.7M10.3 5.3L13.3 8l-3 2.7"
                    stroke="currentColor"
                    stroke-width="1.3"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
                <!-- 分屏：左右两栏 -->
                <svg v-else width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.6" stroke="currentColor" stroke-width="1.3" />
                  <path d="M8 3.2v9.6" stroke="currentColor" stroke-width="1.3" />
                </svg>
              </button>
              <button class="eb-btn" :class="{ on: outlineOpen }" @click="outlineOpen = !outlineOpen">
                大纲
              </button>
              <!-- 更多：低频操作（查找替换、导出 PDF）收在这里，点开才显示 -->
              <div class="more" @click.stop>
                <button class="eb-icon" aria-label="更多" @click="moreOpen = !moreOpen">
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                    <circle cx="3.4" cy="8" r="1.15" />
                    <circle cx="8" cy="8" r="1.15" />
                    <circle cx="12.6" cy="8" r="1.15" />
                  </svg>
                </button>
                <div v-if="moreOpen" class="more-menu">
                  <button class="mi" @click="moreOpen = false; openHistory()">历史版本</button>
                  <button class="mi" @click="moreOpen = false; editorRef?.openFind()">
                    查找和替换<span class="hk">Ctrl+F</span>
                  </button>
                  <button class="mi" @click="moreOpen = false; exportPdf()">导出 PDF</button>
                </div>
              </div>
            </template>
            <span v-else class="ro-badge">只读</span>
          </div>
        </div>

        <div v-if="notes.draft && notes.draft.relPath === notes.active" class="draft-banner">
          <span>检测到上次未保存的草稿。</span>
          <button @click="restoreDraft">恢复内容</button>
          <button @click="discardDraft">丢弃</button>
        </div>

        <div v-if="notes.error" class="error-bar">
          <span>{{ notes.error }}</span>
          <button @click="notes.error = ''">×</button>
        </div>

        <div v-if="flash" class="flash-bar">
          <span>{{ flash }}</span>
          <button @click="flash = ''">×</button>
        </div>

        <div class="editor-row">
          <!-- 只读文件（PDF / 图片）用查看器；笔记才挂编辑器与大纲 -->
          <FileViewer
            v-if="isFileTab"
            :rel-path="notes.active"
            :siblings="siblingImages"
            @open="openSiblingImage"
          />
          <template v-else>
            <MarkdownEditor
              ref="editorRef"
              :rel-path="notes.active"
              :mode="notes.mode"
              @change="onEditorChange"
              @open-frontmatter="notes.mode = 'source'"
              @open-link="openWikiLink"
              @open-href="openHref"
              @open-file="handleOpenFile"
              @open-tag="handleOpenTag"
              @open-history="openHistory"
            />
            <!-- 大纲收起时手柄一并隐藏，避免留一条拖不动的线 -->
            <SplitHandle
              v-if="outlineOpen"
              :model-value="layout.noteOutlineWidth"
              panel="noteOutline"
              side="right"
              label="调整大纲宽度"
              @update:model-value="layout.noteOutlineWidth = $event"
              @commit="saveLayout({ noteOutlineWidth: $event })"
            />
            <aside v-if="outlineOpen" class="outline" :style="{ width: `${layout.noteOutlineWidth}px` }">
            <div class="side-tabs">
              <button :class="{ on: sideTab === 'outline' }" @click="sideTab = 'outline'">大纲</button>
              <button :class="{ on: sideTab === 'backlinks' }" @click="sideTab = 'backlinks'; refreshBacklinks()">
                反向链接<span v-if="backlinks.length" class="count">{{ backlinks.length }}</span>
              </button>
            </div>

            <div v-if="sideTab === 'outline'" class="outline-list">
              <button
                v-for="h in notes.outline"
                :key="h.line"
                class="outline-item"
                :style="{ paddingLeft: `${10 + (h.level - 1) * 12}px` }"
                @click="editorRef?.focusLine(h.line)"
              >
                {{ h.text }}
              </button>
              <div v-if="!notes.outline.length" class="outline-empty">这篇笔记还没有标题</div>
            </div>

            <div v-else class="outline-list">
              <button
                v-for="b in backlinks"
                :key="`${b.relPath}-${b.line}`"
                class="backlink"
                @click="openPaletteHit(b.relPath, b.line)"
              >
                <span class="bl-title">{{ b.title }}</span>
                <span class="bl-path">{{ parentOf(b.relPath) || '根目录' }} · 第 {{ b.line }} 行</span>
                <span class="bl-snippet">{{ b.snippet }}</span>
              </button>
              <div v-if="!backlinks.length" class="outline-empty">
                {{ searchIndex.ready ? '还没有笔记链接到这里' : '正在建立全文索引，稍候即可查看反向链接…' }}
              </div>
            </div>
          </aside>
          </template>
        </div>

        <div class="statusbar">
          <span class="st-save" :class="{ dirty: !isFileTab && notes.saveState !== 'saved' }">
            <i class="d" />{{ isFileTab ? '只读' : saveText }}
          </span>
          <button
            v-if="!isFileTab"
            class="st-btn"
            data-tip="查看最小 diff 保存详情"
            @click.stop="saveInfoOpen = !saveInfoOpen"
          >
            {{ diffSummary }}
          </button>
          <button
            v-if="!isFileTab"
            class="st-btn"
            data-tip="查看字数统计"
            @click.stop="statOpen = !statOpen; encOpen = false"
          >
            {{ wordCount }} 字
          </button>
          <button
            v-if="!isFileTab"
            class="st-btn"
            data-tip="查看 / 切换编码与换行"
            @click.stop="encOpen = !encOpen; statOpen = false"
          >
            {{ encLabel }}
          </button>
          <span v-if="!isFileTab">上次保存 {{ lastSavedText }}</span>
          <span class="sp" />
          <button
            v-if="!isFileTab"
            class="st-toggle"
            :class="{ on: notesUi.focusMode }"
            data-tip="专注模式：只高亮当前行"
            aria-label="专注模式"
            @click.stop="notesUi.focusMode = !notesUi.focusMode"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.2 5.6V3.8A1.6 1.6 0 0 1 3.8 2.2h1.8" />
              <path d="M10.4 2.2h1.8a1.6 1.6 0 0 1 1.6 1.6v1.8" />
              <path d="M13.8 10.4v1.8a1.6 1.6 0 0 1-1.6 1.6h-1.8" />
              <path d="M5.6 13.8H3.8a1.6 1.6 0 0 1-1.6-1.6v-1.8" />
              <circle cx="8" cy="8" r="2.1" />
            </svg>
          </button>
          <button
            v-if="!isFileTab"
            class="st-toggle"
            :class="{ on: notesUi.typewriterMode }"
            data-tip="打字机模式：光标保持居中"
            aria-label="打字机模式"
            @click.stop="notesUi.typewriterMode = !notesUi.typewriterMode"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 2.4v11.2" />
              <path d="M5.7 4.9 8 2.6l2.3 2.3" />
              <path d="M5.7 11.1 8 13.4l2.3-2.3" />
            </svg>
          </button>
          <span v-if="!isFileTab">自动保存 {{ workspace.config.autosaveDelaySec }} 秒</span>
          <span v-else>{{ notes.active?.split('.').pop()?.toUpperCase() }} 文件</span>

          <div v-if="saveInfoOpen && !isFileTab" class="save-pop" @click.stop>
            <div class="sp-head">
              <strong>最小 diff 保存</strong>
              <button @click="saveInfoOpen = false">×</button>
            </div>
            <div class="sp-row"><span>写入行</span><b>{{ notes.lastSave?.writtenLines ?? 0 }}</b></div>
            <div class="sp-row"><span>未改行</span><b>{{ notes.lastSave?.unchangedLines ?? 0 }}</b></div>
            <div class="sp-row"><span>格式重写</span><b>{{ notes.lastSave?.reformattedLines ?? 0 }}</b></div>
            <div class="sp-row"><span>改动段</span><b>{{ notes.lastSave?.hunks ?? 0 }}</b></div>
            <p>正文按编辑器原文落盘，不重排格式；统计来自磁盘内容与本次写入内容的行级 diff。</p>
          </div>

          <div v-if="statOpen && !isFileTab" class="stat-pop" @click.stop>
            <div class="sp-head">
              <strong>字数统计</strong>
              <button @click="statOpen = false">×</button>
            </div>
            <div class="stat-grid">
              <div class="stat-cell"><b>{{ statInfo.words.toLocaleString() }}</b><span>正文字数</span></div>
              <div class="stat-cell"><b>{{ statInfo.chars.toLocaleString() }}</b><span>字符数</span></div>
              <div class="stat-cell"><b>{{ statInfo.paras }}</b><span>段落</span></div>
              <div class="stat-cell"><b>{{ statInfo.minutes }}</b><span>阅读分钟</span></div>
            </div>
          </div>

          <div v-if="encOpen && !isFileTab" class="enc-pop" @click.stop>
            <button class="enc-row" :class="{ on: !notes.encoding.bom }" @click="applyEncoding({ bom: false })">
              UTF-8<span class="hk">无 BOM</span>
            </button>
            <button class="enc-row" :class="{ on: notes.encoding.bom }" @click="applyEncoding({ bom: true })">
              UTF-8<span class="hk">带 BOM</span>
            </button>
            <div class="enc-sep" />
            <button class="enc-row" :class="{ on: notes.encoding.eol === 'lf' }" @click="applyEncoding({ eol: 'lf' })">
              LF<span class="hk">Unix</span>
            </button>
            <button class="enc-row" :class="{ on: notes.encoding.eol === 'crlf' }" @click="applyEncoding({ eol: 'crlf' })">
              CRLF<span class="hk">Windows</span>
            </button>
          </div>
        </div>
      </template>

      <div v-else class="empty-editor">
        <div class="mk">/</div>
        <p>从左侧选择一篇笔记，或按 Ctrl+N 新建。</p>
      </div>
    </section>

    <!-- 右键菜单 -->
    <div
      v-if="menu"
      class="ctx"
      :style="{ left: `${menu.x}px`, top: `${menu.y}px` }"
      @click.stop
    >
      <button class="mi" @click="activateNode(menu.node.relPath); menu = null">
        打开<span class="hk">Enter</span>
      </button>
      <button class="mi" @click="startRename(menu.node.relPath); menu = null">
        重命名<span class="hk">F2</span>
      </button>
      <button class="mi" @click="menu = null; startCreate('note')">在此新建笔记</button>
      <button class="mi" @click="menu = null; startCreate('folder')">在此新建文件夹</button>
      <div class="sep" />
      <button class="mi" @click="revealNode(menu.node.relPath)">在文件管理器中显示</button>
      <div class="sep" />
      <button class="mi danger" @click="askTrash(menu.node.relPath); menu = null">
        删除（移至回收目录）<span class="hk">Del</span>
      </button>
    </div>

    <!-- 标签页右键菜单：和文件树菜单分开，只作用于被右击的标签 -->
    <div
      v-if="tabMenu"
      class="ctx"
      :style="{ left: `${tabMenu.x}px`, top: `${tabMenu.y}px` }"
      @click.stop
    >
      <button class="mi" @click="tabClose">
        关闭<span class="hk">Ctrl+W</span>
      </button>
      <button class="mi" :class="{ dis: notes.tabs.length <= 1 }" @click="tabCloseOthers">
        关闭其他
      </button>
      <button
        class="mi"
        :class="{ dis: tabMenuIndex === notes.tabs.length - 1 }"
        @click="tabCloseRight"
      >
        关闭右侧
      </button>
      <button class="mi" @click="tabCloseAll">关闭全部</button>
      <div class="sep" />
      <button v-if="isNotePath(tabMenu.relPath)" class="mi" @click="tabOpenDetached">
        在新窗口中打开
      </button>
      <button class="mi" @click="tabCopyPath">复制路径</button>
      <button class="mi" @click="tabReveal">在文件管理器中显示</button>
      <button class="mi" @click="tabRename">重命名<span class="hk">F2</span></button>
      <div class="sep" />
      <button class="mi danger" @click="tabTrash">
        删除（移至回收目录）<span class="hk">Del</span>
      </button>
    </div>

    <!-- key 带上预填词：点不同标签时强制重建面板，否则输入框还是上一次的内容 -->
    <Palette
      v-if="palette"
      :key="`${palette}:${paletteQuery}`"
      :mode="palette"
      :notes="quickNotes"
      :initial-query="paletteQuery"
      @close="closePalette"
      @open="openPaletteHit"
      @open-task="openPaletteTask"
    />

    <!-- 双链目标不存在：确认新建 -->
    <div v-if="pendingLink" class="confirm-mask" @click.self="pendingLink = null">
      <div class="confirm-box">
        <h3>笔记不存在</h3>
        <p>「{{ pendingLink }}」还没有对应的笔记，要新建吗？</p>
        <div class="confirm-actions">
          <button class="sbtn" @click="pendingLink = null">取消</button>
          <button class="sbtn dark" @click="createLinkedNote">新建笔记</button>
        </div>
      </div>
    </div>

    <!-- 删除确认 -->
    <div v-if="pendingTrash" class="confirm-mask" @click.self="pendingTrash = null">
      <div class="confirm-box">
        <h3>移到回收目录？</h3>
        <p>「{{ pendingTrash.name }}」会被移到 <code>.orbit/trash</code>，不会立即物理删除。</p>
        <div class="confirm-actions">
          <button class="sbtn" @click="pendingTrash = null">取消</button>
          <button class="sbtn dark" @click="confirmTrash">移到回收目录</button>
        </div>
      </div>
    </div>

    <!-- 附件打开方式确认：Markdown 笔记不弹此框 -->
    <div v-if="pendingAttach" class="confirm-mask" @click.self="pendingAttach = null">
      <div class="confirm-box">
        <h3>打开附件</h3>
        <p>「{{ pendingAttach.name }}」不是笔记文件。要在哪里打开它？</p>
        <label class="attach-remember">
          <input type="checkbox" v-model="rememberAttach" />
          <span>记住这次选择，下次不再询问</span>
        </label>
        <div class="confirm-actions">
          <button class="sbtn" @click="pendingAttach = null">取消</button>
          <button
            v-if="PREVIEWABLE_RE.test(pendingAttach.name)"
            class="sbtn"
            @click="confirmAttachOpen(true)"
          >应用内预览</button>
          <button class="sbtn dark" @click="confirmAttachOpen(false)">用外部程序打开</button>
        </div>
      </div>
    </div>

    <!-- 历史版本 -->
    <div v-if="historyOpen" class="confirm-mask" @click.self="historyOpen = false">
      <div class="hist-modal">
        <div class="hist-head">
          <h3>历史版本 · {{ notes.active ? titleOf(notes.active) : '' }}</h3>
          <button class="hist-x" @click="historyOpen = false">×</button>
        </div>
        <div class="hist-body">
          <div class="hist-list">
            <div v-if="historyLoading" class="hist-empty">读取中…</div>
            <div v-else-if="!historyEntries.length" class="hist-empty">
              还没有历史版本。<br />每次保存前会自动留一份快照。
            </div>
            <button
              v-for="e in historyEntries"
              :key="e.id"
              class="hist-row"
              :class="{ on: e.id === historySel }"
              @click="selectHistory(e.id)"
            >
              <b>{{ fmtTime(e.at) }}</b>
              <span>{{ fmtBytes(e.bytes) }}</span>
            </button>
          </div>
          <pre class="hist-preview">{{ historyContent || '选择一个版本查看内容' }}</pre>
        </div>
        <div class="hist-foot">
          <span class="hist-hint">恢复前会把当前内容再存一份，误点也能退回</span>
          <button class="sbtn" @click="historyOpen = false">关闭</button>
          <button class="sbtn dark" :disabled="!historySel" @click="restoreHistory">恢复此版本</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.empty-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 52px 24px;
  text-align: center;
}

.empty-card .mk {
  font-family: var(--font-mono);
  font-size: 26px;
  color: var(--ink-4);
}

.empty-card p {
  font-size: 13px;
  color: var(--ink-3);
  line-height: 1.8;
}

.open-btn {
  height: 34px;
  margin-top: 10px;
  padding: 0 16px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 12.5px;
  cursor: pointer;
  transition: all 0.15s;
}

.open-btn:hover {
  border-color: var(--ink);
  background: var(--ink);
  color: var(--paper);
}

.notes {
  position: relative;
  height: 100%;
  display: flex;
}

/* ---------- 文件树 ---------- */
.tree {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: var(--paper);
}

.tree-top {
  padding: 10px;
  border-bottom: 1px solid var(--line-soft);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tree-actions {
  display: flex;
  gap: 6px;
}

.ta {
  flex: 1;
  height: 28px;
  padding: 0;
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

.ta:hover {
  border-color: var(--ink-3);
  color: var(--ink);
}

.tree-filter {
  width: 100%;
  height: 28px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--hover);
  padding: 0 8px;
  font-family: var(--font-sans);
  font-size: 12px;
  color: var(--ink);
  outline: none;
}

.tree-filter:focus {
  border-color: var(--ink-3);
  background: var(--paper);
}

.tree-list {
  flex: 1;
  overflow: auto;
  padding: 6px 6px 16px;
  outline: none;
}

.tree-empty {
  padding: 24px 12px;
  text-align: center;
  font-size: 12.5px;
  color: var(--ink-3);
}

.tree-foot {
  padding: 9px 14px 12px;
  border-top: 1px solid var(--line-soft);
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--ink-3);
  letter-spacing: 0.04em;
  display: flex;
  justify-content: space-between;
  align-items: center;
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

/* ---------- 工作区 ---------- */
.workspace {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.tabs {
  height: var(--ui-list-row);
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 10px;
  border-bottom: 1px solid var(--line-soft);
}

.tabs-scroll {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  flex: 1;
  overflow: hidden;
  height: 100%;
}

.tab {
  height: 32px;
  max-width: 200px;
  padding: 0 8px 0 12px;
  margin-top: 10px;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--ink-3);
  border-radius: 6px 6px 0 0;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.14s, color 0.14s;
}

.tab.dragging {
  opacity: .45;
  cursor: grabbing;
}

.tab:hover {
  background: var(--hover);
  color: var(--ink-2);
}

.tab.active {
  background: var(--paper);
  color: var(--ink);
  font-weight: 600;
  box-shadow: 0 -1px 0 var(--line-soft), 1px 0 0 var(--line-soft), -1px 0 0 var(--line-soft);
}

.tab .tn {
  overflow: hidden;
  text-overflow: ellipsis;
}

.tab .dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--ink);
  flex-shrink: 0;
}

.tab .x {
  width: 16px;
  height: 16px;
  border: none;
  background: transparent;
  color: var(--ink-4);
  cursor: pointer;
  border-radius: 3px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  line-height: 1;
  flex-shrink: 0;
  opacity: 0;
  transition: opacity 0.12s, background 0.12s;
}

.tab:hover .x,
.tab.active .x {
  opacity: 1;
}

.tab .x:hover {
  background: var(--danger);
  color: #fff;
}

.editor-bar {
  height: 38px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 14px;
  border-bottom: 1px solid var(--line-soft);
}

.crumb {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
  letter-spacing: 0.02em;
  max-width: 340px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.eb-right {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 6px;
}

/* 纯图标按钮：视图切换、更多，尺寸和 eb-btn 对齐 */
.eb-icon {
  height: 26px;
  width: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-3);
  cursor: pointer;
  transition: all 0.14s;
}

.eb-icon:hover {
  border-color: var(--ink-3);
  color: var(--ink);
}

/* 「更多」下拉：定位在按钮下方右侧，不占编辑器布局空间 */
.more {
  position: relative;
}

.more-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 250;
  min-width: 140px;
  padding: 5px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(10, 15, 22, 0.12), 0 2px 6px rgba(10, 15, 22, 0.06);
}

.eb-btn {
  height: 26px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink-3);
  font-family: var(--font-sans);
  font-size: 11.5px;
  cursor: pointer;
  transition: all 0.14s;
}

.eb-btn:hover {
  border-color: var(--ink-3);
  color: var(--ink);
}

.eb-btn.on {
  background: var(--active);
  color: var(--ink);
  font-weight: 600;
}

/* 只读文件标签的角标：告诉用户这里不能编辑、也不会自动保存 */
.ro-badge {
  height: 22px;
  padding: 0 8px;
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--line);
  border-radius: 4px;
  font-family: var(--font-sans);
  font-size: 11px;
  color: var(--ink-3);
}

.draft-banner {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--line-soft);
  background: var(--hover);
  font-size: 12px;
  color: var(--ink-2);
}

.draft-banner button,
.error-bar button {
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--paper);
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 11.5px;
  cursor: pointer;
}

.draft-banner button:hover,
.error-bar button:hover {
  border-color: var(--ink);
  color: var(--ink);
}

.error-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--line-soft);
  font-size: 12px;
  color: var(--ink);
  font-weight: 600;
}

.error-bar span {
  flex: 1;
}

/* 成功类提示：跟错误条同一套排版，只是语气不同 */
.flash-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--line-soft);
  background: #f1f9f4;
  font-size: 12px;
  color: var(--ink-2);
}

.flash-bar span {
  flex: 1;
}

.flash-bar button:hover {
  background: var(--danger);
  color: #fff;
}

.editor-row {
  flex: 1;
  min-height: 0;
  display: flex;
}

.outline {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: var(--paper);
}

.side-tabs {
  display: flex;
  gap: 2px;
  padding: 7px 8px 6px;
  border-bottom: 1px solid var(--line-soft);
}

.side-tabs button {
  flex: 1;
  height: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  border: none;
  background: transparent;
  border-radius: 5px;
  font-family: var(--font-sans);
  font-size: 11.5px;
  color: var(--ink-3);
  cursor: pointer;
}

.side-tabs button:hover {
  background: var(--hover);
  color: var(--ink);
}

.side-tabs button.on {
  background: var(--active);
  color: var(--ink);
  font-weight: 600;
}

.side-tabs .count {
  font-family: var(--font-mono);
  font-size: 9.5px;
  color: var(--ink-4);
}

.backlink {
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: 100%;
  padding: 7px 8px;
  border: none;
  background: transparent;
  border-radius: 5px;
  text-align: left;
  cursor: pointer;
}

.backlink:hover {
  background: var(--hover);
}

.bl-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink);
}

.bl-path {
  font-family: var(--font-mono);
  font-size: 9.5px;
  color: var(--ink-4);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bl-snippet {
  font-size: 10.5px;
  color: var(--ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.outline-list {
  flex: 1;
  overflow: auto;
  padding: 6px 6px 16px;
}

.outline-item {
  display: block;
  width: 100%;
  padding: 5px 8px;
  border: none;
  background: transparent;
  border-radius: 5px;
  font-family: var(--font-sans);
  font-size: 12px;
  color: var(--ink-2);
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.outline-item:hover {
  background: var(--hover);
  color: var(--ink);
}

.outline-empty {
  padding: 16px 10px;
  font-size: 11.5px;
  color: var(--ink-4);
  line-height: 1.7;
}

.statusbar {
  position: relative;
  height: 30px;
  flex-shrink: 0;
  border-top: 1px solid var(--line-soft);
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 0 16px;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-3);
  letter-spacing: 0.03em;
}

.statusbar .st-save {
  display: flex;
  align-items: center;
  gap: 5px;
}

.statusbar .st-save .d {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--ink);
}

.statusbar .st-save.dirty .d {
  background: var(--ink-4);
}

.statusbar .sp {
  margin-left: auto;
}

.statusbar .st-btn,
.statusbar .st-toggle {
  height: 22px;
  padding: 0 7px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--ink-3);
  font-family: var(--font-mono);
  font-size: 10.5px;
  letter-spacing: .03em;
  white-space: nowrap;
  cursor: pointer;
  transition: background .14s, color .14s, border-color .14s;
}
.statusbar .st-btn:hover,
.statusbar .st-toggle:hover {
  background: var(--hover);
  border-color: var(--line-soft);
  color: var(--ink);
}
.statusbar .st-toggle.on {
  background: var(--active);
  border-color: var(--line-soft);
  color: var(--ink);
  font-weight: 600;
}

/* 专注 / 打字机：纯图标按钮，文字提示交给 tooltip */
.statusbar .st-toggle {
  width: 22px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.statusbar .st-toggle svg {
  display: block;
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
}
/* 开启时线更实一点，让状态在只有图标时也能看出来 */
.statusbar .st-toggle.on svg {
  stroke-width: 1.7;
}

.save-pop {
  position: absolute;
  right: 16px;
  bottom: 36px;
  z-index: 30;
  width: 250px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--paper);
  box-shadow: 0 14px 36px rgba(10, 15, 22, .16);
  color: var(--ink-3);
  font-family: var(--font-sans);
  letter-spacing: 0;
}
.save-pop .sp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 8px;
  margin-bottom: 6px;
  border-bottom: 1px solid var(--line-soft);
}
.save-pop .sp-head strong {
  font-size: 12px;
  color: var(--ink);
}
.save-pop .sp-head button {
  border: none;
  background: transparent;
  color: var(--ink-4);
  font-size: 14px;
  cursor: pointer;
}
.save-pop .sp-row {
  display: flex;
  justify-content: space-between;
  padding: 3px 0;
  font-size: 11px;
}
.save-pop .sp-row b {
  color: var(--ink-2);
  font-family: var(--font-mono);
  font-weight: 500;
}
.save-pop p {
  margin-top: 8px;
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--ink-4);
}

/* 字数详情 / 编码菜单 */
.stat-pop,
.enc-pop {
  position: absolute;
  bottom: 36px;
  z-index: 30;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--paper);
  box-shadow: 0 14px 36px rgba(10, 15, 22, .16);
  color: var(--ink-3);
  font-family: var(--font-sans);
  letter-spacing: 0;
}
.stat-pop { right: 132px; width: 250px; }
.enc-pop { right: 44px; width: 190px; padding: 5px; }
.stat-pop .sp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 8px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--line-soft);
}
.stat-pop .sp-head strong { font-size: 12px; color: var(--ink); }
.stat-pop .sp-head button {
  border: none;
  background: transparent;
  color: var(--ink-4);
  font-size: 14px;
  cursor: pointer;
}
.stat-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; }
.stat-cell {
  padding: 8px;
  border: 1px solid var(--line-soft);
  border-radius: 6px;
  background: var(--canvas);
}
.stat-cell b {
  display: block;
  font-family: var(--font-mono);
  font-size: 14px;
  font-weight: 500;
  color: var(--ink);
}
.stat-cell span { display: block; margin-top: 2px; font-size: 10.5px; color: var(--ink-3); }
.enc-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.enc-row:hover { background: var(--hover); color: var(--ink); }
.enc-row.on { background: var(--active); color: var(--ink); }
.enc-row .hk { font-family: var(--font-mono); font-size: 9.5px; color: var(--ink-4); }
.enc-sep { height: 1px; margin: 4px 6px; background: var(--line-soft); }

/* 历史版本 */
.hist-modal {
  width: 720px;
  max-width: 100%;
  height: 520px;
  max-height: 86%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 20px 48px rgba(10, 15, 22, .2);
}
.hist-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  border-bottom: 1px solid var(--line-soft);
}
.hist-head h3 { font-size: 14px; font-weight: 600; color: var(--ink); }
.hist-x {
  padding: 2px 6px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--ink-4);
  font-size: 15px;
  cursor: pointer;
}
.hist-x:hover { background: var(--line-soft); color: var(--ink); }
.hist-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 210px 1fr;
}
.hist-list {
  overflow-y: auto;
  padding: 6px;
  border-right: 1px solid var(--line-soft);
}
.hist-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  text-align: left;
  cursor: pointer;
}
.hist-row:hover { background: var(--hover); }
.hist-row.on { background: var(--active); }
.hist-row b {
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 500;
  color: var(--ink);
}
.hist-row span {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-4);
}
.hist-empty {
  padding: 22px 12px;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--ink-3);
  text-align: center;
}
.hist-preview {
  margin: 0;
  padding: 16px 18px;
  overflow: auto;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.8;
  color: var(--ink-2);
  white-space: pre-wrap;
  word-break: break-word;
}
.hist-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid var(--line-soft);
}
.hist-hint { margin-right: auto; font-size: 10.5px; color: var(--ink-4); }

.empty-editor {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--ink-3);
  font-size: 12.5px;
}

.empty-editor .mk {
  font-family: var(--font-mono);
  font-size: 30px;
  color: var(--ink-4);
}

/* ---------- 右键菜单 ---------- */
.ctx {
  position: fixed;
  z-index: 250;
  min-width: 190px;
  padding: 5px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(10, 15, 22, 0.12), 0 2px 6px rgba(10, 15, 22, 0.06);
}

.mi {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border: none;
  background: transparent;
  border-radius: 5px;
  font-family: var(--font-sans);
  font-size: 12.5px;
  color: var(--ink-2);
  text-align: left;
  cursor: pointer;
}

.mi:hover {
  background: var(--hover);
  color: var(--ink);
}

/* 没有可关标签时置灰，点了也不触发 */
.mi.dis {
  color: var(--ink-4);
  cursor: default;
}

.mi.dis:hover {
  background: transparent;
  color: var(--ink-4);
}

.mi.danger {
  color: var(--danger);
  font-weight: 600;
}

.mi .hk {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: 9.5px;
  color: var(--ink-4);
}

.sep {
  height: 1px;
  background: var(--line-soft);
  margin: 4px 6px;
}

/* ---------- 删除确认 ---------- */
.confirm-mask {
  position: absolute;
  inset: 0;
  z-index: 260;
  background: rgba(10, 15, 22, 0.26);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.confirm-box {
  width: 380px;
  max-width: 100%;
  padding: 20px 22px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 20px 48px rgba(10, 15, 22, 0.2);
}

.confirm-box h3 {
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
}

.confirm-box p {
  margin-top: 10px;
  font-size: 12.5px;
  color: var(--ink-2);
  line-height: 1.8;
}

.confirm-box code {
  font-family: var(--font-mono);
  font-size: 11px;
  background: var(--line-soft);
  padding: 1px 4px;
  border-radius: 3px;
}

.confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}

/* 附件打开确认框里的「记住这次选择」勾选 */
.attach-remember {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-top: 14px;
  font-size: 12px;
  color: var(--ink-2);
  cursor: pointer;
  user-select: none;
}

.attach-remember input {
  accent-color: var(--ink);
  width: 14px;
  height: 14px;
  cursor: pointer;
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
}

.sbtn:hover {
  border-color: var(--ink);
  color: var(--ink);
}

.sbtn.dark {
  background: var(--ink);
  border-color: var(--ink);
  color: #fff;
}
</style>
