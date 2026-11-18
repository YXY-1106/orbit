import { contextBridge, ipcRenderer } from 'electron'

export type CloseBehavior = 'minimize' | 'quit'

export interface AppSettings {
  closeBehavior: CloseBehavior
  sidebarCollapsed: boolean
}

/**
 * 渲染进程能调用的全部能力都在这里，是一条白名单。
 * 渲染进程拿不到 Node 与 fs，想碰文件必须由主进程代理。
 */
const api = {
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: (): Promise<boolean> => ipcRenderer.invoke('window:toggleMaximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    getState: (): Promise<{ maximized: boolean; margin: number }> =>
      ipcRenderer.invoke('window:getState'),

    /**
     * 订阅最大化状态变化。返回取消订阅函数。
     * 主进程自己维护状态，因为透明窗口的 isMaximized() 不可信。
     */
    onMaximizedChanged: (cb: (maximized: boolean) => void): (() => void) => {
      const handler = (_e: unknown, maximized: boolean) => cb(maximized)
      ipcRenderer.on('window:maximized-changed', handler)
      return () => ipcRenderer.removeListener('window:maximized-changed', handler)
    }
  },

  settings: {
    get: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
    set: (patch: Partial<AppSettings>): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:set', patch),
    path: (): Promise<string> => ipcRenderer.invoke('settings:path'),
    onChanged: (cb: (s: AppSettings) => void): (() => void) => {
      const handler = (_e: unknown, s: AppSettings) => cb(s)
      ipcRenderer.on('settings:changed', handler)
      return () => ipcRenderer.removeListener('settings:changed', handler)
    }
  },

  app: {
    quit: (): Promise<void> => ipcRenderer.invoke('app:quit')
  }
}

contextBridge.exposeInMainWorld('orbit', api)

export type OrbitApi = typeof api
