import { promises as fs } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../fs/atomicWrite'
import type {
  CheckinsFile,
  CheckinReminder,
  CheckinRemindersFile,
  Countdown,
  CountdownsFile,
  GoalLabel,
  GoalNode,
  GoalsFile,
  GoalsSnapshot,
  LabelsFile,
  LabelTone
} from '../../shared/types'

/**
 * 工作区 meta/ 目录下五份 JSON 的读写。
 *
 * 为什么整份读写：目标树、标记字典、倒数日、打卡记录、提醒配置的数据量都很小，
 * 一份文件一次原子写最简单，也不会出现"改到一半字段丢了"的情况。
 * 每次读取都做一遍规范化，坏数据不至于让整个模块打不开。
 */

const META_DIR = 'meta'
const GOALS_FILE = 'goals.json'
const LABELS_FILE = 'labels.json'
const COUNTDOWNS_FILE = 'countdowns.json'
const CHECKINS_FILE = 'checkins.json'
const REMINDERS_FILE = 'reminders.json'

/** 新工作区第一次打开目标页时使用的默认标记：与 ui.html 草图一致 */
export const DEFAULT_LABELS: GoalLabel[] = [
  { id: 'exam-required', name: '必考', tone: 'red', desc: '考试必出，优先安排' },
  { id: 'hard', name: '难点', tone: 'amber', desc: '反复卡住的内容' },
  { id: 'failed', name: '已挂过', tone: 'gray', desc: '需要重考' }
]

const TONES: LabelTone[] = [
  'red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink', 'gray'
]

/** 旧版灰阶档位 → 新色调；读老工作区的 labels.json 时不丢标记，只是换个颜色 */
const LEGACY_TONES: Record<string, LabelTone> = {
  t1: 'red',
  t2: 'blue',
  t3: 'gray'
}

/** meta 目录的绝对路径 */
function metaDir(root: string): string {
  return join(root, META_DIR)
}

/** 读 JSON；文件不存在或解析失败返回 null，由调用方回落默认值 */
async function readJson(file: string): Promise<unknown | null> {
  try {
    const raw = await fs.readFile(file, 'utf8')
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

/** 写 JSON：先建 meta 目录，再原子替换（外部 AI 也可能同时写这份文件） */
async function writeJson(root: string, name: string, data: unknown): Promise<void> {
  await fs.mkdir(metaDir(root), { recursive: true })
  await atomicWriteFile(join(metaDir(root), name), JSON.stringify(data, null, 2) + '\n')
}

/** 日期只接受 YYYY-MM-DD，其余一律置空，避免把时间戳塞进目标日期 */
function normalizeDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
}

/** 单个目标节点的规范化：字段类型不对就丢弃，parent 指向不存在的节点时提升为顶层 */
function normalizeNode(raw: unknown): GoalNode | null {
  if (!raw || typeof raw !== 'object') return null
  const n = raw as Record<string, unknown>
  const id = typeof n.id === 'string' ? n.id : ''
  const name = typeof n.name === 'string' ? n.name.trim() : ''
  const kind = n.kind === 'group' || n.kind === 'goal' ? n.kind : null
  if (!id || !name || !kind) return null

  const node: GoalNode = {
    id,
    kind,
    name,
    parent: typeof n.parent === 'string' && n.parent ? n.parent : null
  }

  if (typeof n.sort === 'number' && Number.isFinite(n.sort)) node.sort = n.sort

  // 只有目标才有目录 / 标记 / 日期 / 备注；分组带了这些字段也丢掉
  if (kind === 'goal') {
    node.path = typeof n.path === 'string' && n.path.trim() ? n.path.replace(/\\/g, '/') : null
    node.labels = Array.isArray(n.labels)
      ? n.labels.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : []
    node.exam = normalizeDate(n.exam)
    node.note = typeof n.note === 'string' ? n.note : ''
  }

  return node
}

/**
 * 整棵树的规范化。
 * 参数 raw：从磁盘读出的任意值。
 * 返回：合法节点数组；顺带修掉重复 id、自引用与"父节点不存在"这三种坏结构。
 */
function normalizeGoals(raw: unknown): GoalsFile {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const list = Array.isArray(source.nodes) ? source.nodes : []

  const seen = new Set<string>()
  const nodes: GoalNode[] = []
  for (const item of list) {
    const node = normalizeNode(item)
    if (!node || seen.has(node.id)) continue
    seen.add(node.id)
    nodes.push(node)
  }

  // 父节点可能指向同批里不存在（或被丢弃）的节点：提升为顶层，而不是整棵子树消失
  for (const node of nodes) {
    if (node.parent && (!seen.has(node.parent) || node.parent === node.id)) node.parent = null
  }

  // 防环：沿父链最多走节点数个，超过说明有环，直接提升为顶层
  const byId = new Map(nodes.map((n) => [n.id, n]))
  for (const node of nodes) {
    let cur = node.parent
    let guard = 0
    while (cur && guard <= nodes.length) {
      if (cur === node.id) {
        node.parent = null
        break
      }
      cur = byId.get(cur)?.parent ?? null
      guard += 1
    }
    if (guard > nodes.length) node.parent = null
  }

  return { version: 1, nodes }
}

/** 标记字典的规范化：id/name 必填；老灰阶档位自动映射到新色调，未知值回落 blue */
function normalizeLabels(raw: unknown): LabelsFile {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const list = Array.isArray(source.labels) ? source.labels : []
  const seen = new Set<string>()
  const labels: GoalLabel[] = []

  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const l = item as Record<string, unknown>
    const id = typeof l.id === 'string' ? l.id : ''
    const name = typeof l.name === 'string' ? l.name.trim() : ''
    if (!id || !name || seen.has(id)) continue
    seen.add(id)
    const rawTone = typeof l.tone === 'string' ? l.tone : ''
    const tone = TONES.includes(rawTone as LabelTone)
      ? (rawTone as LabelTone)
      : (LEGACY_TONES[rawTone] ?? 'blue')
    const desc = typeof l.desc === 'string' ? l.desc.trim() : ''
    labels.push(desc ? { id, name, tone, desc } : { id, name, tone })
  }

  return { version: 1, labels }
}

