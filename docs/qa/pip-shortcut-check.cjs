/**
 * 系统小窗 / 全屏倒计时 / 快捷键页面级检查（依赖已启动的 Electron CDP :9222）。
 *   node docs/qa/pip-shortcut-check.cjs
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const list = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json()).filter((t) => t.type === 'page')

function connect(url) {
  const ws = new WebSocket(url)
  let id = 0
  const pending = new Map()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m.result)
      pending.delete(m.id)
    }
  }
  return new Promise((resolve, reject) => {
    ws.onopen = () =>
      resolve({
        ws,
        send: (method, params = {}) =>
          new Promise((r) => {
            const n = ++id
            pending.set(n, r)
            ws.send(JSON.stringify({ id: n, method, params }))
          })
      })
    ws.onerror = reject
  })
}

async function main() {
  const version = await (await fetch('http://127.0.0.1:9222/json/version')).json()
  const browser = await connect(version.webSocketDebuggerUrl)
  const pages = await list()
  const mainTarget = pages.find((t) => t.title === 'Orbit' && t.url.includes('index.html') && !t.url.includes('#'))
  if (!mainTarget) throw new Error('没有找到主窗口')
  const main = await connect(mainTarget.webSocketDebuggerUrl)
  const ev = async (expression) => {
    const r = await main.send('Runtime.evaluate', { expression, returnByValue: true })
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
    return r.result?.value
  }
  const key = (code, k) =>
    ev(`document.dispatchEvent(new KeyboardEvent('keydown', { code: '${code}', key: '${k}', bubbles: true, cancelable: true }))`)

  // 清掉上一轮可能遗留的窗口，保证从干净状态开始
  await ev(`Promise.all([window.orbit.pomodoro.closeFull(), window.orbit.pomodoro.closePip()])`)
  await sleep(500)
  await ev(`(() => {
    const t = [...document.querySelectorAll('.nav-item')].find(x => x.textContent.includes('番茄钟'));
    if (t) t.click();
  })()`)
  await sleep(500)

  console.log('### 主页面快捷键')
  await key('Space', ' ')
  await sleep(300)
  console.log('  空格开始:', await ev(`document.querySelector('.pm-controls .pm-toggle')?.textContent`))
  await key('Space', ' ')
  await sleep(300)
  console.log('  空格暂停:', await ev(`document.querySelector('.pm-controls .pm-toggle')?.textContent`))
  await key('KeyR', 'r')
  await sleep(300)
  console.log('  R 重置:', await ev(`document.querySelector('#pmTime')?.textContent`))

  console.log('\n### 全屏倒计时（F 快捷键）')
  await key('KeyF', 'f')
  await sleep(1800)
  let fullTarget = (await list()).find((t) => t.url.includes('#full'))
  console.log('  F 打开全屏窗口:', !!fullTarget)
  if (!fullTarget) throw new Error('全屏窗口没有创建')
  const full = await connect(fullTarget.webSocketDebuggerUrl)
  const fullEv = async (expression) => {
    const r = await full.send('Runtime.evaluate', { expression, returnByValue: true })
    return r.result?.value
  }
  console.log(
    '  结构:',
    JSON.stringify(
      await fullEv(`(() => ({
        dial: !!document.querySelector('.pm-full-dial'),
        time: document.querySelector('.pm-full-time')?.textContent,
        modes: document.querySelectorAll('.pm-full-modes button').length,
        controls: document.querySelectorAll('.pm-full-controls button').length,
        topBar: !!document.querySelector('.pm-full-top'),
        closeButton: !!document.querySelector('.pm-full-close'),
        w: window.innerWidth, h: window.innerHeight, sw: screen.width, sh: screen.height
      }))()`)
    )
  )
  await fullEv(`document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }))`)
  await sleep(700)
  console.log('  Esc 关闭全屏:', !(await list()).some((t) => t.url.includes('#full')))
  full.ws.close()

  console.log('\n### 系统小窗 + 原生最大化')
  await ev(`[...document.querySelectorAll('.pm-extra .btn')].find(b => b.textContent.includes('悬浮小窗'))?.click()`)
  await sleep(900)
  const pipTarget = (await list()).find((t) => t.url.includes('#pip'))
  console.log('  小窗已创建:', !!pipTarget)
  if (!pipTarget) throw new Error('小窗没有创建')
  const pip = await connect(pipTarget.webSocketDebuggerUrl)
  const pipEv = async (expression) => {
    const r = await pip.send('Runtime.evaluate', { expression, returnByValue: true })
    return r.result?.value
  }
  console.log(
    '  小窗结构:',
    JSON.stringify(
      await pipEv(`(() => ({
        root: !!document.querySelector('.pip'),
        time: document.querySelector('.pip .t')?.textContent,
        mode: document.querySelector('.pip')?.dataset.mode,
        buttons: document.querySelectorAll('.pip .c button').length,
        headerButtons: document.querySelectorAll('.pip .p .pa button').length,
        minimizeButton: !!document.querySelector('.pip .p .pmin'),
        nativeMenu: !!document.querySelector('menu'),
        x: window.screenX, y: window.screenY,
        w: window.outerWidth, h: window.outerHeight,
        sw: screen.width, sh: screen.height
      }))()`)
    )
  )
  await pipEv(`document.querySelector('.pip .c button')?.click()`)
  await sleep(400)
  console.log('  小窗控制同步到主窗口:', await ev(`document.querySelector('.pm-controls .pm-toggle')?.textContent`))

  // 用 CDP 点系统标题栏的「最大化」，验证直接切到全屏倒计时
  // 点小窗自绘标题栏的「最大化」
  await pipEv(`document.querySelector('.pip .p .pmx')?.click()`)
  await sleep(1800)
  fullTarget = (await list()).find((t) => t.url.includes('#full'))
  console.log('  最大化 → 全屏倒计时:', !!fullTarget)
  if (fullTarget) {
    const f = await connect(fullTarget.webSocketDebuggerUrl)
    const r = await f.send('Runtime.evaluate', {
      expression: `({ w: window.innerWidth, h: window.innerHeight, sw: screen.width, sh: screen.height })`,
      returnByValue: true
    })
    console.log('  全屏尺寸:', JSON.stringify(r.result.value))
    await f.send('Runtime.evaluate', { expression: `window.orbit.pomodoro.closeFull()` })
    await sleep(600)
    f.ws.close()
  }
  console.log('  全屏已关闭:', !(await list()).some((t) => t.url.includes('#full')))
  pip.ws.close()
  browser.ws.close()
  main.ws.close()
  console.log('\n完成')
  process.exit(0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
