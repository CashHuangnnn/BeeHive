import { randomUUID } from "crypto"
import { performance } from "perf_hooks"
import type { Cc06 } from "./cc06"
import { AgentError } from "./errors"
import type { BatchCheckpoint, LoopEvent, Message } from "./loop"
import type { modelSettings } from "./models"
import type { ProviderEvent } from "./stream"
import type { startAgentTrace } from "./trace"

export type RunMode = "foreground" | "background"
export type RunStatus = "created" | "running" | "completed" | "degraded" | "failed" | "cancelled"
export type Progress = LoopEvent | ProviderEvent
export type Answer = {
  type: "done"; messages: Message[]; outcome: "ok" | "degraded"
  metrics: ReturnType<ReturnType<typeof startAgentTrace>["summary"]>
  sop06?: ReturnType<Cc06["view"]>
}
export type Checkpoint = BatchCheckpoint & {
  version: 1
  deadline: number
  settings?: ReturnType<typeof modelSettings>
  profile: "web" | "general"
}
export type Work = (signal: AbortSignal, emit: (event: Progress) => void, save?: (point: Checkpoint) => void) => Promise<Answer>
type Terminal = Answer | { type: "error"; message: string; code?: string } | { type: "cancelled"; message: string }
type Payload = Progress | Terminal | { type: "run_start" } | { type: "run_recovered"; step: number }
export type RunEvent = Payload & { runId: string; seq: number; offset: number }
type Subscriber = (event: RunEvent) => void

export class RunError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

function publicError(err: unknown) {
  return err instanceof AgentError ? err.message.replace(/sk-[\w-]{12,}/g, "[已隐藏]") : "请求失败，请通过日志 ID 排查"
}

type RunContext = {
  mode: RunMode
  messageId: string
  traceId: string
  cursor: number
  persist?: (event: RunEvent, status: RunStatus) => void
  save?: (id: string, point: Checkpoint) => void
  finished: (run: RunController, event: Terminal, cause?: unknown) => void
}

export type SavedRun = {
  id: string; messageId: string; traceId: string; mode: RunMode; status: RunStatus
  cursor: number; seq: number; startedAt: number; events: RunEvent[]
}

// 单次执行持有取消信号与事件缓冲。HTTP 连接只是订阅者，生命周期由发起端显式选择。
export class RunController {
  readonly id: string
  private readonly abort = new AbortController()
  private readonly listeners = new Set<Subscriber>()
  private readonly started = performance.now()
  private state: RunStatus = "created"
  private sequence: number
  private readonly recent: RunEvent[] = []
  private readonly timeline: RunEvent[] = []
  private bytes = 0

  constructor(private readonly context: RunContext, saved?: SavedRun) {
    this.id = saved?.id ?? randomUUID()
    this.sequence = saved?.seq ?? context.cursor
    if (saved) {
      this.state = saved.status
      this.timeline.push(...saved.events)
      this.bytes = Buffer.byteLength(JSON.stringify(saved.events))
      this.started -= Math.max(0, Date.now() - saved.startedAt)
      // 数据库不写流式分片，旧订阅者必须先读快照，不能跨越序号缺口。
    }
  }

  get mode() { return this.context.mode }
  get messageId() { return this.context.messageId }
  get status() { return this.state }
  get seq() { return this.sequence }
  get size() { return this.bytes }
  get ended() { return this.abort.signal.aborted || (this.state !== "created" && this.state !== "running") }

  // 服务关闭时只撤销本进程的执行权。不要把用户尚未取消的后台任务改写成已取消。
  suspend() {
    this.listeners.clear()
    if (!this.ended) this.abort.abort()
  }

  start(work: Work) {
    if (this.state !== "created") throw new Error("执行已启动")
    this.state = "running"
    try {
      this.publish({ type: "run_start" })
    } catch {
      throw new RunError(503, "STORAGE_ERROR", "无法保存任务，尚未开始执行")
    }
    // 发起方有机会先订阅 run_start，再执行可能同步大量发事件的适配器。
    queueMicrotask(() => { if (!this.ended) void this.execute(work) })
  }

