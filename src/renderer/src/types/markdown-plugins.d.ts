/**
 * 这两个 markdown-it 插件自身不带类型声明，这里补最小可用的声明，
 * 免得整个渲染管线被 any 或 @ts-ignore 污染。
 */
declare module 'markdown-it-task-lists' {
  import type MarkdownIt from 'markdown-it'

  interface TaskListOptions {
    /** 复选框是否可点击（预览里要只读，所以传 false） */
    enabled?: boolean
    /** 用 label 包裹，点击文字也能切换 */
    label?: boolean
    labelAfter?: boolean
    labelBefore?: boolean
  }

  const plugin: MarkdownIt.PluginWithOptions<TaskListOptions>
  export default plugin
}

declare module 'markdown-it-footnote' {
  import type MarkdownIt from 'markdown-it'

  const plugin: MarkdownIt.PluginSimple
  export default plugin
}
