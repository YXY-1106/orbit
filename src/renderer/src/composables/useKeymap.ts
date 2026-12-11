import { onMounted, onUnmounted, reactive } from 'vue'
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDING_ACTIONS,
  KEYBINDING_META,
  hasRealKey,
  isModifier,
  keyNameFromEventKey,
  sameCombo,
  type KeybindingAction,
  type Keybindings
} from '../../../shared/keybindings'

/**
 * 快捷键引擎（渲染进程单例）。
 *
 * 三件事：
 * 1. 持有当前键位（从 settings.json 来，改完立即广播回所有窗口）；
 * 2. 组件用 useKeyCommand() 注册「这个动作我能做」，卸载自动注销 ——
 *    于是「当前模块」这个概念不用显式判断，没挂载的模块自然没有处理器；
 * 3. 一个捕获阶段的 window keydown 监听统一派发：
 *    编辑器（聚焦时）> 当前模块 > 全局，第一条返回 true 的动作吃掉这次按键。
 *
 * 集中派发的好处：键位只有一份真源，各页面不再散落 if (e.key === 'F2')，
 * 用户在设置里改完立刻生效，不用重启。
 */

/** 命令处理器：返回 true 表示「我处理了」，事件会被 preventDefault 并停止冒泡 */
export type CommandHandler = (e: KeyboardEvent) => boolean

export const keymap = reactive({
  bindings: { ...DEFAULT_KEYBINDINGS } as Keybindings,
  ready: false
})

const handlers = new Map<KeybindingAction, CommandHandler[]>()

/** 弹窗 / 面板打开期间挂起派发，避免快捷键穿透到背后的页面 */
let blockDepth = 0

let started = false
let offChanged: (() => void) | null = null

/* ------------------------------------------------------------------
   事件 → 键序列
   ------------------------------------------------------------------ */

function keysFromEvent(e: KeyboardEvent): string[] {
  const keys: string[] = []
  if (e.ctrlKey) keys.push('Ctrl')
  if (e.shiftKey) keys.push('Shift')
  if (e.altKey) keys.push('Alt')
  if (e.metaKey) keys.push('Cmd')
  const key = keyNameFromEventKey(e.key)
  if (key) keys.push(key)
  return keys
}

/** 作用域优先级：编辑器聚焦时优先于模块与全局 */
function scopeRank(action: KeybindingAction): number {
  const scope = KEYBINDING_META[action].scope
  if (scope === 'editor') return 0
  if (scope === 'global') return 2
  return 1
}

