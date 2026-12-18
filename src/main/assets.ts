import { protocol } from 'electron'
import { promises as fs } from 'fs'
import { extname, relative, resolve, sep } from 'path'
import { getSessionRoot, hasSessionRoot } from './session'

/**
 * 笔记里的本地资源（图片、PDF 等）统一通过自定义协议读取。
 *
 * 为什么需要它：开发模式下页面来自 http://localhost:5173，Chromium 不允许
 * http 页面加载 file:// 子资源，图片会整片裂图；改成自定义协议后开发与
 * 生产环境行为一致，也能顺带做越界校验。
 */
const SCHEME = 'orbit-asset'

/** 与扫描/写入规则保持一致：这些目录一律不可读 */
const IGNORED = new Set(['.orbit', '.git', 'node_modules'])

/** 静态资源类型表；Chromium 的 PDF 阅读器要求 Content-Type 正确才会接管 */
const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav'
}

/**
 * 注册为「标准 + 安全」协议。
 * standard 让 URL 能被 URL 解析、参与同源判断；secure 避免在 https 页面里被当混合内容拦截。
 * 必须在 app ready 之前调用，所以放在模块顶层由主入口 import 触发。
 */
protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    // corsEnabled 让渲染进程的 fetch（pdf.js 读 PDF）能跨源取这个协议；
    // 只有 <img> 时不需要，但 PDF 预览走的是 fetch + Range
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  }
])

/** 把工作区相对路径转成绝对路径并校验越界；不合法返回 null（协议层不抛错） */
function safeAbs(root: string, rel: string): string | null {
  const raw = String(rel ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
  if (!raw || /^[a-zA-Z]:/.test(raw)) return null

  // 允许 `../`（笔记在子目录里引用上层资源），但先规整再判断，跳出根目录的一律拒绝
  const stack: string[] = []
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!stack.length) return null
      stack.pop()
      continue
    }
    stack.push(part)
  }
  if (!stack.length) return null
  if (IGNORED.has(stack[0])) return null

  const abs = resolve(root, stack.join('/'))
  if (abs !== root && !abs.startsWith(root + sep)) return null
  return abs
}

async function isFile(abs: string): Promise<boolean> {
  return fs
    .stat(abs)
    .then((s) => s.isFile())
    .catch(() => false)
}

/* ---------------- 按文件名兜底查找 ---------------- */

/**
 * basename 索引：笔记里写 `attachments/a.png`，而文件实际在 `chapter01/attachments/a.png` 时，
 * 前两级都找不到，只能按文件名全库找一次。索引懒建，换工作区即失效。
 */
let indexRoot = ''
let nameIndex: Map<string, string | null> | null = null

/** 递归收集文件名 → 绝对路径；同名多处记 null（歧义，不猜） */
async function buildNameIndex(root: string): Promise<Map<string, string | null>> {
  const map = new Map<string, string | null>()
  let budget = 8000

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 12 || budget <= 0) return
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (budget-- <= 0) return
      if (IGNORED.has(entry.name) || entry.isSymbolicLink()) continue
      const abs = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(abs, depth + 1)
        continue
      }
      const key = entry.name.toLowerCase()
      // 已经出现过同名的，标记为歧义，避免"猜错一张图"
      map.set(key, map.has(key) ? null : abs)
    }
  }

  await walk(root, 0)
  indexRoot = root
  return map
}

/** 按文件名兜底查找；找不到或重名都返回 null */
async function findByBasename(root: string, target: string): Promise<string | null> {
  const name = target.split('/').pop()?.toLowerCase() ?? ''
  if (!name) return null
  if (!nameIndex || indexRoot !== root) {
    nameIndex = await buildNameIndex(root)
  }
  const hit = nameIndex.get(name)
  if (!hit) return null
  return (await isFile(hit)) ? hit : null
}

/**
 * 三级回退定位真实文件：笔记目录 → 工作区根 → 全库按文件名。
 * 兼容 Typora 的「附件目录相对工作区根」与「相对笔记目录」两种习惯。
 */
