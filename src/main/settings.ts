import { app } from 'electron'
import { readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../core/fs/atomicWrite'

/** 点 ✕ 时是退出应用，还是只最小化 */
export type CloseBehavior = 'minimize' | 'quit'

export interface AppSettings {
  closeBehavior: CloseBehavior
  /** 侧栏是否收起，下次启动沿用 */
  sidebarCollapsed: boolean
}

const DEFAULTS: AppSettings = {
  closeBehavior: 'minimize',
  sidebarCollapsed: false
}

/**
 * 应用级设置放在系统用户数据目录，不放进工作区。
 * 理由：窗口行为、关闭方式属于"这台机器上的这个应用"，
 * 换一个工作区不该改变它。工作区相关设置在 M2 落到工作区内的 .app/config.json。
 */
function settingsPath(): string {
  return join(app.getPath('userData'), 'settings.json')
}

let cache: AppSettings | null = null

export function loadSettings(): AppSettings {
  if (cache) return cache

  try {
    const raw = readFileSync(settingsPath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<AppSettings>
    cache = { ...DEFAULTS, ...parsed }
  } catch {
    // 文件不存在或内容损坏都回落到默认值，不阻断启动
    cache = { ...DEFAULTS }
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
