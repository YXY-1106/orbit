/**
 * 快捷键设置：动作清单、默认值与清洗。
 * 主进程写默认值、渲染进程展示与录制都读这一份，避免两边各写一套。
 * 快捷键属于应用级设置（跟这台电脑走），存在 userData/settings.json 里。
 */

export const KEYBINDING_ACTIONS = [
  'switch-file',
  'new-file',
  'new-tab',
  'search',
  'toggle-sidebar',
  'rename'
] as const

export type KeybindingAction = (typeof KEYBINDING_ACTIONS)[number]

/** 键序列，如 ['Ctrl','Shift','F']；显示时用 ' + ' 连接 */
export type Keybindings = Record<KeybindingAction, string[]>

/** 设置页与编辑弹窗里显示的动作名 / 说明 */
export const KEYBINDING_META: Record<KeybindingAction, { name: string; desc: string }> = {
  'switch-file': { name: '快速切换文件', desc: '在当前工作区里按文件名跳转' },
  'new-file': { name: '新建笔记', desc: '在当前目录新建一篇 Markdown' },
  'new-tab': { name: '在新标签打开', desc: '按住 Ctrl 点击文件树里的文件' },
  search: { name: '全文搜索', desc: '搜索工作区里所有笔记的内容' },
  'toggle-sidebar': { name: '收起 / 展开侧栏', desc: '把左侧栏收起或恢复' },
  rename: { name: '重命名', desc: '给选中的文件就地改名' }
}

export const DEFAULT_KEYBINDINGS: Keybindings = {
  'switch-file': ['Ctrl', 'O'],
  'new-file': ['Ctrl', 'N'],
  'new-tab': ['Ctrl', '单击'],
  search: ['Ctrl', 'Shift', 'F'],
  'toggle-sidebar': ['Ctrl', 'B'],
  rename: ['F2']
}

/** 修饰键本身不算有效按键：录制时必须还有一个字母/数字/功能键 */
export const KEY_MODIFIERS = ['Ctrl', 'Shift', 'Alt', 'Cmd']

/** 快捷键显示成 'Ctrl + Shift + F' */
export function formatKeys(keys: string[]): string {
  return keys.join(' + ')
}

/**
 * 清洗设置文件里读出来的快捷键：类型不对、缺项或重复的项回落默认值。
 * 设置文件是明文 JSON，可能被手动改坏；坏数据不该让设置页白屏。
 */
export function sanitizeKeybindings(raw: unknown): Keybindings {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out = { ...DEFAULT_KEYBINDINGS }
  for (const action of KEYBINDING_ACTIONS) {
    const value = src[action]
    if (!Array.isArray(value) || value.length === 0) continue
    const keys = value.filter((k): k is string => typeof k === 'string' && k.length > 0)
    if (keys.length === 0 || new Set(keys).size !== keys.length) continue
    if (!keys.some((k) => !KEY_MODIFIERS.includes(k))) continue
    out[action] = keys
  }
  return out
}
