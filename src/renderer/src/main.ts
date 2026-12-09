import { createApp } from 'vue'
import App from './App.vue'
import './styles/tokens.css'
// 清单 / 番茄钟模块：从 ui.html 1:1 搬运的样式与共用控件
import './styles/tasks.css'
import './styles/pomodoro.css'
import './styles/ui-controls.css'
// Markdown 块级样式：实时预览与分屏阅读共用一套
import './styles/markdown-blocks.css'
// 代码块高亮配色：只在 .hljs 类上生效，不会影响界面其它部分
import 'highlight.js/styles/github.css'
// 公式排版依赖 KaTeX 的样式表（含字体）
import 'katex/dist/katex.min.css'
import { installCountdownNoteTip, installTooltip } from './tooltip'
import { loadLayout } from './composables/useLayout'

// 面板宽度是首帧就要正确的：先读设置再挂载，挂载后再补会看到侧栏从默认宽度滑到用户宽度。
// loadLayout 内部已兜底，读失败也只是用默认值启动。
void loadLayout().finally(() => {
  createApp(App).mount('#app')
  // 全站提示框要在 app 挂载后再装：它会往 body 追加浮层
  installTooltip()
  // 倒数日备注提示框走主进程的独立小窗口，不复用全站 .tip
  installCountdownNoteTip()
})
