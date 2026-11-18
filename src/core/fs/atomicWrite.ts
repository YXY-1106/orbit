import { promises as fs } from 'fs'
import { dirname, join } from 'path'
import { randomBytes } from 'crypto'

/**
 * 原子写入：先写临时文件，落盘后再替换目标文件。
 *
 * 为什么必须这样：应用、置顶小窗、外部 AI 可能同时改同一个文件，
 * 直接写会出现"写到一半崩溃 = 文件半截"的情况。
 */
export async function atomicWriteFile(target: string, data: string): Promise<void> {
  const dir = dirname(target)
  await fs.mkdir(dir, { recursive: true })

  const tmp = join(dir, `.orbit-${randomBytes(6).toString('hex')}.tmp`)
  const handle = await fs.open(tmp, 'w')

  try {
    await handle.writeFile(data, 'utf8')
    // fsync：确保内容真正落到磁盘，而不是只进了系统缓存
    await handle.sync()
  } finally {
    await handle.close()
  }

  try {
    await renameWithRetry(tmp, target)
  } catch (err) {
    // 替换失败时清掉临时文件，避免留下垃圾
    await fs.unlink(tmp).catch(() => undefined)
    throw err
  }
}

/**
 * Windows 上目标文件被其他进程占用时，rename 会抛 EPERM / EBUSY。
 * 杀毒扫描、Everything 索引、编辑器打开文件都会造成这种情况，
 * 所以必须退避重试，而不是一次失败就放弃。
 */
async function renameWithRetry(from: string, to: string, attempts = 5): Promise<void> {
  let delay = 20
  for (let i = 0; i < attempts; i++) {
    try {
      await fs.rename(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
      if (!retryable || i === attempts - 1) throw err
      await new Promise((r) => setTimeout(r, delay))
      delay *= 2
    }
  }
}
