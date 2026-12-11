import MiniSearch from 'minisearch'
import { promises as fs } from 'fs'
import { join } from 'path'
import { BrowserWindow, ipcMain } from 'electron'
import { scanWorkspace } from '../core/workspace/scan'
import { getSessionRoot } from './session'
import type { SearchHit, WorkspaceNode } from '../shared/types'

/**
 * 工作区全文索引。
 * 中文没有空格，按「字符二元组」切词；英文/数字按前缀词。
 * 索引常驻主进程内存，文件变化时增量更新；不需要 SQLite，也不落盘。
 */
interface IndexedDoc {
  id: string
  title: string
  content: string
}

let mini: MiniSearch<IndexedDoc> | null = null
const docs = new Map<string, IndexedDoc>()
/** 目标笔记标题（小写） → 引用它的笔记路径 */
const backlinks = new Map<string, Set<string>>()
/** 重建时自增，防止旧的一次重建覆盖新工作区的索引 */
let buildToken = 0

/** 索引分片大小：每批约 50 篇，实测每片约 100ms，批间让出事件循环 */
const BUILD_CHUNK = 50

/**
 * 索引是否可用于搜索/反链。
 * 分片重建期间置 false：此时 mini 里只有部分文档，返回半套结果比返回空更误导。
 */
let indexReady = false

/** 就绪状态变化时广播给所有窗口（含派生窗口），渲染层据此刷新反链与搜索提示 */
function broadcastReady(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('search:ready', indexReady)
  }
}

/** 供 IPC 查询当前索引状态 */
export function isIndexReady(): boolean {
  return indexReady
}

function titleOf(relPath: string): string {
  const name = relPath.split('/').pop() ?? relPath
  return name.replace(/\.md$/i, '')
}

/** 中文二元组 + 英文数字词 */
function tokenize(text: string): string[] {
  const out: string[] = []
  const lower = text.toLowerCase()
  for (const word of lower.match(/[a-z0-9_]+/g) ?? []) out.push(word)
  for (const run of lower.match(/[㐀-䶿一-鿿豈-﫿]+/g) ?? []) {
    if (run.length === 1) out.push(run)
    else for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2))
  }
  return out
}

function createIndex(): MiniSearch<IndexedDoc> {
  return new MiniSearch<IndexedDoc>({
    fields: ['title', 'content'],
    storeFields: ['title'],
    tokenize: (text) => tokenize(text)
  })
}

/**
 * 收集一篇笔记里指向其它笔记的链接目标（标题小写，不含 .md）。
 * 两种写法都认：
 * - 标准 Markdown 链接 `[标题](路径/标题.md)`，这是 Orbit 自己写入的格式；
 * - 旧的 `[[标题]]` 双链，兼容早期笔记与外部工具。
 * 外链、图片、锚点链接不算双链。
 */
