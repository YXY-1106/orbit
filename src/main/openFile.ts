import { app } from 'electron'
import { promises as fs } from 'fs'
import { dirname, extname, relative, resolve, sep } from 'path'
import { openWorkspace, getCurrentWorkspace } from './workspace'
import type { OpenFileRequest, WorkspaceState } from '../shared/types'

/**
 * 系统「打开方式」：把双击 / 右键传来的 .md 变成「打开工作区 + 定位这篇笔记」。
 *
 * 三条入口都要接，少一条就会「注册了但没反应」：
 * 1. 冷启动命令行：Windows 关联项执行 `Orbit.exe "文件"`，路径在 process.argv 里；
 * 2. 二次实例：Orbit 已经在跑时再双击，新进程会被单实例锁挡下，
 *    路径从 second-instance 的 argv 里拿；
 * 3. macOS 的 open-file 事件（Windows 上不会触发，一并接住）。
 *
 * 文件不在当前工作区时，按用户选定的策略**打开它所在的文件夹作为工作区**；
 * 文件夹还不是 Orbit 工作区时不擅自写 .orbit 标记，交给界面走认领确认。
 */

/** 与 fileAssociations 保持一致：只有这两种扩展名会被当成笔记接住 */
const NOTE_EXTS = new Set(['.md', '.markdown'])

/** 冷启动时命令行带来的文件；等渲染层的 workspace:startup 来取 */
let startupPath: string | null = null
/** 投递函数由主进程入口注入（要建窗口、要 focus，只有 index.ts 知道） */
let sink: ((req: OpenFileRequest) => void) | null = null

/** 从 argv 里挑出第一个像笔记的路径；开发模式的 "." 之类会被扩展名过滤掉 */
function pathFromArgv(argv: string[]): string | null {
  for (const arg of argv.slice(1)) {
    if (!arg || arg.startsWith('-')) continue
    const abs = resolve(arg)
    if (NOTE_EXTS.has(extname(abs).toLowerCase())) return abs
  }
  return null
}

function toRel(root: string, abs: string): string {
  return relative(root, abs).split(sep).join('/')
}

/** 比较目录时统一成小写、正斜杠，Windows 盘符与分隔符都不固定 */
function normPath(p: string): string {
  return resolve(p)
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/** abs 是否落在 root 目录里（含任意深度的子目录） */
function isInside(root: string, abs: string): boolean {
  const r = normPath(root)
  const a = normPath(abs)
  return a === r || a.startsWith(`${r}/`)
}

/** 把「打开这个文件」翻译成「打开这个工作区 + 这篇笔记」 */
async function resolveRequest(
  abs: string
): Promise<{ request: OpenFileRequest; opened: WorkspaceState | null }> {
  const stat = await fs.stat(abs).catch(() => null)
  if (!stat?.isFile()) {
    return { request: { path: abs, error: '文件不存在或无法访问' }, opened: null }
  }

  const dir = dirname(abs)

  // 文件本来就在当前工作区里（最常见：一边写一边双击预览）：
  // 直接给相对路径，不重扫目录树、不重建索引，双击就是瞬间切标签
  const current = getCurrentWorkspace()
  if (current && isInside(current.root, abs)) {
    return { request: { path: abs, relPath: toRel(current.root, abs) }, opened: current }
  }

  const res = await openWorkspace(dir, false)
  if (!res.ok) {
    // 目录不是工作区：只把路径带回去，写标记要等用户在确认框里点确定
    if (res.needsClaim && res.root) {
      return {
        request: { path: abs, root: res.root, dirName: res.dirName || res.root, needsClaim: true },
        opened: null
      }
    }
    return { request: { path: abs, error: res.error || '打不开这个文件所在的文件夹' }, opened: null }
  }

  const root = res.state?.root ?? dir
  return { request: { path: abs, relPath: toRel(root, abs) }, opened: res.state ?? null }
}

/**
 * 启动时先接住命令行里的文件。
 * 必须在 app ready 之前调用：macOS 的 open-file 事件可能在 ready 前就到达。
 */
export function initOpenFile(argv: string[]): void {
  startupPath = pathFromArgv(argv)

  app.on('open-file', (event, path) => {
    event.preventDefault()
    const abs = resolve(path)
    if (!app.isReady()) {
      // 还没起来就先记下，等 workspace:startup 一并处理，避免多开一个窗口
      startupPath = abs
      return
    }
    void openFromSystem(abs)
  })
}

/** 启动时有没有「打开方式」带进来的文件；没有就按原来的「上次工作区」逻辑走 */
export function hasStartupFile(): boolean {
  return startupPath !== null
}

/**
 * 冷启动处理「打开方式」的文件。
 * 只取一次：取完清空，后续窗口（例如拖出的笔记窗口）再问就返回 null。
 */
export async function openStartupFile(): Promise<{
  request: OpenFileRequest
  opened: WorkspaceState | null
} | null> {
  const abs = startupPath
  if (!abs) return null
  startupPath = null
  return resolveRequest(abs)
}

/** 注入投递函数（index.ts 负责建窗口 / 聚焦 / 发送事件） */
export function setOpenFileSink(fn: ((req: OpenFileRequest) => void) | null): void {
  sink = fn
}

/** 二次实例：Orbit 已经在跑，新进程带来的文件交给已有窗口 */
export function handleSecondInstance(argv: string[]): void {
  const abs = pathFromArgv(argv)
  if (abs) void openFromSystem(abs)
}

/** 运行期打开一个外部文件：先把工作区切过去，再把笔记交给渲染层 */
async function openFromSystem(abs: string): Promise<void> {
  const { request } = await resolveRequest(abs)
  if (sink) sink(request)
  else console.warn('收到「打开方式」请求，但窗口还没准备好', abs)
}
