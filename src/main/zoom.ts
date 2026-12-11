import { app, BrowserWindow, type WebContents } from 'electron'
import { loadSettings, saveSettings } from './settings'

/**
 * 页面缩放。
 *
 * 之前 Ctrl+- 能缩放纯属意外：Electron 的默认菜单里带 View → Zoom Out 的角色项，
 * 主进程先一步吃掉了按键；而放大绑的是 Ctrl+Plus，多数键盘要按 Ctrl+Shift+= 才打得出，
 * 于是「能缩不能放」，而且缩放值既不进设置文件，也和我们的快捷键体系脱节。
 *
 * 现在改成应用自己管：
 * - 档位存在 settings.json 的 zoomLevel，重启后沿用；
 * - 键位走 shared/keybindings（可在设置里改，默认 Ctrl+= / Ctrl+- / Ctrl+0）；
 * - 小窗与全屏倒计时是固定尺寸的工具窗，不参与缩放。
 */

/** 每档 0.5：Chromium 的 zoomLevel 1 约等于 120%，半档约 110%，手感接近浏览器 */
const STEP = 0.5
const MIN_LEVEL = -3
const MAX_LEVEL = 5

function clamp(level: number): number {
  if (!Number.isFinite(level)) return 0
  return Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, level))
}

/** 置顶小窗与全屏倒计时：尺寸是算好的，跟着缩放会把内容挤出去 */
function isOverlay(contents: WebContents): boolean {
  if (contents.isDestroyed()) return true
  const url = contents.getURL()
  return url.includes('#pip') || url.includes('#full')
}

export function currentZoom(): number {
  const level = loadSettings().zoomLevel
  return clamp(typeof level === 'number' ? level : 0)
}

/** 把缩放应用到所有正常窗口并落盘，返回生效后的档位 */
export function applyZoom(level: number): number {
  const next = clamp(level)
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || isOverlay(win.webContents)) continue
    win.webContents.setZoomLevel(next)
  }
  void saveSettings({ zoomLevel: next })
  return next
}

/** delta 只取方向：+1 放大一档，-1 缩小一档 */
export function stepZoom(delta: number): number {
  const dir = typeof delta === 'number' && Number.isFinite(delta) ? Math.sign(delta) : 0
  return applyZoom(currentZoom() + dir * STEP)
}

export function resetZoom(): number {
  return applyZoom(0)
}

/**
 * 新建的窗口（独立笔记窗口、重新打开的主窗口）也要带上当前档位。
 * 挂在 web-contents-created 上统一处理，省得每处创建窗口都记得调一次。
 */
export function initZoom(): void {
  app.on('web-contents-created', (_event, contents) => {
    contents.on('did-finish-load', () => {
      if (isOverlay(contents)) return
      contents.setZoomLevel(currentZoom())
    })
  })
}
