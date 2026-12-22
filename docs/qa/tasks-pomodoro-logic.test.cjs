/**
 * 清单 / 番茄钟 核心逻辑自动化测试。
 *
 * 用 TypeScript 编译器把相关 .ts 转成 CommonJS 到临时目录，
 * mock 掉 window.orbit / localStorage / document 后直接跑 store 函数。
 * 不依赖 Electron 图形界面，可重复执行：
 *   node docs/qa/tasks-pomodoro-logic.test.cjs
 */
const fs = require('fs')
const path = require('path')
const os = require('os')
const ts = require('typescript')

const ROOT = path.resolve(__dirname, '../..')
// 编译产物必须放在项目内，否则 require('vue') 找不到 orbit/node_modules
const TMP = fs.mkdtempSync(path.join(ROOT, '.logic-test-'))

/* ---------- 编译需要的 .ts 到临时目录 ---------- */
const SRC = path.join(ROOT, 'src')
const sourceFiles = []
function walk(dir) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    const stat = fs.statSync(p)
    if (stat.isDirectory()) walk(p)
    else if (name.endsWith('.ts')) sourceFiles.push(p)
  }
}
walk(SRC)

const program = ts.createProgram(sourceFiles, {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.CommonJS,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  esModuleInterop: true,
  strict: false,
  skipLibCheck: true,
  outDir: TMP,
  rootDir: SRC
})
const emit = program.emit()
if (emit.diagnostics.length) {
  console.error('编译失败', ts.formatDiagnostics(emit.diagnostics, {
    getCanonicalFileName: (f) => f,
    getCurrentDirectory: () => ROOT,
    getNewLine: () => '\n'
  }))
  process.exit(1)
}

/* ---------- Mock 环境 ---------- */
const store = new Map()
global.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k)
}

let tasksFile = { version: 1, groups: [], lists: [] }
let trashFile = []
let pomodoroFile = {
  version: 1,
  settings: { focus: 25, short: 5, long: 15, longEvery: 4, goal: 8, autoBreak: true, autoFocus: false, sound: false, notify: false },
  records: [],
  state: { mode: 'focus', remaining: 25 * 60000, running: false, endAt: null, completed: 0, taskId: '', taskLabel: '' }
}

const listeners = {}
global.window = {
  orbit: {
    tasks: {
      load: async () => ({
        file: JSON.parse(JSON.stringify(tasksFile)),
        corrupted: false,
        backupPath: null,
        dropped: 0,
        error: ''
      }),
      save: async (f) => { tasksFile = JSON.parse(JSON.stringify(f)); return tasksFile },
      notify: async () => {},
      onChanged: () => () => {},
      trash: {
        list: async () => JSON.parse(JSON.stringify(trashFile)),
        add: async (entry) => {
          trashFile = [JSON.parse(JSON.stringify(entry)), ...trashFile.filter((e) => e.id !== entry.id)].slice(0, 200)
          return JSON.parse(JSON.stringify(trashFile))
        },
        remove: async (id) => {
          trashFile = trashFile.filter((e) => e.id !== id)
          return JSON.parse(JSON.stringify(trashFile))
        },
        clear: async () => { trashFile = [] }
      }
    },
    pomodoro: {
      load: async () => JSON.parse(JSON.stringify(pomodoroFile)),
      save: async (d) => { pomodoroFile = JSON.parse(JSON.stringify(d)); return pomodoroFile },
      syncPip: async () => {},
      onAction: () => () => {}
    },
    workspace: { onChanged: () => () => {} }
  },
  addEventListener: (k, cb) => { (listeners[k] ||= []).push(cb) },
  removeEventListener: () => {},
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: (fn) => { if (typeof fn === 'function') fn(); return 1 },
  clearTimeout: () => {},
  innerWidth: 1400,
  innerHeight: 900
}
const mockEl = () => ({
  style: {},
  content: { firstChild: {} },
  firstChild: {},
  setAttribute: () => {},
  appendChild: () => {},
  removeChild: () => {},
  addEventListener: () => {},
  removeEventListener: () => {}
})
global.document = {
  createElement: mockEl,
  createElementNS: mockEl,
  createTextNode: mockEl,
  addEventListener: () => {},
  removeEventListener: () => {},
  hidden: false,
  querySelector: () => null,
  documentElement: mockEl(),
  head: mockEl(),
  body: mockEl()
}
global.Notification = undefined

