import { app, protocol } from 'electron'
import { promises as fs } from 'fs'
import { extname, join, resolve, sep } from 'path'

/**
 * PDF 预览用到的 pdf.js 静态资源（worker、CMap、标准字体、wasm、ICC）。
 *
 * 为什么单独起一个协议而不是让渲染进程直接读文件：
 * 打包后页面走 file://，Chromium 不允许 file:// 页面 fetch 本地文件，
 * worker 跨源加载也会被拦；统一挂到 orbit-pdfjs://static/... 下，
 * 开发与生产行为一致，也不用为预览关掉 webSecurity。
 */
const SCHEME = 'orbit-pdfjs'

const MIME: Record<string, string> = {
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.icc': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.pfb': 'application/octet-stream',
  '.json': 'application/json'
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
])

/**
 * 静态资源目录：打包后取安装包 resources（extraResources 拷到 process.resourcesPath），
 * 开发时从编译产物 out/main 回退两级到仓库根 resources —— 不依赖 app.getAppPath()，
 * 直接跑 out/main/index.js 和 electron-vite dev 都能找到。
 */
function pdfjsRoot(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'pdfjs')
    : join(__dirname, '../../resources/pdfjs')
}

/**
 * URL 形状固定为 orbit-pdfjs://static/<相对路径>。
 * host 只作占位，路径规整后必须仍落在 pdfjsRoot 内，越界一律 403。
 */
async function handlePdfjs(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '')
  const root = resolve(pdfjsRoot())
  const abs = resolve(root, rel)
  if (!rel || (abs !== root && !abs.startsWith(root + sep))) {
    return new Response('Forbidden', { status: 403 })
  }

  const stat = await fs.stat(abs).catch(() => null)
  if (!stat?.isFile()) return new Response('Not Found', { status: 404 })

  const body = await fs.readFile(abs)
  const type = MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream'
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      'content-type': type,
      'content-length': String(body.length),
      // 页面在 file:// 或 http://localhost 下，worker 与 CMap 都按跨源模块请求
      'access-control-allow-origin': '*',
      'cache-control': 'no-cache'
    }
  })
}

/** 注册协议处理器；由主进程入口在 app ready 后调用 */
export function registerPdfjsProtocol(): void {
  protocol.handle(SCHEME, (request) =>
    handlePdfjs(request).catch(() => new Response('Internal Error', { status: 500 }))
  )
}
