/**
 * 代码块基础辅助：语法校验 + 常用片段。
 *
 * 目标不是做编译器，而是在写笔记时兜住最常见的手误：
 * 括号 / 引号没配对、Python 的控制行漏了冒号。片段也只放各语言最常用的几段，
 * 够「快速补一段骨架」就行，避免变成另一个 IDE。
 */

import { normalizeLang } from './codeLanguages'
import { codeBlockOptions } from './codeBlockOptions'

export interface CodeIssue {
  /** 1 起的行号 */
  line: number
  /** 1 起的列号 */
  column: number
  message: string
}

export interface CodeSnippet {
  /** 浮层里显示的短名 */
  label: string
  /** 浮层里的说明 */
  detail: string
  /** 实际插入的文本；`|` 表示插入后的光标位置 */
  text: string
}

const OPEN_TO_CLOSE: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
const CLOSE_TO_OPEN: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

/** 这些语言用 # 当行注释；Python 的 # 在字符串内部由字符串状态先挡掉 */
const HASH_COMMENT = new Set([
  'python', 'python-repl', 'bash', 'shell', 'ruby', 'yaml', 'toml',
  'ini', 'makefile', 'perl', 'r', 'dockerfile'
])
/** 这些语言允许三引号跨行，不做「行尾字符串未闭合」判断 */
const MULTILINE_STRING = new Set(['python', 'python-repl', 'ruby'])
const PYTHON = new Set(['python', 'python-repl'])
const PYTHON_BLOCK = /^\s*(if|elif|else|for|while|def|class|try|except|finally|with|match|case)\b/

/**
 * 基础语法校验。逐行扫描但保留跨行状态（块注释、未闭合括号），
 * 字符串和注释里的括号不算数，否则 `console.log(")")` 会被误报。
 */
export function checkCode(code: string, lang: string): CodeIssue[] {
  const id = normalizeLang(lang)
  const issues: CodeIssue[] = []
  const stack: Array<{ ch: string; line: number; column: number }> = []
  const lines = String(code ?? '').split('\n')
  let blockComment = false
  let quote: string | null = null
  let quoteAt = 0
  let escaped = false

  const stop = (): boolean => issues.length >= 8

  for (let li = 0; li < lines.length && !stop(); li++) {
    const line = lines[li]
    for (let ci = 0; ci < line.length; ci++) {
      const ch = line[ci]
      const next = line[ci + 1]

      if (quote) {
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === quote) {
          quote = null
        }
        continue
      }
      if (blockComment) {
        if (ch === '*' && next === '/') {
          blockComment = false
          ci++
        }
        continue
      }
      if (ch === '/' && next === '*') {
        blockComment = true
        ci++
        continue
      }
      if (ch === '/' && next === '/') break
      if (HASH_COMMENT.has(id) && ch === '#') break

      if (ch === '"' || ch === "'" || (!MULTILINE_STRING.has(id) && ch === '`')) {
        quote = ch
        quoteAt = ci + 1
        escaped = false
        continue
      }
      if (OPEN_TO_CLOSE[ch]) {
        stack.push({ ch, line: li + 1, column: ci + 1 })
      } else if (CLOSE_TO_OPEN[ch]) {
        const top = stack.pop()
        if (!top) {
          issues.push({ line: li + 1, column: ci + 1, message: `多余的 ${ch}` })
        } else if (top.ch !== CLOSE_TO_OPEN[ch]) {
          issues.push({
            line: top.line,
            column: top.column,
            message: `${top.ch} 应该用 ${OPEN_TO_CLOSE[top.ch]} 闭合，却遇到了 ${ch}`
          })
        }
        if (stop()) break
      }
    }

    // 行尾还没出字符串：跨行字符串只在不支持的语言里报，避免 Python 三引号误报
    if (quote && (quote === '"' || quote === "'") && !MULTILINE_STRING.has(id)) {
      issues.push({ line: li + 1, column: quoteAt, message: `${quote} 字符串没有闭合` })
      quote = null
      if (stop()) break
    }

    // Python 控制行漏冒号：跳过纯注释行和已经带 : 的行
    if (PYTHON.has(id) && PYTHON_BLOCK.test(line) && !/:\s*(#.*)?$/.test(line)) {
      issues.push({ line: li + 1, column: line.length + 1, message: '这一行末尾缺少 :' })
      if (stop()) break
    }
  }

  if (!stop()) {
    for (const left of stack.slice(-8)) {
      issues.push({
        line: left.line,
        column: left.column,
        message: `${left.ch} 没有闭合，缺少 ${OPEN_TO_CLOSE[left.ch]}`
      })
      if (stop()) break
    }
  }

  return issues
}

