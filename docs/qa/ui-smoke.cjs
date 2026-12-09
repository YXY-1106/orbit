/**
 * 页面级冒烟测试：通过 Electron CDP 连接已启动的应用，
 * 依次打开清单 / 番茄钟，做基本交互并截图留档。
 *
 * 启动应用（需先关掉其它实例）：
 *   env -u ELECTRON_RUN_AS_NODE NODE_ENV=production ./node_modules/electron/dist/electron.exe out/main/index.js --remote-debugging-port=9222
 * 然后：node docs/qa/ui-smoke.cjs
 */
const fs = require('fs')
const path = require('path')
const OUT = path.resolve(__dirname, 'screenshots')
fs.mkdirSync(OUT, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* Node 的 fetch keep-alive 会让进程挂着不退出；这里给出硬超时和明确出口。 */
const HARD_TIMEOUT = setTimeout(() => {
  console.error('冒烟测试超时（80s），强制退出')
  process.exit(2)
}, 80000)

async function main() {
  const targets = await (await fetch('http://127.0.0.1:9222/json/list')).json()
  const target = targets.find((t) => t.type === 'page' && t.title === 'Orbit')
  if (!target) throw new Error('没有找到 Orbit 页面')

  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })

  let id = 0
  const pending = new Map()
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
    }
  }
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const n = ++id
      pending.set(n, { resolve, reject })
      ws.send(JSON.stringify({ id: n, method, params }))
    })

  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + JSON.stringify(r.result))
    return r.result?.value
  }

  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(r.data, 'base64'))
    console.log(`  📷 ${name}.png`)
  }

  await send('Page.enable')
  await send('Runtime.enable')
  await sleep(600)

  console.log('\n### 启动页状态')
  console.log('  标题:', await evaluate('document.title'))
  console.log('  弹窗:', await evaluate(`!!document.querySelector('.modal')`))
  await shot('01-startup')

  // 如果启动时弹了工作区选择框，点「打开默认工作区」
  const clicked = await evaluate(`(() => {
    const btns = [...document.querySelectorAll('button')];
    const b = btns.find(x => x.textContent.includes('默认') || x.textContent.includes('打开默认'));
    if (b) { b.click(); return b.textContent.trim(); }
    return null;
  })()`)
  console.log('  启动弹窗处理:', clicked)
  await sleep(900)
  await shot('02-dashboard')

  // ---- 清单 ----
  console.log('\n### 清单模块')
  const navResult = await evaluate(`(() => {
    const items = [...document.querySelectorAll('.nav-item')];
    const target = items.find(x => x.textContent.includes('清单'));
    if (!target) return 'not found';
    target.click();
    return target.textContent.trim();
  })()`)
  console.log('  导航:', navResult)
  await sleep(700)

  const tk = await evaluate(`(() => ({
    root: !!document.querySelector('.tk'),
    lists: document.querySelectorAll('.tk-lists .tk-li').length,
    groups: document.querySelectorAll('.tk-grp').length,
    modes: document.querySelectorAll('#tkMode button, .tk-bar .seg button').length,
    filters: document.querySelectorAll('.tk-filters select, .tk-filters button').length,
    addbar: !!document.querySelector('.tk-addbar'),
    body: !!document.querySelector('.tk-body'),
    title: document.querySelector('.tk-bar h2')?.textContent,
    count: document.querySelector('.tk-bar .cnt')?.textContent
  }))()`)
  console.log('  结构:', JSON.stringify(tk))
  await shot('03-tasks-list')

  // 共用组件检查：tooltip 与 Select 下拉
  await evaluate(`(() => {
    const el = document.querySelector('.tk-lfoot .tk-manage');
    if (el) el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  })()`)
  await sleep(700)
  console.log(
    '  tooltip:',
    await evaluate(`(() => ({ on: !!document.querySelector('.tip.on'), text: document.querySelector('.tip.on')?.textContent }))()`)
  )
  await evaluate(`(() => { document.querySelector('.tk-lfoot .tk-manage')?.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })); })()`)
  await evaluate(`document.querySelector('.tk-filters .sel-btn')?.click()`)
  await sleep(250)
  console.log(
    '  Select 下拉:',
    await evaluate(`(() => ({ buttons: document.querySelectorAll('.tk-filters .sel-btn').length, options: document.querySelectorAll('.sel-menu .sel-opt').length }))()`)
  )
  await evaluate(`document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`)

  // ---- 从空工作区开始，建清单 → 快速添加任务 → 详情/子任务 ----
  console.log('\n### 清单建数据链路')
  await evaluate(`document.querySelector('.tk-lfoot .tk-newlist')?.click()`)
  await sleep(300)
  const modalOpen = await evaluate(`!!document.querySelector('.tk-modal')`)
  console.log('  新建清单弹窗:', modalOpen)
  await evaluate(`(() => {
    const input = document.querySelector('.tk-modal input[placeholder="例如 读书清单"]');
    if (!input) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '冒烟测试清单');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    [...document.querySelectorAll('.tk-modal-foot .sbtn')].find(b => b.textContent.includes('创建'))?.click();
  })()`)
  await sleep(400)
  const listCreated = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('.tk-lists .tk-li')];
    return rows.some(r => r.textContent.includes('冒烟测试清单'));
  })()`)
  console.log('  清单已创建:', listCreated)

  // 切到新建的清单，让快速添加落到该清单（智能视图会落到收集箱）
  await evaluate(`(() => {
    const row = [...document.querySelectorAll('.tk-lists .tk-li')].find(r => r.textContent.includes('冒烟测试清单'));
    if (row) row.click();
  })()`)
  await sleep(300)

  await evaluate(`(() => {
    const input = document.querySelector('.tk-add input');
    if (!input) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '冒烟测试任务 #测试 !高 10m @11-25');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`)
  await sleep(500)
  const added = await evaluate(`(() => ({
    rows: document.querySelectorAll('.tk-row').length,
    title: document.querySelector('.tk-row .tk-title')?.textContent,
    meta: document.querySelector('.tk-row .tk-meta')?.textContent.trim()
  }))()`)
  console.log('  快速添加:', JSON.stringify(added))
  await shot('03b-tasks-created')

  // 搜索框输入（验证搜索能过滤任务）
  await evaluate(`(() => {
    const input = document.querySelector('.tk-search');
    if (!input) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '不存在的关键词zzz');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await sleep(300)
  const emptyState = await evaluate(`!!document.querySelector('.tk-empty')`)
  console.log('  搜索无结果时空状态:', emptyState)
  await evaluate(`(() => {
    const input = document.querySelector('.tk-search');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await sleep(300)

  // 切换看板 / 时间线
  for (const [label, file] of [['看板', '04-tasks-board'], ['时间线', '05-tasks-timeline']]) {
    await evaluate(`(() => {
      const b = [...document.querySelectorAll('.tk-bar .seg button')].find(x => x.textContent.trim() === '${label}');
      if (b) b.click();
    })()`)
    await sleep(400)
    const check = await evaluate(`({
      board: document.querySelectorAll('.tk-col').length,
      timeline: document.querySelectorAll('.tk-tl-col').length
    })`)
    console.log(`  ${label}:`, JSON.stringify(check))
    await shot(file)
  }

  // 回到列表并打开第一个任务的详情
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('.tk-bar .seg button')].find(x => x.textContent.trim() === '列表');
    if (b) b.click();
  })()`)
  await sleep(300)
  await evaluate(`document.querySelector('.tk-row')?.click()`)
  await sleep(400)
  const detail = await evaluate(`(() => ({
    open: !!document.querySelector('.tk-detail:not(.hide)'),
    fields: document.querySelectorAll('.tk-detail .tk-f').length,
    title: document.querySelector('.tk-detail input[placeholder="任务标题"]')?.value,
    priority: document.querySelector('.tk-detail .tk-prio')?.value,
    subs: document.querySelectorAll('.tk-detail .tk-sub').length
  }))()`)
  console.log('  详情面板:', JSON.stringify(detail))
  await evaluate(`document.querySelector('.tk-detail .tk-mini')?.click()`)
  await sleep(200)
  await evaluate(`(() => {
    const input = document.querySelector('.tk-detail input[placeholder="子任务名称，回车确认"]');
    if (!input) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '冒烟子任务');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`)
  await sleep(400)
  const subAdded = await evaluate(`(() => ({
    subs: document.querySelectorAll('.tk-detail .tk-sub').length,
    text: document.querySelector('.tk-detail .tk-sub .tx')?.textContent
  }))()`)
  console.log('  子任务新增:', JSON.stringify(subAdded))
  await shot('06-tasks-detail')

  // ---- 番茄钟 ----
  console.log('\n### 番茄钟模块')
  await evaluate(`(() => {
    const target = [...document.querySelectorAll('.nav-item')].find(x => x.textContent.includes('番茄钟'));
    if (target) target.click();
  })()`)
  await sleep(600)
  const pmCheck = await evaluate(`(() => ({
    root: !!document.querySelector('#view-pomodoro'),
    modes: document.querySelectorAll('.pm-modes button').length,
    dial: !!document.querySelector('.pm-dial'),
    time: document.querySelector('#pmTime')?.textContent,
    stats: document.querySelectorAll('.pm-today-nums > div').length,
    settings: document.querySelectorAll('.pm-setting').length,
    week: document.querySelectorAll('.pm-week-day').length,
    taskSelect: !!document.querySelector('.pm-task .sel-btn'),
    taskLabel: document.querySelector('.pm-task .sel-label')?.textContent
  }))()`)
  console.log('  结构:', JSON.stringify(pmCheck))
  await shot('07-pomodoro')

  // 模式切换 + 开始
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('.pm-modes button')].find(x => x.textContent.includes('短休息'));
    if (b) b.click();
  })()`)
  await sleep(300)
  const shortMode = await evaluate(`document.querySelector('#view-pomodoro')?.dataset.mode`)
  console.log('  短休息模式:', shortMode)
  await shot('08-pomodoro-short')

  await evaluate(`(() => {
    [...document.querySelectorAll('.pm-modes button')].find(x => x.textContent.includes('专注'))?.click();
    document.querySelector('.pm-controls .pm-toggle')?.click();
  })()`)
  await sleep(1200)
  const running = await evaluate(`({
    time: document.querySelector('#pmTime')?.textContent,
    btn: document.querySelector('.pm-controls .pm-toggle')?.textContent,
    dash: document.querySelector('.pm-dash-time')?.textContent
  })`)
  console.log('  开始计时:', JSON.stringify(running))
  await shot('09-pomodoro-running')

  // 全屏倒计时现在是独立系统窗口，这里只确认入口能拉起窗口
  await evaluate(`(() => {
    [...document.querySelectorAll('.pm-extra .btn')].find(x => x.textContent.includes('全屏倒计时'))?.click();
  })()`)
  await sleep(900)
  const fullTargets = await (await fetch('http://127.0.0.1:9222/json/list')).json()
  const fullTarget = fullTargets.find((t) => t.url.includes('#full'))
  console.log('  全屏系统窗口:', !!fullTarget)
  if (fullTarget) {
    const fullWs = new WebSocket(fullTarget.webSocketDebuggerUrl)
    await new Promise((r) => { fullWs.onopen = r })
    fullWs.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'window.orbit.pomodoro.closeFull()' } }))
    await sleep(500)
    fullWs.close()
  }

  // 暂停，避免测试期间一直计时
  await evaluate(`document.querySelector('.pm-controls .pm-toggle')?.click()`)
  await sleep(300)

  // ---- 清理测试数据，恢复空工作区 ----
  console.log('\n### 清理测试数据')
  await evaluate(`(() => {
    const t = [...document.querySelectorAll('.nav-item')].find(x => x.textContent.includes('清单'));
    if (t) t.click();
  })()`)
  await sleep(500)
  await evaluate(`(() => {
    const row = [...document.querySelectorAll('.tk-row')].find(r => r.textContent.includes('冒烟测试任务'));
    if (row) row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 500, clientY: 200 }));
  })()`)
  await sleep(200)
  await evaluate(`[...document.querySelectorAll('.tk-ctx.show .tk-ctx-item.danger')].find(b => b.textContent.includes('删除任务'))?.click()`)
  await sleep(400)
  await evaluate(`(() => {
    const row = [...document.querySelectorAll('.tk-lists .tk-li')].find(r => r.textContent.includes('冒烟测试清单'));
    if (row) row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 300, clientY: 200 }));
  })()`)
  await sleep(200)
  await evaluate(`[...document.querySelectorAll('.tk-ctx.show .tk-ctx-item.danger')].find(b => b.textContent.includes('删除清单'))?.click()`)
  await sleep(500)

  // 上一轮测试可能留下了空的收集箱，一并清掉
  await evaluate(`(() => {
    const row = [...document.querySelectorAll('.tk-lists .tk-li')].find(r => r.textContent.includes('收集箱'));
    if (row && row.querySelector('.n')?.textContent.trim() === '0') {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 300, clientY: 200 }));
    }
  })()`)
  await sleep(200)
  await evaluate(`[...document.querySelectorAll('.tk-ctx.show .tk-ctx-item.danger')].find(b => b.textContent.includes('删除清单'))?.click()`)
  await sleep(500)

  const cleaned = await evaluate(`(() => ({
    tasks: document.querySelectorAll('.tk-row').length,
    leftoverList: [...document.querySelectorAll('.tk-lists .tk-li')].some(r => r.textContent.includes('冒烟测试清单'))
  }))()`)
  console.log('  清理结果:', JSON.stringify(cleaned))

  console.log('\n完成。截图目录:', OUT)
  ws.close()
  clearTimeout(HARD_TIMEOUT)
  process.exit(0)
}

main().catch((e) => {
  console.error(e)
  clearTimeout(HARD_TIMEOUT)
  process.exit(1)
})
