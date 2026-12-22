import { app } from 'electron'
import type { AutoLaunchState } from '../shared/types'

/** 返回不能设置自启的原因；null 表示可以正常写入系统启动项 */
function unsupportedReason(): string | null {
  // 开发模式下 process.execPath 指向 electron.exe，写进去只会让系统启动一个空的 Electron，
  // 所以只保留配置值，等打包安装后再真正应用。设置页不展示开发模式的特殊说明。
  if (!app.isPackaged) return 'dev'
  // Linux 没有统一的登录项机制，Electron 的这组 API 在 Linux 上不生效。
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    return '当前系统暂不支持开机自启'
  }
  return null
}

/** 读取系统登录项的真实状态 */
export function readAutoLaunchState(): AutoLaunchState {
  const reason = unsupportedReason()
  if (reason) {
    return {
      supported: false,
      enabled: false,
      tip: reason === 'dev' ? '' : reason
    }
  }

  try {
    const enabled = app.getLoginItemSettings().openAtLogin
    return {
      supported: true,
      enabled,
      tip: enabled ? '已加入系统启动项' : '未加入系统启动项'
    }
  } catch (err) {
    console.warn('读取开机自启状态失败', err)
    return { supported: false, enabled: false, tip: '读取系统启动项失败' }
  }
}

/**
 * 写入系统登录项。
 * 开发模式 / 不支持的平台只跳过系统写入（配置值仍会保存，打包后生效），不抛错；
 * 真正调用失败时抛错，让 settings:set 阻止写盘，避免界面显示「开」而系统里其实没生效。
 */
export function writeAutoLaunch(enabled: boolean): void {
  if (unsupportedReason()) return

  // Windows / macOS 都只需要 openAtLogin；
  // macOS 默认的 mainAppService 就是正常显示窗口，不再需要旧的 openAsHidden。
  app.setLoginItemSettings({ openAtLogin: enabled })
}
