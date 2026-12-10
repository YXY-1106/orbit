import MiniSearch from 'minisearch'
import { promises as fs } from 'fs'
import { join } from 'path'
import { ipcMain } from 'electron'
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

function collectLinks(content: string): string[] {
  const out: string[] = []
  const re = /\[\[([^\]|#\n]+)(?:[|#][^\]\n]*)?\]\]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) {
    const target = m[1].trim().replace(/\.md$/i, '').toLowerCase()
    if (target) out.push(target)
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

/** 打开工作区时重建索引（后台执行，界面不必等） */
export async function rebuildSearchIndex(root: string, tree: WorkspaceNode[]): Promise<void> {
  const token = ++buildToken
  const files = flattenMarkdown(tree)
  const next = new Map<string, IndexedDoc>()

  await Promise.all(
    files.map(async (relPath) => {
      const abs = join(root, relPath.split('/').join('\\'))
      const content = await fs.readFile(abs, 'utf8').catch(() => null)
      if (content !== null) next.set(relPath, { id: relPath, title: titleOf(relPath), content })
    })
  )

  if (token !== buildToken) return

  docs.clear()
  backlinks.clear()
  for (const doc of next.values()) docs.set(doc.id, doc)

  mini = createIndex()
  mini.addAll([...docs.values()])
  for (const doc of docs.values()) addBacklinks(doc)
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

  ipcMain.handle('search:query', (_e, query: unknown, limit: unknown) => {
    try {
      getSessionRoot()
      return searchNotes(String(query ?? ''), typeof limit === 'number' ? limit : 30)
    } catch {
      return []
    }
  })

  ipcMain.handle('search:backlinks', (_e, title: unknown) => {
    try {
      getSessionRoot()
      return backlinksFor(String(title ?? ''))
    } catch {
      return []
    }
  })
}