/** 倒数日的规范化：标题与日期必填，绑定目标时目标不存在则退化为手填 */
function normalizeCountdowns(raw: unknown, goalIds: Set<string>): CountdownsFile {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const list = Array.isArray(source.items) ? source.items : []
  const seen = new Set<string>()
  const items: Countdown[] = []

  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const c = item as Record<string, unknown>
    const id = typeof c.id === 'string' ? c.id : ''
    const title = typeof c.title === 'string' ? c.title.trim() : ''
    const date = normalizeDate(c.date)
    if (!id || !title || !date || seen.has(id)) continue
    seen.add(id)
    const goalId = typeof c.goalId === 'string' && goalIds.has(c.goalId) ? c.goalId : null
    items.push({
      id,
      title,
      date,
      goalId,
      note: typeof c.note === 'string' ? c.note : ''
    })
  }

  return { version: 1, items }
}

/** HH:MM（24 小时制）校验；非法值返回 null，由调用方丢弃或回落 */
function normalizeTime(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(value)
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
}

/**
 * 打卡记录的规范化：只保留仍存在的目标、合法的 YYYY-MM-DD 日期。
 * 同一目标内去重并升序排列；已删目标的记录直接丢弃，不留在文件里占空间。
 */
function normalizeCheckins(raw: unknown, goalIds: Set<string>): CheckinsFile {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const daysRaw = source.days && typeof source.days === 'object' ? (source.days as Record<string, unknown>) : {}
  const days: Record<string, string[]> = {}

  for (const [goalId, value] of Object.entries(daysRaw)) {
    if (!goalIds.has(goalId) || !Array.isArray(value)) continue
    const unique = new Set<string>()
    for (const item of value) {
      const date = normalizeDate(item)
      if (date) unique.add(date)
    }
    if (unique.size) days[goalId] = [...unique].sort()
  }

  return { version: 1, days }
}

/** "稍后提醒"分钟数的合法档位；非法值回落 10 */
const SNOOZE_OPTIONS = [5, 10, 30, 60]

/**
 * 提醒配置的规范化。
 * 单条提醒：id/time/scope 必填且合法；scope 为 'all' 或仍存在的目标 id。
 * 已删目标的提醒丢弃，避免出现点了却打不开的幽灵提醒。
 */
