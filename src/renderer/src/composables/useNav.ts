import { reactive } from 'vue'

/**
 * 侧栏能切换的模块。
 * 顺序即侧栏顺序，也是「恢复上次位置」时的白名单：
 * 设置文件里被改成不存在的 id 时回落到工作台，而不是渲染出一片空白。
 */
export const VIEW_IDS = [
  'dashboard',
  'goals',
  'countdowns',
  'notes',
  'tasks',
  'pomodoro',
  'profile',
  'settings'
] as const

export type ViewId = (typeof VIEW_IDS)[number]

/**
 * 当前模块的单例。
 * 放在 composable 而不是 App 的局部 ref：会话快照要读它，
 * 否则 App 得把 getter 一路传给 useSession。
 */
export const nav = reactive({ view: 'dashboard' as string })

export function go(view: string): void {
  nav.view = view
}

export function isViewId(value: unknown): value is ViewId {
  return typeof value === 'string' && (VIEW_IDS as readonly string[]).includes(value)
}
