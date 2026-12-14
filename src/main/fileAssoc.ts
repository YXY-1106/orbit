import { execFile } from 'child_process'
import { join } from 'path'
import { app } from 'electron'
import type { FileAssocState } from '../shared/types'

/**
 * 把 Orbit 写进系统「打开方式」（Windows 注册表）。
 *
 * 为什么不用 app.setAsDefaultProtocolClient：那一个只处理 `orbit://` 这类协议，
 * 文件类型的「打开方式」必须自己写注册表。注册表布局与安装包一致
 * （electron-builder 的 APP_ASSOCIATE 宏），所以安装版和免安装版看到的是同一个
 * ProgID，不会出现两个 Orbit 条目：
 *
 *   HKCU\Software\Classes\.md\OpenWithProgids\Orbit.Note   ← 让 Orbit 出现在「打开方式」里
 *   HKCU\Software\Classes\Orbit.Note\shell\open\command     ← 选中后执行什么
 *
 * 唯一的区别：`.md` 的**默认值**只在原本没有默认程序时才补上。
 * Windows 10+ 的默认程序由 UserChoice 决定，程序改不动，硬写默认值只会造成
 * 「设置里显示 Orbit、双击打开的还是 Typora」这种对不上的状态；不覆盖用户
 * 已经选过的默认程序，也避免装个笔记软件就悄悄抢走 .md。
 */
const PROGID = 'Orbit.Note'
/** 与 package.json 的 fileAssociations 保持一致，两处都改才不会错位 */
const EXTS = ['md', 'markdown']
const CLASSES = 'HKCU\\Software\\Classes'
/** 显示在「打开方式」里的类型名 */
const TYPE_NAME = 'Orbit 笔记'

/**
 * reg.exe 的绝对路径。
 * 不走 PATH 查：PATH 里被塞了同名程序时，写注册表这种操作不该交给它。
 */
const REG_EXE = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')

/** 调 reg.exe 执行一条命令；返回是否成功（退出码 0）与输出，失败不抛错 */
function reg(args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(REG_EXE, args, { windowsHide: true }, (err, stdout) => {
      resolve({ ok: !err, out: String(stdout ?? '') })
    })
  })
}

/**
 * 选中「打开方式」后要执行的命令行。
 * 开发模式下 process.execPath 是 electron.exe，必须再带上应用目录，
 * 否则系统只会拉起一个空壳 Electron；打包后就是 Orbit.exe 本身。
 */
function openCommand(): string {
  const exe = process.execPath
  if (app.isPackaged) return `"${exe}" "%1"`
  return `"${exe}" "${app.getAppPath()}" "%1"`
}

function unsupportedTip(): string {
  if (process.platform !== 'win32') {
    return '当前系统由安装包注册文件关联，暂不支持在这里开关'
  }
  return '当前系统不支持由应用注册文件关联'
}

/** 读取「打开方式」的真实状态：直接查注册表，不看本地配置，避免显示与实际不一致 */
export async function readFileAssocState(): Promise<FileAssocState> {
  if (process.platform !== 'win32') {
    return { supported: false, registered: false, tip: unsupportedTip() }
  }

  const command = await reg(['query', `${CLASSES}\\${PROGID}\\shell\\open\\command`, '/ve'])
  const registered = command.ok

  return {
    supported: true,
    registered,
    tip: registered
      ? '已加入 .md / .markdown 的「打开方式」；默认程序请在系统「默认应用」里选择'
      : '未加入「打开方式」，双击 .md 不会进入 Orbit'
  }
}

/** 写入一条注册表值；任何一步失败都抛错，让设置页把开关退回原状 */
async function add(args: string[]): Promise<void> {
  const res = await reg(['add', ...args, '/f'])
  if (!res.ok) throw new Error(`写入注册表失败：${args[0]}`)
}

/** 注册：ProgID + 两个扩展名的 OpenWithProgids，缺默认程序时顺手补上 */
async function register(): Promise<void> {
  const exe = process.execPath
  const command = openCommand()

  await add([`${CLASSES}\\${PROGID}`, '/ve', '/d', TYPE_NAME])
  // FriendlyTypeName 是 Windows 10+ 在「打开方式」里显示的友好名，
  // 老系统只看 ProgID 的默认值，两处都写才都能显示成中文
  await add([`${CLASSES}\\${PROGID}`, '/v', 'FriendlyTypeName', '/d', TYPE_NAME])
  await add([`${CLASSES}\\${PROGID}\\DefaultIcon`, '/ve', '/d', `${exe},0`])
  await add([`${CLASSES}\\${PROGID}\\shell\\open\\command`, '/ve', '/d', command])

  for (const ext of EXTS) {
    // REG_NONE 空值即可：Windows 只关心这个 ProgID 出现在列表里。
    // 个别系统上 reg.exe 对 /t REG_NONE 的参数校验不一致，失败就退回空的 REG_SZ，
    // 两种写法资源管理器都认。
    const key = `${CLASSES}\\.${ext}\\OpenWithProgids`
    const none = await reg(['add', key, '/v', PROGID, '/t', 'REG_NONE', '/f'])
    if (!none.ok) await add([key, '/v', PROGID, '/d', ''])

    // 只在没有默认程序时补默认值：有的话说明用户已经选了别的软件，不去抢
    const current = await reg(['query', `${CLASSES}\\.${ext}`, '/ve'])
    if (!current.ok) await add([`${CLASSES}\\.${ext}`, '/ve', '/d', PROGID])
  }
}

/** 取消注册：删 ProgID、删两个扩展名里的条目，默认值还指着我们时一并清掉 */
async function unregister(): Promise<void> {
  await reg(['delete', `${CLASSES}\\${PROGID}`, '/f'])

  for (const ext of EXTS) {
    await reg(['delete', `${CLASSES}\\.${ext}\\OpenWithProgids`, '/v', PROGID, '/f'])
    // 不清掉的话默认值会指向一个已经删掉的 ProgID，双击 .md 变成「找不到程序」
    const current = await reg(['query', `${CLASSES}\\.${ext}`, '/ve'])
    if (current.ok && current.out.includes(PROGID)) {
      await reg(['delete', `${CLASSES}\\.${ext}`, '/ve', '/f'])
    }
  }
}

/**
 * 开关「打开方式」。
 * 系统写入失败时抛错（设置页据此回滚开关），成功与否最终以注册表实际状态为准。
 */
export async function writeFileAssoc(enabled: boolean): Promise<FileAssocState> {
  if (process.platform !== 'win32') throw new Error(unsupportedTip())

  if (enabled) await register()
  else await unregister()

  return readFileAssocState()
}
