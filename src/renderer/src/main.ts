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

// 先挂载再读布局：settings.get 可能被忙碌的主进程卡住几秒，
// 等它返回才挂载的话，启动加载动画根本没机会显示。
// 布局值读到后会响应式修正，代价最多是侧栏宽度跳一帧。
void loadLayout()
createApp(App).mount('#app')
// 全站提示框要在 app 挂载后再装：它会往 body 追加浮层
installTooltip()
// 倒数日备注提示框走主进程的独立小窗口，不复用全站 .tip
installCountdownNoteTip()
