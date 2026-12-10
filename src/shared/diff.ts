/**
 * 保存用的行级 diff。
 *
 * 这里不做花哨的多列高亮，只回答状态栏真正关心的四件事：
 * 1. 这次保存动了几行；
 * 2. 有多少行完全没碰；
 * 3. 有多少行只是空白 / 行尾变化（格式重写）；
 * 4. 改动分成几段。
 */

export interface SaveStats {
  /** 写入的行数（新增 + 删除） */
  writtenLines: number
  /** 与磁盘完全相同的行数 */
  unchangedLines: number
  /** 去掉行尾空白后相同的行数：格式变化，不是内容重写 */
  reformattedLines: number
  /** 连续改动的段数 */
  hunks: number
  /** 保存时间（毫秒时间戳） */
  at: number
}

interface DiffLine {
  full: string
  /** 去掉行尾空白后的内容，用来判断“只是格式变化” */
  normalized: string
}

interface Op {
  type: 'same' | 'remove' | 'add'
  line: DiffLine
}

function splitLines(text: string): DiffLine[] {
  if (!text) return []
  const out: DiffLine[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch !== '\n' && ch !== '\r') continue
    const end =
      ch === '\r' && text[i + 1] === '\n' ? i + 2 : i + 1
    const full = text.slice(start, end)
    out.push({ full, normalized: full.replace(/\s+$/, '') })
    start = end
    if (end > i + 1) i += 1
  }
  if (start < text.length) {
    const full = text.slice(start)
    out.push({ full, normalized: full.replace(/\s+$/, '') })
  }
  return out
}

/** 前后各自相同的前缀 / 后缀：先把大段没动的正文摘出去，DP 只跑中间 */
function commonEdges(a: DiffLine[], b: DiffLine[]) {
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix].full === b[prefix].full) prefix++

  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix].full === b[b.length - 1 - suffix].full
  ) {
    suffix++
  }

  return { prefix, suffix }
}

/**
 * 中间段的行级 LCS。
 * 超大文件（乘积超过 150 万）直接整体视为一段改动，避免 O(n*m) 卡住 UI。
 */
function middleOps(aMiddle: DiffLine[], bMiddle: DiffLine[]): Op[] {
  const n = aMiddle.length
  const m = bMiddle.length
  if (!n && !m) return []
  if (n * m > 1_500_000) {
    return [
      ...aMiddle.map((line) => ({ type: 'remove' as const, line })),
      ...bMiddle.map((line) => ({ type: 'add' as const, line }))
    ]
  }

  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        aMiddle[i].full === bMiddle[j].full
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }

  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (aMiddle[i].full === bMiddle[j].full) {
      ops.push({ type: 'same', line: aMiddle[i++] })
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'remove', line: aMiddle[i++] })
    } else {
      ops.push({ type: 'add', line: bMiddle[j++] })
    }
  }
  while (i < n) ops.push({ type: 'remove', line: aMiddle[i++] })
  while (j < m) ops.push({ type: 'add', line: bMiddle[j++] })
  return ops
}

/**
 * 计算一次保存的统计。调用方拿它写进 NoteMutationResult，状态栏直接显示。
 */
export function computeSaveStats(before: string, after: string): SaveStats {
  const a = splitLines(before)
  const b = splitLines(after)
  const now = Date.now()

  if (before === after) {
    return {
      writtenLines: 0,
      unchangedLines: a.length,
      reformattedLines: 0,
      hunks: 0,
      at: now
    }
  }

  const { prefix, suffix } = commonEdges(a, b)
  const ops: Op[] = []
  for (let i = 0; i < prefix; i++) ops.push({ type: 'same', line: a[i] })
  ops.push(
    ...middleOps(
      a.slice(prefix, a.length - suffix),
      b.slice(prefix, b.length - suffix)
    )
  )
  for (let i = b.length - suffix; i < b.length; i++) ops.push({ type: 'same', line: b[i] })

  let unchangedLines = 0
  let writtenLines = 0
  let reformattedLines = 0
  let hunks = 0
  let inHunk = false

  // 每个 hunk 里把删/增按顺序配对，行尾空白变了但正文没变的算“格式重写”
  let removed: DiffLine[] = []
  let added: DiffLine[] = []

  const flushHunk = (): void => {
    if (!inHunk) return
    hunks++
    const pairs = Math.min(removed.length, added.length)
    for (let i = 0; i < pairs; i++) {
      if (removed[i].normalized === added[i].normalized) reformattedLines++
    }
    removed = []
    added = []
    inHunk = false
  }

  for (const op of ops) {
    if (op.type === 'same') {
      flushHunk()
      unchangedLines++
    } else {
      inHunk = true
      writtenLines++
      if (op.type === 'remove') removed.push(op.line)
      else added.push(op.line)
    }
  }
  flushHunk()

  return { writtenLines, unchangedLines, reformattedLines, hunks, at: now }
}
