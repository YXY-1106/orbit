import { computed, reactive, ref } from 'vue'
import type { UpdateSettings, UpdateState } from '../../../shared/types'

/**
 * 在线更新状态单例：UpdateToast（全局轻卡片）、SideBar（设置按钮绿点）、
 * SettingsView（版本与数据）共用同一份响应式状态。
 *
 * 订阅挂在模块单例上、永不主动取消（整个渲染进程生命周期有效），
 * 避免设置弹窗打开/关闭时反复解绑导致漏掉下载完成事件。
 */
export const updateState = reactive<UpdateState>({
  status: 'idle',
  currentVersion: __APP_VERSION__,
  latestVersion: null,
  releaseNotes: '',
  releaseDate: null,
  percent: 0,
  transferred: 0,
  total: 0,
  error: null,
  errorCode: null,
  releaseUrl: 'https://github.com/YXY-1106/orbit/releases',
  checkedAt: null,
  supported: false
})

export const updateSettings = reactive<UpdateSettings>({
  autoCheck: true,
  skippedVersion: null
})

/** 用户点「稍后」关掉卡片后，本次运行内不再为同一版本自动弹出；设置页入口仍保留 */
const dismissedVersion = ref<string | null>(null)

let started = false

function applyState(s: UpdateState): void {
  Object.assign(updateState, s)
}

export function initAppUpdate(): void {
  if (started || typeof window === 'undefined' || !window.orbit?.update) return
  started = true

  window.orbit.update.onState(applyState)
  void window.orbit.update.getState().then(applyState)
  void window.orbit.settings.get().then((s) => {
    if (s.update) Object.assign(updateSettings, s.update)
  })
  window.orbit.settings.onChanged((s) => {
    if (s.update) Object.assign(updateSettings, s.update)
  })
}

/** 侧栏 / 设置导航上的绿点：有新版可下载或已就绪时亮起 */
export const hasUpdateBadge = computed(
  () =>
    updateState.status === 'downloaded' ||
    updateState.status === 'downloading' ||
    updateState.status === 'available'
)

/** 全局轻提醒卡片：只在「下载完成且没被用户关掉 / 跳过」时出现 */
export const shouldShowUpdateToast = computed(() => {
  if (updateState.status !== 'downloaded' || !updateState.latestVersion) return false
  if (dismissedVersion.value === updateState.latestVersion) return false
  if (updateSettings.skippedVersion === updateState.latestVersion) return false
  return true
})

export async function manualCheckUpdate(): Promise<UpdateState> {
  applyState(await window.orbit.update.check())
  return updateState
}

export async function startUpdateDownload(): Promise<void> {
  applyState(await window.orbit.update.download())
}

/** 「稍后」：收起本次运行的自动弹卡，下载好的更新仍会在正常退出时安装 */
export function dismissUpdateToast(): void {
  dismissedVersion.value = updateState.latestVersion
}

export async function skipUpdateVersion(): Promise<void> {
  applyState(await window.orbit.update.skip())
  dismissedVersion.value = updateState.latestVersion
}

export async function unskipUpdateVersion(): Promise<void> {
  const s = await window.orbit.settings.get()
  const next = await window.orbit.settings.set({
    update: { ...s.update, skippedVersion: null }
  })
  Object.assign(updateSettings, next.update)
}

export function openReleasePage(): void {
  void window.orbit.app.openExternal(updateState.releaseUrl)
}
