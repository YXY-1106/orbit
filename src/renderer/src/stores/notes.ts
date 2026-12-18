import { reactive } from 'vue'
import type { EditorState } from '@codemirror/state'
import type { SaveStats, SessionTab, WorkspaceNode } from '../../../shared/types'
import { loadWorkspaceConfig, workspace } from '../composables/useWorkspace'
import { normalizeKey, slugify } from '../editor/slug'

/** 打开中的标签页 */
export interface NoteTab {
  relPath: string
  title: string
  dirty: boolean
  /** note=可编辑笔记；file=只读文件（PDF、图片），不参与保存/大纲/草稿 */
  kind: 'note' | 'file'
}

/** 大纲条目：slug/key 由标题文字算出，用来匹配手写目录里的锚点 */
export interface OutlineItem {
  level: number
  text: string
  line: number
  slug: string
  key: string
}

/** 文档缓存：text 是当前内容，savedText 是最后一次落盘内容 */
interface DocEntry {
  text: string
  savedText: string
  /** 源文件是否带 BOM，写回时还原 */
  bom: boolean
  /** 写回用的换行符 */
  eol: 'lf' | 'crlf'
}

export const notes = reactive({
  tabs: [] as NoteTab[],
  active: null as string | null,
  selected: null as string | null,
  /** 实时预览 / 源码，两种都可编辑 */
  mode: 'live' as 'live' | 'source' | 'split',
  saveState: 'saved' as 'saved' | 'dirty' | 'saving',
  outline: [] as OutlineItem[],
  /** 检测到比磁盘新的崩溃草稿 */
  draft: null as { relPath: string; text: string } | null,
  loading: false,
  error: '',
  /** 由外部（草稿恢复 / 外部改动）替换正文时自增，编辑器据此重设内容 */
  textVersion: 0,
  /** 正文每次本地改动都 +1，状态栏字数统计据此刷新（不触发编辑器重设正文） */
  contentVersion: 0,
  /** 上一次成功保存的最小 diff 统计 */
  lastSave: null as SaveStats | null,
  /** 当前笔记的编码与换行，状态栏展示并决定写回格式 */
  encoding: { bom: false, eol: 'lf' as 'lf' | 'crlf' },
  /**
   * 别的页面要求打开的笔记（工作台点"最近笔记"走这里）。
   * 笔记页读到后自行打开并清空，避免跨页面传函数。
   */
  pendingOpen: null as string | null,
  /**
   * 别的页面要求定位到某个目录（目标详情「查看全部」走这里）。
   * 笔记页读到后展开父链、滚动定位并清空。
   */
  pendingRevealDir: null as string | null,
  /**
   * 启动恢复：要求编辑器把光标与滚动放回上次的位置，放完由编辑器清空。
   * 之所以不直接调编辑器方法，是因为快照在 App 里读出来时编辑器往往还没挂载。
   */
  pendingCursor: null as {
    relPath: string
    offset: number
    line: number
    scrollRatio: number
  } | null
})
/**
 * 按工作区「默认模式」设置视图。
 * 会话快照存在时由 restoreSession 覆盖它，所以这里只是启动兜底；
 * 设置页改了默认值且当前没开笔记时也调用它，让下一次打开就按新值走。
 */
export async function applyDefaultMode(): Promise<void> {
  // 工作区状态刚切换过来时配置还在异步读盘，先等它到位再判断默认模式
  await loadWorkspaceConfig()
  notes.mode = workspace.config.defaultMode === 'read' ? 'live' : 'source'
}

const docs = new Map<string, DocEntry>()

/**
 * 当前笔记的光标与滚动位置。
 * 编辑器每次移动光标 / 滚动都写这里，退出时由会话快照取走，
 * 下次启动再交回编辑器 —— 这就是"回到昨天写的那一行"的全部机制。
 */
export const caret = reactive({
  relPath: null as string | null,
  /** 文档内字符偏移，恢复时优先用它（比行号抗排版变化） */
  offset: 0,
  /** 滚动比例 0-1 */
  scrollRatio: 0
})

/** 每个标签的 EditorState，切标签时保留撤销历史（编辑器组件读写） */
export const editorStates = new Map<string, EditorState>()

const saveTimers = new Map<string, ReturnType<typeof setTimeout>>()
let draftTimer: ReturnType<typeof setTimeout> | null = null