function normalizeReminders(raw: unknown, goalIds: Set<string>): CheckinRemindersFile {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const list = Array.isArray(source.times) ? source.times : []
  const seen = new Set<string>()
  const times: CheckinReminder[] = []

  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const id = typeof r.id === 'string' ? r.id : ''
    const time = normalizeTime(r.time)
    const scopeRaw = typeof r.scope === 'string' ? r.scope : ''
    const scope = scopeRaw === 'all' || goalIds.has(scopeRaw) ? scopeRaw : ''
    if (!id || !time || !scope || seen.has(id)) continue
    seen.add(id)
    times.push({ id, time, scope, on: r.on !== false })
  }

  const snoozeRaw = typeof source.snooze === 'number' ? source.snooze : 10
  const snooze = SNOOZE_OPTIONS.includes(snoozeRaw) ? snoozeRaw : 10

  return { version: 1, enabled: source.enabled !== false, snooze, times }
}

/**
 * 读取一份快照（目标 + 标记 + 倒数日 + 打卡记录 + 提醒配置）。
 * 参数 root：工作区绝对路径。
 * 返回：五份都规范化过的数据；首次使用且文件不存在时给出默认标记与默认提醒配置。
 */
export async function readMeta(root: string): Promise<GoalsSnapshot> {
  const [goalsRaw, labelsRaw, countdownsRaw, checkinsRaw, remindersRaw] = await Promise.all([
    readJson(join(metaDir(root), GOALS_FILE)),
    readJson(join(metaDir(root), LABELS_FILE)),
    readJson(join(metaDir(root), COUNTDOWNS_FILE)),
    readJson(join(metaDir(root), CHECKINS_FILE)),
    readJson(join(metaDir(root), REMINDERS_FILE))
  ])

  const goals = normalizeGoals(goalsRaw)
  // 文件不存在时给一份默认标记；文件存在但被清空则尊重用户的空字典
  const labels = labelsRaw ? normalizeLabels(labelsRaw) : { version: 1, labels: [...DEFAULT_LABELS] }
  const goalIds = new Set(goals.nodes.filter((n) => n.kind === 'goal').map((n) => n.id))
  const countdowns = normalizeCountdowns(countdownsRaw, goalIds)
  const checkins = normalizeCheckins(checkinsRaw, goalIds)
  // 提醒文件不存在时给一份默认关闭的配置，不擅自给用户造提醒
  const reminders = remindersRaw
    ? normalizeReminders(remindersRaw, goalIds)
    : { version: 1, enabled: false, snooze: 10, times: [] }

  return { goals, labels, countdowns, checkins, reminders }
}

/** 写入目标树，返回规范化后的结果（界面用返回值刷新，避免和磁盘不一致） */
export async function writeGoals(root: string, nodes: unknown): Promise<GoalsFile> {
  const file = normalizeGoals({ nodes })
  await writeJson(root, GOALS_FILE, file)
  return file
}

/** 写入标记字典 */
export async function writeLabels(root: string, labels: unknown): Promise<LabelsFile> {
  const file = normalizeLabels({ labels })
  await writeJson(root, LABELS_FILE, file)
  return file
}

/**
 * 写入倒数日。
 * 参数 goalIds：当前所有目标 id，用来把已失效的绑定清成手填（目标被删后倒数日不该消失）。
 */
export async function writeCountdowns(
  root: string,
  items: unknown,
  goalIds: Set<string>
): Promise<CountdownsFile> {
  const file = normalizeCountdowns({ items }, goalIds)
  await writeJson(root, COUNTDOWNS_FILE, file)
  return file
}

/**
 * 写入打卡记录。
 * 参数 goalIds：当前所有目标 id，用来清掉已删目标的历史打卡。
 */
export async function writeCheckins(
  root: string,
  days: unknown,
  goalIds: Set<string>
): Promise<CheckinsFile> {
  const file = normalizeCheckins({ days }, goalIds)
  await writeJson(root, CHECKINS_FILE, file)
  return file
}

/** 写入提醒配置，返回规范化后的结果供界面刷新 */
export async function writeReminders(
  root: string,
  raw: unknown,
  goalIds: Set<string>
): Promise<CheckinRemindersFile> {
  const file = normalizeReminders(raw, goalIds)
  await writeJson(root, REMINDERS_FILE, file)
  return file
}
