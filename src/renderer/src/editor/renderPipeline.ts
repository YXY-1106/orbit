/**
 * Markdown 渲染管线（新版，基于 comark + ofm）。
 *
 * 为什么替换原来的 markdown-it 管线：
 * 1. ofm() 插件使用与编辑器完全相同的解析规则（同一套 lezer-markdown-obsidian），
 *    消除了两视图渲染结果不一致的问题；
 * 2. 括号平衡 URL 解析（CommonMark 一致），修复 MD-020；
 * 3. callout / 高亮 / wiki 链接 / hashtag 均由 ofm 原生支持，
 *    不需要在管线里手动预处理正则。
 */
import { parseMarkdown } from 'comark'
import type { ElementNode, State } from 'comark'
import math from 'comark/plugins/math'
import footnotes from 'comark/plugins/footnotes'
import mermaidPlugin from 'comark/plugins/mermaid'
import { renderHtmlFromDocument } from 'comark/render/html'
import { ofm } from '@type32/codemirror-rich-obsidian-editor/comark'
import { orbitUrl, splitImageTarget } from './assets'
import { renderMermaid } from './mermaidRender'
import { renderMath } from './math'
import { slugify } from './slug'

/** 重复标题序号表，每次整篇渲染前重置 */
let _headingCounter: Map<string, number>

/**
 * 渲染整篇 Markdown，返回 HTML 字符串。
 * 参数 text：去掉 frontmatter 后的正文；
 * 参数 baseDir：笔记所在目录，用于解析相对图片路径。
 * 返回：HTML 字符串（包含 Mermaid 占位 div，需要调用方再 hydrateMermaid）。
 */
export async function renderMarkdownHtml(text: string, baseDir = ''): Promise<string> {
  _headingCounter = new Map()

  const doc = await parseMarkdown(text, {
    plugins: [
      math(),
      footnotes(),
      mermaidPlugin(),
      ofm({
        // 把 wikilink 目标映射为可识别的 href；
        // 渲染层只生成带 data-wikilink 属性的 span，点击行为由组件层负责。
        resolveLink: (target) => ({
          href: `orbit://wikilink/${encodeURIComponent(target)}`
        })
      })
    ]
  })

  return renderHtmlFromDocument(doc, {
    components: _buildComponents(baseDir)
  })
}

/**
 * 把容器里的 Mermaid 占位 div 替换成真实 SVG（异步）。
 * 与旧版 hydrateMermaid 完全相同的接口，调用方无需修改。
 */
export async function hydrateMermaid(container: HTMLElement): Promise<void> {
  const nodes = Array.from(
    container.querySelectorAll<HTMLElement>('.md-mermaid[data-mermaid]')
  )
  for (const node of nodes) {
    const source = node.dataset.mermaid ?? ''
    if (!source || node.dataset.rendered === '1') continue
    const svg = await renderMermaid(source)
    if (!node.isConnected) continue
    node.dataset.rendered = '1'
    node.innerHTML = svg
  }
}

// ─── 内部实现 ───────────────────────────────────────────────────────────────

