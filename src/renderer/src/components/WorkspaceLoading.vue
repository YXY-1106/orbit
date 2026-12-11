<script setup lang="ts">
/**
 * 工作区加载遮罩。
 *
 * 打开应用 / 切换工作区时盖住整个应用卡片：主进程还在扫描目录，界面不该露出
 * 上一个工作区的空状态。放在应用卡片内部渲染，圆角与卡片一致。
 *
 * 动画只用设计令牌里的黑灰，深浅主题自动适配。
 */
defineProps<{
  title: string
  detail?: string
}>()
</script>

<template>
  <div class="workspace-loading" role="status" aria-live="polite">
    <div class="orbit-loader" aria-hidden="true">
      <span class="ring" />
      <span class="satellite" />
      <span class="core" />
    </div>
    <div class="title">{{ title }}</div>
    <div v-if="detail" class="detail" :title="detail">{{ detail }}</div>
    <div class="progress" aria-hidden="true"><span /></div>
  </div>
</template>

<style scoped>
.workspace-loading {
  position: absolute;
  inset: 0;
  z-index: 1000;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  border-radius: inherit;
  background: var(--paper);
  color: var(--ink);
  /* 加载期间吞掉所有点击，避免用户误触到还在旧状态里的按钮 */
  -webkit-app-region: no-drag;
}

.orbit-loader {
  position: relative;
  width: 46px;
  height: 46px;
  margin-bottom: 22px;
}

/* 轨道：大部分是浅灰，只有一段是深色，靠旋转制造前进感 */
.ring {
  position: absolute;
  inset: 0;
  border: 1.5px solid var(--line);
  border-top-color: var(--ink);
  border-radius: 50%;
  animation: ws-spin 1s linear infinite;
}

/* 卫星点：沿轨道慢一圈，与轨道不同步，视觉上更像"正在运转" */
.satellite {
  position: absolute;
  top: -3px;
  left: calc(50% - 3px);
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ink);
  transform-origin: 3px 26px;
  animation: ws-spin 2.6s cubic-bezier(0.45, 0.05, 0.55, 0.95) infinite;
}

.core {
  position: absolute;
  top: calc(50% - 2px);
  left: calc(50% - 2px);
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--ink-3);
}

.title {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.01em;
}

.detail {
  max-width: min(70vw, 460px);
  margin-top: 7px;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 不确定进度的细条：目录扫描拿不到百分比，用往复运动表示还在干活 */
.progress {
  position: relative;
  width: 180px;
  height: 2px;
  margin-top: 26px;
  border-radius: 2px;
  background: var(--line);
  overflow: hidden;
}

.progress span {
  position: absolute;
  inset: 0 auto 0 0;
  width: 40%;
  border-radius: 2px;
  background: var(--ink);
  animation: ws-progress 1.6s ease-in-out infinite;
}

@keyframes ws-spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes ws-progress {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(350%);
  }
}

/* 系统开启"减少动态效果"时放慢节奏，仍保留可见的加载反馈 */
@media (prefers-reduced-motion: reduce) {
  .ring,
  .satellite {
    animation-duration: 3s;
  }
  .progress span {
    animation-duration: 4s;
  }
}
</style>
