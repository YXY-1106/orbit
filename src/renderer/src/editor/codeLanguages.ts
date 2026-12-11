/**
 * 代码块语言清单。
 *
 * 语言标识有两个来源：围栏上的 ```lang，和设置里的「默认语言」。
 * 统一在这里做别名归一与显示名映射，实时预览 / 分屏阅读 / 语言选择浮层
 * 看到的才是同一套语言，不再出现「写 js、显示 JavaScript、高亮按 javascript」的混乱。
 */

import hljs from 'highlight.js/lib/common'

export interface CodeLanguageOption {
  /** 写回围栏的标识 */
  id: string
  /** 语言按钮上显示的文字 */
  label: string
  /** 搜索用关键词：id + highlight.js 别名 */
  keywords: string
}

const DISPLAY: Record<string, string> = {
  text: '纯文本',
  plaintext: '纯文本',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  python: 'Python',
  'python-repl': 'Python REPL',
  java: 'Java',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  go: 'Go',
  rust: 'Rust',
  php: 'PHP',
  'php-template': 'PHP 模板',
  ruby: 'Ruby',
  swift: 'Swift',
  kotlin: 'Kotlin',
  objectivec: 'Objective-C',
  sql: 'SQL',
  xml: 'XML',
  html: 'HTML',
  css: 'CSS',
  scss: 'SCSS',
  less: 'Less',
  json: 'JSON',
  yaml: 'YAML',
  ini: 'INI / TOML',
  markdown: 'Markdown',
  bash: 'Bash',
  shell: 'Shell',
  makefile: 'Makefile',
  diff: 'Diff',
  perl: 'Perl',
  r: 'R',
  lua: 'Lua',
  vbnet: 'VB.NET',
  graphql: 'GraphQL',
  wasm: 'WebAssembly'
}

/** 常用别名 → 写回围栏的标识；没列到的交给 highlight.js 自己认 */
const ALIAS: Record<string, string> = {
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  cs: 'csharp',
  'c#': 'csharp',
  golang: 'go',
  rs: 'rust',
  rb: 'ruby',
  kt: 'kotlin',
  yml: 'yaml',
  md: 'markdown',
  htm: 'html',
  xhtml: 'xml',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  ps1: 'powershell',
  docker: 'dockerfile'
}

/** 选择框里排前面的常用语言；其余按 highlight.js 注册顺序接在后面 */
const TOP = [
  'text', 'javascript', 'typescript', 'python', 'java', 'cpp', 'csharp', 'go',
  'rust', 'sql', 'html', 'css', 'json', 'yaml', 'bash', 'markdown', 'xml'
]

function buildOptions(): CodeLanguageOption[] {
  const ids = new Set(hljs.listLanguages())
  ids.add('text')
  ids.add('html')
  const all = Array.from(ids)
  all.sort((a, b) => {
    const ai = TOP.indexOf(a)
    const bi = TOP.indexOf(b)
    if (ai !== -1 || bi !== -1) return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi)
    return a.localeCompare(b)
  })
  return all.map((id) => {
    const aliases = hljs.getLanguage(id)?.aliases ?? []
    return {
      id,
      label: DISPLAY[id] ?? id.toUpperCase(),
      keywords: [id, ...aliases].join(' ')
    }
  })
}

export const codeLanguages: CodeLanguageOption[] = buildOptions()

/** 把用户写的语言标识归一成选择框里的 id：js → javascript，空串保持空串 */
export function normalizeLang(raw: string): string {
  const id = String(raw ?? '').trim().toLowerCase()
  if (!id) return ''
  return ALIAS[id] ?? id
}

/** 语言按钮上的文字 */
export function langLabel(raw: string): string {
  const id = normalizeLang(raw)
  if (!id) return '纯文本'
  return DISPLAY[id] ?? id.toUpperCase()
}

/** 是否交给 highlight.js 着色（text 走纯文本，不需要高亮） */
export function isHighlightable(raw: string): boolean {
  const id = normalizeLang(raw)
  if (!id || id === 'text' || id === 'plaintext') return false
  return Boolean(hljs.getLanguage(id))
}
