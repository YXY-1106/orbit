/**
 * Mermaid 渲染的外壳。
 *
 * 三个约束决定了这里的写法：
 * 1. mermaid 体积大，用动态 import，首次出现图时才下载/解析；
 * 2. mermaid.render 内部会操作临时 DOM，并发调用会互相踩，所以用一条串行队列；
 * 3. 图源码写错很常见，渲染失败必须降级成可见的错误块，不能把编辑器搞崩。
 */
type MermaidModule = typeof import('mermaid')['default']

let modulePromise: Promise<MermaidModule> | null = null

/** 论文风的浅色主题，和界面 token 保持一致 */
const THEME_VARIABLES = {
  background: '#ffffff',
  primaryColor: '#f2f4f6',
  primaryTextColor: '#1c2024',
  primaryBorderColor: '#c9ced6',
  secondaryColor: '#e9edf1',
  tertiaryColor: '#f7f8fa',
  lineColor: '#7b828c',
  textColor: '#1c2024',
  mainBkg: '#f2f4f6',
  nodeBorder: '#c9ced6',
  clusterBkg: '#f7f8fa',
  clusterBorder: '#d8dde3',
  fontSize: '13px',
  fontFamily: 'system-ui, "Segoe UI", "Microsoft YaHei", sans-serif'
}

/** 懒加载并只初始化一次 mermaid */
async function loadMermaid(): Promise<MermaidModule> {
  if (!modulePromise) {
    modulePromise = import('mermaid').then((mod) => {
      const mermaid = mod.default
      mermaid.initialize({
        startOnLoad: false,
        theme: 'base',
        themeVariables: THEME_VARIABLES,
        // 本地笔记，图表里带换行/特殊字符的标签很常见，用 loose 才不会被当成 HTML 拒绝
        securityLevel: 'loose',
        fontFamily: THEME_VARIABLES.fontFamily
      })
      return mermaid
    })
  }
  return modulePromise
}

/** 同一个图的源码只渲染一次，切换标签/滚动回来直接复用结果 */
const cache = new Map<string, string>()

/** 渲染序号：mermaid 要求每次 render 用不同 id，否则会复用上一次的临时节点 */
let seq = 0

/** 串行队列：上一次渲染彻底结束后才允许下一次 */
let queue: Promise<unknown> = Promise.resolve()

function errorBox(message: string): string {
  const text = String(message ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
  return `<div class="md-mermaid-error">Mermaid 渲染失败：${text.split('\n')[0]}</div>`
}

/**
 * 把 Mermaid 源码渲染成 SVG 字符串。
 * 参数 source：围栏里的原始图源码。
 * 返回：内联 SVG（失败时是错误提示的 HTML 片段，调用方直接塞 innerHTML 即可）。
 */
export async function renderMermaid(source: string): Promise<string> {
  const cached = cache.get(source)
  if (cached) return cached

  const run = async (): Promise<string> => {
    let mermaid: MermaidModule
    try {
      mermaid = await loadMermaid()
    } catch (err) {
      // 动态加载失败（文件缺失、被拦截）以前会静默停在"正在渲染"，现在直接显示原因
      return errorBox(`无法加载 Mermaid：${err instanceof Error ? err.message : String(err)}`)
    }

    try {
      // 超时兜底：mermaid 在极端情况下会一直不 resolve，
      // 没有这道保险，界面上就会永远停在"正在渲染图表…"
      const result = await Promise.race([
        mermaid.render(`orbit-mermaid-${++seq}`, source),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('渲染超时')), 10000))
      ])
      cache.set(source, result.svg)
      return result.svg
    } catch (err) {
      return errorBox(err instanceof Error ? err.message : String(err))
    }
  }

  const next = queue.then(run, run)
  // 队列自身不向上抛错，否则一个失败会卡住后面所有的图
  queue = next.catch(() => undefined)
  return next
}
