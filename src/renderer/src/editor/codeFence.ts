/**
 * 改围栏语言标识：只替换开围栏那一行，正文和闭合围栏一个字都不碰。
 * 实时预览（有 from 偏移）和分屏阅读（有 token.map 行号）都走这里。
 */

import type { EditorView } from '@codemirror/view'

/**
 * 参数 lineNumber：1 起的文档行号（开围栏所在行）。
 * 参数 lang：新的语言标识；空串表示去掉标识。
 * 围栏后面若还有别的写法（比如 `{.java}` 或标题），原样保留。
 */
export function changeFenceLanguage(view: EditorView, lineNumber: number, lang: string): void {
  if (!Number.isFinite(lineNumber) || lineNumber < 1 || lineNumber > view.state.doc.lines) return
  const line = view.state.doc.line(lineNumber)
  const match = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line.text)
  if (!match) return

  const [, indent, marker, info = ''] = match
  const tail = info.replace(/^\s*\S+/, '')
  const clean = String(lang ?? '').trim().toLowerCase()
  const next = `${indent}${marker}${clean ? ` ${clean}` : ''}${tail}`.trimEnd()
  if (next === line.text) return

  view.dispatch({ changes: { from: line.from, to: line.to, insert: next } })
}