/** 构建 comark components 映射，每次渲染时传入当前 baseDir */
function _buildComponents(
  baseDir: string
): Record<string, (node: ElementNode, state: State, parent?: ElementNode) => string | Promise<string>> {
  return {
    // ── 标准 Markdown 图片 ![alt](src|width) ──────────────────────────────
    img: (_node: ElementNode) => {
      const [, attrs] = _node
      // src 可能含 %7C（|），拆出宽度
      const rawSrc = decodeURIComponent(String(attrs.src ?? ''))
      const { src, width } = splitImageTarget(rawSrc)
      const resolved = orbitUrl(src, baseDir)
      const widthAttr = width ? ` width="${width}"` : ''
      const altAttr = attrs.alt ? ` alt="${_esc(String(attrs.alt))}"` : ''
      // onerror 显示占位，区分"解析出错"与"热链拒绝"（MD-020）
      const onerror = `this.dataset.broken='1';this.alt='图片加载失败·${_esc(src)}'`
      return `<img src="${_esc(resolved)}"${altAttr}${widthAttr} class="md-img" onerror="${onerror}">`
    },

    // ── Obsidian 嵌入 ![[image.png|200]] ─────────────────────────────────
    'internal-embed': (_node: ElementNode) => {
      const [, attrs] = _node
      const target = String(attrs.target ?? '')
      const widthAttr = attrs.display ? ` width="${_esc(String(attrs.display))}"` : ''
      const resolved = orbitUrl(target, baseDir)
      const onerror = `this.dataset.broken='1';this.alt='图片加载失败·${_esc(target)}'`
      return `<img src="${_esc(resolved)}"${widthAttr} class="md-img" onerror="${onerror}">`
    },

    // ── Wikilink [[note#^block|alias]] ───────────────────────────────────
    wikilink: (_node: ElementNode) => {
      const [, attrs, ...children] = _node
      const target = String(attrs.target ?? '')
      // display 是别名，无别名时用第一个子节点文本或目标名
      const display = attrs.display ?? (children[0] as string) ?? target
      return `<span class="wl" data-wikilink="${_esc(target)}">${_esc(String(display))}</span>`
    },

    // ── Callout > [!tip] ─────────────────────────────────────────────────
    callout: async (_node: ElementNode, state: State) => {
      const [, attrs] = _node
      const type = String(attrs.type ?? 'note').toLowerCase()
      const inner = await state.flow(_node, state)
      return `<div class="md-callout md-callout-${_esc(type)}">${inner}</div>`
    },
    'callout-title': async (_node: ElementNode, state: State) => {
      return `<div class="md-callout-title">${await state.flow(_node, state)}</div>`
    },
    'callout-content': async (_node: ElementNode, state: State) => {
      return `<div class="md-callout-content">${await state.flow(_node, state)}</div>`
    },

    // ── Hashtag #tag ─────────────────────────────────────────────────────
    hashtag: (_node: ElementNode) => {
      const [, attrs] = _node
      const name = String(attrs.tag ?? '')
      return `<span class="md-tag" data-tag="${_esc(name)}">#${_esc(name)}</span>`
    },

    // ── 高亮 ==text== → <mark> ───────────────────────────────────────────
    mark: async (_node: ElementNode, state: State) => {
      return `<mark>${await state.flow(_node, state)}</mark>`
    },

    // ── 数学公式：交给 KaTeX（math.ts 带缓存）─────────────────────────────
    math: (_node: ElementNode) => {
      const [, attrs] = _node
      const tex = String(attrs.content ?? '')
      // class 里带 block 的是块级公式
      const isBlock = String(attrs.class ?? '').includes('block')
      if (isBlock) {
        return `<div class="md-math-block">${renderMath(tex, true)}</div>`
      }
      return renderMath(tex, false)
    },

    // ── Mermaid 占位 div（异步 SVG 由 hydrateMermaid 填充）────────────────
    mermaid: (_node: ElementNode) => {
      const [, attrs] = _node
      // comark/plugins/mermaid 把源码放在 content 属性
      const source = _esc(String(attrs.content ?? ''))
      return `<div class="md-mermaid" data-mermaid="${source}"></div>`
    },

    // ── 标题：生成去重 id（修复 MD-018）────────────────────────────────────
    h1: async (_n: ElementNode, s: State) => _heading(1, _n, s),
    h2: async (_n: ElementNode, s: State) => _heading(2, _n, s),
    h3: async (_n: ElementNode, s: State) => _heading(3, _n, s),
    h4: async (_n: ElementNode, s: State) => _heading(4, _n, s),
    h5: async (_n: ElementNode, s: State) => _heading(5, _n, s),
    h6: async (_n: ElementNode, s: State) => _heading(6, _n, s)
  }
}

/** 渲染标题，同名标题追加序号（-2, -3…） */
async function _heading(level: number, node: ElementNode, state: State): Promise<string> {
  const inner = await state.flow(node, state)
  // 提取纯文本用于生成 slug
  const text = inner.replace(/<[^>]*>/g, '').trim()
  const baseSlug = slugify(text)
  const count = (_headingCounter.get(baseSlug) ?? 0) + 1
  _headingCounter.set(baseSlug, count)
  const id = count === 1 ? baseSlug : `${baseSlug}-${count}`
  return `<h${level} id="${_esc(id)}">${inner}</h${level}>`
}

/** HTML 属性值转义 */
function _esc(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}
