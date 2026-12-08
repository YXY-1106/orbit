import { app } from 'electron'
import { readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../core/fs/atomicWrite'
import { LAYOUT_DEFAULTS } from '../shared/layout'
import type { AppSettings } from '../shared/types'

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
    closeBehavior: 'minimize',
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
    theme: 'light',
    rememberWindowPos: true,
    sidebarDefaultExpanded: true,
    windowOpacity: 85,
    windowLevel: 'alwaysOnTop',
    autoLaunch: false,
  }
}

let cache: AppSettings | null = null

export function loadSettings(): AppSettings {
  if (cache) return cache

  try {
    const raw = readFileSync(settingsPath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<AppSettings>
    // 老版本设置文件没有新字段，用默认值补齐；已存在的值原样保留
    cache = { ...defaults(), ...parsed }
  } catch {
    // 文件不存在或内容损坏都回落到默认值，不阻断启动
    cache = defaults()
  }

  return cache
}

export async function saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const next = { ...loadSettings(), ...patch }
  cache = next
  await atomicWriteFile(settingsPath(), JSON.stringify(next, null, 2) + '\n')
  return next
}

export function settingsFilePath(): string {
  return settingsPath()
}
