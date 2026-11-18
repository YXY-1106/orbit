<script setup lang="ts">
/**
 * M1 阶段的工作台只是骨架占位。
 * 真实的「最近笔记 / 今日快览 / 快速入口」要等 M2 文件树、M3 编辑器落地后才有数据来源。
 */
const milestones = [
  { name: 'M1 工程骨架与窗口壳', state: '进行中', detail: '窗口、侧栏、视图切换' },
  { name: 'M2 工作区与文件树', state: '待开始', detail: '选文件夹、真实目录、增删改' },
  { name: 'M3 编辑器与自动保存', state: '待开始', detail: 'CM6、并排预览、原子写' },
  { name: 'M4 搜索与设置', state: '待开始', detail: '中文分词、设置项、个人主页' }
]
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>工作台</h1>
      <p>v1.0 里程碑推进情况。这一页的真实内容会在 M2、M3 完成后替换。</p>
    </div>

    <div class="sec-title">v1.0 里程碑</div>

    <div class="card">
      <div v-for="m in milestones" :key="m.name" class="row-item">
        <span class="dot" :class="{ on: m.state === '进行中' }" />
        <span class="name">{{ m.name }}</span>
        <span class="detail">{{ m.detail }}</span>
        <span class="state" :class="{ on: m.state === '进行中' }">{{ m.state }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--line);
  flex-shrink: 0;
}

.dot.on {
  background: var(--ink);
}

.name {
  font-size: 14.5px;
  font-weight: 500;
  flex-shrink: 0;
  min-width: 200px;
}

.detail {
  flex: 1;
  font-size: 12px;
  color: var(--ink-3);
}

.state {
  font-size: 12px;
  color: var(--ink-3);
  font-family: var(--font-mono);
  letter-spacing: 0.04em;
}

.state.on {
  color: var(--ink);
  font-weight: 600;
}
</style>