export function titleOf(relPath: string): string {
  const name = relPath.split('/').pop() ?? relPath
  return name.replace(/\.md$/i, '')
}

export function parentOf(relPath: string): string {
  const i = relPath.lastIndexOf('/')
  return i === -1 ? '' : relPath.slice(0, i)
}

export function getText(relPath: string): string {
  return docs.get(relPath)?.text ?? ''
}

/** 把某篇笔记的编码同步到状态栏（打开 / 切标签时调用） */
export function syncEncoding(relPath: string): void {
  const doc = docs.get(relPath)
  if (!doc) return
  notes.encoding = { bom: doc.bom, eol: doc.eol }
}

/** 状态栏改编码：内容没变也要按新格式重写一次，否则只是界面变了 */
export async function setEncoding(patch: {
  bom?: boolean
  eol?: 'lf' | 'crlf'
}): Promise<void> {
  if (!notes.active) return
  const doc = docs.get(notes.active)
  if (!doc) return
  doc.bom = patch.bom ?? doc.bom
  doc.eol = patch.eol ?? doc.eol
  notes.encoding = { bom: doc.bom, eol: doc.eol }
  await saveNow(notes.active, true)
}

/** 在工作区树里找节点 */
export function findNode(nodes: WorkspaceNode[], relPath: string): WorkspaceNode | null {
  for (const node of nodes) {
    if (node.relPath === relPath) return node
    if (node.type === 'dir') {
      const hit = findNode(node.children ?? [], relPath)
      if (hit) return hit
    }
  }
  return null
}

/** 新建笔记时的父目录：选中文件夹用自身，选中文件用其所在目录 */
export function targetParent(): string {
  if (!notes.selected) return ''
  const node = findNode(workspace.tree, notes.selected)
  if (!node) return ''
  return node.type === 'dir' ? node.relPath : parentOf(node.relPath)
}

function draftKey(relPath: string): string {
  return `orbit:draft:${workspace.root ?? ''}:${relPath}`
}

function readDraft(relPath: string): { text: string; ts: number } | null {
  try {
    const raw = localStorage.getItem(draftKey(relPath))
    if (!raw) return null
    const parsed = JSON.parse(raw) as { text?: unknown; ts?: unknown }
    if (typeof parsed.text !== 'string') return null
    return { text: parsed.text, ts: typeof parsed.ts === 'number' ? parsed.ts : 0 }
  } catch {
    return null
  }
}

export function clearDraft(relPath: string): void {
  localStorage.removeItem(draftKey(relPath))
}

/** 草稿节流写入：崩溃最多丢最后半秒的输入（B04） */
function writeDraftSoon(relPath: string): void {
  if (draftTimer) return
  draftTimer = setTimeout(() => {
    draftTimer = null
    const text2 = getText(relPath)
    try {
      localStorage.setItem(draftKey(relPath), JSON.stringify({ text: text2, ts: Date.now() }))
    } catch {
      // localStorage 满了就放弃草稿，不打断编辑
    }
  }, 400)
}