/** 把校验结果拼成悬浮提示文字 */
export function issueTitle(issues: CodeIssue[]): string {
  if (!issues.length) return '没有发现基础语法问题'
  const shown = issues.slice(0, 6).map((i) => `第 ${i.line} 行：${i.message}`)
  if (issues.length > shown.length) shown.push(`…还有 ${issues.length - shown.length} 处`)
  return shown.join('\n')
}

const I = (): string => ' '.repeat(Math.max(1, Math.min(8, codeBlockOptions.indentWidth)))

/** 各语言最常用的几段骨架；带 | 的地方插入后光标会停在那里 */
const SNIPPETS: Record<string, CodeSnippet[]> = {
  javascript: [
    { label: 'log', detail: '控制台输出', text: 'console.log(|);' },
    { label: 'function', detail: '函数', text: `function name(|) {\n${I()}// TODO\n}` },
    { label: 'arrow', detail: '箭头函数', text: 'const name = (|) => {\n' + I() + '\n};' },
    { label: 'if', detail: '条件', text: 'if (|) {\n' + I() + '\n}' },
    { label: 'for', detail: '遍历', text: `for (const item of list) {\n${I()}// |\n}` },
    { label: 'try', detail: '异常处理', text: `try {\n${I()}| \n} catch (err) {\n${I()}console.error(err)\n}` }
  ],
  typescript: [
    { label: 'log', detail: '控制台输出', text: 'console.log(|);' },
    { label: 'interface', detail: '接口', text: `interface Name {\n${I()}|?: string\n}` },
    { label: 'function', detail: '带类型的函数', text: `function name(|: string): void {\n${I()}\n}` },
    { label: 'type', detail: '类型别名', text: 'type Name = |' }
  ],
  python: [
    { label: 'def', detail: '函数', text: `def name(|):\n${I()}pass` },
    { label: 'class', detail: '类', text: `class Name:\n${I()}def __init__(self, |):\n${I()}${I()}pass` },
    { label: 'if', detail: '条件', text: `if |:\n${I()}pass` },
    { label: 'for', detail: '遍历', text: `for item in items:\n${I()}|` },
    { label: 'try', detail: '异常处理', text: `try:\n${I()}|\nexcept Exception as e:\n${I()}print(e)` },
    { label: 'main', detail: '入口', text: `if __name__ == '__main__':\n${I()}|` }
  ],
  java: [
    { label: 'class', detail: '类', text: `public class Name {\n${I()}|\n}` },
    { label: 'main', detail: 'main 方法', text: `public static void main(String[] args) {\n${I()}|\n}` },
    { label: 'sysout', detail: '打印', text: 'System.out.println(|);' },
    { label: 'if', detail: '条件', text: `if (|) {\n${I()}\n}` },
    { label: 'for', detail: '遍历', text: `for (int i = 0; i < n; i++) {\n${I()}|\n}` }
  ],
  c: [
    { label: 'main', detail: 'main 函数', text: `int main(void) {\n${I()}|\n${I()}return 0;\n}` },
    { label: 'include', detail: '头文件', text: '#include <|>' },
    { label: 'printf', detail: '打印', text: 'printf("|\\n");' },
    { label: 'for', detail: '循环', text: `for (int i = 0; i < n; i++) {\n${I()}|\n}` }
  ],
  cpp: [
    { label: 'main', detail: 'main 函数', text: `int main() {\n${I()}|\n${I()}return 0;\n}` },
    { label: 'include', detail: '头文件', text: '#include <|>' },
    { label: 'cout', detail: '打印', text: 'std::cout << | << std::endl;' },
    { label: 'class', detail: '类', text: `class Name {\npublic:\n${I()}Name() = default;\n${I()}|\n};` }
  ],
  csharp: [
    { label: 'class', detail: '类', text: `public class Name\n{\n${I()}|\n}` },
    { label: 'main', detail: '入口', text: `public static void Main(string[] args)\n{\n${I()}|\n}` },
    { label: 'writeline', detail: '打印', text: 'Console.WriteLine(|);' }
  ],
  go: [
    { label: 'main', detail: '入口', text: `func main() {\n${I()}|\n}` },
    { label: 'func', detail: '函数', text: `func name(|) {\n${I()}\n}` },
    { label: 'if', detail: '条件', text: `if | {\n${I()}\n}` },
    { label: 'for', detail: '循环', text: `for i := 0; i < n; i++ {\n${I()}|\n}` }
  ],
  rust: [
    { label: 'main', detail: '入口', text: `fn main() {\n${I()}|\n}` },
    { label: 'fn', detail: '函数', text: `fn name(|) {\n${I()}\n}` },
    { label: 'println', detail: '打印', text: 'println!("|");' },
    { label: 'struct', detail: '结构体', text: `struct Name {\n${I()}|: String,\n}` }
  ],
  sql: [
    { label: 'select', detail: '查询', text: 'SELECT | FROM table_name WHERE 1 = 1;' },
    { label: 'insert', detail: '插入', text: 'INSERT INTO table_name (|) VALUES ();' },
    { label: 'update', detail: '更新', text: 'UPDATE table_name SET | = value WHERE id = 1;' },
    { label: 'join', detail: '联表', text: 'SELECT * FROM a JOIN b ON a.id = b.|;' }
  ],
  html: [
    { label: 'html', detail: '页面骨架', text: '<!DOCTYPE html>\n<html>\n<head>\n' + I() + '<meta charset="utf-8">\n</head>\n<body>\n' + I() + '|\n</body>\n</html>' },
    { label: 'div', detail: '容器', text: '<div class="|"></div>' },
    { label: 'script', detail: '脚本', text: '<script>\n' + I() + '|\n</script>' }
  ],
  css: [
    { label: 'flex', detail: '弹性布局', text: 'display: flex;\nalign-items: center;\njustify-content: |;' },
    { label: 'media', detail: '响应式', text: '@media (max-width: 768px) {\n' + I() + '|\n}' },
    { label: 'rule', detail: '选择器', text: '.| {\n' + I() + '\n}' }
  ],
  json: [
    { label: 'object', detail: '对象', text: '{\n' + I() + '"|": ""\n}' },
    { label: 'array', detail: '数组', text: '[\n' + I() + '|\n]' }
  ],
  yaml: [
    { label: 'map', detail: '键值', text: '|:\n' + I() + 'value' },
    { label: 'list', detail: '列表', text: 'items:\n' + I() + '- |' }
  ],
  bash: [
    { label: 'if', detail: '条件', text: `if [ "|" ]; then\n${I()}\nfi` },
    { label: 'for', detail: '遍历', text: `for item in |; do\n${I()}echo "$item"\ndone` },
    { label: 'echo', detail: '输出', text: 'echo "|"' }
  ],
  markdown: [
    { label: 'table', detail: '表格', text: '| 列 1 | 列 2 |\n| --- | --- |\n| | |' },
    { label: 'code', detail: '代码块', text: '```|\n\n```' },
    { label: 'link', detail: '链接', text: '[|](url)' }
  ]
}

const COMMON: CodeSnippet[] = [
  { label: 'todo', detail: '待办注释', text: '// TODO: |' },
  { label: 'fixme', detail: '待修注释', text: '// FIXME: |' }
]

/** 取某个语言的常用片段：专有片段在前，通用注释在后 */
export function snippetsFor(lang: string): CodeSnippet[] {
  return [...(SNIPPETS[normalizeLang(lang)] ?? []), ...COMMON]
}
