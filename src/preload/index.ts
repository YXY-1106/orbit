import { contextBridge, ipcRenderer } from 'electron'

/**
 * 渲染进程能调用的全部能力都在这里，是一条白名单。
 * 渲染进程拿不到 Node 与 fs，想碰文件必须由主进程代理。
 */
const api = {
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: (): Promise<boolean> => ipcRenderer.invoke('window:toggleMaximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke('window:isMaximized')
  }
}

contextBridge.exposeInMainWorld('orbit', api)

export type OrbitApi = typeof api
