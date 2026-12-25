import { app, BrowserWindow, ipcMain } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { UpdateInfo } from 'electron-updater'
import { loadSettings, saveSettings } from './settings'
import type { UpdateState } from '../shared/types'

/**
 * 在线自动更新（electron-updater + GitHub Releases）。
 *
 * 不需要自己的服务器：更新源就是 GitHub 仓库的正式 Release。
 * electron-updater 通过 releases.atom / releases/latest 读取最新 tag（不走 REST API，
 * 因此不受 GitHub API 未认证频率限制），再拉取 Release 附件里的 latest.yml 比对版本。
 *
 * 策略：
 * - 只有打包安装后的版本支持自动更新（开发模式没有 app-update.yml，也不该替换正在运行的代码）；
 * - autoDownload 设为 false，由我们在 update-available 里显式决定是否下载：
 *   用户「跳过此版本」时不再后台下载，也不随退出静默安装；
 * - 未跳过的版本后台静默下载，下好后只在主窗口弹一次非阻塞轻卡片，不抢焦点、不强制重启；
 * - 正常退出应用时也会自动安装已下载好的版本（autoInstallOnAppQuit）；
 * - 自动检查失败（断网、超时、对方 Release 缺 latest.yml）一律不弹窗打扰，只在设置页可见。
 */

const RELEASES_PAGE = 'https://github.com/YXY-1106/orbit/releases'
/** 启动后等 10 秒再查，避免和首屏加载、索引恢复抢网络 */
const FIRST_CHECK_DELAY_MS = 10_000
/** 之后每 6 小时查一次；查一次只拉几百字节的 atom 与 latest.yml，开销很小 */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

interface AutoUpdateOptions {
  /** 仅测试脚本用：允许在未打包的 electron . 环境下跑通更新流程 */
  allowInDev?: boolean
  /** 覆盖更新源地址（测试本地 feed / 镜像时用） */
  feedUrl?: string
  /** 立即重启安装前回调：主进程置 isQuitting，避免关窗被「最小化到托盘」拦下 */
  onBeforeQuit?: () => void
}

let state: UpdateState = {
  status: 'idle',
  currentVersion: app.getVersion(),
  latestVersion: null,
  releaseNotes: '',
  releaseDate: null,
  percent: 0,
  transferred: 0,
  total: 0,
  error: null,
  errorCode: null,
  releaseUrl: RELEASES_PAGE,
  checkedAt: null,
  supported: false
}

let initialized = false
let ipcRegistered = false
let opts: AutoUpdateOptions = {}
let downloadingPromise: Promise<void> | null = null
/** 用户明确点了「立即重启安装」：即使版本被标记跳过，显式安装请求也允许执行 */
let explicitInstallRequested = false
let timers: NodeJS.Timeout[] = []

/** electron-updater 默认日志对象走 debug 包，这里接到 console 方便打包版排查 */
const updaterLogger = {
  info: (msg?: unknown) => console.log('[auto-update]', msg ?? ''),
  warn: (msg?: unknown) => console.warn('[auto-update]', msg ?? ''),
  error: (msg?: unknown) => console.error('[auto-update]', msg ?? ''),
  debug: (msg?: unknown) => console.debug('[auto-update]', msg ?? '')
}

function broadcast(): void {
  const snapshot = { ...state }
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('update:state', snapshot)
  }
}

function setState(patch: Partial<UpdateState>): void {
  state = { ...state, ...patch }
  broadcast()
}