function isEditableTarget(el: HTMLElement | null): boolean {
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

/** 按钮 / 链接上按空格、回车会触发它自己的默认行为，单键快捷键让给它们 */
function isActivatableTarget(el: HTMLElement | null): boolean {
  if (!el) return false
  const tag = el.tagName
  return tag === 'BUTTON' || tag === 'A'
}

function dispatch(e: KeyboardEvent): void {
  if (blockDepth > 0 || e.isComposing) return
  const keys = keysFromEvent(e)
  if (!hasRealKey(keys)) return

  const target = e.target as HTMLElement | null
  const inEditor = !!target?.closest?.('.cm-editor')
  const inText = isEditableTarget(target)
  const onButton = isActivatableTarget(target)
  const plainKey = !keys.some(isModifier)

  const matched = KEYBINDING_ACTIONS.filter(
    (action) =>
      !KEYBINDING_META[action].fixed && sameCombo(keymap.bindings[action] ?? [], keys)
  )
  if (!matched.length) return
  matched.sort((a, b) => scopeRank(a) - scopeRank(b))

  for (const action of matched) {
    const scope = KEYBINDING_META[action].scope
    // 编辑器动作只在编辑器里响应
    if (scope === 'editor' && !inEditor) continue
    // 无修饰键的模块动作（F2 / Delete / Enter / Space）在输入框里让路，
    // 免得把正文删了；带修饰键的组合不参与打字，照常响应（Ctrl+Shift+L 新建清单）
    if (scope !== 'global' && scope !== 'editor' && plainKey && (inText || inEditor)) continue
    // 单键落在按钮上时交给按钮自己
    if (plainKey && onButton) continue

    const list = handlers.get(action)
    if (!list?.length) continue
    for (const fn of list) {
      let handled = false
      try {
        handled = fn(e)
      } catch (err) {
        console.warn(`快捷键 ${action} 处理失败`, err)
      }
      if (handled) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
    }
  }
}

/* ------------------------------------------------------------------
   生命周期
   ------------------------------------------------------------------ */

export function startKeymap(): void {
  if (started) return
  started = true
  window.addEventListener('keydown', dispatch, true)

  void window.orbit.settings.get().then((s) => {
    keymap.bindings = s.keybindings
    keymap.ready = true
  })
  offChanged = window.orbit.settings.onChanged((s) => {
    keymap.bindings = s.keybindings
    keymap.ready = true
  })
}

export function stopKeymap(): void {
  if (!started) return
  started = false
  window.removeEventListener('keydown', dispatch, true)
  offChanged?.()
  offChanged = null
}

/**
 * 挂起快捷键派发（设置页、命令面板这类自己吃键盘的界面用）。
 * 返回恢复函数，可重复调用，内部按次数计数。
 */
export function blockKeymap(): () => void {
  blockDepth += 1
  let done = false
  return () => {
    if (done) return
    done = true
    blockDepth = Math.max(0, blockDepth - 1)
  }
}

/* ------------------------------------------------------------------
   注册与修改
   ------------------------------------------------------------------ */

/**
 * 注册一个动作的处理器，返回注销函数。
 * 给非 Vue 模块（例如编辑器 widget）用；组件优先用下面的 useKeyCommand。
 */
export function registerCommand(action: KeybindingAction | KeybindingAction[], handler: CommandHandler): () => void {
  const ids = Array.isArray(action) ? action : [action]
  for (const id of ids) {
    if (!(id in KEYBINDING_META)) console.warn(`未知的快捷键动作：${id}`)
    const list = handlers.get(id) ?? []
    list.push(handler)
    handlers.set(id, list)
  }
  return () => {
    for (const id of ids) {
      const list = handlers.get(id)
      if (!list) continue
      const index = list.indexOf(handler)
      if (index >= 0) list.splice(index, 1)
      if (!list.length) handlers.delete(id)
    }
  }
}

/**
 * 注册一个动作的处理器，组件卸载时自动注销。
 * 同一个动作可以被多个组件注册，按注册顺序依次尝试，第一条返回 true 的生效。
 */
export function useKeyCommand(
  action: KeybindingAction | KeybindingAction[],
  handler: CommandHandler
): void {
  const ids = Array.isArray(action) ? action : [action]
  for (const id of ids) {
    if (!(id in KEYBINDING_META)) console.warn(`未知的快捷键动作：${id}`)
  }

  onMounted(() => {
    for (const id of ids) {
      const list = handlers.get(id) ?? []
      list.push(handler)
      handlers.set(id, list)
    }
  })

  onUnmounted(() => {
    for (const id of ids) {
      const list = handlers.get(id)
      if (!list) continue
      const index = list.indexOf(handler)
      if (index >= 0) list.splice(index, 1)
      if (!list.length) handlers.delete(id)
    }
  })
}

/**
 * 写回一组键位；空数组表示解除绑定。
 *
 * 落盘前必须转成纯对象：keymap.bindings 是 reactive 的，直接展开拿到的仍是
 * 响应式数组代理，IPC 的结构化克隆会抛「An object could not be cloned」。
 * 所以逐条复制成普通数组，顺便保证顺序与类型干净。
 */
export async function setBinding(action: KeybindingAction, keys: string[]): Promise<void> {
  const next = plainBindings(keymap.bindings)
  next[action] = [...keys]
  const saved = await window.orbit.settings.set({ keybindings: next })
  keymap.bindings = saved.keybindings
}

/** 把（可能响应式的）键位表复制成可跨 IPC 传输的纯对象 */
function plainBindings(src: Keybindings): Keybindings {
  const out = {} as Keybindings
  for (const action of KEYBINDING_ACTIONS) {
    out[action] = [...(src[action] ?? [])]
  }
  return out
}

/** 恢复一条动作的默认键位 */
export async function resetBinding(action: KeybindingAction): Promise<void> {
  await setBinding(action, [...KEYBINDING_META[action].defaults])
}

/** 全部恢复默认 */
export async function resetAllBindings(): Promise<void> {
  const saved = await window.orbit.settings.set({ keybindings: plainBindings(DEFAULT_KEYBINDINGS) })
  keymap.bindings = saved.keybindings
}
