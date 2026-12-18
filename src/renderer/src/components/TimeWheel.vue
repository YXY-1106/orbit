<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

/**
 * 密码锁式时间选择器。
 *
 * 两个要点：
 * 1. 时 / 分两列滚轮，中间高亮带里的值就是选中值；滚动走浏览器原生惯性，
 *    一次滚轮可以快速划过好几个刻度，靠 scroll 事件同步中间值。
 * 2. 弹层 Teleport 到 body + position:fixed。留在原位会被 AppModal 的
 *    .body overflow:auto 裁掉，只露出半截滚轮。
 */
const props = defineProps<{
  modelValue: string
}>()
const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>()

const ITEM_H = 28
const POP_W = 168
const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'))
const minutes = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'))

const btn = ref<HTMLButtonElement | null>(null)
const pop = ref<HTMLElement | null>(null)
const open = ref(false)
const pos = ref({ left: 0, top: 0 })
const hourCol = ref<HTMLElement | null>(null)
const minCol = ref<HTMLElement | null>(null)
const hour = ref(8)
const minute = ref(30)

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function parse(value: string): [number, number] {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value || '')
  if (!m) return [8, 30]
  const h = Number(m[1])
  const min = Number(m[2])
  return h <= 23 && min <= 59 ? [h, min] : [8, 30]
}

/** 按按钮位置算弹层坐标；下方放不下就翻到按钮上方 */
function place(): void {
  const el = btn.value
  if (!el) return
  const r = el.getBoundingClientRect()
  const h = pop.value?.offsetHeight ?? 260
  const below = r.bottom + 6
  const flip = below + h > window.innerHeight - 8
  pos.value = {
    left: Math.max(8, Math.min(r.left, window.innerWidth - POP_W - 8)),
    top: flip ? Math.max(8, r.top - 6 - h) : below
  }
}

/** 把滚动位置对应的中间项同步成当前值 */
function syncCenter(unit: 'h' | 'm'): void {
  const col = unit === 'h' ? hourCol.value : minCol.value
  if (!col) return
  const count = unit === 'h' ? 24 : 60
  const index = Math.max(0, Math.min(count - 1, Math.round(col.scrollTop / ITEM_H)))
  if (unit === 'h') hour.value = index
  else minute.value = index
}

/** 打开时定位到已选时间，不能每次都从 00:00 开始 */
async function togglePop(): Promise<void> {
  if (open.value) {
    open.value = false
    return
  }
  ;[hour.value, minute.value] = parse(props.modelValue)
  open.value = true
  await nextTick()
  place()
  if (hourCol.value) hourCol.value.scrollTop = hour.value * ITEM_H
  if (minCol.value) minCol.value.scrollTop = minute.value * ITEM_H
}

/** 点击某个数字直接跳到它 */
function pick(unit: 'h' | 'm', index: number): void {
  const col = unit === 'h' ? hourCol.value : minCol.value
  if (col) col.scrollTop = index * ITEM_H
  syncCenter(unit)
}

function confirm(): void {
  emit('update:modelValue', `${pad(hour.value)}:${pad(minute.value)}`)
  open.value = false
}

/** 点弹层外面收起（不改值，等于取消） */
function onPointerDown(e: PointerEvent): void {
  if (!open.value) return
  const t = e.target as Node
  if (btn.value?.contains(t) || pop.value?.contains(t)) return
  open.value = false
}

/** 页面滚动时只重新定位，不收起：否则滚轮翻分钟会被误判成外部滚动 */
function onScroll(e: Event): void {
  if (!open.value) return
  if (pop.value?.contains(e.target as Node)) return
  place()
}

function onResize(): void {
  if (open.value) place()
}

onMounted(() => {
  document.addEventListener('pointerdown', onPointerDown)
  window.addEventListener('scroll', onScroll, true)
  window.addEventListener('resize', onResize)
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onPointerDown)
  window.removeEventListener('scroll', onScroll, true)
  window.removeEventListener('resize', onResize)
})

