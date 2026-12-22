import { Menu, Tray, nativeImage, type NativeImage } from 'electron'
import { existsSync } from 'fs'
import { join } from 'path'

/**
 * 托盘图标尺寸。
 * Windows 任务栏的托盘区按 16 逻辑像素画图，给 2 倍图交给系统缩，
 * 高 DPI（125% / 150%）下才不会糊成一团。macOS 的菜单栏更矮，18 就够。
 */
const TRAY_ICON_SIZE = process.platform === 'darwin' ? 18 : 32

let tray: Tray | null = null
/** 记住动作回调，任务计数变化时重建菜单用 */
let trayActionsRef: TrayActions | null = null

/** 托盘上显示的待办摘要：未完成 / 已逾期数量 */
export interface TraySummary {
  pending: number
  overdue: number
}

let traySummary: TraySummary = { pending: 0, overdue: 0 }

/** 托盘要回调主进程的动作；托盘模块自己不认识主窗口，避免循环依赖 */
export interface TrayActions {
  /** 点击托盘图标 / 菜单里的「打开 Orbit」 */
  onShow: () => void
  /** 菜单里的「退出 Orbit」 */
  onQuit: () => void
}

/**
 * 找一张能当托盘图标的图。
 *
 * 优先用应用图标 icon.png（256×256，缩放后边缘干净），
 * tray-icon.png 只作兜底。开发环境从项目根的 resources 读，
 * 打包后由 electron-builder 的 extraResources 落到 resourcesPath 根下。
 */
function resolveIcon(): NativeImage | null {
  const candidates = [
    join(__dirname, '../../resources/icon.png'),
    join(process.resourcesPath, 'icon.png'),
    join(__dirname, '../../resources/tray-icon.png'),
    join(process.resourcesPath, 'tray-icon.png')
  ]

  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue
    const image = nativeImage.createFromPath(candidate)
    if (image.isEmpty()) continue
    return image.resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE, quality: 'best' })
  }
  return null
}

/**
 * 创建系统托盘图标（幂等：已经存在就直接返回 true）。
 *
 * @returns 是否可用。返回 false 时调用方绝不能把窗口藏起来 ——
 *          托盘是唯一入口，图标起不来就没有任何办法把窗口找回来。
 */
export function createTray(actions: TrayActions): boolean {
  if (hasTray()) return true

  const icon = resolveIcon()
  if (!icon) {
    console.warn('托盘图标未找到，跳过托盘创建')
    return false
  }

  const instance = new Tray(icon)
  trayActionsRef = actions
  applyMenu(instance, actions)

  // Windows / Linux：左键单击直接唤回窗口，右键才弹菜单。
  // macOS 的惯例是单击即弹菜单，不再额外抢 click。
  if (process.platform !== 'darwin') {
    instance.on('click', () => actions.onShow())
    instance.on('double-click', () => actions.onShow())
  } else {
    // Electron 45 起 Tray 类型不再声明这个方法，运行时存在才调用
    ;(instance as unknown as { setHighlightMode?: (mode: string) => void }).setHighlightMode?.(
      'always'
    )
  }

  tray = instance
  return true
}

/** 按当前任务摘要生成托盘菜单与悬浮提示 */
function applyMenu(instance: Tray, actions: TrayActions): void {
  const { pending, overdue } = traySummary
  const tip =
    pending > 0
      ? `Orbit · 待办 ${pending} 项${overdue > 0 ? `（逾期 ${overdue}）` : ''}`
      : 'Orbit'
  instance.setToolTip(tip)
  const template: Electron.MenuItemConstructorOptions[] = []
  if (pending > 0) {
    template.push({
      label: `待办 ${pending} 项${overdue > 0 ? ` · 逾期 ${overdue} 项` : ''}`,
      enabled: false
    })
    template.push({ type: 'separator' })
  }
  template.push(
    { label: '打开 Orbit', click: () => actions.onShow() },
    { type: 'separator' },
    { label: '退出 Orbit', click: () => actions.onQuit() }
  )
  instance.setContextMenu(Menu.buildFromTemplate(template))
}

/** 任务数据变化 / 工作区切换后刷新托盘上的待办与逾期计数 */
export function updateTraySummary(summary: TraySummary): void {
  traySummary = { pending: Math.max(0, summary.pending), overdue: Math.max(0, summary.overdue) }
  if (!tray || tray.isDestroyed() || !trayActionsRef) return
  applyMenu(tray, trayActionsRef)
}

/** 托盘是否真的可用（图标是否还活着） */
export function hasTray(): boolean {
  return !!tray && !tray.isDestroyed()
}

/** 销毁托盘（退出应用、或关闭行为改回「退出应用」时） */
export function destroyTray(): void {
  if (tray && !tray.isDestroyed()) tray.destroy()
  tray = null
  trayActionsRef = null
}
