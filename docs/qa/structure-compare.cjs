/**
 * 静态结构比对：把 ui.html 中清单 / 番茄钟两个 section 用到的 class，
 * 与 orbit 视图模板 + 搬运的 CSS 做对照，确认没有漏掉结构块。
 * 按 section id 自动定位，避免 ui.html 改动后行号漂移。
 */
const fs = require('fs')
const path = require('path')
const ROOT = path.resolve(__dirname, '../..')
const BASE = path.resolve(ROOT, '..')

const uiLines = fs.readFileSync(path.join(BASE, 'ui.html'), 'utf8').split('\n')
/** 从 <section ... id="view-xxx"> 起到下一个 <section 前，只取该模块的 HTML */
function sectionOf(id) {
  const start = uiLines.findIndex((line) => line.includes(`id="view-${id}"`))
  if (start < 0) throw new Error(`ui.html 里找不到 #view-${id}`)
  let end = start + 1
  while (end < uiLines.length && !/^\s*<section\b/.test(uiLines[end])) end++
  return uiLines.slice(start, end).join('\n')
}

const taskHtml = sectionOf('tasks')
const pmHtml = sectionOf('pomodoro')

const taskVue = fs.readFileSync(path.join(ROOT, 'src/renderer/src/views/TasksView.vue'), 'utf8')
const pmVue = fs.readFileSync(path.join(ROOT, 'src/renderer/src/views/PomodoroView.vue'), 'utf8')
const taskCss = fs.readFileSync(path.join(ROOT, 'src/renderer/src/styles/tasks.css'), 'utf8')
const pmCss = fs.readFileSync(path.join(ROOT, 'src/renderer/src/styles/pomodoro.css'), 'utf8')
const commonCss = fs.readFileSync(path.join(ROOT, 'src/renderer/src/styles/ui-controls.css'), 'utf8')

/**
 * ui.html 的 .view 是「绝对定位 + .active 切换」的视图外壳；
 * orbit 用 App.vue 的 <main class="main"> 承担同一职责，不需要也不会套 .view。
 */
const IGNORE = new Set(['view'])

/** 从静态 HTML 片段抽出合法 class 名（跳过模板插值） */
function classesOf(html) {
  const set = new Set()
  for (const m of html.matchAll(/class="([^"]+)"/g)) {
    const raw = m[1]
    if (raw.includes('$')) continue
    for (const c of raw.split(/\s+/)) {
      if (/^[a-zA-Z][\w-]*$/.test(c)) set.add(c)
    }
  }
  return set
}

function report(name, html, vue, css) {
  const wanted = classesOf(html)
  const missingVue = []
  const missingCss = []
  for (const c of wanted) {
    if (IGNORE.has(c)) continue
    if (!vue.includes(c)) missingVue.push(c)
    if (!css.includes('.' + c) && !commonCss.includes('.' + c)) missingCss.push(c)
  }
  console.log(`\n### ${name}`)
  console.log(`  ui.html 中使用 ${wanted.size} 个 class`)
  console.log(`  模板缺失: ${missingVue.length ? missingVue.join(', ') : '无'}`)
  console.log(`  样式缺失: ${missingCss.length ? missingCss.join(', ') : '无'}`)
  return missingVue.length + missingCss.length
}

let total = 0
total += report('清单模块', taskHtml, taskVue, taskCss)
total += report('番茄钟模块', pmHtml, pmVue, pmCss)
console.log(`\n合计差异: ${total}`)
