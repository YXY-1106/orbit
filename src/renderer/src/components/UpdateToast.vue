<script setup lang="ts">
import { ref } from 'vue'
import {
  dismissUpdateToast,
  initAppUpdate,
  shouldShowUpdateToast,
  skipUpdateVersion,
  updateState
} from '../composables/useAppUpdate'
import { flushSessionSync } from '../composables/useSession'
import { flushPersist as flushTasksPersist } from '../stores/tasks'
import { flushPomodoro } from '../stores/pomodoro'

/**
 * 新版本「已下载就绪」的角落轻提醒（主窗口右上角，标题栏下方）。
 *
 * 只在下载完成后出现一次，不抢焦点、不挡输入；用户点「稍后」或 ✕ 收起本次弹卡，
 * 之后正常退出 Orbit 时 electron-updater 仍会自动完成静默安装。
 */
initAppUpdate()

const installing = ref(false)
const showAllNotes = ref(false)

async function restartNow(): Promise<void> {
  if (installing.value) return
  installing.value = true
  // 退出前把会话位置、清单防抖写入、番茄钟状态一次性落盘，不等 beforeunload
  try {
    flushSessionSync()
    flushPomodoro()
    await flushTasksPersist()
  } catch {
    // 落盘异常不应挡住更新安装，主进程关窗流程还会再兜一次
  }
  await window.orbit.update.install()
}
</script>

<template>
  <Transition name="upd">
    <div v-if="shouldShowUpdateToast" class="upd-toast" role="status">
      <div class="upd-head">
        <span class="upd-ico" aria-hidden="true">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <path d="M8 12.5v-9M4.5 7L8 3.5 11.5 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
            <path d="M3 13.2h10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
          </svg>
        </span>
        <span class="upd-app">Orbit 在线更新</span>
        <span class="upd-ver">v{{ updateState.latestVersion }}</span>
        <button class="upd-x" aria-label="稍后提醒" title="稍后提醒" @click="dismissUpdateToast">✕</button>
      </div>

      <div class="upd-body">
        <div class="upd-title">新版本已准备好，重启即可使用</div>
        <div class="upd-desc">
          已自动下载完成，当前版本 v{{ updateState.currentVersion }}。直接退出应用时也会自动安装。
        </div>

        <div v-if="updateState.releaseNotes" class="upd-notes">
          <div class="upd-notes-label" @click="showAllNotes = !showAllNotes">
            更新内容
            <span class="upd-fold">{{ showAllNotes ? '收起' : '展开' }}</span>
          </div>
          <div class="upd-notes-text" :class="{ full: showAllNotes }">{{ updateState.releaseNotes }}</div>
        </div>
      </div>

      <div class="upd-foot">
        <button class="upd-btn dark" :disabled="installing" @click="restartNow">
          {{ installing ? '正在重启…' : '立即重启安装' }}
        </button>
        <button class="upd-btn" :disabled="installing" @click="dismissUpdateToast">稍后</button>
      </div>
      <div class="upd-skip">
        <button class="upd-link" :disabled="installing" @click="skipUpdateVersion">跳过此版本</button>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.upd-toast {
  position: fixed;
  right: 20px;
  top: calc(var(--titlebar-h, 44px) + 12px);
  z-index: 8995;
  width: 360px;
  max-width: calc(100vw - 32px);
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 20px 56px rgba(10, 15, 22, 0.22);
  overflow: hidden;
}

.upd-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 11px 13px 10px 14px;
  border-bottom: 1px solid var(--line-soft);
}
.upd-ico {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--ink);
  color: var(--paper);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.upd-app {
  font-size: 12px;
  color: var(--ink-2);
}
.upd-ver {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 10px;
  background: var(--hover);
  border: 1px solid var(--line-soft);
  color: var(--ink);
}
.upd-x {
  margin-left: auto;
  border: none;
  background: transparent;
  color: var(--ink-4);
  cursor: pointer;
  font-size: 13px;
  padding: 2px 5px;
  border-radius: 4px;
  line-height: 1;
}
.upd-x:hover {
  background: var(--line-soft);
  color: var(--ink);
}

.upd-body {
  padding: 12px 15px 4px;
}
.upd-title {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--ink);
}
.upd-desc {
  margin-top: 5px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--ink-3);
}
.upd-notes {
  margin-top: 10px;
  border: 1px solid var(--line-soft);
  border-radius: 8px;
  background: var(--hover);
  overflow: hidden;
}
.upd-notes-label {
  display: flex;
  justify-content: space-between;
  padding: 6px 10px;
  font-size: 11px;
  color: var(--ink-3);
  cursor: pointer;
  user-select: none;
}
.upd-fold {
  color: var(--ink-2);
}
.upd-notes-text {
  max-height: 92px;
  overflow-y: auto;
  padding: 0 10px 8px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--ink-2);
  white-space: pre-line;
  word-break: break-word;
}
.upd-notes-text.full {
  max-height: 240px;
}

.upd-foot {
  display: flex;
  gap: 8px;
  padding: 12px 15px 8px;
}
.upd-btn {
  flex: 1;
  height: 33px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--paper);
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: 12px;
  cursor: pointer;
  transition: border-color 0.14s, opacity 0.14s;
}
.upd-btn:hover {
  border-color: var(--ink-3);
  color: var(--ink);
}
.upd-btn.dark {
  flex: 1.6;
  background: var(--ink);
  border-color: var(--ink);
  color: var(--paper);
}
.upd-btn.dark:hover {
  opacity: 0.88;
  color: var(--paper);
}
.upd-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.upd-skip {
  display: flex;
  justify-content: center;
  padding-bottom: 10px;
}
.upd-link {
  border: none;
  background: transparent;
  font-family: var(--font-sans);
  font-size: 11.5px;
  color: var(--ink-4);
  cursor: pointer;
  padding: 3px 8px;
  border-radius: 4px;
}
.upd-link:hover {
  color: var(--ink-2);
  background: var(--hover);
}

.upd-enter-active,
.upd-leave-active {
  transition: transform 0.26s cubic-bezier(0.2, 0.85, 0.2, 1), opacity 0.2s;
}
.upd-enter-from,
.upd-leave-to {
  transform: translateY(-10px);
  opacity: 0;
}
</style>
