import { app } from 'electron'
import { readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../core/fs/atomicWrite'
import { DEFAULT_KEYBINDINGS, sanitizeKeybindings } from '../shared/keybindings'
import { LAYOUT_DEFAULTS } from '../shared/layout'
import type { AppSettings, SessionSnapshot, SessionTab, UpdateSettings } from '../shared/types'

export type { AppSettings, CloseBehavior, RecentWorkspace } from '../shared/types'

/**
 * 应用级设置放在系统用户数据目录，不放进工作区。
 * 理由：窗口行为、最近工作区列表都属于"这台机器上的这个应用"，
 * 换一个工作区不该改变它。工作区相关设置在 M2 落到工作区内的 .orbit/config.json。
 * 两层的完整划分见 需求文档 §8.5。
 */
function settingsPath(): string {
  return join(app.getPath('userData'), 'settings.json')
}

/** 默认新建工作区位置：文档/Orbit */
function defaultWorkspaceDir(): string {
  return join(app.getPath('documents'), 'Orbit')
}

function defaults(): AppSettings {
  return {
    // 默认点 ✕ 就退出：这是绝大多数桌面应用的行为。
    // 反过来（默认最小化到托盘）会让第一次装的人点 ✕ 之后找不到窗口，
    // 想退出还得先去托盘图标里翻，属于"自定义配置"才该有的样子。
    closeBehavior: 'quit',
    sidebarCollapsed: false,
    // 面板宽度默认值与渲染层共用 shared/layout，改造前后的外观保持一致
    sidebarWidth: LAYOUT_DEFAULTS.sidebarWidth,
    noteTreeWidth: LAYOUT_DEFAULTS.noteTreeWidth,
    noteOutlineWidth: LAYOUT_DEFAULTS.noteOutlineWidth,
    recentWorkspaces: [],
    lastWorkspace: null,
    skipWorkspacePrompt: false,
    defaultWorkspaceDir: defaultWorkspaceDir(),
    startupPage: 'restore',
    // 第一次启动没有"上次位置"，由界面回落到工作台
    lastSession: null,
    theme: 'light',
    rememberWindowPos: true,
    windowBounds: null,
    sidebarDefaultExpanded: true,
    windowOpacity: 85,
    windowLevel: 'alwaysOnTop',
    autoLaunch: false,
    // 0 = 100%；Ctrl+= / Ctrl+- 调整后写回这里，下次启动沿用
    zoomLevel: 0,
    keybindings: { ...DEFAULT_KEYBINDINGS },
    taskReminder: { enabled: false, time: '09:00' },
    update: { autoCheck: true, skippedVersion: null },
  }
}

/** 在线更新设置清洗：坏值回落默认，skippedVersion 只接受合法版本字符串 */
function sanitizeUpdateSettings(raw: unknown): UpdateSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const skipped =
    typeof r.skippedVersion === 'string' && /^\d+\.\d+\.\d+/.test(r.skippedVersion)
      ? r.skippedVersion
      : null
  return { autoCheck: r.autoCheck !== false, skippedVersion: skipped }
}

