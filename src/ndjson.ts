import type { ServerResponse } from "http"

export const subscriberLimits = { queueBytes: 256 * 1024, drainMs: 10_000 }

// 每个观察者有独立队列。write 返回 false 时该条已经被接收，drain 后只发送后续行。
// 合并网络写入时保留每个 NDJSON 事件的序号，旧客户端仍可检查有无断档。
export function ndjsonWriter(res: ServerResponse, limits = subscriberLimits) {
  const pending: { text: string; bytes: number; delta: boolean }[] = []
  let bytes = 0, closed = false, ending = false
  let timer: NodeJS.Timeout | undefined
  function dispose() {
    closed = true
    if (timer) clearTimeout(timer)
    timer = undefined
    res.off("drain", drain)
    pending.length = bytes = 0
  }
  function detach() {
    dispose()
    res.destroy()
  }
  function flush(text: string) {
    if (res.write(text)) return
    timer = setTimeout(detach, limits.drainMs)
    res.once("drain", drain)
  }
  function drain() {
    if (timer) clearTimeout(timer)
    timer = undefined
    while (!closed && !timer && pending.length) {
      const row = pending.shift()!
      bytes -= row.bytes
      flush(row.text)
    }
    if (ending && !closed && !timer) res.end()
  }
  res.once("close", dispose)
  return {
    write(event: { type: string }) {
      if (closed || ending || res.destroyed || res.writableEnded) return
      const text = JSON.stringify(event) + "\n"
      if (!timer) return flush(text)
      const size = Buffer.byteLength(text)
      if (size + bytes > limits.queueBytes) return detach()
      bytes += size
      const last = pending[pending.length - 1]
      if (event.type === "delta" && last?.delta && last.bytes + size <= 16 * 1024) {
        last.text += text
        last.bytes += size
      } else pending.push({ text, bytes: size, delta: event.type === "delta" })
    },
    end() {
      if (ending || closed || res.destroyed || res.writableEnded) return
      ending = true
      if (!timer) res.end()
    },
  }
}
