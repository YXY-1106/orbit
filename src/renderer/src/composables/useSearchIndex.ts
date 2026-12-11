import { reactive } from 'vue'

/**
 * 主进程全文索引的就绪状态。
 *
 * 索引改成后台分片构建后，启动头几秒搜索与反链会返回空。渲染层用这份单例统一
 * 订阅就绪广播：搜索面板和笔记页读同一个状态，不需要各自 invoke 一次 status。
 */
export const searchIndex = reactive({
  ready: false
})

let offReady: (() => void) | null = null

/** 在应用挂载后调用一次：先取当前状态，再订阅后续变化 */
export async function startSearchIndexTracking(): Promise<void> {
  if (offReady) return
  // 查询回包可能晚于广播到达：只有还没收到过广播时，才用查询结果兜底初始值
  let received = false
  offReady = window.orbit.search.onReady((ready) => {
    received = true
    searchIndex.ready = ready
  })
  try {
    const ready = await window.orbit.search.status()
    if (!received) searchIndex.ready = ready
  } catch {
    if (!received) searchIndex.ready = false
  }
}

/** 卸载时退订，避免窗口复用时叠加监听 */
export function stopSearchIndexTracking(): void {
  offReady?.()
  offReady = null
}
