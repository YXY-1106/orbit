import { promises as fs } from 'fs'
import type { Dirent } from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, extname, join, relative, resolve, sep } from 'path'
import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { atomicWriteFile } from '../core/fs/atomicWrite'
import { newNoteContent } from '../core/doc/note'
import { readVisits, recordVisit } from '../core/meta/visits'
import { getSessionRoot, hasSessionRoot } from './session'
import { rememberWrite } from './writeTrack'
import { resolveAssetRel } from './assets'
import { readWorkspaceConfig } from '../core/workspace/config'
import type {
  NoteDoc,
  NoteHistoryDoc,
  NoteHistoryEntry,
  NoteMutationResult,
  NoteWriteOptions,
  RecentNote
} from '../shared/types'
import { computeSaveStats } from '../shared/diff'

/** 这些目录不参与笔记操作，既是扫描忽略项也是写入禁区 */
const IGNORED = new Set(['.orbit', '.git', 'node_modules'])

/**
 * 把工作区相对路径转成绝对路径。
 * 所有文件 IPC 都先过这里：拒绝绝对路径、`..` 与保留目录，防止越界读写。
 */
function relToAbs(rel: string): string {
  const root = getSessionRoot()
  const clean = String(rel ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')

  if (!clean || clean.includes('..') || /^[a-zA-Z]:/.test(clean)) {
    throw new Error('无效路径')
  }

  const abs = resolve(root, clean)
  if (abs !== root && !abs.startsWith(root + sep)) throw new Error('路径越界')

  const first = clean.split('/')[0]
  if (IGNORED.has(first)) throw new Error('该位置不可编辑')

  return abs
}

/** 绝对路径转回统一用 / 分隔的工作区相对路径 */
function toRel(abs: string): string {
  return relative(getSessionRoot(), abs).split(sep).join('/')
}

/** 去掉文件名里的 Windows 非法字符与路径分隔符 */
function sanitizeName(raw: string): string {
  const name = String(raw ?? '').trim().replace(/[\\/:*?"<>|]/g, '_')
  if (!name || name === '.' || name === '..') throw new Error('名称不能为空')
  return name
}

/** 新建笔记一律补 .md 后缀 */
function ensureMd(name: string): string {
  return extname(name).toLowerCase() === '.md' ? name : `${name}.md`
}

function fail(err: unknown): NoteMutationResult {
  return { ok: false, error: err instanceof Error ? err.message : String(err) }
}

async function exists(abs: string): Promise<boolean> {
  return fs
    .stat(abs)
    .then(() => true)
    .catch(() => false)
}

function joinRel(parentRel: string, name: string): string {
  const parent = String(parentRel ?? '').replace(/^\/+|\/+$/g, '')
  return parent ? `${parent}/${name}` : name
}

/** 统一换行：读盘一律给 \n，写回时再按用户选的换行还原 */
function toLf(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

/** 按写入选项还原 BOM 与换行符 */
function applyEncoding(text: string, opts: NoteWriteOptions): string {
  const body = opts.eol === 'crlf' ? text.replace(/\n/g, '\r\n') : text
  return opts.bom ? `\uFEFF${body}` : body
}

async function readNote(rel: string): Promise<NoteDoc> {
  const abs = relToAbs(rel)
  const [buf, stat] = await Promise.all([fs.readFile(abs), fs.stat(abs)])
  // 检测 BOM 与换行：只用于状态栏展示与下次写回，编辑器里始终看到干净的 \n
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  const raw = buf.toString('utf8').replace(/^\uFEFF/, '')
  const eol: 'lf' | 'crlf' = raw.includes('\r\n') ? 'crlf' : 'lf'
  return { relPath: rel, content: toLf(raw), mtimeMs: stat.mtimeMs, bom, eol }
}

/**
 * 最近交互的笔记（工作台 W02 / 目标详情 S19）。
 * 参数 limit：最多返回多少篇；<= 0 表示不限（目标详情「查看全部」展开时用）。
 * 参数 dir：可选的工作区相对目录；给了就只扫这个目录（含子目录），不给则扫整个工作区。
 *   目标详情传关联目录，实现"各看各的"；工作台不传，保持全工作区视角。
 * 返回的 relPath 始终是工作区相对路径，界面点开笔记直接用。
 * 排序：max(磁盘修改时间, 最近一次打开时间) 倒序——只看不写的笔记也能浮上来（W06）。
 * 返回的 mtimeMs 也是这个"最后交互时间"，界面 relativeTime 直接显示它，顺序与时间一致。
 * 扫描失败 / dir 无效时返回空数组，界面显示空状态而不是报错。
 */
async function recentNotes(limit: number, dir?: string): Promise<RecentNote[]> {
  const root = getSessionRoot()
  const visits = await readVisits(root)
  const openedAt = new Map(visits.items.map((it) => [it.relPath, it.openedAt]))
  const found: { rel: string; sortAt: number }[] = []
  // 深目录也可能有笔记，但过深的递归在超大工作区会拖慢启动，限 12 层足够
  const MAX_DEPTH = 12

  // 扫描起点：给了 dir 就从该目录开始，relDir 前缀也带上，保证 relPath 是工作区相对的
  let startAbs = root
  let startRel = ''
  if (dir) {
    try {
      startAbs = relToAbs(dir)          // 复用越界 / 保留目录校验
      startRel = String(dir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      // 目录可能已被改名或删除（S15）：存在才扫，否则直接给空列表
      if (!await exists(startAbs)) return []
    } catch {
      return []
    }
  }

  async function walk(absDir: string, relDir: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) return
    let entries: Dirent[] = []
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (IGNORED.has(entry.name) || entry.name.startsWith('.')) continue
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      const abs = join(absDir, entry.name)
      if (entry.isDirectory()) {
        await walk(abs, rel, depth + 1)
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        const stat = await fs.stat(abs).catch(() => null)
        if (stat) {
          // 打开过就取较新的那个时间；没打开过就是修改时间
          const sortAt = Math.max(stat.mtimeMs, openedAt.get(rel) ?? 0)
          found.push({ rel, sortAt })
        }
      }
    }
  }

  await walk(startAbs, startRel, 0)
  found.sort((a, b) => b.sortAt - a.sortAt)

  // limit <= 0 表示不限条数（展开「查看全部」）；正常按上限截断
  const picked = limit > 0 ? found.slice(0, Math.max(1, Math.round(limit))) : found
  return picked.map(({ rel, sortAt }) => {
    const name = rel.split('/').pop() ?? rel
    const i = rel.lastIndexOf('/')
    return {
      relPath: rel,
      title: name.replace(/\.md$/i, ''),
      dir: i === -1 ? '' : rel.slice(0, i),
      mtimeMs: sortAt
    }
  })
}

/* ------------------------------------------------------------------
   历史版本：覆盖前把旧内容存到 .orbit/history/<笔记路径>/<时间戳>.md。
   只保留最近 HISTORY_KEEP 份，两次快照至少间隔 HISTORY_GAP_MS，
   避免自动保存把历史刷成几十份只差一个字的快照。
   ------------------------------------------------------------------ */
const HISTORY_KEEP = 40
const HISTORY_GAP_MS = 60_000

/** 把笔记相对路径镜像成历史目录；扩展名去掉，非法字符换下划线 */
function historyDirFor(rel: string): string {
  const mirror = rel
    .replace(/\\/g, '/')
    .replace(/\.md$/i, '')
    .split('/')
    .map((seg) => seg.replace(/[\\/:*?"<>|]/g, '_'))
    .filter(Boolean)
    .join('/')
  return join(getSessionRoot(), '.orbit', 'history', mirror)
}

/** 历史目录下的快照文件名，按时间戳升序 */
async function historyFiles(dir: string): Promise<string[]> {
  const names = await fs.readdir(dir).catch(() => [] as string[])
  return names.filter((n) => /^\d+\.md$/.test(n)).sort()
}

/**
 * 覆盖前留一份旧内容。
 * force=true 用于「恢复历史版本」前先备份当前内容，误点还能退回来。
 */
async function snapshotBeforeWrite(rel: string, before: string, force = false): Promise<void> {
  if (!before.trim()) return
  const dir = historyDirFor(rel)
  const files = await historyFiles(dir)
  const last = files[files.length - 1]
  if (last) {
    const lastContent = await fs.readFile(join(dir, last), 'utf8').catch(() => '')
    if (toLf(lastContent) === before) return
    if (!force && Date.now() - Number(last.replace(/\.md$/, '')) < HISTORY_GAP_MS) return
  }

  await fs.mkdir(dir, { recursive: true })
  let stamp = Date.now()
  while (await exists(join(dir, `${stamp}.md`))) stamp += 1
  await fs.writeFile(join(dir, `${stamp}.md`), before, 'utf8')

  const all = await historyFiles(dir)
  const overflow = all.length - HISTORY_KEEP
  for (let i = 0; i < overflow; i += 1) {
    await fs.unlink(join(dir, all[i])).catch(() => undefined)
  }
}

async function listHistory(rel: string): Promise<NoteHistoryEntry[]> {
  const dir = historyDirFor(rel)
  const files = await historyFiles(dir)
  const out: NoteHistoryEntry[] = []
  for (const name of files) {
    const stat = await fs.stat(join(dir, name)).catch(() => null)
    if (!stat) continue
    const id = name.replace(/\.md$/, '')
    out.push({ id, at: Number(id), bytes: stat.size })
  }
  out.sort((a, b) => b.at - a.at)
  return out
}

async function readHistory(rel: string, id: string): Promise<NoteHistoryDoc> {
  if (!/^\d+$/.test(id)) throw new Error('无效版本')
  const abs = join(historyDirFor(rel), `${id}.md`)
  const content = await fs.readFile(abs, 'utf8')
  return { id, at: Number(id), content: toLf(content) }
}

/** 恢复某个历史版本：先备份当前内容，再把旧版本写回笔记 */
async function restoreHistory(rel: string, id: string): Promise<NoteMutationResult> {
  const doc = await readHistory(rel, id)
  const abs = relToAbs(rel)
  const currentRaw = await fs.readFile(abs, 'utf8').catch(() => '')
  const current = toLf(currentRaw.replace(/^\uFEFF/, ''))
  await snapshotBeforeWrite(rel, current, true)

  const bom = currentRaw.charCodeAt(0) === 0xfeff
  const eol: 'lf' | 'crlf' = currentRaw.includes('\r\n') ? 'crlf' : 'lf'
  const out = applyEncoding(doc.content, { bom, eol })
  await atomicWriteFile(abs, out)
  rememberWrite(abs, out)
  return { ok: true, relPath: rel, content: doc.content }
}

async function writeNote(
  rel: string,
  content: string,
  opts: NoteWriteOptions = {}
): Promise<NoteMutationResult> {
  const abs = relToAbs(rel)
  // 先读磁盘现状：写回去的内容由编辑器原文决定，不重新排版任何一行，
  // 所以 git / 外部 diff 只会看到真正改过的行。这里只额外算一份统计给状态栏。
  const beforeRaw = await fs.readFile(abs, 'utf8').catch(() => '')
  const before = toLf(beforeRaw.replace(/^\uFEFF/, ''))
  const next = toLf(content)
  const stats = computeSaveStats(before, next)
  // 覆盖前留一份历史快照，内容没变时内部会自己跳过
  await snapshotBeforeWrite(rel, before).catch(() => undefined)
  const out = applyEncoding(next, opts)
  await atomicWriteFile(abs, out)
  // 登记本次写入，watcher 收到事件时据此丢弃回环（存的是磁盘上的原始串）
  rememberWrite(abs, out)
  return { ok: true, relPath: rel, stats }
}

async function createNote(parentRel: string, nameRaw: string): Promise<NoteMutationResult> {
  const name = ensureMd(sanitizeName(nameRaw))
  const rel = joinRel(parentRel, name)
  const abs = relToAbs(rel)
  if (await exists(abs)) return { ok: false, error: '同名笔记已存在' }

  const content = newNoteContent(basename(name, extname(name)))
  await atomicWriteFile(abs, content)
  rememberWrite(abs, content)
  return { ok: true, relPath: rel, content }
}

async function createFolder(parentRel: string, nameRaw: string): Promise<NoteMutationResult> {
  const rel = joinRel(parentRel, sanitizeName(nameRaw))
  const abs = relToAbs(rel)
  if (await exists(abs)) return { ok: false, error: '同名文件夹已存在' }
  await fs.mkdir(abs, { recursive: true })
  return { ok: true, relPath: rel }
}

/** 重命名：文件保留原扩展名，目录按原样改 */
async function renameNote(rel: string, nameRaw: string): Promise<NoteMutationResult> {
  const abs = relToAbs(rel)
  const stat = await fs.stat(abs).catch(() => null)
  if (!stat) return { ok: false, error: '文件不存在' }

  let name = sanitizeName(nameRaw)
  if (stat.isFile() && extname(name).toLowerCase() !== '.md') name = `${name}.md`

  const target = join(dirname(abs), name)
  if (target === abs) return { ok: true, relPath: rel }
  if (await exists(target)) return { ok: false, error: '同名文件或文件夹已存在' }

  await fs.rename(abs, target)
  return { ok: true, relPath: toRel(target) }
}

async function moveNote(rel: string, targetDirRel: string): Promise<NoteMutationResult> {
  const abs = relToAbs(rel)
  const targetDir = relToAbs(targetDirRel || '.')
  const stat = await fs.stat(abs).catch(() => null)
  if (!stat) return { ok: false, error: '文件不存在' }
  const dirStat = await fs.stat(targetDir).catch(() => null)
  if (!dirStat?.isDirectory()) return { ok: false, error: '目标不是文件夹' }

  // 不允许把文件夹拖进自己内部，否则 rename 会失败且状态混乱
  if (stat.isDirectory() && (targetDir === abs || targetDir.startsWith(abs + sep))) {
    return { ok: false, error: '不能移动到自身内部' }
  }

  const target = join(targetDir, basename(abs))
  if (await exists(target)) return { ok: false, error: '目标位置已有同名文件' }

  await fs.rename(abs, target)
  return { ok: true, relPath: toRel(target) }
}

/** 删除一律移到 .orbit/trash，不做物理删除（需求 A09） */
async function trashNote(rel: string): Promise<NoteMutationResult> {
  const abs = relToAbs(rel)
  if (!(await exists(abs))) return { ok: false, error: '文件不存在' }

  const root = getSessionRoot()
  const trashDir = join(root, '.orbit', 'trash')
  await fs.mkdir(trashDir, { recursive: true })

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let target = join(trashDir, `${stamp}-${basename(abs)}`)
  let i = 1
  while (await exists(target)) {
    target = join(trashDir, `${stamp}-${i}-${basename(abs)}`)
    i += 1
  }

  await fs.rename(abs, target)
  return { ok: true }
}

/** 从回收文件名前缀解析删除时间（老条目），解析失败回落到文件 mtime */
function trashDeletedAt(name: string, mtimeMs: number): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})/.exec(name)
  if (m) {
    const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`)
    if (Number.isFinite(t)) return t
  }
  return mtimeMs
}

/** 清理回收目录中超过保留天数的条目；由工作区打开与配置变更触发 */
export async function cleanupTrash(root: string, keepDays: number): Promise<void> {
  const trashDir = join(root, '.orbit', 'trash')
  const entries = await fs.readdir(trashDir, { withFileTypes: true }).catch(() => null)
  if (!entries?.length) return
  const cutoff = Date.now() - Math.max(1, keepDays) * 24 * 60 * 60 * 1000
  for (const entry of entries) {
    const abs = join(trashDir, entry.name)
    const stat = await fs.stat(abs).catch(() => null)
    if (!stat) continue
    if (trashDeletedAt(entry.name, stat.mtimeMs) < cutoff) {
      await fs.rm(abs, { recursive: true, force: true }).catch(() => {})
    }
  }
}

/**
 * 保存粘贴的图片到 assets/，返回相对笔记目录的路径。
 * 参数 noteRel：当前笔记路径（用来算相对引用）；fileName：原始文件名；data：base64。
 */
async function saveImage(
  noteRel: string,
  fileNameRaw: string,
  data: string
): Promise<{ ok: boolean; relPath?: string; error?: string }> {
  try {
    const root = getSessionRoot()
    const noteAbs = relToAbs(noteRel)
    // 工作区设置决定图片落在根 assets 还是笔记同目录的 assets
    const cfg = await readWorkspaceConfig(root)
    const assetsDir = cfg.imageDir === 'same' ? join(dirname(noteAbs), 'assets') : join(root, 'assets')
    await fs.mkdir(assetsDir, { recursive: true })

    const stamp = new Date()
      .toISOString()
      .slice(0, 19)
      .replace(/[-:T]/g, '')
    const safe = sanitizeName(basename(fileNameRaw || 'image.png').replace(/\.[^.]+$/, '')) || 'image'
    const ext = (extname(fileNameRaw || '') || '.png').toLowerCase()
    let name = `${stamp}-${safe}${ext}`
    let target = join(assetsDir, name)
    let i = 1
    while (await exists(target)) {
      name = `${stamp}-${safe}-${i}${ext}`
      target = join(assetsDir, name)
      i += 1
    }

    await fs.writeFile(target, Buffer.from(data, 'base64'))
    // Markdown 里用相对路径，换电脑、换工具都能显示
    const relPath = relative(dirname(noteAbs), target).split(sep).join('/')
    return { ok: true, relPath }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** 导出 PDF 时等待图片的总超时（毫秒）：外部图片可能一直不返回，不能无限等（MD-021） */
const PDF_IMAGE_TIMEOUT_MS = 8000

/**
 * 导出 PDF：把渲染好的独立 HTML 写进临时文件，交给隐藏窗口打印。
 * 参数 source：发起导出的窗口（用来挂保存对话框）；title：默认文件名；html：完整文档。
 * 隐藏窗口里同样能访问工作区资源，所以图片直接用 orbit-asset:// 就能渲染出来。
 */
async function exportPdf(
  source: BrowserWindow | null,
  titleRaw: string,
  html: string
): Promise<{ ok: boolean; canceled?: boolean; filePath?: string; error?: string }> {
  const title = sanitizeName(titleRaw || '笔记').replace(/\.pdf$/i, '')
  const options = {
    defaultPath: `${title}.pdf`,
    filters: [{ name: 'PDF', extensions: ['pdf'] }]
  }
  const picked = source
    ? await dialog.showSaveDialog(source, options)
    : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return { ok: true, canceled: true }

  const temp = join(tmpdir(), `orbit-print-${Date.now()}.html`)
  const printer = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: false, contextIsolation: true }
  })

  try {
    await fs.writeFile(temp, html, 'utf8')
    await printer.loadFile(temp)
    // 图片是异步解码的，不等它加载完直接打印，PDF 里会是一片空白。
    // 但网络图片遇到限速/热链保护时可能一直不返回，所以最多等 8 秒：
    // 超时就带着尚未加载的图片继续导出，不能把保存对话框一直卡住（MD-021）
    let imageTimer: ReturnType<typeof setTimeout> | undefined
    const imagesReady = printer.webContents
      .executeJavaScript(
        'Promise.all([...document.images].map((img) => (img.complete ? true : new Promise((r) => { img.onload = r; img.onerror = r }))))'
      )
      .catch(() => undefined)
    await Promise.race([
      imagesReady,
      new Promise<void>((resolve) => {
        imageTimer = setTimeout(resolve, PDF_IMAGE_TIMEOUT_MS)
      })
    ])
    // 图片提前加载完就清掉定时器，别让它空转
    if (imageTimer) clearTimeout(imageTimer)

    const data = await printer.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 }
    })
    await fs.writeFile(picked.filePath, data)
    return { ok: true, filePath: picked.filePath }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    printer.destroy()
    await fs.unlink(temp).catch(() => undefined)
  }
}

/** 在系统文件管理器中定位文件 */
async function revealNote(rel: string): Promise<void> {
  shell.showItemInFolder(relToAbs(rel))
}

/**
 * 用系统默认程序打开文件。
 * 参数 rel：工作区相对路径（和别的文件操作一样先过 relToAbs 防越界）。
 * 返回 ok=false 时 error 是系统给出的原因（例如没有关联程序）。
 */
async function openWithSystem(rel: string): Promise<NoteMutationResult> {
  const abs = relToAbs(rel)
  // shell.openPath 用空字符串表示成功，非空就是错误描述
  const message = await shell.openPath(abs)
  return message ? { ok: false, error: message } : { ok: true, relPath: rel }
}

/** 注册笔记相关 IPC，由主进程入口调用 */
export function registerNotesIpc(): void {
  // 工作台 / 目标详情「最近笔记」：没有打开工作区时返回空列表，界面走空状态
  // dir 可选：目标详情传关联目录只看自己，工作台不传看全工作区
  ipcMain.handle('notes:recent', async (_e, limit: unknown, dir?: unknown) => {
    if (!hasSessionRoot()) return []
    const n = typeof limit === 'number' && Number.isFinite(limit) ? limit : 5
    const d = typeof dir === 'string' && dir ? dir : undefined
    try {
      return await recentNotes(n, d)
    } catch {
      return []
    }
  })

  // 记一次笔记打开（W03）：渲染层 void 调用，失败也不打断打开笔记
  ipcMain.handle('notes:recordVisit', async (_e, rel: unknown) => {
    if (!hasSessionRoot() || typeof rel !== 'string' || !rel) return
    try {
      await recordVisit(getSessionRoot(), rel)
    } catch {
      // sidecar 写失败不影响任何主流程
    }
  })

  ipcMain.handle('notes:read', async (_e, rel: unknown) => {
    try {
      return { ok: true, doc: await readNote(String(rel ?? '')) }
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('notes:write', async (_e, rel: unknown, content: unknown, opts: unknown) => {
    try {
      const raw = (opts ?? {}) as { bom?: unknown; eol?: unknown }
      const eol = raw.eol === 'crlf' ? 'crlf' : 'lf'
      return await writeNote(String(rel ?? ''), String(content ?? ''), {
        bom: raw.bom === true,
        eol
      })
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('notes:history:list', async (_e, rel: unknown) => {
    try {
      return { ok: true, entries: await listHistory(String(rel ?? '')) }
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('notes:history:read', async (_e, rel: unknown, id: unknown) => {
    try {
      return { ok: true, doc: await readHistory(String(rel ?? ''), String(id ?? '')) }
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('notes:history:restore', async (_e, rel: unknown, id: unknown) => {
    try {
      return await restoreHistory(String(rel ?? ''), String(id ?? ''))
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('notes:createNote', async (_e, parent: unknown, name: unknown) => {
    try {
      return await createNote(String(parent ?? ''), String(name ?? ''))
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('notes:createFolder', async (_e, parent: unknown, name: unknown) => {
    try {
      return await createFolder(String(parent ?? ''), String(name ?? ''))
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('notes:rename', async (_e, rel: unknown, name: unknown) => {
    try {
      return await renameNote(String(rel ?? ''), String(name ?? ''))
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('notes:move', async (_e, rel: unknown, targetDir: unknown) => {
    try {
      return await moveNote(String(rel ?? ''), String(targetDir ?? ''))
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('notes:trash', async (_e, rel: unknown) => {
    try {
      return await trashNote(String(rel ?? ''))
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('notes:saveImage', async (_e, noteRel: unknown, name: unknown, data: unknown) => {
    return saveImage(String(noteRel ?? ''), String(name ?? ''), String(data ?? ''))
  })

  ipcMain.handle('notes:reveal', async (_e, rel: unknown) => {
    try {
      await revealNote(String(rel ?? ''))
    } catch {
      // 定位失败不影响其它操作，静默即可
    }
  })

  ipcMain.handle('notes:openPath', async (_e, rel: unknown) => {
    try {
      return await openWithSystem(String(rel ?? ''))
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('notes:exportPdf', async (e, title: unknown, html: unknown) => {
    try {
      return await exportPdf(
        BrowserWindow.fromWebContents(e.sender),
        String(title ?? '笔记'),
        String(html ?? '')
      )
    } catch (err) {
      return fail(err)
    }
  })

  // 笔记里写的资源地址 → 真实文件路径；找不到返回 null，界面据此提示
  ipcMain.handle('notes:resolveAsset', async (_e, noteRel: unknown, target: unknown) => {
    try {
      return await resolveAssetRel(String(noteRel ?? ''), String(target ?? ''))
    } catch {
      return null
    }
  })
}