/** 把 GitHub 返回的 HTML 更新说明压成可读纯文本，直接给卡片 pre-line 渲染 */
function toPlainNotes(notes: UpdateInfo['releaseNotes']): string {
  const raw =
    typeof notes === 'string'
      ? notes
      : Array.isArray(notes)
        ? notes.map((n) => n.note ?? '').filter(Boolean).join('\n\n')
        : ''
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/li>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 把 electron-updater 的长堆栈错误压成一句人能看懂的话，并保留 code 给界面判断兜底入口 */
function explainError(err: unknown): { message: string; code: string | null } {
  const e = err as { message?: unknown; code?: unknown } | null
  const code = typeof e?.code === 'string' ? e.code : null
  const raw = typeof e?.message === 'string' ? e.message : String(err ?? '')

  if (
    code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' ||
    code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' ||
    /latest\.yml.*(404|not found)|Cannot find latest\.yml/i.test(raw)
  ) {
    return {
      code,
      message: '最新版本尚未附带自动更新文件（latest.yml），可前往发布页手动下载安装包。'
    }
  }
  if (code === 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND') {
    return { code, message: 'GitHub 上还没有已发布的正式版本。' }
  }
  if (/net::|ETIMEDOUT|ENOTFOUND|ECONNRESET|ECONNREFUSED|ERR_CONNECTION|socket hang up/i.test(raw)) {
    return { code, message: '网络连接失败，请检查网络后重试。' }
  }
  if (/sha512|checksum/i.test(raw)) {
    return { code, message: '下载文件校验失败，请重试或前往发布页手动下载。' }
  }
  const firstLine = raw.split('\n')[0]?.trim() ?? ''
  return {
    code,
    message: firstLine ? `更新检查未完成：${firstLine.slice(0, 120)}` : '检查更新失败，请稍后重试。'
  }
}

function handleFailure(err: unknown): void {
  // 用户主动跳过过的版本后台下载失败同样静默记录，交给设置页展示
  const { message, code } = explainError(err)
  setState({
    status: 'error',
    error: message,
    errorCode: code,
    checkedAt: new Date().toISOString()
  })
}

function startDownload(): Promise<void> {
  if (downloadingPromise) return downloadingPromise
  if (state.status === 'downloaded') return Promise.resolve()
  setState({ status: 'downloading', error: null, errorCode: null })
  downloadingPromise = autoUpdater
    .downloadUpdate()
    .then(() => undefined)
    .catch((err) => {
      handleFailure(err)
    })
    .finally(() => {
      downloadingPromise = null
    })
  return downloadingPromise
}

export function getUpdateState(): UpdateState {
  return { ...state }
}

/**
 * 触发一次检查。
 * 自动检查失败不弹窗；手动检查的结果由设置页读取返回的 state 直接反馈。
 */
export function checkForUpdate(_manual = false): Promise<UpdateState> {
  if (!state.supported) {
    setState({
      status: 'error',
      error: '开发模式不支持在线更新，请使用打包安装后的版本测试。',
      errorCode: 'DEV_MODE'
    })
    return Promise.resolve(getUpdateState())
  }
  if (state.status === 'checking' || downloadingPromise) return Promise.resolve(getUpdateState())

  setState({ status: 'checking', error: null, errorCode: null })
  return autoUpdater
    .checkForUpdates()
    .then(() => getUpdateState())
    .catch((err) => {
      // electron-updater 多数失败会同时发 error 事件，这里只兜「还在 checking 没收到事件」的情况
      if (state.status === 'checking') handleFailure(err)
      return getUpdateState()
    })
}

function bindUpdaterEvents(): void {
  autoUpdater.on('checking-for-update', () => {
    if (state.status !== 'downloading') setState({ status: 'checking' })
  })

  autoUpdater.on('update-available', (info: UpdateInfo) => {
    const skipped = info.version === loadSettings().update.skippedVersion
    setState({
      status: 'available',
      latestVersion: info.version,
      releaseNotes: toPlainNotes(info.releaseNotes),
      releaseDate: info.releaseDate ?? null,
      percent: 0,
      transferred: 0,
      total: 0,
      error: null,
      errorCode: null
    })
    // 跳过的版本只把状态留到设置页；手动点「检查更新」看到它时也不强行下载
    if (skipped) return
    void startDownload()
  })

  autoUpdater.on('download-progress', (p) => {
    setState({
      status: 'downloading',
      percent: Math.max(0, Math.min(100, Math.round(p.percent))),
      transferred: p.transferred ?? 0,
      total: p.total ?? 0
    })
  })

  autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
    setState({
      status: 'downloaded',
      latestVersion: info.version,
      releaseNotes: state.releaseNotes || toPlainNotes(info.releaseNotes),
      percent: 100,
      error: null,
      errorCode: null,
      checkedAt: new Date().toISOString()
    })
  })

  autoUpdater.on('update-not-available', (info: UpdateInfo) => {
    setState({
      status: 'not-available',
      latestVersion: info.version,
      percent: 0,
      error: null,
      errorCode: null,
      checkedAt: new Date().toISOString()
    })
  })

  autoUpdater.on('error', (err) => {
    console.warn('[auto-update] error:', err)
    handleFailure(err)
  })
}

