/**
 * 全站统一提示框
 *
 * 为什么不用原生 title：系统提示条跟这套黑白界面完全不搭，延迟长、
 * 位置不可控，也没法跟随界面缩放。这里换成自己画的浮层，
 * 模板里只需写 data-tip="文案"。
 *
 * 用事件委托而不是逐个绑定：笔记树、标签页这些地方会整块重绘，
 * 逐个绑定必然会漏。
 */

const GAP = 8 // 浮层与目标的间距
const PAD = 8 // 浮层距窗口边缘的安全距离
const DELAY = 320 // 悬停多久后出现，快速划过时不弹提示

export function installTooltip(): void {
  const tip = document.createElement('div')
  tip.className = 'tip'
  tip.setAttribute('role', 'tooltip')
  document.body.appendChild(tip)

  let timer: number | undefined
  let current: HTMLElement | null = null // 当前挂着提示的元素，用来判断是否还在同一目标内移动

  /**
   * 把浮层贴到目标旁边：优先上方，上方放不下就翻到下方
   * @param el 触发提示的元素
   */
  function place(el: HTMLElement) {
    const r = el.getBoundingClientRect()
    const tw = tip.offsetWidth
    const th = tip.offsetHeight
    // 标题栏那排按钮上方没有空间，会自动翻到下方
    const above = r.top - th - GAP >= PAD
    // 水平居中并夹在窗口内；文案不换行，超长时改为左对齐，别把提示挤到负坐标
    const cx = r.left + r.width / 2
    const half = tw / 2
    let left = cx - half
    if (tw >= window.innerWidth - PAD * 2) left = PAD
    else left = Math.min(Math.max(left, PAD), window.innerWidth - PAD - tw)
    const x = left + half

    tip.dataset.place = above ? 'top' : 'bottom'
    tip.style.left = `${x}px`
    tip.style.top = `${above ? r.top - GAP : r.bottom + GAP}px`
    // 浮层被夹到窗口边缘时，箭头要跟着回到目标正上方
    const ax = Math.min(Math.max(cx - left, 10), Math.max(10, tw - 10))
    tip.style.setProperty('--ax', `${ax}px`)
  }

  /** 显示提示：先写文案并定位，再加 on 触发淡入，避免从上一个位置滑过来 */
  function show(el: HTMLElement) {
    const text = el.dataset.tip
    if (!text) return
    tip.textContent = text
    current = el
    place(el)
    tip.classList.add('on')
  }

  function hide() {
    window.clearTimeout(timer)
    current = null
    tip.classList.remove('on')
  }

  document.addEventListener('mouseover', (e) => {
    const el = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-tip]') : null
    if (!el || el === current) return // 同一目标内部移动不重新计时
    window.clearTimeout(timer)
    tip.classList.remove('on')
    current = null
    timer = window.setTimeout(() => show(el), DELAY)
  })

  document.addEventListener('mouseout', (e) => {
    const el = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-tip]') : null
    if (!el) return
    // 指针只是在这个目标的子元素之间移动，不算离开
    if (e.relatedTarget instanceof Node && el.contains(e.relatedTarget)) return
    hide()
  })

  // 滚动后位置就失效了（scroll 不冒泡，所以用捕获阶段）
  window.addEventListener('scroll', hide, true)
  window.addEventListener('resize', hide)
  // 窗口失焦、点击时立刻收起，别让它压在菜单或弹窗上面
  window.addEventListener('blur', hide)
  document.addEventListener('mousedown', hide, true)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hide()
  })
}

/**
 * 倒数日备注专用提示框
 *
 * 与上面的全站 .tip 完全独立：不走 data-tip，也不是渲染进程里的 DOM 浮层。
 * 渲染进程只负责把备注全文和文字在视口里的位置交给主进程；主进程用一个
 * 独立的置顶小窗口画提示，因此可以超出 Orbit 主窗口边界，窗口再小、备注再长
 * 也不会被主窗口裁掉。
 *
 * 同样用事件委托：倒数日页和工作台都会重绘卡片，逐个绑定会漏。
 */
export function installCountdownNoteTip(): void {
  const api = window.orbit?.countdownTip
  if (!api) return

  const DELAY = 160 // 短延迟，避免快速划过时闪烁
  let timer: number | undefined
  let current: HTMLElement | null = null

  function show(el: HTMLElement) {
    const text = (el.dataset.note ?? el.textContent ?? '').trim()
    if (!text) return
    const r = el.getBoundingClientRect()
    current = el
    void api.show(text, { x: r.left, y: r.top, width: r.width, height: r.height })
  }

  function hide(): void {
    window.clearTimeout(timer)
    current = null
    void api.hide()
  }

  document.addEventListener('mouseover', (e) => {
    const el = e.target instanceof Element ? e.target.closest<HTMLElement>('.cd-memo') : null
    if (!el || el === current) return // 同一条备注内部移动不重新计时
    window.clearTimeout(timer)
    current = null
    void api.hide()
    timer = window.setTimeout(() => show(el), DELAY)
  })

  document.addEventListener('mouseout', (e) => {
    const el = e.target instanceof Element ? e.target.closest<HTMLElement>('.cd-memo') : null
    if (!el) return
    if (e.relatedTarget instanceof Node && el.contains(e.relatedTarget)) return
    hide()
  })

  window.addEventListener('scroll', hide, true)
  window.addEventListener('resize', hide)
  window.addEventListener('blur', hide)
  document.addEventListener('mousedown', hide, true)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hide()
  })
}
