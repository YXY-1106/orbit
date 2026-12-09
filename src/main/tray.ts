import { app, Tray, Menu, BrowserWindow, nativeImage } from 'electron'
import path from 'path'

let tray: Tray | null = null

/**
 * 创建系统托盘图标。
 *
 * 图标路径：resources/tray-icon.png
 * 托盘菜单包含：
 * - 打开 Orbit（点击后恢复窗口并显示）
 * - 退出 Orbit（退出应用）
 */
export function createTray(): void {
  // 尝试从多个位置加载图标
  let iconPath = ''

  // 开发环境：从 resources 目录加载
  const devIconPath = path.join(__dirname, '../../resources/tray-icon.png')
  // 生产环境：从打包后的 resources 目录加载
  const prodIconPath = path.join(process.resourcesPath, 'tray-icon.png')

  if (devIconPath && require('fs').existsSync(devIconPath)) {
    iconPath = devIconPath
  } else if (prodIconPath && require('fs').existsSync(prodIconPath)) {
    iconPath = prodIconPath
  } else {
    console.warn('托盘图标未找到，跳过托盘创建')
    return
  }

  // 使用 nativeImage 加载图标
  const trayImage = nativeImage.createFromPath(iconPath)

  tray = new Tray(trayImage)
  console.log('Tray created:', tray)

  // 构建托盘菜单
  const contextMenu = Menu.buildFromTemplate([
    {
      label: '打开 Orbit',
      click: () => {
        console.log('打开 Orbit 被点击')
        const windows = BrowserWindow.getAllWindows()
        if (windows.length > 0) {
          const win = windows[0]
          if (win.isMinimized()) {
            win.restore()
          }
          win.focus()
        }
      }
    },
    { type: 'separator' as const },
    {
      label: '退出 Orbit',
      click: () => {
        console.log('退出 Orbit 被点击')
        // 退出应用
        app.quit()
      }
    }
  ])

  tray.setContextMenu(contextMenu)
  console.log('Menu set, contextMenu:', contextMenu)

  // 在 macOS 上设置工具提示
  if (process.platform === 'darwin') {
    // Electron 45 起 Tray 类型不再声明这个方法，运行时存在才调用
    ;(tray as unknown as { setHighlightMode?: (mode: string) => void }).setHighlightMode?.('always')
  }

  // 点击托盘图标恢复窗口（Windows/Linux）
  tray.on('click', () => {
    console.log('Tray clicked')
    const windows = BrowserWindow.getAllWindows()
    if (windows.length > 0) {
      const win = windows[0]
      if (win.isMinimized()) {
        win.restore()
      }
      win.focus()
    }
  })

  tray.on('right-click', () => {
    console.log('Tray right-clicked')
    tray?.popUpContextMenu(contextMenu)
  })
}

/**
 * 获取托盘实例（用于调试或后续操作）
 */
export function getTray(): Tray | null {
  return tray
}

/**
 * 销毁托盘（应用退出时）
 */
export function destroyTray(): void {
  if (tray) {
    tray.destroy()
    tray = null
  }
}
