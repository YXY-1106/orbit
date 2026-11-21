import { promises as fs } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../fs/atomicWrite'
import type {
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
 * 工作区 meta/ 目录下三份 JSON 的读写。
 *
 * 为什么整份读写：目标树、标记字典、倒数日的数据量都很小（几十条），
 * 一份文件一次原子写最简单，也不会出现"改到一半字段丢了"的情况。
 * 每次读取都做一遍规范化，坏数据不至于让整个模块打不开。
 */

const META_DIR = 'meta'
const GOALS_FILE = 'goals.json'
const LABELS_FILE = 'labels.json'
const COUNTDOWNS_FILE = 'countdowns.json'

/** 新工作区第一次打开目标页时使用的默认标记：三档灰阶各一 */
export const DEFAULT_LABELS: GoalLabel[] = [
  { id: 'exam-required', name: '必考', tone: 't1' },
  { id: 'hard', name: '难点', tone: 't2' },
  { id: 'failed', name: '已挂过', tone: 't3' }
]

const TONES: LabelTone[] = ['t1', 't2', 't3']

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

/** 标记字典的规范化：id/name 必填，档位不认识时按 t2 处理 */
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
    const tone = TONES.includes(l.tone as LabelTone) ? (l.tone as LabelTone) : 't2'
    labels.push({ id, name, tone })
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

/**
 * 读取一份快照（目标 + 标记 + 倒数日）。
 * 参数 root：工作区绝对路径。
 * 返回：三份都规范化过的数据；首次使用且文件不存在时给出默认标记。
 */
export async function readMeta(root: string): Promise<GoalsSnapshot> {
  const [goalsRaw, labelsRaw, countdownsRaw] = await Promise.all([
    readJson(join(metaDir(root), GOALS_FILE)),
    readJson(join(metaDir(root), LABELS_FILE)),
    readJson(join(metaDir(root), COUNTDOWNS_FILE))
  ])

  const goals = normalizeGoals(goalsRaw)
  // 文件不存在时给一份默认标记；文件存在但被清空则尊重用户的空字典
  const labels = labelsRaw ? normalizeLabels(labelsRaw) : { version: 1, labels: [...DEFAULT_LABELS] }
  const goalIds = new Set(goals.nodes.filter((n) => n.kind === 'goal').map((n) => n.id))
  const countdowns = normalizeCountdowns(countdownsRaw, goalIds)

  return { goals, labels, countdowns }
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
