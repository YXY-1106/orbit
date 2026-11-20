import { workspace } from '../composables/useWorkspace'

/**
 * 笔记里的本地资源地址解析。
 *
 * 为什么要绕一层自定义协议：开发模式下页面来自 http://localhost:5173，
 * Chromium 不允许 http 页面加载 file:// 子资源，直接把本地图片塞给 <img> 会整片裂图。
 * 主进程注册了 orbit-asset:// 专门读工作区内的文件，开发与生产环境一致。
 */
const BASE = 'orbit-asset://asset'

/** 笔记所在目录（工作区相对）；`a/b/c.md` → `a/b`，根目录返回空串 */
export function dirOf(relPath: string): string {
  const index = String(relPath ?? '').lastIndexOf('/')
  return index === -1 ? '' : relPath.slice(0, index)
}

/**
 * 把 Markdown 里写的资源地址转成可加载的 URL。
 * 参数 target：原文地址（相对路径、file:// 绝对路径或网络地址）；
 * 参数 baseDir：笔记所在目录，主进程会先按它拼相对路径，失败再退回工作区根。
 */
export function orbitUrl(target: string, baseDir = ''): string {
  const raw = String(target ?? '')
    .trim()
    .replace(/^<|>$/g, '')
  if (!raw) return ''

  // 网络资源与内联数据原样透传，不需要经过协议层
  if (/^(https?:|data:|blob:)/i.test(raw)) return raw
  if (raw.startsWith('orbit-asset:')) return raw

  let rel = raw.replace(/\\/g, '/')

  if (/^file:/i.test(rel)) {
    // file:///C:/ws/a.png：落在工作区内就转成相对路径，否则保持原样（生产环境仍可显示）
    const abs = decodeURIComponent(rel.replace(/^file:\/\/\/?/i, ''))
    const root = (workspace.root ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
    if (root && abs.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
      rel = abs.slice(root.length + 1)
    } else {
      return rel
    }
  }

  rel = rel.replace(/^\.\//, '').replace(/^\/+/, '')

  const src = `src=${encodeURIComponent(rel)}`
  const base = baseDir ? `&base=${encodeURIComponent(baseDir)}` : ''
  return `${BASE}?${src}${base}`
}

/** 图片宽度：`x.png|300`、`x.png|300x200`（Obsidian 习惯）里的尺寸部分 */
export interface ImageTarget {
  src: string
  width?: number
}

/**
 * 拆开图片地址里的「|尺寸」后缀。
 * 参数 raw：Markdown 里 `![](...)` 括号内的原始内容，可能带 `|300` 或 title。
 */
export function splitImageTarget(raw: string): ImageTarget {
  let text = String(raw ?? '').trim()

  // 去掉 Markdown 的 title：`a.png "标题"` 或 `a.png '标题'`
  text = text.replace(/\s+(["'])[^"']*\1\s*$/, '')

  // markdown-it 会把 URL 里的 `|` 规整成 %7C，所以两种写法都要认
  const pipe = /^(.*?)(?:\||%7C)(\d+)(?:x\d+)?$/i.exec(text)
  if (pipe) return { src: pipe[1].trim(), width: Number(pipe[2]) }

  return { src: text }
}
