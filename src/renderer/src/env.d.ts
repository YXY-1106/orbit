/// <reference types="vite/client" />

// 构建期注入的常量（见 electron.vite.config.ts 的 define）
// 版本号取自 package.json，构建日期取自打包当天
declare const __APP_VERSION__: string
declare const __BUILD_DATE__: string

// 让 TS 认识 .vue 单文件组件
declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>
  export default component
}
