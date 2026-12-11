/**
 * 代码块渲染选项。
 *
 * 分屏预览（markdownPipeline）与实时预览（livePreview）各自生成代码块 DOM，
 * 但必须遵守同一套配置。放在 editor 层而不是 composables 层，避免 editor →
 * composables → editor 的循环依赖；配置来源仍是工作区 config，由
 * applyWorkspaceConfig 统一推过来。
 */

import type { WorkspaceConfig } from '../../../shared/types'

export interface CodeBlockOptions {
  showLineNumbers: boolean
  /** highlight.js 语言标识；text 表示不高亮 */
  defaultLang: string
  indentWidth: number
  wrap: boolean
}

export const codeBlockOptions: CodeBlockOptions = {
  showLineNumbers: false,
  defaultLang: 'text',
  indentWidth: 2,
  wrap: true
}

/**
 * 每次配置变化 +1。CodeMirror 的 ViewPlugin 靠它判断「不是文档变了，而是设置变了」，
 * 从而在 dispatch({}) 这种空事务里也重建装饰。
 */
export let codeBlockOptionsVersion = 0

/** 代码块设置变化的订阅者：实时预览与分屏预览各自注册，配置保存后立即重渲染 */
const codeSettingsListeners = new Set<() => void>()

/** 由工作区配置更新选项；值已在主进程清洗过，这里只做同步 */
export function setCodeBlockOptions(config: WorkspaceConfig): void {
  const next = {
    showLineNumbers: config.codeShowLineNumbers,
    defaultLang: config.codeDefaultLang,
    indentWidth: config.codeIndentWidth,
    wrap: config.codeWrap
  }
  if (
    next.showLineNumbers === codeBlockOptions.showLineNumbers &&
    next.defaultLang === codeBlockOptions.defaultLang &&
    next.indentWidth === codeBlockOptions.indentWidth &&
    next.wrap === codeBlockOptions.wrap
  ) return
  Object.assign(codeBlockOptions, next)
  codeBlockOptionsVersion += 1
  // 实时预览插件不会「自己」检查版本：设置面板改完配置必须主动推它一把，否则要等下一次
  // 文档/选区事务，表现就是关掉设置后代码块还是旧样子，重新打开笔记才刷新。
  for (const notify of codeSettingsListeners) notify()
}

/** 订阅代码块设置变化；设置面板保存后用来强制刷新已打开的预览 */
export function onCodeSettingsChanged(notify: () => void): () => void {
  codeSettingsListeners.add(notify)
  return () => codeSettingsListeners.delete(notify)
}

/**
 * 生成行号列文本：1\n2\n3… 放在 <code> 之外，保证代码块里的文本节点
 * 与源码逐字一致——实时预览的点击定位就是按 code 内的文本偏移算的。
 */
export function lineNumbersText(code: string): string {
  const count = code.split('\n').length
  return Array.from({ length: count }, (_, i) => String(i + 1)).join('\n')
}