  recover(work: Work, step: number) {
    if (this.state !== "running") throw new Error("只能恢复运行中的任务")
    this.publish({ type: "run_recovered", step })
    queueMicrotask(() => { if (!this.ended) void this.execute(work) })
  }

  interrupt(code: string, message: string) {
    this.finish({ type: "error", code, message })
  }

  private async execute(work: Work) {
    try {
      const answer = await work(this.abort.signal, event => {
        if (this.ended) return
        // 即使上游不断切换分片类型，快照也要有界。
        if (this.timeline.length >= 16_384 || this.bytes >= 4_000_000) {
          this.finish({ type: "error", message: "本次输出超过运行快照容量" })
          return
        }
        this.publish(event)
      }, this.context.save && (point => {
        if (!this.ended) this.context.save!(this.id, point)
      }))
      this.finish(answer)
    } catch (err) {
      this.finish({ type: "error", message: publicError(err) }, err)
    }
  }

  cancel() {
    this.finish({ type: "cancelled", message: "已停止生成" })
  }

  private finish(event: Terminal, cause?: unknown) {
    if (this.ended) return
    const status = event.type === "done" ? (event.outcome === "ok" ? "completed" : "degraded") :
      event.type === "cancelled" ? "cancelled" : "failed"
    // 先原子提交，才能让观察者看到成功。提交失败时保留原历史，明确报告未确认。
    let terminal = this.envelope(event)
    try {
      this.context.persist?.(terminal, status)
      this.state = status
    } catch (error) {
      this.state = "failed"
      cause = error
      event = { type: "error", code: "STORAGE_ERROR", message: "任务状态未能保存，请核对结果后再操作" }
      terminal = this.envelope(event)
      try { this.context.persist?.(terminal, this.state) } catch { /* 磁盘仍不可写 */ }
    }
    if (event.type !== "done") this.abort.abort()
    this.append(terminal, () => this.context.finished(this, event, cause))
    this.listeners.clear()
  }

  private envelope(payload: Payload): RunEvent {
    return { ...payload, seq: this.sequence + 1, runId: this.id, offset: performance.now() - this.started }
  }

  private publish(payload: Payload) {
    const event = this.envelope(payload)
    this.context.persist?.(event, this.state)
    this.append(event)
  }

  private append(event: RunEvent, commit?: () => void) {
    this.sequence = event.seq
    this.recent.push(event)
    if (this.recent.length > 256) this.recent.shift()
    // 增量流保留精确序号，快照合并相邻文本分片，并以最后一个分片的序号为水位。
    const last = this.timeline[this.timeline.length - 1]
    if (event.type === "delta" && last?.type === "delta" && last.field === event.field) {
      // 合并后不会保留每个分片的外层字段，避免细粒度流比等长整段文本更早用完预算。
      this.bytes += Buffer.byteLength(JSON.stringify(event.value)) - 2
      this.timeline[this.timeline.length - 1] = { ...event, value: last.value + event.value }
    } else {
      this.bytes += Buffer.byteLength(JSON.stringify(event))
      this.timeline.push(event)
    }
    commit?.()
    for (const listener of this.listeners) {
      try { listener(event) } catch { this.listeners.delete(listener) }
    }
  }

  snapshot() {
    return { runId: this.id, messageId: this.messageId, traceId: this.context.traceId, mode: this.mode,
      status: this.status, seq: this.seq, events: this.timeline.slice() }
  }

  subscribe(after: number, listener: Subscriber) {
    if (!Number.isSafeInteger(after) || after < this.context.cursor || after > this.seq) {
      throw new RunError(400, "INVALID_CURSOR", "事件序号不属于本次执行")
    }
    if (after < (this.recent[0]?.seq ?? this.seq + 1) - 1) {
      throw new RunError(409, "SNAPSHOT_REQUIRED", "事件已超出保留范围，请重新读取快照")
    }
    if (this.listeners.size >= 16) throw new RunError(429, "SUBSCRIBER_LIMIT", "本次执行的订阅数已满")
    // 同一同步区间完成补发与订阅，避免快照之后出现事件缺口。
    for (const event of this.recent) if (event.seq > after) listener(event)
    if (!this.ended) this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}
