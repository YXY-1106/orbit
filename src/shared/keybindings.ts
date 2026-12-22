/**
 * 快捷键：动作清单、默认键位、清洗与匹配用的工具函数。
 *
 * 主进程写默认值、渲染进程展示 / 录制 / 派发都读这一份，避免三处各写一套。
 * 快捷键属于应用级设置（跟这台电脑走），存在 userData/settings.json 里。
 *
 * 几个约定：
 * - 一条动作只绑一组键；空数组表示「未绑定」，设置页显示为 —。
 * - scope 决定「什么时候会响应」：
 *   global   任何时候都响应（都带修饰键，不会和打字打架）
 *   editor   只在编辑器里聚焦时响应，且优先于 global —— 所以 Ctrl+B
 *            在正文里是加粗、在别处是收起侧栏，两者不算冲突
 *   其余     只在对应模块里响应（同一时刻只有一个模块挂载）
 * - 冲突判定按 scope 计算，详见 scopesOverlap()。
 */

/** 键位的生效范围 */
export type KeyScope = 'global' | 'editor' | 'notes' | 'tasks' | 'goals' | 'pomodoro'

/** 设置页里的分组，只影响展示顺序 */
export type KeyGroup = 'general' | 'nav' | 'notes' | 'editor' | 'tasks' | 'goals' | 'pomodoro' | 'mouse'

export const KEY_GROUP_ORDER: KeyGroup[] = [
  'general',
  'nav',
  'notes',
  'editor',
  'tasks',
  'goals',
  'pomodoro',
  'mouse'
]

export const KEY_GROUP_LABEL: Record<KeyGroup, string> = {
  general: '通用',
  nav: '导航',
  notes: '笔记',
  editor: '编辑器',
  tasks: '清单',
  goals: '目标',
  pomodoro: '番茄钟',
  mouse: '鼠标'
}

export interface KeybindingActionMeta {
  scope: KeyScope
  group: KeyGroup
  name: string
  desc?: string
  /** 默认键序列；空数组表示默认不绑定 */
  defaults: readonly string[]
  /** 鼠标组合这类不可录制的行：只展示说明 */
  fixed?: boolean
}

/**
 * 动作表。键名就是落盘用的 id，改名会让老设置里的自定义键位失效，
 * 所以只增不改。
 */