function collectLinks(content: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()

  const push = (raw: string): void => {
    const base = raw.split('/').pop() ?? raw
    const target = base.trim().replace(/\.md$/i, '').toLowerCase()
    if (!target || seen.has(target)) return
    seen.add(target)
    out.push(target)
  }

  const wiki = /\[\[([^\]|#\n]+)(?:[|#][^\]\n]*)?\]\]/g
  let m: RegExpExecArray | null
  while ((m = wiki.exec(content)) !== null) push(m[1])

  // 前面不能是 !（排除图片），目标必须以 .md 结尾
  const md = /(?<!!)\[[^\]\n]*\]\(\s*<?([^)>\s]+?\.md)(?:#[^)>\s]*)?>?\s*\)/gi
  while ((m = md.exec(content)) !== null) {
    let target = m[1]
    try {
      target = decodeURIComponent(target)
    } catch {
      // 编码不合法就按原文处理
    }
    push(target)
  }
  return out
}

function addBacklinks(doc: IndexedDoc): void {
  for (const target of collectLinks(doc.content)) {
    const set = backlinks.get(target) ?? new Set<string>()
    set.add(doc.id)
    backlinks.set(target, set)
  }
}

function removeBacklinks(doc: IndexedDoc): void {
  for (const target of collectLinks(doc.content)) {
    const set = backlinks.get(target)
    if (!set) continue
    set.delete(doc.id)
    if (set.size === 0) backlinks.delete(target)
  }
}

function flattenMarkdown(nodes: WorkspaceNode[]): string[] {
  const out: string[] = []
  const walk = (list: WorkspaceNode[]): void => {
    for (const node of list) {
      if (node.type === 'dir') walk(node.children ?? [])
      else if (/\.md$/i.test(node.name)) out.push(node.relPath)
    }
  }
  walk(nodes)
  return out
}

/** 一次让出事件循环，给 IPC 回复和界面输入留出处理窗口 */
function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * 打开工作区时重建索引（后台执行，界面不必等）。
 *
 * 读文件本身就是异步的，真正会卡住主进程的是同步的 addAll：实测 1523 篇要 3.5s，
 * 期间所有 IPC 都排不上队（settings.get 曾被卡 2.6s）。这里把建索引切成每批 50 篇，
 * 批间 setImmediate 让出事件循环：总耗时几乎不变，但每次只占用约 100ms。
 *
 * 分片期间 indexReady 为 false，搜索/反链返回空；全部建完后广播就绪让界面刷新。
 */
export async function rebuildSearchIndex(root: string, tree: WorkspaceNode[]): Promise<void> {
  const token = ++buildToken
  indexReady = false
  broadcastReady()

  const files = flattenMarkdown(tree)
  const next = new Map<string, IndexedDoc>()

  await Promise.all(
    files.map(async (relPath) => {
      const abs = join(root, relPath.split('/').join('\\'))
      const content = await fs.readFile(abs, 'utf8').catch(() => null)
      if (content !== null) next.set(relPath, { id: relPath, title: titleOf(relPath), content })
    })
  )

  // 读文件期间可能已经切了工作区：旧任务直接退出，不能覆盖新索引
  if (token !== buildToken) return

  docs.clear()
  backlinks.clear()
  mini = createIndex()

  const all = [...next.values()]
  let built = 0
  for (let i = 0; i < all.length; i += BUILD_CHUNK) {
    // 每片开始前再校验一次，切换工作区时尽快停下
    if (token !== buildToken) return
    const batch = all.slice(i, i + BUILD_CHUNK)
    mini.addAll(batch)
    for (const doc of batch) {
      docs.set(doc.id, doc)
      addBacklinks(doc)
    }
    built += batch.length
    if (built < all.length) await yieldToLoop()
  }

  // 最后一批可能不足 50 篇；中途被新工作区打断时上面的 token 校验已经退出
  if (token !== buildToken) return
  indexReady = true
  broadcastReady()
}

/** 单个文件写入/外部改动后增量更新 */
export function updateSearchDocument(relPath: string, content: string): void {
  if (!mini) return
  const old = docs.get(relPath)
  if (old) {
    removeBacklinks(old)
    if (mini.has(relPath)) mini.discard(relPath)
  }
  const doc: IndexedDoc = { id: relPath, title: titleOf(relPath), content }
  docs.set(relPath, doc)
  mini.add(doc)
  addBacklinks(doc)
}

/** 文件被删除 / 移入回收目录 */
export function removeSearchDocument(relPath: string): void {
  const old = docs.get(relPath)
  if (!old || !mini) return
  removeBacklinks(old)
  if (mini.has(relPath)) mini.discard(relPath)
  docs.delete(relPath)
}

function snippetAround(content: string, index: number, query: string): { snippet: string; line: number } {
  const start = Math.max(0, index - 40)
  const end = Math.min(content.length, index + query.length + 60)
  const text = content.slice(start, end).replace(/\s+/g, ' ').trim()
  const line = content.slice(0, index).split('\n').length
  return {
    snippet: `${start > 0 ? '…' : ''}${text}${end < content.length ? '…' : ''}`,
    line
  }
}

export function searchNotes(rawQuery: string, limit = 30): SearchHit[] {
  if (!mini) return []
  const query = rawQuery.trim()
  if (!query) return []

  let hits = mini.search(query, { combineWith: 'AND' }).slice(0, limit)
  // 多词查询过严时退回 OR，至少让用户看到候选
  if (hits.length === 0) hits = mini.search(query, { combineWith: 'OR' }).slice(0, limit)

  return hits.flatMap((hit) => {
    const doc = docs.get(hit.id as string)
    if (!doc) return []
    const lower = doc.content.toLowerCase()
    let index = lower.indexOf(query.toLowerCase())
    if (index < 0 && hit.terms?.length) index = lower.indexOf(String(hit.terms[0]).toLowerCase())
    if (index < 0) index = 0
    const { snippet, line } = snippetAround(doc.content, index, query)
    return [{ relPath: doc.id, title: doc.title, snippet, line }]
  })
}

/** 反向链接：谁在正文里写了 [[当前笔记名]] */
export function backlinksFor(title: string, limit = 50): SearchHit[] {
  const key = title.replace(/\.md$/i, '').toLowerCase()
  const sources = backlinks.get(key)
  if (!sources) return []

  const out: SearchHit[] = []
  for (const relPath of sources) {
    if (relPath === undefined) continue
    const doc = docs.get(relPath)
    if (!doc) continue
    const matcher = new RegExp(`\\[\\[\\s*${escapeRegExp(key)}`, 'i')
    const m = matcher.exec(doc.content)
    const index = m ? m.index : 0
    const { snippet, line } = snippetAround(doc.content, index, key)
    out.push({ relPath, title: doc.title, snippet, line })
    if (out.length >= limit) break
  }
  return out
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function registerSearchIpc(): void {
  /** 设置页「重建索引」：从当前工作区文件重新扫一遍，索引不落盘 */
  ipcMain.handle('search:rebuild', async () => {
    try {
      const root = getSessionRoot()
      await rebuildSearchIndex(root, await scanWorkspace(root))
      return true
    } catch {
      return false
    }
  })

  /** 索引就绪状态：渲染层据此显示「索引准备中」而不是静默空结果 */
  ipcMain.handle('search:status', () => isIndexReady())

  ipcMain.handle('search:query', (_e, query: unknown, limit: unknown) => {
    try {
      getSessionRoot()
      // 分片重建期间 mini 只有部分文档，返回半成品会让用户误以为笔记不存在
      if (!isIndexReady()) return []
      return searchNotes(String(query ?? ''), typeof limit === 'number' ? limit : 30)
    } catch {
      return []
    }
  })

  ipcMain.handle('search:backlinks', (_e, title: unknown) => {
    try {
      getSessionRoot()
      if (!isIndexReady()) return []
      return backlinksFor(String(title ?? ''))
    } catch {
      return []
    }
  })
}