/* ---------- 断言工具 ---------- */
let pass = 0
const failures = []
function ok(cond, label) {
  if (cond) { pass++; console.log(`  ✅ ${label}`) }
  else { failures.push(label); console.log(`  ❌ ${label}`) }
}
function section(name) { console.log(`\n### ${name}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------- 加载编译后的模块 ---------- */
const T = require(path.join(TMP, 'renderer/src/stores/tasks.js'))
const P = require(path.join(TMP, 'renderer/src/stores/pomodoro.js'))
const meta = require(path.join(TMP, 'core/meta/tasks.js'))
const { tasks } = T
const { pm } = P

async function main() {
  /* ===== 清单：数据层 ===== */
  section('清单数据层：规范化与原子读写')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-ws-'))
  const normalized = await meta.writeTasks(root, {
    groups: ['日常', '日常'],
    lists: [{
      id: 'l1', name: '学习', group: '日常',
      tasks: [
        { id: 't1', title: '  做题  ', status: 'bad', priority: 'high', tags: ['高数', '高数'], due: '2026-12-99', estimate: -5, subtasks: [{ id: 's1', title: '第一题', done: 'yes' }] },
        { id: 't1', title: '重复 id 应被丢弃' }
      ]
    }]
  })
  ok(normalized.groups.length === 1, '分组名册去重')
  ok(normalized.lists[0].tasks.length === 1, '重复任务 id 丢弃')
  ok(normalized.lists[0].tasks[0].title === '做题', '标题去空格')
  ok(normalized.lists[0].tasks[0].status === 'todo', '非法状态回落 todo')
  ok(normalized.lists[0].tasks[0].due === null, '非法日期置空')
  ok(normalized.lists[0].tasks[0].estimate === null, '负数估时置空')
  ok(normalized.lists[0].tasks[0].subtasks[0].done === false, '非布尔子任务状态修正')
  const reread = await meta.readTasks(root)
  ok(reread.lists[0].tasks[0].title === '做题', '落盘后可读回')

  /* ===== 清单：快速添加解析 ===== */
  section('清单：快速添加语法解析')
  const parsed = T.parseQuickInput('整理第2章习题 #高数 #笔记 !高 30m @12-25')
  ok(parsed.title === '整理第2章习题', '标题正确')
  ok(parsed.tags.length === 2 && parsed.tags[0] === '高数', '#标签解析')
  ok(parsed.priority === 'high', '!高 优先级解析')
  ok(parsed.estimate === 30, '30m 预估解析')
  ok(parsed.due.endsWith('-12-25'), '@12-25 日期解析')
  const parsed2 = T.parseQuickInput('写周报 !2 1h @2027-01-05')
  ok(parsed2.priority === 'medium' && parsed2.estimate === 60, '数字优先级与 1h 解析')
  ok(parsed2.due === '2027-01-05', '完整日期解析')

  /* ===== 清单：CRUD ===== */
  section('清单：清单 / 分组 / 任务 CRUD')
  const list = await T.createList('学习', '日常')
  ok(!!list && tasks.groups.includes('日常'), '新建清单并登记分组')
  ok(tasks.view === `list:${list.id}`, '新建后切到该清单')
  const task = await T.addTask('做题 #高数 !高 10m @12-25')
  ok(!!task && list.tasks.length === 1, '添加任务到当前清单')
  ok(task.tags[0] === '高数' && task.priority === 'high' && task.estimate === 10, '快速添加字段写入')
  await T.updateTask(task.id, { title: '做习题', note: '只做奇数题' }, true)
  ok(list.tasks[0].title === '做习题' && list.tasks[0].note === '只做奇数题', '编辑标题与备注')
  await T.addSubtask(task.id, '1-10题')
  await T.addSubtask(task.id, '11-20题')
  ok(list.tasks[0].subtasks.length === 2, '添加子任务')
  await T.toggleSubtask(task.id, list.tasks[0].subtasks[0].id)
  ok(list.tasks[0].subtasks[0].done === true, '勾选子任务')
  const subs = list.tasks[0].subtasks
  ok(subs.some((s) => s.done) && !subs.every((s) => s.done), '子任务部分完成（半选态条件成立）')

  /* ===== 清单：搜索 / 筛选 / 排序 ===== */
  section('清单：搜索 / 筛选 / 排序 / 分组')
  await T.createList('工作', '日常')
  await T.addTask('评审索引设计 #技术 !高 @12-20')
  await T.addTask('写周报 @12-22')
  T.setView('all')
  tasks.q = '奇数'
  ok(T.visibleItems().length === 1, '按备注搜索命中')
  tasks.q = '1-10'
  ok(T.visibleItems().length === 1, '按子任务名搜索命中')
  tasks.q = '工作'
  ok(T.visibleItems().length === 2, '按清单名搜索命中')
  tasks.q = ''
  tasks.filterTag = '技术'
  ok(T.visibleItems().length === 1, '标签筛选')
  tasks.filterTag = ''
  tasks.filterPrio = 'high'
  ok(T.visibleItems().length === 2, '优先级筛选')
  tasks.filterPrio = ''
  tasks.q = '做习题'
  T.setSort('due')
  ok(T.visibleItems().length === 1, '排序模式下搜索仍然生效')
  tasks.q = ''
  T.setGroupBy('priority')
  ok(T.groupedItems(T.visibleItems()).some((g) => g.key === 'P1 高'), '按优先级分组')
  T.setGroupBy('date')
  ok(T.groupedItems(T.visibleItems()).length > 0, '按日期分组')
  T.clearFilters()
  ok(T.visibleItems().length === 3, '清除筛选后恢复全部任务')

  /* ===== 清单：状态与撤销 ===== */
  section('清单：完成 / 删除 / 撤销 / 拖拽排序')
  const before = list.tasks[0].status
  await T.toggleTask(task.id)
  ok(list.tasks[0].status === 'done' && !!list.tasks[0].doneAt, '勾选完成写入 doneAt')
  await T.toggleTask(task.id)
  ok(list.tasks[0].status === 'todo' && list.tasks[0].doneAt === null, '取消完成清空 doneAt')
  const removed = await T.removeTask(task.id)
  ok(!!removed && list.tasks.find((t) => t.id === task.id) === undefined, '删除任务')
  await T.restoreTask(removed)
  ok(list.tasks.some((t) => t.id === task.id), '撤销恢复任务')
  const otherId = tasks.lists.find((l) => l.name === '工作').tasks[0].id
  await T.moveTask(task.id, otherId, false)
  ok(tasks.lists.find((l) => l.name === '工作').tasks.some((t) => t.id === task.id), '跨清单拖拽移动')

  /* ===== 清单：清单管理 ===== */
  section('清单：置顶 / 换组 / 排序 / 删除分组')
  await T.pinList(list.id, true)
  ok(list.pinned === true, '置顶标记')
  await T.moveListToGroup(list.id, '本周')
  ok(tasks.groups.includes('本周') && list.pinned === false, '换组后清除置顶并登记新分组')
  await T.renameGroup('本周', '本周计划')
  ok(list.group === '本周计划' && tasks.groups.includes('本周计划'), '重命名分组同步清单')
  const gres = await T.removeGroup('本周计划')
  ok(!!gres && list.group === '', '删除分组后清单移到未分组')
  await T.restoreGroup('本周计划', gres.affected)
  ok(list.group === '本周计划', '撤销恢复分组')

  /* ===== 番茄钟：设置与计时 ===== */
  section('番茄钟：加载 / 设置 / 计时')
  await P.loadPomodoro()
  ok(P.pmLoaded.value === true, '数据加载完成')
  ok(P.duration('focus') === 25 * 60000, '专注时长 25 分钟')
  P.setSetting('focus', 30)
  ok(pm.settings.focus === 30 && P.duration('focus') === 30 * 60000, '改专注时长后同步剩余时间')
  P.setSetting('longEvery', 99)
  ok(pm.settings.longEvery === 12, '设置超出上限被夹住')
  P.start()
  ok(pm.state.running && pm.state.endAt > Date.now(), '开始计时写入 endAt')
  const leftAtStart = P.remaining()
  ok(leftAtStart > 0 && leftAtStart <= 30 * 60000, '剩余时间基于 endAt 计算')
  P.pause()
  ok(!pm.state.running && pm.state.endAt === null, '暂停清掉 endAt')
  P.reset()
  ok(pm.state.remaining === 30 * 60000 && !pm.state.running, '重置回当前模式时长')

  /* ===== 番茄钟：完成与统计 ===== */
  section('番茄钟：完成 / 轮转 / 统计 / 清空')
  // 模拟「上次运行期间到点了，随后应用退出」：磁盘上留下 running + 过期 endAt
  pomodoroFile.state = {
    ...JSON.parse(JSON.stringify(pm.state)),
    running: true,
    endAt: Date.now() - 10,
    remaining: 0
  }
  await sleep(20)
  await P.loadPomodoro()
  ok(pm.records.length === 1, '重启后补记已到点的番茄')
  ok(pm.records[0].minutes === 30, '记录使用设置里的专注分钟')
  ok(pm.state.completed === 1, '完成计数 +1')
  ok(pm.state.mode === 'short', '第一个番茄后进入短休息')
  ok(P.todayRecords.value.length === 1 && P.todayMinutes.value === 30, '今日统计正确')
  ok(P.streak.value === 1, '连续专注天数 = 1')
  ok(P.weekDays.value.length === 7 && P.weekDays.value[6].count === 1, '近 7 天柱状图今天有数据')
  P.setMode('focus')
  P.skip()
  ok(pm.state.mode === 'short' && pm.records.length === 1, '跳过专注不计入统计')
  P.clearRecords()
  ok(pm.records.length === 0 && pm.state.completed === 0, '清空记录同时归零计数')

  /* ===== 性能：1000 条任务下的查询开销 ===== */
  /* ===== 2026-12-18 修复回归 ===== */
  section('清单：快速添加防误伤与自然语言日期')
  const p1 = T.parseQuickInput('复习!高数')
  ok(p1.title === '复习!高数' && p1.priority === null, '!高 不再误伤「复习!高数」')
  const p2 = T.parseQuickInput('C#入门')
  ok(p2.title === 'C#入门' && p2.tags.length === 0, '# 不再误伤「C#入门」')
  const p3 = T.parseQuickInput('@02-30 做题')
  ok(p3.title === '@02-30 做题' && p3.due === null, '非法日期不消费，留在标题里')
  const p4 = T.parseQuickInput('做题 @01-05')
  const curYear = Number(T.todayISO().slice(0, 4))
  const expectYear = T.todayISO() > `${curYear}-01-05` ? curYear + 1 : curYear
  ok(p4.due === `${expectYear}-01-05`, '短日期早于今天时自动算下一年')
  const p5 = T.parseQuickInput('背单词 @明天 #英语')
  ok(p5.title === '背单词' && p5.due === T.shiftISO(1) && p5.tags[0] === '英语', '@明天 关键词解析')
  const p6 = T.parseQuickInput('阅读 30 分钟')
  ok(p6.estimate === 30 && p6.title === '阅读', '预估时长仍可解析')

  section('清单：日期语义与视图')
  tasks.lists = [
    { id: 'lv', name: '视图', group: '', tasks: [
      { id: 'va', title: '今天计划', status: 'todo', priority: null, tags: ['a', 'b'], due: null, start: null, scheduled: T.todayISO(), estimate: null, subtasks: [], goal: null, note: '', createdAt: T.todayISO(), doneAt: null },
      { id: 'vb', title: '七天内', status: 'todo', priority: null, tags: ['b'], due: T.shiftISO(6), start: null, scheduled: null, estimate: null, subtasks: [], goal: null, note: '', createdAt: T.todayISO(), doneAt: null },
      { id: 'vc', title: '第八天', status: 'todo', priority: null, tags: [], due: T.shiftISO(7), start: null, scheduled: null, estimate: null, subtasks: [], goal: null, note: '', createdAt: T.todayISO(), doneAt: null },
      { id: 'vd', title: '逾期任务', status: 'todo', priority: null, tags: [], due: T.shiftISO(-1), start: null, scheduled: null, estimate: null, subtasks: [], goal: null, note: '', createdAt: T.todayISO(), doneAt: null },
      { id: 've', title: '已完成A', status: 'done', priority: null, tags: [], due: T.shiftISO(1), start: null, scheduled: null, estimate: null, subtasks: [], goal: null, note: '', createdAt: T.todayISO(), doneAt: T.shiftISO(-2) },
      { id: 'vf', title: '已完成B', status: 'done', priority: null, tags: [], due: T.shiftISO(2), start: null, scheduled: null, estimate: null, subtasks: [], goal: null, note: '', createdAt: T.todayISO(), doneAt: T.shiftISO(-1) }
    ] }
  ]
  T.setSort('due')
  T.setView('today')
  ok(T.visibleItems().some((i) => i.task.id === 'va'), '今天视图包含计划今天')
  ok(T.visibleItems().some((i) => i.task.id === 'vd'), '今天视图包含逾期')
  T.setView('week')
  ok(T.visibleItems().some((i) => i.task.id === 'vb') && !T.visibleItems().some((i) => i.task.id === 'vc'), '近 7 天含第 7 天、不含第 8 天')
  T.setView('overdue')
  ok(T.visibleItems().length === 1 && T.visibleItems()[0].task.id === 'vd', '独立逾期视图')
  T.setView('done')
  ok(T.visibleItems()[0].task.id === 'vf', '已完成视图按完成时间倒序')
  T.setView('all')
  T.setGroupBy('tag')
  const tagGroups = T.groupedItems(T.visibleItems())
  ok(tagGroups.filter((g) => g.items.some((i) => i.task.id === 'va')).length === 2, '多标签任务在每个标签分组都出现')

  section('清单：空标题保护 / 损坏保护 / 回收站')
  const ws3 = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-ws3-'))
  const w3 = await meta.writeTasks(ws3, { version: 1, groups: [], lists: [{ id: 'l', name: 'L', group: '', tasks: [{ id: 'x', title: '', status: 'todo', priority: null, tags: [], due: null, start: null, scheduled: null, estimate: null, subtasks: [], goal: null, note: '', createdAt: T.todayISO(), doneAt: null }] }] })
  ok(w3.lists[0].tasks.length === 1 && w3.lists[0].tasks[0].title === '未命名任务', '空标题落盘回退占位名，不丢任务')
  fs.mkdirSync(path.join(ws3, 'meta'), { recursive: true })
  fs.writeFileSync(path.join(ws3, 'meta', 'tasks.json'), '{"version":1,"lists":[', 'utf8')
  const bad = await meta.readTasksSafe(ws3)
  ok(bad.corrupted === true && !!bad.backupPath && fs.existsSync(bad.backupPath), '损坏文件识别并备份')
  ok(fs.readFileSync(path.join(ws3, 'meta', 'tasks.json'), 'utf8') === '{"version":1,"lists":[', '损坏原文件未被覆盖')
  const missing = await meta.readTasksSafe(fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-ws4-')))
  ok(missing.corrupted === false && missing.file.lists.length === 0, '文件不存在不算损坏')

  // 回收站：删除任务 → 进回收站 → 从回收站恢复
  tasks.lists = [{ id: 'lr', name: '回收测试', group: '', tasks: [] }]
  T.setView('list:lr')
  trashFile = []
  const rt = await T.addTask('待删除任务')
  const rm = await T.removeTask(rt.id)
  ok(!!rm && tasks.lists[0].tasks.length === 0, '删除任务移出清单')
  await T.loadTrash(true)
  ok(tasks.trash.length === 1 && tasks.trash[0].kind === 'task' && tasks.trash[0].label === '待删除任务', '删除的任务进入回收站')
  const restored = await T.restoreFromTrash(tasks.trash[0])
  ok(restored && tasks.lists[0].tasks.some((t) => t.id === rt.id), '从回收站恢复任务')
  await T.loadTrash(true)
  ok(tasks.trash.length === 0, '恢复后回收站条目移除')

  section('清单：周期任务')
  ok(T.nextRepeatDate('2026-01-31', 'monthly') === '2026-02-28', '每月重复：1-31 → 2-28')
  ok(T.nextRepeatDate('2026-12-18', 'daily') === '2026-12-19', '每天重复')
  ok(T.nextRepeatDate('2026-12-18', 'weekdays') === '2026-12-21', '工作日重复跳过周末')
  ok(T.nextRepeatDate('2026-12-18', 'weekly') === '2026-12-25', '每周重复')
  tasks.lists = [{ id: 'lrep', name: '周期', group: '', tasks: [] }]
  T.setView('list:lrep')
  const repRoot = await T.addTask('每天背单词 #英语 @' + T.todayISO())
  await T.addSubtask(repRoot.id, 'List 1')
  await T.toggleSubtask(repRoot.id, repRoot.subtasks[0].id)
  await T.updateTask(repRoot.id, { repeat: 'daily' }, true)
  await T.toggleTask(repRoot.id)
  const repList = tasks.lists[0]
  ok(repList.tasks.length === 2, '完成周期任务后自动生成下一次')
  ok(repList.tasks[0].status === 'done', '原任务保持已完成')
  const repNext = repList.tasks[1]
  ok(repNext.status === 'todo' && repNext.due === T.shiftISO(1), '下一次回到未开始且日期顺延')
  ok(repNext.repeat === 'daily' && repNext.tags.includes('英语'), '下一次保留重复规则与标签')
  ok(repNext.subtasks.length === 1 && repNext.subtasks[0].done === false, '下一次的子任务重置为未完成')

  section('清单：批量操作 / 归档 / 模板 / 前置依赖')
  tasks.lists = [
    { id: 'lb1', name: '批量A', group: '', tasks: [] },
    { id: 'lb2', name: '批量B', group: '', tasks: [] }
  ]
  T.setView('list:lb1')
  const b1 = await T.addTask('批一 @' + T.todayISO())
  const b2 = await T.addTask('批二 @' + T.todayISO())
  const b3 = await T.addTask('批三')
  await T.updateTask(b3.id, { blockedBy: b1.id }, true)
  const c1 = await T.addTask('批四（不参与本次批量）')
  const c2 = await T.addTask('批五（被批四阻塞）')
  await T.updateTask(c2.id, { blockedBy: c1.id }, true)
  ok(T.blockerOf(T.findTask(c2.id).task)?.id === c1.id, 'blockerOf 返回未完成的前置任务')
  ok((await T.toggleTask(c2.id)) === false && T.findTask(c2.id).task.status === 'todo', '前置未完成时拒绝完成')
  ok((await T.batchSetStatus([b1.id, b2.id, c2.id], 'done')) === 2, '批量完成跳过被阻塞任务')
  ok(
    T.findTask(b1.id).task.status === 'done' &&
      T.findTask(b2.id).task.status === 'done' &&
      T.findTask(c2.id).task.status === 'todo',
    '批量完成结果正确'
  )
  ok(T.blockerOf(T.findTask(b3.id).task) === null, '同批完成后前置阻塞解除')
  ok((await T.batchSetDue([b3.id], '2026-12-30')) === 1 && T.findTask(b3.id).task.due === '2026-12-30', '批量改截止日期')
  ok((await T.batchMoveToList([b3.id], 'lb2')) === 1 && T.findTask(b3.id).list.id === 'lb2', '批量移动到指定清单')
  trashFile = []
  ok((await T.batchRemove([b3.id])) === 1 && !T.findTask(b3.id) && trashFile.length === 1, '批量删除进回收站')
  const archTask = T.findTask(b1.id).task
  archTask.status = 'done'
  archTask.doneAt = T.shiftISO(-40)
  ok((await T.archiveCompletedBefore(30)) >= 1 && T.findTask(b1.id).task.archived === true, '归档 30 天前已完成任务')
  T.setView('done')
  tasks.showArchived = false
  ok(!T.visibleItems(true).some((i) => i.task.id === b1.id), '默认已完成视图不显示已归档')
  tasks.showArchived = true
  ok(T.visibleItems(true).some((i) => i.task.id === b1.id), '开启显示已归档后出现')
  tasks.showArchived = false
  await T.setArchived(b1.id, false)
  ok(!T.findTask(b1.id).task.archived, '取消归档')
  const tplList = await T.createList('习惯模板', '')
  ok((await T.applyListTemplate(tplList.id, 'habit')) === 3 && T.findList(tplList.id).tasks.length === 3, '习惯模板生成 3 条任务')
  ok(
    T.findList(tplList.id).tasks.some((t) => t.repeat === 'daily') &&
      T.findList(tplList.id).tasks.some((t) => t.repeat === 'weekdays') &&
      T.findList(tplList.id).tasks.some((t) => t.repeat === 'weekly'),
    '习惯模板带重复规则'
  )
  ok((await T.applyListTemplate(tplList.id, 'blank')) === 0, '空白模板不预置任务')

  section('性能基准（1000 条任务）')
  T.clearFilters()
  T.setView('all')
  T.setMode('list')
  T.setGroupBy('none')
  T.setSort('manual')
  const big = {
    id: 'perf-list', name: '基准清单', group: '', pinned: false, tasks: []
  }
  for (let i = 0; i < 1000; i++) {
    big.tasks.push({
      id: `perf-${i}`,
      title: i % 10 === 0 ? `基准任务 ${i}` : `普通任务 ${i}`,
      status: i % 7 === 0 ? 'done' : 'todo',
      priority: (['high', 'medium', 'low', null])[i % 4],
      tags: i % 5 === 0 ? ['基准'] : [],
      due: i % 3 === 0 ? '2026-12-20' : null,
      start: null,
      scheduled: null,
      estimate: null,
      subtasks: [],
      goal: null,
      note: i % 11 === 0 ? '备注基准' : '',
      createdAt: '2026-12-01T00:00:00.000Z',
      doneAt: null
    })
  }
  tasks.lists = [big]
  const bench = (label, fn, times = 20) => {
    const t0 = process.hrtime.bigint()
    for (let i = 0; i < times; i++) fn()
    const ms = Number(process.hrtime.bigint() - t0) / 1e6 / times
    console.log(`  ⏱ ${label}: ${ms.toFixed(3)} ms/次`)
    ok(ms < 50, `${label} 单次 < 50ms`)
  }
  bench('全量 visibleItems', () => T.visibleItems(false))
  tasks.q = '基准'
  bench('搜索 visibleItems', () => T.visibleItems(false))
  tasks.q = ''
  tasks.filterTag = '基准'
  bench('标签筛选 visibleItems', () => T.visibleItems(false))
  T.clearFilters()
  T.setGroupBy('priority')
  bench('按优先级分组', () => T.groupedItems(T.visibleItems(false)))
  T.setSort('due')
  bench('按截止排序 + 分组', () => T.groupedItems(T.visibleItems(false)))
  bench('全部标签汇总', () => T.allTags())
  bench('四个视图计数', () => ['all', 'today', 'week', 'done'].map((v) => T.countFor(v)))
  tasks.lists = []

  section('番茄钟 250ms tick 开销')
  bench('remaining() 一万次', () => P.remaining(), 10000)

  /* ===== 结果 ===== */
  console.log(`\n${'='.repeat(50)}`)
  console.log(`通过 ${pass} 项，失败 ${failures.length} 项`)
  if (failures.length) {
    console.log('失败项：')
    failures.forEach((f) => console.log('  - ' + f))
    process.exitCode = 1
  }
  fs.rmSync(TMP, { recursive: true, force: true })
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