const ACTIONS = {
  /* ---------------- 通用 ---------------- */
  'app.new': {
    scope: 'global',
    group: 'general',
    name: '新建',
    desc: '按当前模块新建：笔记 / 任务 / 目标 / 倒数日',
    defaults: ['Ctrl', 'N']
  },
  'app.search': {
    scope: 'global',
    group: 'general',
    name: '搜索',
    desc: '笔记里搜正文、清单里筛任务',
    defaults: ['Ctrl', 'Shift', 'F']
  },
  'app.quick-open': {
    scope: 'global',
    group: 'general',
    name: '快速切换笔记',
    desc: '按文件名跳到另一篇笔记',
    defaults: ['Ctrl', 'O']
  },
  'app.toggle-sidebar': {
    scope: 'global',
    group: 'general',
    name: '收起 / 展开侧栏',
    desc: '把左侧导航栏收起或恢复',
    defaults: ['Ctrl', 'B']
  },
  'app.settings': {
    scope: 'global',
    group: 'general',
    name: '打开设置',
    defaults: ['Ctrl', ',']
  },
  'app.switch-workspace': {
    scope: 'global',
    group: 'general',
    name: '切换工作区',
    desc: '打开工作区切换面板',
    defaults: ['Ctrl', 'Shift', 'O']
  },
  'app.zoom-in': {
    scope: 'global',
    group: 'general',
    name: '放大页面',
    desc: 'Ctrl 与加号同效，按一次放大一档',
    defaults: ['Ctrl', '=']
  },
  'app.zoom-out': {
    scope: 'global',
    group: 'general',
    name: '缩小页面',
    defaults: ['Ctrl', '-']
  },
  'app.zoom-reset': {
    scope: 'global',
    group: 'general',
    name: '恢复默认缩放',
    desc: '回到 100%',
    defaults: ['Ctrl', '0']
  },

  /* ---------------- 导航 ---------------- */
  'nav.dashboard': {
    scope: 'global',
    group: 'nav',
    name: '工作台',
    defaults: ['Ctrl', '1']
  },
  'nav.goals': {
    scope: 'global',
    group: 'nav',
    name: '目标',
    defaults: ['Ctrl', '2']
  },
  'nav.countdowns': {
    scope: 'global',
    group: 'nav',
    name: '倒数日',
    defaults: ['Ctrl', '3']
  },
  'nav.notes': {
    scope: 'global',
    group: 'nav',
    name: '笔记',
    defaults: ['Ctrl', '4']
  },
  'nav.tasks': {
    scope: 'global',
    group: 'nav',
    name: '清单',
    defaults: ['Ctrl', '5']
  },
  'nav.pomodoro': {
    scope: 'global',
    group: 'nav',
    name: '番茄钟',
    defaults: ['Ctrl', '6']
  },

  /* ---------------- 笔记 ---------------- */
  'notes.new-folder': {
    scope: 'notes',
    group: 'notes',
    name: '新建文件夹',
    desc: '在当前目录下建一个文件夹',
    defaults: ['Ctrl', 'Shift', 'N']
  },
  'notes.save': {
    scope: 'notes',
    group: 'notes',
    name: '立即保存',
    desc: '跳过自动保存的等待，马上落盘',
    defaults: ['Ctrl', 'S']
  },
  'notes.close-tab': {
    scope: 'notes',
    group: 'notes',
    name: '关闭当前标签',
    defaults: ['Ctrl', 'W']
  },
  'notes.next-tab': {
    scope: 'notes',
    group: 'notes',
    name: '下一个标签',
    defaults: ['Ctrl', 'Tab']
  },
  'notes.prev-tab': {
    scope: 'notes',
    group: 'notes',
    name: '上一个标签',
    defaults: ['Ctrl', 'Shift', 'Tab']
  },
  'notes.rename': {
    scope: 'notes',
    group: 'notes',
    name: '重命名',
    desc: '文件树里选中文件后就地改名',
    defaults: ['F2']
  },
  'notes.delete': {
    scope: 'notes',
    group: 'notes',
    name: '移到回收目录',
    desc: '文件树里选中文件后生效',
    defaults: ['Delete']
  },
  'notes.open': {
    scope: 'notes',
    group: 'notes',
    name: '打开选中项',
    desc: '文件树里回车打开文件或展开目录',
    defaults: ['Enter']
  },
  'notes.toggle-outline': {
    scope: 'notes',
    group: 'notes',
    name: '收起 / 展开大纲',
    desc: '右侧大纲与反链栏',
    defaults: ['Ctrl', 'Alt', 'B']
  },
  'notes.cycle-mode': {
    scope: 'notes',
    group: 'notes',
    name: '切换视图模式',
    desc: '实时预览 → 源码 → 分屏 循环',
    defaults: ['Ctrl', 'Shift', 'M']
  },
  'notes.history': {
    scope: 'notes',
    group: 'notes',
    name: '历史版本',
    desc: '查看并恢复这篇笔记的历史快照',
    defaults: ['Ctrl', 'Alt', 'H']
  },

  /* ---------------- 表格（选中单元格后生效，与编辑器动作同域） ---------------- */
  'table.copy': {
    scope: 'editor',
    group: 'editor',
    name: '复制整张表格',
    desc: '选中表格后生效，复制当前表格源码',
    defaults: ['Ctrl', 'Shift', 'C']
  },
  'table.copy-selection': {
    scope: 'editor',
    group: 'editor',
    name: '复制选中单元格',
    defaults: ['Ctrl', 'C']
  },
  'table.paste': {
    scope: 'editor',
    group: 'editor',
    name: '粘贴到选中单元格',
    defaults: ['Ctrl', 'V']
  },
  'table.cut': {
    scope: 'editor',
    group: 'editor',
    name: '剪切选中单元格',
    defaults: ['Ctrl', 'X']
  },
  'table.clear': {
    scope: 'editor',
    group: 'editor',
    name: '清空选中单元格',
    defaults: ['Delete']
  },
  'table.delete-cells': {
    scope: 'editor',
    group: 'editor',
    name: '删除选中单元格',
    desc: '删除后右侧单元格整体左移',
    defaults: ['Ctrl', 'Shift', 'Delete']
  },
  'table.align-left': {
    scope: 'editor',
    group: 'editor',
    name: '单元格左对齐',
    defaults: ['Ctrl', 'Shift', 'L']
  },
  'table.align-center': {
    scope: 'editor',
    group: 'editor',
    name: '单元格居中对齐',
    defaults: ['Ctrl', 'Shift', 'E']
  },
  'table.align-right': {
    scope: 'editor',
    group: 'editor',
    name: '单元格右对齐',
    defaults: ['Ctrl', 'Shift', 'R']
  },
  'table.align-none': {
    scope: 'editor',
    group: 'editor',
    name: '清除单元格对齐',
    defaults: ['Ctrl', 'Shift', '9']
  },
  'table.row-above': {
    scope: 'editor',
    group: 'editor',
    name: '上方插入行',
    defaults: ['Ctrl', 'Alt', 'Up']
  },
  'table.row-below': {
    scope: 'editor',
    group: 'editor',
    name: '下方插入行',
    defaults: ['Ctrl', 'Alt', 'Down']
  },
  'table.col-left': {
    scope: 'editor',
    group: 'editor',
    name: '左侧插入列',
    defaults: ['Ctrl', 'Alt', 'Left']
  },
  'table.col-right': {
    scope: 'editor',
    group: 'editor',
    name: '右侧插入列',
    defaults: ['Ctrl', 'Alt', 'Right']
  },

  /* ---------------- 编辑器 ---------------- */
  'editor.highlight': {
    scope: 'editor',
    group: 'editor',
    name: '高亮',
    defaults: ['Ctrl', 'Shift', 'H']
  },
  'editor.clear-format': {
    scope: 'editor',
    group: 'editor',
    name: '清除格式',
    defaults: ['Ctrl', 'Shift', '0']
  },
  'editor.bold': {
    scope: 'editor',
    group: 'editor',
    name: '加粗',
    desc: '正文内生效，与「收起侧栏」共用 Ctrl+B',
    defaults: ['Ctrl', 'B']
  },
  'editor.italic': {
    scope: 'editor',
    group: 'editor',
    name: '斜体',
    defaults: ['Ctrl', 'I']
  },
  'editor.strike': {
    scope: 'editor',
    group: 'editor',
    name: '删除线',
    defaults: ['Ctrl', 'Shift', 'X']
  },
  'editor.code': {
    scope: 'editor',
    group: 'editor',
    name: '行内代码',
    defaults: ['Ctrl', 'E']
  },
  'editor.underline': {
    scope: 'editor',
    group: 'editor',
    name: '下划线',
    defaults: ['Ctrl', 'Shift', 'U']
  },
  'editor.superscript': {
    scope: 'editor',
    group: 'editor',
    name: '上标',
    defaults: ['Ctrl', 'Shift', 'P']
  },
  'editor.subscript': {
    scope: 'editor',
    group: 'editor',
    name: '下标',
    defaults: ['Ctrl', 'Shift', 'B']
  },
  'editor.link': {
    scope: 'editor',
    group: 'editor',
    name: '插入链接',
    defaults: ['Ctrl', 'K']
  },
  'editor.find': {
    scope: 'editor',
    group: 'editor',
    name: '查找',
    defaults: ['Ctrl', 'F']
  },
  'editor.replace': {
    scope: 'editor',
    group: 'editor',
    name: '查找替换',
    desc: '打开查找条并直接落到替换框',
    defaults: ['Ctrl', 'H']
  },

  /* ---------------- 清单 ---------------- */
  'tasks.new-list': {
    scope: 'tasks',
    group: 'tasks',
    name: '新建清单',
    defaults: ['Ctrl', 'Shift', 'L']
  },
  'tasks.search': {
    scope: 'tasks',
    group: 'tasks',
    name: '搜索任务',
    desc: '把光标放进任务搜索框',
    defaults: ['Ctrl', 'F']
  },
  'tasks.rename': {
    scope: 'tasks',
    group: 'tasks',
    name: '重命名清单',
    defaults: ['F2']
  },
  'tasks.complete': {
    scope: 'tasks',
    group: 'tasks',
    name: '完成 / 取消完成选中任务',
    desc: '先点选一条任务或打开详情',
    defaults: ['Space']
  },
  'tasks.delete': {
    scope: 'tasks',
    group: 'tasks',
    name: '删除选中任务',
    desc: '删除后可撤销，也会进回收站',
    defaults: ['Delete']
  },
  'tasks.close-detail': {
    scope: 'tasks',
    group: 'tasks',
    name: '关闭任务详情',
    desc: '按 Esc 收起右侧详情面板',
    defaults: ['Esc']
  },

  /* ---------------- 目标 ---------------- */
  'goals.rename': {
    scope: 'goals',
    group: 'goals',
    name: '重命名',
    desc: '目标树里选中节点后生效',
    defaults: ['F2']
  },

  /* ---------------- 番茄钟（页面内） ---------------- */
  'pomodoro.toggle': {
    scope: 'pomodoro',
    group: 'pomodoro',
    name: '开始 / 暂停',
    desc: '番茄钟页面内生效',
    defaults: ['Space']
  },
  'pomodoro.reset': {
    scope: 'pomodoro',
    group: 'pomodoro',
    name: '重置本轮',
    defaults: ['R']
  },
  'pomodoro.skip': {
    scope: 'pomodoro',
    group: 'pomodoro',
    name: '跳到下一轮',
    defaults: ['S']
  },
  'pomodoro.fullscreen': {
    scope: 'pomodoro',
    group: 'pomodoro',
    name: '全屏计时',
    defaults: ['F']
  },
  'pomodoro.pip': {
    scope: 'pomodoro',
    group: 'pomodoro',
    name: '打开置顶小窗',
    defaults: ['P']
  },

  /* ---------------- 鼠标 ---------------- */
  'mouse.new-tab': {
    scope: 'notes',
    group: 'mouse',
    name: '在新标签打开',
    desc: '按住 Ctrl 点击文件树里的文件（鼠标组合，不可修改）',
    defaults: ['Ctrl', '单击'],
    fixed: true
  }
} as const

