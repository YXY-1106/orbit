<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { goals, isChecked, toggleCheckin } from '../stores/goals'
import type { CheckinAlertPayload } from '../../../shared/types'

/**
 * 打卡提醒的确认浮层（右下角，像系统闹钟）。
 *
 * 触发来源有两条：
 * 1. 主进程系统通知被点击 → 唤起窗口并广播 goals:checkin-alert；
 * 2. 提醒设置里的「预览通知效果」→ 页面内派发 orbit:checkin-alert。
 *
 * 真正的到点提醒由主进程负责，所以即使窗口收进托盘也能弹出系统通知；
 * 这里只负责「用户看到了通知之后，勾选并确认打卡」这一步。
 */
const payload = ref<CheckinAlertPayload | null>(null)
/** 本次要打卡的目标 id */
const picked = ref<Set<string>>(new Set())

/** 这条提醒涉及的目标：all 是全部目标，否则是单个目标 */
const targets = computed(() => {
  const p = payload.value
  if (!p) return []
  if (p.scope === 'all') return goals.nodes.filter((n) => n.kind === 'goal')
  return goals.nodes.filter((n) => n.kind === 'goal' && n.id === p.scope)
})

const targetLabel = computed(() =>
  payload.value?.scope === 'all'
    ? '全部目标'
    : (targets.value[0]?.name ?? '目标')
)

/** 收到提醒：默认勾选今天还没打卡的目标 */
function receive(p: CheckinAlertPayload): void {
  payload.value = p
  const set = new Set<string>()
  for (const g of targets.value) {
    if (!isChecked(g.id)) set.add(g.id)
  }
  picked.value = set
}

function dismiss(): void {
  payload.value = null
}

function togglePick(id: string): void {
  const next = new Set(picked.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  picked.value = next
}

/** 立即打卡：只写入本次勾选且今天还没打卡的目标 */
async function confirm(): Promise<void> {
  const ids = [...picked.value]
  for (const id of ids) {
    if (!isChecked(id)) await toggleCheckin(id)
  }
  dismiss()
}

/** 稍后提醒：交给主进程定时，之后窗口收进托盘也照样发系统通知 */
function later(): void {
  if (!payload.value) return
  window.orbit.goals.snoozeAlert(payload.value, goals.reminders.snooze)
  dismiss()
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && payload.value) dismiss()
}

let offAlert: (() => void) | null = null

onMounted(() => {
  offAlert = window.orbit.goals.onCheckinAlert(receive)
  window.addEventListener('orbit:checkin-alert', onPreview)
  document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  offAlert?.()
  window.removeEventListener('orbit:checkin-alert', onPreview)
  document.removeEventListener('keydown', onKeydown)
})

/** 预览按钮派发的是 CustomEvent，detail 里带同样的载荷 */
function onPreview(e: Event): void {
  receive((e as CustomEvent<CheckinAlertPayload>).detail)
}
</script>

<template>
  <Teleport to="body">
    <Transition name="toast">
      <div v-if="payload" class="sys-toast" role="alertdialog" aria-label="打卡提醒">
        <div class="sys-head">
          <span class="sys-ico">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="8" cy="8" r="5.6" stroke="currentColor" stroke-width="1.3" />
              <path d="M8 5.2v3l2 1.3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
            </svg>
          </span>
          <span class="sys-app">Orbit · 打卡提醒</span>
          <span class="sys-time">{{ payload.time }}</span>
          <button class="sys-x" type="button" title="关闭" aria-label="关闭" @click="dismiss">✕</button>
        </div>

        <div class="sys-body">
          <div class="sys-title">该打卡了吗？</div>
          <div class="sys-desc">{{ targetLabel }} · 勾选后点「立即打卡」。</div>
          <div v-if="targets.length" class="sys-list">
            <div
              v-for="g in targets"
              :key="g.id"
              class="sys-li"
              :class="{ on: picked.has(g.id) }"
              @click="togglePick(g.id)"
            >
              <span class="bx" />
              <span class="nm">{{ g.name }}</span>
              <span v-if="isChecked(g.id)" class="done">已打卡</span>
            </div>
          </div>
          <div v-else class="sys-empty">当前工作区还没有目标。</div>
        </div>

        <div class="sys-foot">
          <button class="sbtn" type="button" @click="dismiss">忽略</button>
          <button class="sbtn" type="button" @click="later">稍后提醒</button>
          <button class="sbtn dark" type="button" @click="confirm">立即打卡</button>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.sys-toast {
  position: fixed;
  right: 22px;
  bottom: 22px;
  z-index: 9000;
  width: 384px;
  max-width: calc(100vw - 32px);
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 24px 64px rgba(10, 15, 22, 0.28);
  overflow: hidden;
}
.sys-head { display: flex; align-items: center; gap: 9px; padding: 12px 15px; border-bottom: 1px solid var(--line-soft); }
.sys-ico {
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
.sys-app { font-size: 11.5px; color: var(--ink-2); }
.sys-time { margin-left: auto; font-family: var(--font-mono); font-size: 10.5px; color: var(--ink-4); }
.sys-x {
  border: none;
  background: transparent;
  color: var(--ink-4);
  cursor: pointer;
  font-size: 13px;
  padding: 2px 5px;
  border-radius: 4px;
  line-height: 1;
}
.sys-x:hover { background: var(--line-soft); color: var(--ink); }

.sys-body { padding: 16px 16px 4px; max-height: 320px; overflow-y: auto; }
.sys-title { font-size: 16px; font-weight: 600; color: var(--ink); margin-bottom: 5px; }
.sys-desc { font-size: 12px; color: var(--ink-3); line-height: 1.55; }
.sys-list { margin-top: 13px; border: 1px solid var(--line); border-radius: 9px; overflow: hidden; }
.sys-li {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--line-soft);
  cursor: pointer;
  font-size: 13px;
  color: var(--ink-2);
}
.sys-li:last-child { border-bottom: none; }
.sys-li:hover { background: var(--hover); }
.sys-li .bx {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  border: 1.5px solid var(--line);
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.sys-li.on .bx { background: var(--ink); border-color: var(--ink); }
.sys-li.on .bx::after {
  content: '';
  width: 3.5px;
  height: 7px;
  border: solid var(--paper);
  border-width: 0 1.5px 1.5px 0;
  transform: rotate(45deg) translateY(-1px);
}
.sys-li .nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sys-li .done { font-size: 10px; color: var(--ink-4); flex-shrink: 0; }
.sys-empty { margin-top: 13px; font-size: 12px; color: var(--ink-4); padding: 12px 0; }

.sys-foot { display: flex; gap: 8px; padding: 12px 16px 16px; }
.sbtn {
  flex: 1;
  height: 34px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--paper);
  color: var(--ink-2);
  font-size: 12px;
  cursor: pointer;
}
.sbtn:hover { border-color: var(--ink-3); }
.sbtn.dark { background: var(--ink); border-color: var(--ink); color: var(--paper); }

.toast-enter-active, .toast-leave-active { transition: transform 0.3s cubic-bezier(0.2, 0.85, 0.2, 1), opacity 0.22s; }
.toast-enter-from, .toast-leave-to { transform: translateX(calc(100% + 40px)); opacity: 0; }
</style>
