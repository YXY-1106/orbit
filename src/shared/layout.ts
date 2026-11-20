/**
 * 三处可拖动面板的宽度默认值与限额。
 * 主进程写设置默认值、渲染进程拖动钳制都读这一份，避免两边各写一套导致漂移。
 */

export interface PanelLimit {
  /** 默认宽度，与改造前 CSS 写死的值一致 */
  default: number
  /** 最小宽度 */
  min: number
  /** 常规最大宽度，实际还受视口比例约束 */
  max: number
  /** 最多占视口的比例，防止一块面板把编辑区吞掉 */
  viewportRatio: number
}

export const PANEL_LIMITS = {
  sidebar: { default: 240, min: 188, max: 420, viewportRatio: 0.35 },
  noteTree: { default: 262, min: 200, max: 480, viewportRatio: 0.5 },
  noteOutline: { default: 200, min: 160, max: 420, viewportRatio: 0.4 }
} as const satisfies Record<string, PanelLimit>

export type PanelKey = keyof typeof PANEL_LIMITS

/** settings.json 里对应的字段名。AppSettings 增加字段时保持同步 */
/** 三个面板宽度的默认值，字段名与 AppSettings 一致 */
export interface LayoutDefaults {
  sidebarWidth: number
  noteTreeWidth: number
  noteOutlineWidth: number
}

export const LAYOUT_DEFAULTS: LayoutDefaults = {
  sidebarWidth: PANEL_LIMITS.sidebar.default,
  noteTreeWidth: PANEL_LIMITS.noteTree.default,
  noteOutlineWidth: PANEL_LIMITS.noteOutline.default
}

/**
 * 把宽度钳制到合法区间。
 * 上限同时受固定 max 与视口比例约束：小窗口下也不会把编辑区挤没。
 * 传入非法值（NaN、设置文件里被人改坏）时回落到默认宽度。
 *
 * @param key 面板标识，决定区间
 * @param width 期望宽度，通常是设置里存的值
 * @param viewport 当前视口宽度；不传表示不做视口约束（主进程侧用不到）
 */
export function clampPanelWidth(key: PanelKey, width: number, viewport?: number): number {
  const limit = PANEL_LIMITS[key]
  const viewportMax =
    viewport && Number.isFinite(viewport) ? Math.round(viewport * limit.viewportRatio) : limit.max
  // 视口极窄时比例上限可能小于 min，这里保证区间不反转
  const upper = Math.max(limit.min, Math.min(limit.max, viewportMax))
  const base = Number.isFinite(width) ? width : limit.default
  return Math.round(Math.min(upper, Math.max(limit.min, base)))
}
