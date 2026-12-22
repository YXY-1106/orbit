import { reactive } from 'vue'
import { clampPanelWidth, LAYOUT_DEFAULTS } from '../../../shared/layout'
import type { AppSettings } from '../../../shared/types'

/** 保存时允许写入的字段，避免把整个设置对象糊上去 */
type LayoutPatch = Partial<
  Pick<AppSettings, 'sidebarWidth' | 'noteTreeWidth' | 'noteOutlineWidth' | 'sidebarCollapsed'>
>

/**
 * 面板布局的单例。
 * App 与 NotesView 共用同一份：侧栏会包住笔记页，分开存会出现两个真相。
 */
interface LayoutState {
  sidebarWidth: number
  noteTreeWidth: number
  noteOutlineWidth: number
  sidebarCollapsed: boolean
}

export const layout = reactive<LayoutState>({
  sidebarWidth: LAYOUT_DEFAULTS.sidebarWidth,
  noteTreeWidth: LAYOUT_DEFAULTS.noteTreeWidth,
  noteOutlineWidth: LAYOUT_DEFAULTS.noteOutlineWidth,
  sidebarCollapsed: false
})

/**
 * 从应用级设置读取宽度与收起状态，并按当前视口钳制一次。
 * 老版本 settings.json 里没有这些字段，靠 LAYOUT_DEFAULTS 补默认值；
 * 小窗口下恢复出的宽度也要钳制，否则一启动编辑区就被挤没。
 */
export async function loadLayout(): Promise<void> {
  let saved: AppSettings | null = null
  try {
    saved = await window.orbit.settings.get()
  } catch {
    // 读设置失败不阻断启动，按默认宽度渲染
  }

  const viewport = window.innerWidth
  layout.sidebarWidth = clampPanelWidth(
    'sidebar',
    saved?.sidebarWidth ?? LAYOUT_DEFAULTS.sidebarWidth,
    viewport
  )
  layout.noteTreeWidth = clampPanelWidth(
    'noteTree',
    saved?.noteTreeWidth ?? LAYOUT_DEFAULTS.noteTreeWidth,
    viewport
  )
  layout.noteOutlineWidth = clampPanelWidth(
    'noteOutline',
    saved?.noteOutlineWidth ?? LAYOUT_DEFAULTS.noteOutlineWidth,
    viewport
  )
  // 「侧栏默认展开」关闭时每次启动都收起；开启时沿用上次的收起状态（默认展开）
  layout.sidebarCollapsed = saved?.sidebarDefaultExpanded === false ? true : (saved?.sidebarCollapsed ?? false)
}

/**
 * 保存布局字段。
 * 只在拖动结束、双击复位、键盘微调后调用，拖动过程中不落盘。
 * 写盘失败只打日志：界面偏好丢了重启后还能重拖，比打断交互可接受。
 *
 * @param patch 需要写入的字段子集，键名与 AppSettings 一致
 */
export async function saveLayout(patch: LayoutPatch): Promise<void> {
  try {
    await window.orbit.settings.set(patch)
  } catch (err) {
    console.warn('保存面板布局失败', err)
  }
}
