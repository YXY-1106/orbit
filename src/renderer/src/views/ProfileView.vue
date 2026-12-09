<script setup lang="ts">
import { pm } from '../stores/pomodoro'

/**
 * M1 占位。个人资料将保存在工作区根目录的 profile.md，
 * 与笔记同为可读写的纯文本，不写进应用私有配置。
 */
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>个人主页</h1>
      <p>M4 阶段补齐。资料会存成工作区根目录的 profile.md，用任何编辑器都能直接改。</p>
    </div>

    <div class="card">
      <div class="row-item">
        <span class="k">昵称</span>
        <span class="v">杨长老</span>
      </div>
      <div class="row-item">
        <span class="k">一句话简介</span>
        <span class="v">在职 Java 程序员，自考本科备考中。</span>
      </div>
      <div class="row-item">
        <span class="k">当前目标</span>
        <span class="v">2027 年通过自考本科全部课程</span>
      </div>
      <div class="row-item">
        <span class="k">累计番茄</span>
        <span class="v mono">{{ pm.records.length }} 个</span>
      </div>
      <div class="row-item">
        <span class="k">存放位置</span>
        <span class="v mono">工作区 / profile.md</span>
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

.mono {
  font-family: var(--font-mono);
  font-size: 12px;
}
</style>
