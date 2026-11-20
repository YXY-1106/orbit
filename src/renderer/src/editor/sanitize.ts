/**
 * 笔记内嵌 HTML 的净化。
 *
 * 本地笔记通常是自己写的，不需要严格沙箱；但两类东西必须挡掉：
 * 1. `<script>` / `on*` 事件 —— 直接执行任意代码；
 * 2. `<style>` —— 会作用到整个应用窗口（实时预览的 DOM 就在应用里），一条
 *    `body{display:none}` 就能把界面搞白。
 * `style` 属性保留，因为 Typora 笔记里最常见的写法就是 `<span style="color:red">`。
 */

/** 整块丢弃的标签 */
const DROP_TAGS = new Set(['script', 'style', 'link', 'meta', 'base', 'object', 'embed', 'form'])

/** 这些属性里只允许出现安全协议 */
const URL_ATTRS = ['href', 'src', 'xlink:href']

function isSafeUrl(value: string): boolean {
  const v = value.trim().toLowerCase()
  return !(
    v.startsWith('javascript:') ||
    v.startsWith('vbscript:') ||
    v.startsWith('data:text/html')
  )
}

/** 递归清理一个子树；就地修改 */
function clean(root: ParentNode): void {
  for (const el of Array.from(root.querySelectorAll('*'))) {
    const tag = el.tagName.toLowerCase()

    if (DROP_TAGS.has(tag)) {
      el.remove()
      continue
    }

    // iframe 只允许外部页面或工作区资源，其它（about:blank、file:）一律去掉
    if (tag === 'iframe') {
      const src = (el.getAttribute('src') ?? '').trim()
      if (!/^(https?:|orbit-asset:)/i.test(src)) {
        el.remove()
        continue
      }
    }

    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase()
      // 事件处理器与 srcdoc 都是脚本入口
      if (name.startsWith('on') || name === 'srcdoc') {
        el.removeAttribute(attr.name)
        continue
      }
      if (URL_ATTRS.includes(name) && !isSafeUrl(attr.value)) {
        el.removeAttribute(attr.name)
      }
    }
  }
}

/**
 * 净化一段 HTML 片段。
 * 参数 html：原始片段（可以是整篇渲染结果，也可以是行内的一小段）。
 * 返回：可直接塞进 innerHTML 的字符串。
 */
export function sanitizeHtml(html: string): string {
  const raw = String(html ?? '')
  if (!raw) return ''
  // 用 DOMParser 解析不会执行脚本，也不会触发图片加载，适合做纯文本层面的清理
  const doc = new DOMParser().parseFromString(raw, 'text/html')
  clean(doc.body)
  return doc.body.innerHTML
}