export type KeybindingAction = keyof typeof ACTIONS

/** 动作元数据的只读视图；UI 用它渲染分组与说明 */
export const KEYBINDING_META: Record<KeybindingAction, KeybindingActionMeta> =
  ACTIONS as unknown as Record<KeybindingAction, KeybindingActionMeta>

export const KEYBINDING_ACTIONS = Object.keys(ACTIONS) as KeybindingAction[]

/** 键序列，如 ['Ctrl','Shift','F']；显示时用 ' + ' 连接 */
export type Keybindings = Record<KeybindingAction, string[]>

/** 修饰键本身不算有效按键：录制时必须还有一个字母/数字/功能键 */
export const KEY_MODIFIERS = ['Ctrl', 'Shift', 'Alt', 'Cmd']

/** 修饰键的固定排列顺序：匹配与显示都按这个来，避免 ['Shift','Ctrl','F'] 认不出来 */
const MODIFIER_ORDER = ['Ctrl', 'Shift', 'Alt', 'Cmd']

export function isModifier(key: string): boolean {
  return KEY_MODIFIERS.includes(key)
}

/** 一组键里有没有「真正的按键」（非修饰键） */
export function hasRealKey(keys: readonly string[]): boolean {
  return keys.some((k) => !isModifier(k))
}

