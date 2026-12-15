import { promises as fs } from "fs"
import { join } from "path"

const levels = { debug: 10, info: 20, warn: 30, error: 40 }
type Level = keyof typeof levels
type Fields = Record<string, string | number | boolean | undefined | string[]>
export type Log = (level: Level, event: string, fields?: Fields) => void

type Options = {
  level?: string
  directory?: string
  maxBytes?: number
  output?: (line: string) => void
}

// 单进程串行写入。重启时接着上次的文件大小计算，只保留三份旧文件。
function rotatingFile(directory: string, maxBytes: number) {
  const file = join(directory, "beehive.jsonl")
  let size: number | undefined
  async function rename(from: string, to: string) {
    try {
      await fs.rename(from, to)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  return async (line: string) => {
    if (size === undefined) {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 })
      const handle = await fs.open(file, "a", 0o600)
      try {
        size = (await handle.stat()).size
      } finally {
        await handle.close()
      }
    }
    const bytes = Buffer.byteLength(line)
    if (size > 0 && size + bytes > maxBytes) {
      await rename(file + ".2", file + ".3")
      await rename(file + ".1", file + ".2")
      await rename(file, file + ".1")
      size = 0
    }
    await fs.appendFile(file, line, { mode: 0o600 })
    size += bytes
  }
}

export function createLogger(options: Options = {}) {
  const output = options.output ?? console.log
  const level = options.level?.toLowerCase()
  const threshold = level && Object.prototype.hasOwnProperty.call(levels, level)
    ? levels[level as Level] : levels.info
  let append = options.directory ? rotatingFile(options.directory, options.maxBytes ?? 5 * 1024 * 1024) : undefined
  let queue = Promise.resolve()
  let pending = 0
  let dropped = 0

  function write(level: Level, event: string, fields: Fields = {}) {
    const line = JSON.stringify({ ...fields, time: new Date().toISOString(), level, event })
    try {
      output(line)
    } catch {
      // 终端不可用时仍可写入文件。
    }
    return line
  }

  const log: Log = (level, event, fields) => {
    if (levels[level] < threshold) return
    const line = write(level, event, fields)
    if (!append) return
    // 磁盘繁忙时限制内存占用，聊天响应不等待落盘。
    if (pending >= 1024) {
      dropped++
      return
    }
    pending++
    queue = queue.then(async () => {
      try {
        await append?.(line + "\n")
      } catch {
        append = undefined
        write("error", "logger.file_disabled")
      } finally {
        pending--
        if (dropped && !pending) {
          write("warn", "logger.file_dropped", { dropped })
          dropped = 0
        }
      }
    })
  }
  return { log, flush: () => queue }
}
