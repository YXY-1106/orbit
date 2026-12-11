import hljsCss from 'highlight.js/styles/github.css?inline'

/**
 * 导出 PDF 用的独立 HTML 组装。
 *
 * 为什么走"独立 HTML + 隐藏窗口打印"而不是直接截屏或打印主窗口：
 * 主窗口带侧栏、标题栏和透明边框，打出来是一张应用截图；
 * 独立文档只有正文，页边距、分页、字体都由我们控制。
 * 图片仍然用 orbit-asset://（主进程注册的协议在打印窗口里同样可用），
 * 所以不需要把图片转 base64。
 */

/** 打印稿排版：A4 正文宽度、中文行高、代码/表格/引用/提示块样式 */
const PRINT_CSS = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 0;
  font-family: "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
  font-size: 14px;
  line-height: 1.85;
  color: #0a0f16;
  background: #ffffff;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}
main { max-width: 720px; margin: 0 auto; padding: 8px 0 40px; }
h1, h2, h3, h4, h5, h6 { line-height: 1.4; margin: 1.4em 0 .6em; page-break-after: avoid; }
h1 { font-size: 26px; }
h2 { font-size: 21px; border-bottom: 1px solid #eee; padding-bottom: 6px; }
h3 { font-size: 17px; }
p, ul, ol, blockquote, pre, table { margin: 0 0 14px; }
ul, ol { padding-left: 22px; }
li { margin: 3px 0; }
a { color: #0a0f16; text-decoration: underline; text-underline-offset: 3px; }
img { max-width: 100%; height: auto; border-radius: 6px; page-break-inside: avoid; }
hr { border: none; border-top: 1px solid #e4e7eb; margin: 22px 0; }
blockquote {
  margin: 0 0 14px;
  padding: 2px 0 2px 14px;
  border-left: 2px solid #d8dde3;
  color: #4e5a6b;
}
code {
  font-family: "Cascadia Code", "JetBrains Mono", Consolas, monospace;
  font-size: 12.5px;
  background: #f0f2f5;
  padding: 1px 5px;
  border-radius: 4px;
}
pre {
  background: #f7f8fa;
  border: 1px solid #e4e7eb;
  border-radius: 8px;
  padding: 12px 14px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  page-break-inside: avoid;
}
pre code { background: transparent; padding: 0; }
table { border-collapse: collapse; width: 100%; font-size: 13px; }
th, td { border: 1px solid #e4e7eb; padding: 6px 10px; text-align: left; }
th { background: #f7f8fa; font-weight: 600; }
mark { background: #e9edf1; border-radius: 3px; padding: 0 2px; }
u, ins { text-decoration: underline; }
sup { font-size: 0.75em; vertical-align: super; }
sub { font-size: 0.75em; vertical-align: sub; }
/* 导出稿不显示代码块的交互元素（语言按钮 / 复制 / 右下角校验小球） */
.md-code-head,
.md-code-check { display: none !important; }
.md-mermaid { text-align: center; margin: 14px 0; page-break-inside: avoid; }
.md-mermaid svg { max-width: 100%; height: auto; }
.md-callout {
  margin: 14px 0;
  padding: 10px 14px;
  border-left: 3px solid #6b9bd2;
  background: #f2f7fc;
  border-radius: 0 6px 6px 0;
  page-break-inside: avoid;
}
.md-callout-tip, .md-callout-success { border-left-color: #4f9c72; background: #f1f9f4; }
.md-callout-warning, .md-callout-caution { border-left-color: #d8a53a; background: #fdf8ec; }
.md-callout-danger, .md-callout-error, .md-callout-bug { border-left-color: #cf6b6b; background: #fdf1f1; }
.md-callout blockquote { border: 0; padding: 0; margin: 0; color: inherit; }
.md-tag {
  display: inline-block;
  padding: 0 6px;
  border: 1px solid #e4e7eb;
  border-radius: 4px;
  background: #f7f8fa;
  font-size: 12px;
}
.task-list-item { list-style: none; margin-left: -18px; }
.footnotes { margin-top: 28px; padding-top: 12px; border-top: 1px solid #f0f2f5; font-size: 12.5px; color: #7e8a9d; }
.katex-display { margin: 12px 0; overflow-x: auto; }
`

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * 组装一份可打印的独立 HTML。
 * 参数 title：文档标题（写入 <title>，也是 PDF 的文件名来源）；
 * 参数 bodyHtml：已经渲染好、带 Mermaid SVG 的正文 HTML。
 */
export function buildPrintableHtml(title: string, bodyHtml: string): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN"><head><meta charset="utf-8" />',
    `<title>${escapeHtml(title)}</title>`,
    // highlight.js 的 token 配色跟应用里的预览保持一致
    `<style>${hljsCss}</style>`,
    `<style>${PRINT_CSS}</style>`,
    '</head><body>',
    `<main>${bodyHtml}</main>`,
    '</body></html>'
  ].join('\n')
}
