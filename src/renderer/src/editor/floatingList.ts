/**
 * 代码块上方的通用浮层：语言选择、校验结果都用它。
 *
 * 挂到 document.body 而不是编辑器 DOM 里，避免 CodeMirror 重绘 widget 时把浮层一起带走；
 * 同一时刻只允许一个浮层，点外面 / Esc / 选中后立刻关闭。
 */

export interface FloatingItem {
  id: string
  label: string
  detail?: string
  /** 额外搜索关键词，例如语言别名 */
  keywordsHint?: string
  /** 真正交给回调的值；不传则用 id */
  value?: string
}

export interface FloatingOptions {
  className?: string
  placeholder?: string
  items: FloatingItem[]
  current?: string
  /** 搜不到现成项时，允许把输入内容本身当作一项（用于自定义语言标识） */
  allowCustom?: boolean
  /** 主动选中或按 Esc 关闭时回调，用来把焦点还给编辑器 */
  onClose?: () => void
}

let panel: HTMLDivElement | null = null
let cleanup: Array<() => void> = []

export function closeFloatingList(): void {
  if (!panel) return
  for (const fn of cleanup) fn()
  cleanup = []
  panel.remove()
  panel = null
}

/** 相对锚点定位；优先放下面，空间不够翻到上面，并夹在窗口内 */
function place(anchor: HTMLElement, el: HTMLElement): void {
  const r = anchor.getBoundingClientRect()
  const width = el.offsetWidth
  const height = el.offsetHeight
  const left = Math.max(8, Math.min(r.left - 6, window.innerWidth - width - 8))
  const below = r.bottom + 6
  const top = below + height > window.innerHeight - 8
    ? Math.max(8, r.top - height - 6)
    : below
  el.style.left = `${left}px`
  el.style.top = `${top}px`
}

export function openFloatingList(
  anchor: HTMLElement,
  options: FloatingOptions,
  onPick: (value: string) => void
): void {
  closeFloatingList()

  const el = document.createElement('div')
  el.className = `md-float-list${options.className ? ` ${options.className}` : ''}`

  const head = document.createElement('div')
  head.className = 'md-float-list-head'
  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'md-float-list-input'
  input.placeholder = options.placeholder ?? '搜索…'
  input.setAttribute('autocomplete', 'off')
  input.setAttribute('spellcheck', 'false')
  head.append(input)

  const list = document.createElement('div')
  list.className = 'md-float-list-items'
  const foot = document.createElement('div')
  foot.className = 'md-float-list-foot'
  foot.textContent = '↑↓ 选择 · Enter 确认 · Esc 关闭'
  el.append(head, list, foot)
  document.body.append(el)
  panel = el

  let visible: FloatingItem[] = []
  let active = 0

  const highlight = (): void => {
    const rows = Array.from(list.querySelectorAll<HTMLElement>('.md-float-list-item'))
    rows.forEach((row, i) => row.classList.toggle('active', i === active))
    rows[active]?.scrollIntoView({ block: 'nearest' })
  }

  const render = (): void => {
    const q = input.value.trim().toLowerCase()
    let items = options.items
    if (q) {
      items = items.filter((item) =>
        `${item.label} ${item.detail ?? ''} ${item.keywordsHint ?? ''} ${item.id}`
          .toLowerCase()
          .includes(q)
      )
      // 精确命中排最前：输入 java 时 Java 要先于 JavaScript，回车选中的才是用户想要的那项
      const exact = (item: FloatingItem): boolean =>
        item.id.toLowerCase() === q || item.label.toLowerCase() === q
      items = [...items.filter(exact), ...items.filter((item) => !exact(item))]
    }
    if (options.allowCustom && q && !items.some((item) => item.id.toLowerCase() === q)) {
      items = [...items, { id: q, label: `使用「${input.value.trim()}」`, value: input.value.trim() }]
    }
    visible = items
    active = Math.max(0, Math.min(active, items.length - 1))
    list.replaceChildren()
    if (!items.length) {
      const empty = document.createElement('div')
      empty.className = 'md-float-list-empty'
      empty.textContent = '没有匹配项'
      list.append(empty)
      return
    }
    items.forEach((item, i) => {
      const row = document.createElement('button')
      row.type = 'button'
      row.className = 'md-float-list-item'
      if (item.id === options.current) row.classList.add('current')
      const name = document.createElement('span')
      name.className = 'md-float-list-label'
      name.textContent = item.label
      row.append(name)
      if (item.detail && item.detail !== item.id) {
        const detail = document.createElement('span')
        detail.className = 'md-float-list-detail'
        detail.textContent = item.detail
        row.append(detail)
      }
      row.addEventListener('click', () => {
        pick(i)
      })
      list.append(row)
    })
    highlight()
  }

  const pick = (index: number): void => {
    const item = visible[index]
    if (!item) return
    const value = item.value ?? item.id
    closeFloatingList()
    options.onClose?.()
    onPick(value)
  }

  input.addEventListener('input', () => {
    active = 0
    render()
  })
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      active = Math.min(visible.length - 1, active + 1)
      highlight()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      active = Math.max(0, active - 1)
      highlight()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      pick(Math.max(0, active))
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeFloatingList()
      options.onClose?.()
    }
  })
  // 浮层里的 mousedown 不能冒到 CodeMirror：那会 view.focus() 把代码块编辑框顶掉
  el.addEventListener('mousedown', (e) => e.stopPropagation())

  const onOutside = (e: MouseEvent): void => {
    const target = e.target
    if (target instanceof Node && (el.contains(target) || anchor.contains(target))) return
    closeFloatingList()
  }
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') closeFloatingList()
  }
  const onBlur = (): void => {
    // 编辑器失焦时浮层就没有锚点了，留着只会飘在别处
    if (!anchor.isConnected) closeFloatingList()
  }
  window.addEventListener('mousedown', onOutside, true)
  window.addEventListener('blur', onBlur)
  document.addEventListener('keydown', onKey, true)
  cleanup = [
    () => window.removeEventListener('mousedown', onOutside, true),
    () => window.removeEventListener('blur', onBlur),
    () => document.removeEventListener('keydown', onKey, true)
  ]

  // current 先设为列表里的位置，再定位并聚焦搜索框
  const idx = options.items.findIndex((item) => item.id === options.current)
  active = idx >= 0 ? idx : 0
  render()
  place(anchor, el)
  input.focus()
  input.select()
}
