<script setup lang="ts">
/**
 * M1 占位。笔记模块的三栏布局（文件树 / 编辑器 / 预览）
 * 在 M2、M3 落地，UI 已在 ui-notes-full.html 里定稿。
 */
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>笔记</h1>
      <p>
        计划在 M2 接入真实文件树，M3 接入 CodeMirror 6 编辑器与自动保存。
        界面形态已在设计稿中定稿。
      </p>
    </div>

    <div class="card">
      <div class="row-item">
        <span class="k">文件树</span>
        <span class="v">M2 · 读取工作区真实目录</span>
      </div>
      <div class="row-item">
        <span class="k">编辑器</span>
        <span class="v">M3 · CM6 源码 + 并排预览</span>
      </div>
      <div class="row-item">
        <span class="k">自动保存</span>
        <span class="v">M3 · 停顿 1 秒落盘，原子写</span>
      </div>
      <div class="row-item">
        <span class="k">全文搜索</span>
        <span class="v">M4 · 中文分词索引</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.k {
  width: 120px;
  flex-shrink: 0;
  font-size: 13.5px;
  color: var(--ink-3);
}

.v {
  font-size: 13.5px;
  color: var(--ink-2);
}
</style>
