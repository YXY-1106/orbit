import type { OrbitApi } from './index'

// 把 preload 暴露的 API 挂到 window 上，让渲染进程有类型提示
declare global {
  interface Window {
    orbit: OrbitApi
  }
}

export {}
