<script setup lang="ts">
/**
 * M1 占位。设置项共 9 组，UI 已在设计稿中定稿，
 * 但每一项都要等对应功能落地后才能生效，因此分批接入。
 */
const groups = [
  { name: '通用', count: 5, version: 'M4' },
  { name: '外观', count: 4, version: 'M4' },
  { name: '编辑器', count: 8, version: 'M3' },
  { name: '文件与数据', count: 6, version: 'M2' },
  { name: '快捷键', count: 7, version: 'M4' },
  { name: '课程与复习', count: 3, version: 'v2.2' },
  { name: '窗口与小窗', count: 3, version: 'v3.0' },
  { name: 'AI 与外部工具', count: 2, version: 'v4.0' },
  { name: '关于', count: 4, version: 'M1' }
]
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>设置</h1>
      <p>只放「应用怎么运行」，不放「内容是什么」。内容归工作区的文件管。</p>
    </div>

    <div class="card">
      <div v-for="g in groups" :key="g.name" class="row-item">
        <span class="name">{{ g.name }}</span>
        <span class="count">{{ g.count }} 项</span>
        <span class="version">{{ g.version }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.name {
  flex: 1;
  font-size: 14px;
  font-weight: 500;
}

.count {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
}

.version {
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.06em;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--line-soft);
  color: var(--ink-4);
  min-width: 46px;
  text-align: center;
}
</style>