function parseOutline(text: string): OutlineItem[] {
  const out: OutlineItem[] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.*)$/.exec(lines[i])
    if (!m) continue
    const title = m[2].trim()
    // 锚点只认文字：标题里的 **、`、链接语法都要去掉再算 slug
    const plain = title
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*_`~]/g, '')
    out.push({
      level: m[1].length,
      text: title,
      line: i + 1,
      slug: slugify(plain),
      key: normalizeKey(plain)
    })
  }
  return out
}

/**
 * 记一次打开（W03）。void 调用、不 await——写记录失败不该卡住或打断打开笔记。
 * 会话恢复等批量重开传 recordVisit=false，避免启动时把一堆笔记顶到「最近」。
 */
function touchVisit(relPath: string, recordVisit: boolean): void {
  if (recordVisit) void window.orbit.notes.recordVisit(relPath)
}

/** 打开笔记：已在标签里就切过去，否则读盘建标签 */
export async function openNote(relPath: string, recordVisit = true): Promise<void> {
  const existing = notes.tabs.find((t) => t.relPath === relPath)
  if (existing) {
    notes.active = relPath
    notes.outline = parseOutline(getText(relPath))
    syncEncoding(relPath)
    touchVisit(relPath, recordVisit)
    return
  }

  notes.loading = true
  notes.error = ''
  try {
    const res = await window.orbit.notes.read(relPath)
    if (!res.ok || !res.doc) {
      notes.error = res.error || '打不开这个文件'
      return
    }

    docs.set(relPath, {
      text: res.doc.content,
      savedText: res.doc.content,
      bom: res.doc.bom === true,
      eol: res.doc.eol === 'crlf' ? 'crlf' : 'lf'
    })
    notes.tabs.push({ relPath, title: titleOf(relPath), dirty: false, kind: 'note' })
    notes.active = relPath
    notes.outline = parseOutline(res.doc.content)
    notes.saveState = 'saved'
    syncEncoding(relPath)
    touchVisit(relPath, recordVisit)

    // 草稿与磁盘不同才提示恢复，避免每次打开都弹一次
    const draft = readDraft(relPath)
    if (draft && draft.text !== res.doc.content) {
      notes.draft = { relPath, text: draft.text }
    } else {
      clearDraft(relPath)
      notes.draft = null
    }
  } finally {
    notes.loading = false
  }
}

export function setActive(relPath: string, recordVisit = true): void {
  notes.active = relPath
  notes.selected = relPath
  notes.outline = parseOutline(getText(relPath))
  syncEncoding(relPath)
  touchVisit(relPath, recordVisit)
}

/** 当前标签是笔记还是只读文件（界面据此决定显示编辑器还是文件查看器） */
export function tabKindOf(relPath: string | null): 'note' | 'file' {
  if (!relPath) return 'note'
  return notes.tabs.find((t) => t.relPath === relPath)?.kind ?? 'note'
}

/**
 * 打开只读文件标签（PDF / 图片）。
 * 参数 relPath：工作区相对路径。
 * 只登记标签，不读正文、不进 docs，所以不参与自动保存、草稿与大纲。
 */
export function openFile(relPath: string): void {
  const existing = notes.tabs.find((t) => t.relPath === relPath)
  notes.selected = relPath
  notes.outline = []
  if (existing) {
    notes.active = relPath
    return
  }
  notes.tabs.push({ relPath, title: titleOf(relPath), dirty: false, kind: 'file' })
  notes.active = relPath
  notes.saveState = 'saved'
}

/**
 * 按会话快照重建标签页，并切到上次激活的那一篇。
 *
 * 磁盘上已经没有的条目直接跳过：快照可能是几天前的，
 * 为不存在的文件报错只会让启动多一条红字。
 *
 * @param tabs 快照里的标签，顺序即标签顺序
 * @param active 上次激活的标签
 * @returns 是否成功把 active 切到某篇笔记上
 */
export async function restoreTabs(tabs: SessionTab[], active: string | null): Promise<boolean> {
  for (const tab of tabs) {
    const node = findNode(workspace.tree, tab.relPath)
    if (!node || node.type !== 'file') continue
    if (tab.kind === 'file') openFile(tab.relPath)
    // 会话恢复是"上次开着的"，不是这次主动看的，不计入最近笔记
    else await openNote(tab.relPath, false)
  }

  if (!active) return false
  const hit = notes.tabs.find((t) => t.relPath === active)
  if (!hit) return false

  notes.active = active
  notes.selected = active
  notes.outline = hit.kind === 'note' ? parseOutline(getText(active)) : []
  notes.saveState = 'saved'
  syncEncoding(active)
  return true
}

/** 关闭标签：先落盘再移除 */
export async function closeTab(relPath: string): Promise<void> {
  await saveNow(relPath)
  const index = notes.tabs.findIndex((t) => t.relPath === relPath)
  if (index === -1) return
  notes.tabs.splice(index, 1)
  docs.delete(relPath)
  editorStates.delete(relPath)
  clearDraft(relPath)
  if (notes.active === relPath) {
    const next = notes.tabs[index] ?? notes.tabs[index - 1] ?? null
    notes.active = next?.relPath ?? null
    notes.outline = next ? parseOutline(getText(next.relPath)) : []
  }
  if (!notes.active) notes.saveState = 'saved'
}

/**
 * active 被关掉后挪到仍存在的标签；preferred 用于右键菜单「关闭其他」保留当前标签。
 * 大纲与保存状态在这里统一收口，避免批量关闭时中间态反复重算。
 */
function syncActive(preferred?: string): void {
  if (preferred && notes.tabs.some((t) => t.relPath === preferred)) {
    notes.active = preferred
  } else if (!notes.active || !notes.tabs.some((t) => t.relPath === notes.active)) {
    notes.active = notes.tabs[0]?.relPath ?? null
  }
  if (notes.active) {
    notes.selected = notes.active
    notes.outline = tabKindOf(notes.active) === 'note' ? parseOutline(getText(notes.active)) : []
    const tab = notes.tabs.find((t) => t.relPath === notes.active)
    notes.saveState = tab?.dirty ? 'dirty' : 'saved'
  } else {
    notes.selected = null
    notes.outline = []
    notes.saveState = 'saved'
  }
}

/** 批量关闭：逐个落盘、清缓存与草稿，最后只修正一次 active */
async function closeTabs(relPaths: string[], preferred?: string): Promise<void> {
  for (const relPath of relPaths) {
    // saveNow 是异步的，期间标签可能被别的流程改过，重新定位再删
    if (!notes.tabs.some((t) => t.relPath === relPath)) continue
    await saveNow(relPath)
    const index = notes.tabs.findIndex((t) => t.relPath === relPath)
    if (index === -1) continue
    notes.tabs.splice(index, 1)
    docs.delete(relPath)
    editorStates.delete(relPath)
    clearDraft(relPath)
    if (notes.draft?.relPath === relPath) notes.draft = null
  }
  syncActive(preferred)
}

/** 标签右键菜单：关闭除当前标签外的所有标签 */
export async function closeOtherTabs(relPath: string): Promise<void> {
  const others = notes.tabs.filter((t) => t.relPath !== relPath).map((t) => t.relPath)
  await closeTabs(others, relPath)
}

/** 标签右键菜单：关闭当前标签右侧的所有标签 */
export async function closeTabsToRight(relPath: string): Promise<void> {
  const index = notes.tabs.findIndex((t) => t.relPath === relPath)
  if (index === -1) return
  await closeTabs(notes.tabs.slice(index + 1).map((t) => t.relPath), relPath)
}

/** 标签右键菜单：关闭全部标签（内容会先落盘） */
export async function closeAllTabs(): Promise<void> {
  await closeTabs(notes.tabs.map((t) => t.relPath))
}

/** 编辑器每次修改都走这里：更新内容、脏标记、调度自动保存 */
export function applyLocalChange(relPath: string, text: string): void {
  const doc = docs.get(relPath)
  if (!doc) return
  doc.text = text
  const tab = notes.tabs.find((t) => t.relPath === relPath)
  if (tab) tab.dirty = text !== doc.savedText
  notes.saveState = 'dirty'
  notes.contentVersion += 1
  notes.outline = parseOutline(text)
  writeDraftSoon(relPath)
  scheduleSave(relPath)
}

/** 用新的正文替换（草稿恢复 / 外部改动），不写草稿 */
export function replaceText(relPath: string, text: string, asSaved: boolean): void {
  const doc = docs.get(relPath)
  if (!doc) return
  doc.text = text
  if (asSaved) doc.savedText = text
  const tab = notes.tabs.find((t) => t.relPath === relPath)
  if (tab) tab.dirty = text !== doc.savedText
  notes.textVersion += 1
  notes.contentVersion += 1
  notes.outline = parseOutline(text)
}

export function restoreDraft(): void {
  if (!notes.draft) return
  const { relPath, text } = notes.draft
  replaceText(relPath, text, false)
  clearDraft(relPath)
  notes.draft = null
  notes.saveState = 'dirty'
  scheduleSave(relPath)
}

export function discardDraft(): void {
  if (!notes.draft) return
  clearDraft(notes.draft.relPath)
  notes.draft = null
}

function scheduleSave(relPath: string): void {
  const old = saveTimers.get(relPath)
  if (old) clearTimeout(old)
  const delay = Math.max(1, workspace.config.autosaveDelaySec) * 1000
  saveTimers.set(
    relPath,
    setTimeout(() => {
      saveTimers.delete(relPath)
      void saveNow(relPath)
    }, delay)
  )
}

/**
 * 立即落盘；保存过程中又有输入的话保持脏状态。
 * force=true 用于只改了编码/换行的情况：内容没变也要重写一次。
 */
export async function saveNow(relPath: string, force = false): Promise<void> {
  const pending = saveTimers.get(relPath)
  if (pending) {
    clearTimeout(pending)
    saveTimers.delete(relPath)
  }
  const doc = docs.get(relPath)
  if (!doc || (!force && doc.text === doc.savedText)) {
    const tab = notes.tabs.find((t) => t.relPath === relPath)
    if (tab) tab.dirty = false
    notes.saveState = 'saved'
    return
  }

  notes.saveState = 'saving'
  const snapshot = doc.text
  const res = await window.orbit.notes.write(relPath, snapshot, { bom: doc.bom, eol: doc.eol })
  if (!res.ok) {
    notes.error = res.error || '保存失败'
    notes.saveState = 'dirty'
    return
  }

  doc.savedText = snapshot
  notes.lastSave = res.stats ?? null
  // 写盘期间可能又有输入：只有内容仍与快照一致才算干净
  const tab = notes.tabs.find((t) => t.relPath === relPath)
  const stillClean = doc.text === snapshot
  if (tab) tab.dirty = !stillClean
  notes.saveState = stillClean ? 'saved' : 'dirty'
  if (stillClean) clearDraft(relPath)
}

export async function saveActiveNow(): Promise<void> {
  if (notes.active) await saveNow(notes.active)
}

/* ---------------- 文件树操作 ---------------- */

export async function createNote(parentRel: string, name: string): Promise<boolean> {
  notes.error = ''
  const res = await window.orbit.notes.createNote(parentRel, name)
  if (!res.ok || !res.relPath) {
    notes.error = res.error || '新建失败'
    return false
  }
  await openNote(res.relPath)
  return true
}

export async function createFolder(parentRel: string, name: string): Promise<boolean> {
  notes.error = ''
  const res = await window.orbit.notes.createFolder(parentRel, name)
  if (!res.ok) {
    notes.error = res.error || '新建失败'
    return false
  }
  return true
}

/** 重命名后把标签与缓存迁到新路径，编辑中的内容不丢 */
export async function renameNode(relPath: string, name: string): Promise<boolean> {
  notes.error = ''
  const res = await window.orbit.notes.rename(relPath, name)
  if (!res.ok || !res.relPath) {
    notes.error = res.error || '重命名失败'
    return false
  }
  if (res.relPath !== relPath) remapPath(relPath, res.relPath)
  return true
}

export async function moveNode(relPath: string, targetDirRel: string): Promise<boolean> {
  notes.error = ''
  const res = await window.orbit.notes.move(relPath, targetDirRel)
  if (!res.ok || !res.relPath) {
    notes.error = res.error || '移动失败'
    return false
  }
  if (res.relPath !== relPath) remapPath(relPath, res.relPath)
  return true
}

/** 删除：先关标签，再移到回收目录 */
export async function trashNode(relPath: string): Promise<boolean> {
  notes.error = ''
  const tab = notes.tabs.find((t) => t.relPath === relPath)
  if (tab) await closeTab(relPath)

  const res = await window.orbit.notes.trash(relPath)
  if (!res.ok) {
    notes.error = res.error || '删除失败'
    return false
  }
  if (notes.selected === relPath) notes.selected = null
  return true
}

function remapPath(oldRel: string, newRel: string): void {
  const doc = docs.get(oldRel)
  if (doc) {
    docs.delete(oldRel)
    docs.set(newRel, doc)
  }
  const state = editorStates.get(oldRel)
  if (state) {
    editorStates.delete(oldRel)
    editorStates.set(newRel, state)
  }
  const tab = notes.tabs.find((t) => t.relPath === oldRel)
  if (tab) {
    tab.relPath = newRel
    tab.title = titleOf(newRel)
  }
  if (notes.active === oldRel) notes.active = newRel
  if (notes.selected === oldRel) notes.selected = newRel
}

/** 工作区切换时清空笔记相关状态 */
export function resetNotes(): void {
  for (const timer of saveTimers.values()) clearTimeout(timer)
  saveTimers.clear()
  notes.tabs = []
  notes.active = null
  notes.selected = null
  notes.draft = null
  notes.outline = []
  notes.error = ''
  notes.saveState = 'saved'
  notes.lastSave = null
  notes.encoding = { bom: false, eol: 'lf' }
  notes.contentVersion += 1
  // 上一个工作区的光标与待恢复位置都作废，否则会串到新工作区的同名笔记上
  notes.pendingCursor = null
  caret.relPath = null
  caret.offset = 0
  caret.scrollRatio = 0
  docs.clear()
  editorStates.clear()
}
