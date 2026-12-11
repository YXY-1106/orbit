import { reactive } from 'vue'

/**
 * 工作区加载态。
 *
 * 打开应用 / 切换工作区时，主进程要扫描目录、读设置并重建索引，界面会停在空状态
 * 好几秒。这里集中管理"正在加载"标记，由 App.vue 的启动与打开流程负责开关，
 * 遮罩组件只负责显示，避免每个入口各写一份 ref 导致漏关。
 */
export const workspaceLoading = reactive({
  /** 应用一挂载就处于加载态，启动流程结束后再关闭 */
  active: true,
  /** 主文案，例如「正在打开工作区…」 */
  title: '正在打开工作区…',
  /** 副文案，通常是要打开的工作区名称或路径 */
  detail: ''
})

/** 开始加载；重复调用只会更新文案，不会叠加状态 */
export function beginWorkspaceLoading(title = '正在打开工作区…', detail = ''): void {
  workspaceLoading.active = true
  workspaceLoading.title = title
  workspaceLoading.detail = detail
}

/** 结束加载；幂等，异常路径的 finally 里可以放心调用 */
export function endWorkspaceLoading(): void {
  workspaceLoading.active = false
  workspaceLoading.detail = ''
}