/**
 * 把 KeyboardEvent.key 转成界面上显示的键名。
 * 录制与匹配共用这一份，否则录进去的是 'Escape'、匹配时按 'Esc' 就永远对不上。
 */
export function keyNameFromEventKey(raw: string): string {
  const keyMap: Record<string, string> = {
    ' ': 'Space',
    Escape: 'Esc',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right'
  }
  if (!raw) return ''
  if (raw === 'Control' || raw === 'Shift' || raw === 'Alt' || raw === 'Meta') return ''
  if (keyMap[raw]) return keyMap[raw]
  if (/^F\d{1,2}$/i.test(raw)) return raw.toUpperCase()
  // 单字符统一大写：Shift+f 拿到的是 'F'，不按 Shift 拿到 'f'，都归到 F
  if (raw.length === 1) return raw.toUpperCase()
  return raw
}

/** 统一成 'Ctrl+Shift+F' 这种规范串，用于比较 */
export function canonicalKeys(keys: readonly string[]): string {
  const normalized = normalizeKeys(keys)
  const mods = MODIFIER_ORDER.filter((m) => normalized.includes(m))
  const rest = normalized.filter((k) => !isModifier(k))
  return [...mods, ...rest].join('+')
}

/**
 * 把「同一个物理键的两种写法」归一。
 *
 * 只有 '=' 和 '+'：Ctrl+= 与 Ctrl+Shift+= 是用户心里同一个动作（放大页面），
 * 前者打出 '='、后者打出 '+'，Shift 只是打加号的手段，不该算成两套键位。
 * 归一后比较与录制都按 ['Ctrl','='] 处理，显示时再把 '=' 渲染成 '+'。
 */