function scheduleChecks(): void {
  for (const t of timers) clearTimeout(t)
  timers = []
  if (!state.supported || !loadSettings().update.autoCheck) return

  timers.push(
    setTimeout(() => {
      if (loadSettings().update.autoCheck) void checkForUpdate(false)
      timers.push(setInterval(() => {
        if (loadSettings().update.autoCheck) void checkForUpdate(false)
      }, CHECK_INTERVAL_MS))
    }, FIRST_CHECK_DELAY_MS)
  )
  // 定时器不能拖住进程退出（虽然 unref 只对纯 Node 有效，这里显式调用防万一）
  for (const t of timers) (t as unknown as { unref?: () => void }).unref?.()
}

/** 设置页改了 update.autoCheck / skippedVersion 后同步调度 */
export function applyUpdateSettings(): void {
  if (!initialized) return
  scheduleChecks()
}

/** 立即重启并静默安装已下载的新版本 */
export function installDownloadedUpdate(): void {
  if (state.status !== 'downloaded') return
  explicitInstallRequested = true
  opts.onBeforeQuit?.()
  // 先给 IPC 回包和窗口 beforeunload（会话位置同步落盘）留出时间，再退出拉起安装器
  setTimeout(() => {
    // isSilent=true：NSIS 静默安装，不弹安装向导；isForceRunAfter=true：装完自动启动新版本
    autoUpdater.quitAndInstall(true, true)
  }, 150)
}

export async function skipCurrentVersion(): Promise<UpdateState> {
  const v = state.latestVersion
  if (v) {
    const cur = loadSettings().update
    await saveSettings({ update: { ...cur, skippedVersion: v } })
  }
  return getUpdateState()
}

export function registerUpdateIpc(): void {
  if (ipcRegistered) return
  ipcRegistered = true

  ipcMain.handle('update:getState', () => getUpdateState())
  ipcMain.handle('update:check', () => checkForUpdate(true))
  ipcMain.handle('update:download', async () => {
    // 在设置页手动点下载跳过版本 = 明确想要这个版本，解除跳过
    if (loadSettings().update.skippedVersion) {
      const cur = loadSettings().update
      await saveSettings({ update: { ...cur, skippedVersion: null } })
    }
    await startDownload()
    return getUpdateState()
  })
  ipcMain.handle('update:install', () => installDownloadedUpdate())
  ipcMain.handle('update:skip', () => skipCurrentVersion())
}

export function initAutoUpdate(options: AutoUpdateOptions = {}): void {
  if (initialized) return
  initialized = true
  opts = options

  const supported = app.isPackaged || options.allowInDev === true
  state = { ...state, currentVersion: app.getVersion(), supported }

  autoUpdater.autoDownload = false
  // 始终保持 true，让 electron-updater 在下载完成时一定挂上退出钩子（onQuit 每次退出都会重查这个开关），
  // 而「跳过版本不安装」通过下面包装 install() 按 settings.json 里的 skippedVersion 实时判断。
  autoUpdater.autoInstallOnAppQuit = true
  // install 声明在受保护的 BaseUpdater 上，类型层面暴露成最小接口以便包装
  const installable = autoUpdater as unknown as {
    install: (isSilent?: boolean, isForceRunAfter?: boolean) => boolean
  }
  const rawInstall = installable.install.bind(installable)
  installable.install = (isSilent = false, isForceRunAfter = false): boolean => {
    const skipped = loadSettings().update.skippedVersion
    if (!explicitInstallRequested && skipped && skipped === state.latestVersion) {
      updaterLogger.info(`版本 v${skipped} 已被用户跳过，退出时不自动安装`)
      return false
    }
    return rawInstall(isSilent, isForceRunAfter)
  }
  autoUpdater.allowPrerelease = false
  autoUpdater.allowDowngrade = false
  autoUpdater.logger = updaterLogger

  if (options.allowInDev) autoUpdater.forceDevUpdateConfig = true
  if (options.feedUrl) {
    autoUpdater.setFeedURL({ provider: 'generic', url: options.feedUrl })
  }

  if (!supported) {
    // 开发模式不挂监听，设置页只会拿到 DEV_MODE 提示
    registerUpdateIpc()
    return
  }

  bindUpdaterEvents()
  registerUpdateIpc()
  scheduleChecks()
}
