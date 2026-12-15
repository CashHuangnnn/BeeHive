import { AgentError } from "./errors"

export function cancelled() {
  return new AgentError("CANCELLED", "已停止生成")
}

// 兼容没有 AbortSignal.any/timeout 的运行环境。既通知协作方取消，也停止等待失联的任务。
export async function withDeadline<T>(
  parent: AbortSignal | undefined,
  ms: number,
  timeout: AgentError,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parent?.aborted) throw cancelled()
  const child = new AbortController()
  let rejectWait!: (error: AgentError) => void
  const interrupted = new Promise<never>((_, reject) => { rejectWait = reject })
  const stop = (error: AgentError) => {
    rejectWait(error)
    child.abort()
  }
  const abort = () => stop(cancelled())
  parent?.addEventListener("abort", abort, { once: true })
  const timer = setTimeout(() => stop(timeout), ms)
  try {
    return await Promise.race([interrupted, Promise.resolve().then(() => {
      if (child.signal.aborted) throw cancelled()
      return work(child.signal)
    })])
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener("abort", abort)
  }
}

export function backoff(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(cancelled())
    const stop = () => {
      clearTimeout(timer)
      reject(cancelled())
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop)
      resolve()
    }, ms)
    signal.addEventListener("abort", stop, { once: true })
  })
}