export function normalizeKeys(keys: readonly string[]): string[] {
  const real = keys.filter((k) => !isModifier(k))
  if (real.length !== 1) return [...keys]
  if (real[0] !== '=' && real[0] !== '+') return [...keys]
  const mods = keys.filter((k) => isModifier(k) && k !== 'Shift')
  return [...mods, '=']
}

/** 键帽上显示的名字：'=' 显示成 '+'，跟用户的叫法一致 */
export function keyLabel(key: string): string {
  return key === '=' ? '+' : key
}

/** 两个键序列是否等价（与按下顺序无关） */
export function sameCombo(a: readonly string[], b: readonly string[]): boolean {
  if (!a.length || !b.length) return false
  return canonicalKeys(a) === canonicalKeys(b)
}

/** 快捷键显示成 'Ctrl + Shift + F' */
export function formatKeys(keys: readonly string[]): string {
  if (!keys.length) return '—'
  return keys.map(keyLabel).join(' + ')
}

/**
 * 两个 scope 是否可能同时生效。
 * 用来判断「撞车」：只有会同时生效的两条动作共用一组键才算冲突。
 */
export function scopesOverlap(a: KeyScope, b: KeyScope): boolean {
  if (a === b) return true
  // 编辑器内优先，允许和全局 / 模块共用同一个键（Ctrl+B 加粗 vs 收起侧栏）
  if (a === 'editor' || b === 'editor') return false
  // 全局随时都在，和任何模块都算重叠
  if (a === 'global' || b === 'global') return true
  // 两个不同模块不会同时挂载
  return false
}

export const DEFAULT_KEYBINDINGS: Keybindings = Object.fromEntries(
  KEYBINDING_ACTIONS.map((action) => [action, [...KEYBINDING_META[action].defaults]])
) as Keybindings

/**
 * 找出与 keys 冲突的动作（只在会同时生效的范围内比），没有冲突返回 null。
 * exclude 用来跳过正在录制的动作本身。
 */
export function findConflict(
  bindings: Keybindings,
  keys: readonly string[],
  scope: KeyScope,
  exclude?: KeybindingAction
): KeybindingAction | null {
  if (!hasRealKey(keys)) return null
  for (const action of KEYBINDING_ACTIONS) {
    if (action === exclude) continue
    const meta = KEYBINDING_META[action]
    if (meta.fixed) continue
    if (!scopesOverlap(scope, meta.scope)) continue
    if (sameCombo(bindings[action] ?? [], keys)) return action
  }
  return null
}

/** 是否被改过（用来显示「恢复默认」小按钮） */
export function isBindingChanged(bindings: Keybindings, action: KeybindingAction): boolean {
  const current = bindings[action] ?? []
  const def = KEYBINDING_META[action].defaults
  return canonicalKeys(current) !== canonicalKeys(def)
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
    if (!Array.isArray(value)) continue
    const keys = value.filter((k): k is string => typeof k === 'string' && k.length > 0)
    // 空数组是合法的「用户主动清空」，要原样保留，别回落默认值
    if (value.length > 0 && keys.length === 0) continue
    if (new Set(keys).size !== keys.length) continue
    if (keys.length && !hasRealKey(keys)) continue
    out[action] = keys
  }
  return out
}