// 外部改了值（例如换目标重开弹窗）时同步草稿
watch(
  () => props.modelValue,
  (v) => {
    if (open.value) return
    ;[hour.value, minute.value] = parse(v)
  }
)
</script>

<template>
  <div class="tw">
    <button ref="btn" class="tw-btn" type="button" title="选择提醒时间" @click.stop="togglePop">
      <span class="tv">{{ modelValue }}</span>
      <span class="arw">▾</span>
    </button>

    <Teleport to="body">
      <div
        v-if="open"
        ref="pop"
        class="tw-pop"
        :style="{ left: `${pos.left}px`, top: `${pos.top}px` }"
        @click.stop
      >
        <div class="tw-head">
          <span>{{ pad(hour) }}</span>
          <span>:</span>
          <span>{{ pad(minute) }}</span>
        </div>
        <div class="tw-lbs"><span>时</span><span>分</span></div>
        <div class="tw-wheel">
          <div class="tw-band" />
          <div class="tw-cols">
            <div
              ref="hourCol"
              class="tw-nums"
              @scroll="syncCenter('h')"
            >
              <div class="tw-spacer" />
              <div
                v-for="(h, i) in hours"
                :key="h"
                class="tw-num"
                :class="{ sel: i === hour }"
                @click="pick('h', i)"
              >
                {{ h }}
              </div>
              <div class="tw-spacer" />
            </div>
            <div
              ref="minCol"
              class="tw-nums"
              @scroll="syncCenter('m')"
            >
              <div class="tw-spacer" />
              <div
                v-for="(m, i) in minutes"
                :key="m"
                class="tw-num"
                :class="{ sel: i === minute }"
                @click="pick('m', i)"
              >
                {{ m }}
              </div>
              <div class="tw-spacer" />
            </div>
          </div>
        </div>
        <button class="tw-ok" type="button" @click="confirm">确定</button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.tw { flex-shrink: 0; }

.tw-btn {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 10px;
  font-family: var(--font-mono);
  font-size: 14px;
  color: var(--ink);
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--paper);
  cursor: pointer;
}
.tw-btn:hover { border-color: var(--ink-3); }
.tw-btn .arw { font-family: var(--font-sans); font-size: 9px; color: var(--ink-4); }

.tw-pop {
  position: fixed;
  z-index: 360;
  width: 168px;
  padding: 10px 10px 8px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: 0 16px 40px rgba(10, 15, 22, 0.2);
}
.tw-head {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  font-family: var(--font-mono);
  font-size: 14px;
  color: var(--ink);
  padding-bottom: 8px;
  margin-bottom: 7px;
  border-bottom: 1px solid var(--line-soft);
}
.tw-lbs { display: flex; gap: 6px; margin-bottom: 3px; }
.tw-lbs span {
  flex: 1;
  text-align: center;
  font-size: 10px;
  color: var(--ink-4);
}

.tw-wheel { position: relative; }
.tw-band {
  position: absolute;
  left: 0;
  right: 0;
  top: 56px;
  height: 28px;
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  background: var(--hover);
  border-radius: 4px;
  pointer-events: none;
}
.tw-cols { display: flex; gap: 6px; position: relative; }
.tw-nums {
  flex: 1;
  min-width: 0;
  height: 140px;
  overflow-y: auto;
  scrollbar-width: none;
}
.tw-nums::-webkit-scrollbar { display: none; }
.tw-spacer { height: 56px; }
.tw-num {
  height: 28px;
  line-height: 28px;
  text-align: center;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--ink-4);
  cursor: pointer;
  user-select: none;
}
.tw-num:hover { color: var(--ink-2); }
.tw-num.sel { color: var(--ink); font-weight: 600; }

.tw-ok {
  width: 100%;
  height: 30px;
  margin-top: 8px;
  border: 1px solid var(--ink);
  border-radius: 7px;
  background: var(--ink);
  color: var(--paper);
  font-size: 11.5px;
  cursor: pointer;
}
</style>