async function locate(root: string, base: string, src: string): Promise<string | null> {
  const candidates: string[] = []
  const baseClean = String(base ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const srcClean = String(src ?? '').replace(/\\/g, '/')

  if (baseClean) candidates.push(`${baseClean}/${srcClean}`)
  candidates.push(srcClean)

  for (const rel of candidates) {
    const abs = safeAbs(root, rel)
    if (abs && (await isFile(abs))) return abs
  }
  return findByBasename(root, srcClean)
}

/* ---------------- Range 支持 ---------------- */

interface RangeSpec {
  start: number
  end: number
}

/** 解析 `bytes=start-end`；语法不合法返回 null，走整文件响应 */
function parseRange(header: string | null, size: number): RangeSpec | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) return null

  // 只支持单段；`bytes=-500` 表示最后 500 字节
  if (!rawStart) {
    const len = Number(rawEnd)
    if (!Number.isFinite(len) || len <= 0) return null
    return { start: Math.max(0, size - len), end: size - 1 }
  }

  const start = Number(rawStart)
  const end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1
  if (!Number.isFinite(start) || start >= size || end < start) return null
  return { start, end }
}

/** 读取文件的指定区间，避免为了翻一页 PDF 把整本读进内存 */
async function readSlice(abs: string, spec: RangeSpec): Promise<Buffer> {
  const handle = await fs.open(abs, 'r')
  try {
    const length = spec.end - spec.start + 1
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, spec.start)
    return buffer
  } finally {
    await handle.close()
  }
}

/**
 * 协议处理器：所有校验失败都返回 4xx，不让渲染进程看到异常栈。
 * URL 形状固定为 orbit-asset://asset?src=<目标>&base=<笔记目录>，host 只作占位。
 */
/** 跨源 fetch 需要的响应头：允许任意来源、Range 请求头，并暴露分段信息 */
const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'Range',
  'access-control-expose-headers': 'Content-Range, Content-Length, Accept-Ranges'
}

async function handleAsset(request: Request): Promise<Response> {
  // 带 Range 的跨源请求会先发 OPTIONS 预检，直接放行
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS })
  }
  const fail = (status: number): Response => new Response(status === 404 ? 'Not Found' : 'Forbidden', { status })
  if (!hasSessionRoot()) return fail(404)

  const root = resolve(getSessionRoot())
  // 解码参数；真正的越界校验交给 safeAbs
  const url = new URL(request.url)
  const src = decodeURIComponent(url.searchParams.get('src') ?? '')
  const base = decodeURIComponent(url.searchParams.get('base') ?? '')
  if (!src) return fail(404)

  const abs = await locate(root, base, src)
  if (!abs) return fail(404)

  const stat = await fs.stat(abs).catch(() => null)
  if (!stat?.isFile()) return fail(404)

  const type = MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream'
  const range = parseRange(request.headers.get('range'), stat.size)

  // 有 Range 就回 206，Chromium 的 PDF 阅读器靠它按页取数据
  if (range) {
    const body = await readSlice(abs, range)
    return new Response(new Uint8Array(body), {
      status: 206,
      headers: {
        ...CORS_HEADERS,
        'content-type': type,
        'content-length': String(body.length),
        'content-range': `bytes ${range.start}-${range.end}/${stat.size}`,
        'accept-ranges': 'bytes',
        // 外部编辑可能随时替换图片，禁用强缓存免得看到旧图
        'cache-control': 'no-cache'
      }
    })
  }

  const body = await fs.readFile(abs)
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'content-type': type,
      'content-length': String(body.length),
      'accept-ranges': 'bytes',
      'cache-control': 'no-cache'
    }
  })
}

/** 注册协议处理器；由主进程入口在 app ready 后调用 */
export function registerAssetProtocol(): void {
  protocol.handle(SCHEME, (request) =>
    handleAsset(request).catch(() => new Response('Internal Error', { status: 500 }))
  )
}

/** 笔记所在目录（工作区相对）；`a/b/c.md` → `a/b` */
function relDirOf(relPath: string): string {
  const index = String(relPath ?? '').lastIndexOf('/')
  return index === -1 ? '' : relPath.slice(0, index)
}

/**
 * 把笔记里写的资源地址解析成真实的工作区相对路径，供「打开只读标签页」使用。
 * 参数 noteRel：引用它的笔记路径；target：原文地址（可能带 #锚点）。
 * 与协议处理器共用同一套三级回退，保证「预览能显示」和「点击能打开」是同一个文件。
 * 找不到时返回 null。
 */
export async function resolveAssetRel(noteRel: string, target: string): Promise<string | null> {
  if (!hasSessionRoot()) return null
  const root = resolve(getSessionRoot())
  const clean = String(target ?? '').replace(/#.*$/, '')
  const abs = await locate(root, relDirOf(noteRel), clean)
  if (!abs) return null
  return relative(root, abs).split(sep).join('/')
}