/** 清单每日提醒设置：开关 + HH:MM 时间，坏值回落默认 */
function sanitizeTaskReminder(raw: unknown): { enabled: boolean; time: string } {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const rawTime = typeof r.time === 'string' ? r.time.trim() : ''
  const m = /^(\d{1,2}):(\d{2})$/.exec(rawTime)
  let time = '09:00'
  if (m) {
    const h = Number(m[1])
    const min = Number(m[2])
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      time = `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
    }
  }
  return { enabled: r.enabled === true, time }
}

let cache: AppSettings | null = null

export function loadSettings(): AppSettings {
  if (cache) return cache

  try {
    const raw = readFileSync(settingsPath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<AppSettings>
    // 老版本设置文件没有新字段，用默认值补齐；已存在的值原样保留
    cache = { ...defaults(), ...parsed }
    // 快捷键是明文 JSON，手改坏过就回落默认值，别让设置页拿到脏数据
    cache.keybindings = sanitizeKeybindings(parsed.keybindings)
    cache.taskReminder = sanitizeTaskReminder(parsed.taskReminder)
    cache.update = sanitizeUpdateSettings(parsed.update)
  } catch {
    // 文件不存在或内容损坏都回落到默认值，不阻断启动
    cache = defaults()
  }

  return cache
}

export async function saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const next = { ...loadSettings(), ...patch }
  // 渲染层已校验过，这里再兜一层：IPC 参数被改坏也不会写进设置文件
  if (patch.keybindings) next.keybindings = sanitizeKeybindings(patch.keybindings)
  if (patch.taskReminder) next.taskReminder = sanitizeTaskReminder(patch.taskReminder)
  if (patch.update) next.update = sanitizeUpdateSettings(patch.update)
  cache = next
  await atomicWriteFile(settingsPath(), JSON.stringify(next, null, 2) + '\n')
  return next
}

export function settingsFilePath(): string {
  return settingsPath()
}

/**
 * 同步写设置，只给「进程马上就要退出」的场景用（关窗前记录会话位置）。
 * 异步写还没落盘进程就没了，所以这里同步写完再返回；
 * 仍然走 临时文件 + rename 的原子替换，不会把设置文件写成半截。
 *
 * @throws 目标文件被占用等 IO 错误；调用方负责吞掉，退出流程不该因此中断
 */
export function saveSettingsSync(patch: Partial<AppSettings>): AppSettings {
  const next = { ...loadSettings(), ...patch }
  const target = settingsPath()
  const tmp = `${target}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  renameSync(tmp, target)
  cache = next
  return next
}

/** 快照里的字符串数组收一收：只留非空字符串，并限个数量 */
function cleanStringList(raw: unknown, limit: number): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !item) continue
    out.push(item)
    if (out.length >= limit) break
  }
  return out
}

/**
 * 清洗渲染进程上报的会话快照。
 * 这份数据来自渲染进程、还会被写进 settings.json，所以按字段白名单过一遍：
 * 类型不对的丢掉、数值钳到合理区间、条目数量封顶，坏数据不会把设置文件写成一团。
 *
 * @returns 缺少所属工作区（root）时返回 null，没有归属的快照没法还原
 */
export function sanitizeSession(raw: unknown): SessionSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const src = raw as Record<string, unknown>

  const root = typeof src.root === 'string' ? src.root : ''
  if (!root) return null

  const tabs: SessionTab[] = []
  if (Array.isArray(src.tabs)) {
    for (const item of src.tabs) {
      if (!item || typeof item !== 'object') continue
      const tab = item as Record<string, unknown>
      if (typeof tab.relPath !== 'string' || !tab.relPath) continue
      tabs.push({ relPath: tab.relPath, kind: tab.kind === 'file' ? 'file' : 'note' })
      if (tabs.length >= 30) break
    }
  }

  let cursor: { offset: number; line: number } | null = null
  if (src.cursor && typeof src.cursor === 'object') {
    const c = src.cursor as Record<string, unknown>
    const offset =
      typeof c.offset === 'number' && Number.isFinite(c.offset) ? Math.max(0, Math.round(c.offset)) : 0
    const line = typeof c.line === 'number' && Number.isFinite(c.line) ? Math.max(1, Math.round(c.line)) : 1
    cursor = { offset, line }
  }

  const scrollRatio =
    typeof src.scrollRatio === 'number' && Number.isFinite(src.scrollRatio)
      ? Math.min(1, Math.max(0, src.scrollRatio))
      : 0

  return {
    root,
    view: typeof src.view === 'string' && src.view ? src.view : 'dashboard',
    mode: src.mode === 'source' || src.mode === 'split' ? src.mode : 'live',
    tabs,
    active: typeof src.active === 'string' && src.active ? src.active : null,
    cursor,
    scrollRatio,
    expandedDirs: cleanStringList(src.expandedDirs, 200),
    outlineOpen: src.outlineOpen !== false,
    savedAt: typeof src.savedAt === 'string' ? src.savedAt : new Date().toISOString()
  }
}
