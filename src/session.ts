import { TokenMeter } from "./token-meter"
import { isHistoryTool } from "./history-tools"
import type { StagedSummary, Summarize } from "./compaction"
import { fold, withoutReasoning, type Digest } from "./context"
import { manageMemory, memoryOwner, recall } from "./memory"
import { createHash, randomBytes, randomUUID } from "crypto"
import { AgentError, errorDetails } from "./errors"
import type { Log } from "./logger"
import type { Message } from "./loop"
import { RunController, RunError, type RunMode, type Work } from "./run"
import { retention, type Identity, type SessionStore, type StoredRun } from "./persistence"

export type Resume = (session: Session, saved: StoredRun, log: Log) => { work: Work; step: number } | undefined
const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const missing = () => new RunError(404, "NOT_FOUND", "会话或执行不存在，可能已过期或被删除")
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

// 在线会话允许中途切换模型。存储上限不随本轮模型缩小，每步另按目标模型裁剪发送副本。
const onlineHistory = { turns: 128, messages: 512, chars: 1_200_000 }
const smallHistory = { turns: 12, messages: 120, chars: 400_000 }

// 一个会话绑定一种模型模式，只有服务端已提交的完整轮次才能进入下一次模型调用。
export class Session {
  readonly meter = new TokenMeter()
  private failedSummaries = 0
  private cooldown?: { at: number; turns: number }
  private cursor = 0
  private active?: RunController
  private readonly runs = new Map<string, RunController>()
  private readonly messages = new Map<string, string>()
  private turns: { messages: Message[]; length: number }[] = []
  private digest?: Digest
  private summarizing?: AbortController
  private business = false
  private touched: number
  private persistedAt: number

  constructor(readonly mock: boolean, private readonly now: () => number,
    private readonly store?: SessionStore, readonly id: string = randomUUID()) {
    this.persistedAt = this.touched = now()
  }

  get chatKey() { return "managed:" + this.id }
  get busy() { return !!this.active || !!this.summarizing }
  get summary() { return this.business ? undefined : this.digest }
  get hasBusiness() { return this.business }
  get lastAccess() { return this.touched }
  touch() {
    const time = this.now()
    if (!this.business && time - this.persistedAt >= 60_000) {
      this.store?.touch(this.id, time)
      this.persistedAt = time
    }
    this.touched = time
  }

  allowCompact() {
    return !this.cooldown || this.cooldown.turns >= 4 || this.now() - this.cooldown.at >= 300_000
  }

  storagePressure() {
    return this.turns.length >= onlineHistory.turns ||
      this.turns.reduce((sum, t) => sum + t.messages.length, 0) >= onlineHistory.messages - 2 ||
      this.turns.reduce((sum, t) => sum + t.length, 0) >= onlineHistory.chars * .95
  }

  private withTurn(messages: Message[], staged?: Digest) {
    // 自动提炼在本轮成功时才生效。错误、取消、崩溃均沿用上一次已提交的原始历史。
    const skip = staged ? staged.turns - (this.summary?.turns ?? 0) : 0
    const base = staged ?? this.summary
    const limits = this.mock || this.business ? smallHistory : onlineHistory
    const history = messages.map(m => m.type === "tool_result" && isHistoryTool(m.name) && !m.error
      ? { ...m, value: "历史查询结果不重复保留，需要时请重新查询" } : withoutReasoning(m))
    const turns = [...this.turns.slice(skip), { messages: history, length: JSON.stringify(history).length }]
    let count = 0, length = 0
    for (let i = turns.length - 1; i >= 0; i--) {
      count += turns[i].messages.length
      length += turns[i].length
      if (turns.length - i > limits.turns || count > limits.messages || length > limits.chars) {
        return {
          turns: turns.slice(i + 1),
          digest: this.business ? undefined : fold(base, turns.slice(0, i + 1).map(t => t.messages)),
        }
      }
    }
    return { turns, digest: base }
  }

  private accept(state: ReturnType<Session["withTurn"]>) {
    this.turns = state.turns
    this.digest = state.digest
  }

  contextInfo() {
    return { retained: this.turns.length, digest: this.summary, business: this.business }
  }

  async compact(clear = false, summarize?: Summarize, signal?: AbortSignal) {
    if (this.busy) throw new RunError(409, "SESSION_BUSY", "请等待当前任务结束")
    if (this.business) throw new RunError(409, "PRIVATE_SESSION", "客服会话不支持摘要")
    if (!clear && this.turns.length <= 2) return this.contextInfo()
    const retained = clear ? this.turns : this.turns.slice(-2)
    const older = this.turns.slice(0, -2).map(t => t.messages)
    if (this.mock && summarize) throw new RunError(400, "MOCK_SESSION", "模拟会话仅支持本地压缩")
    const controller = this.summarizing = new AbortController()
    const cancel = () => controller.abort()
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      let result: Awaited<ReturnType<Summarize>> | undefined
      if (summarize) {
        try {
          result = await summarize(this.digest, older, controller.signal)
        } catch (error) {
          if (controller.signal.aborted) throw new RunError(409, "CANCELLED", "已取消压缩")
          if (error instanceof AgentError && error.code === "MODEL_TIMEOUT") {
            throw new RunError(504, "COMPACTION_TIMEOUT", "提炼超时，已保留原上下文")
          }
          throw new RunError(502, "COMPACTION_FAILED", "提炼失败，已保留原上下文。可重试或使用本地压缩。")
        }
      }
      if (controller.signal.aborted || signal?.aborted) throw new RunError(409, "CANCELLED", "已取消压缩")
      const next = clear ? undefined : result?.digest ?? fold(this.digest, older)
      this.store?.compact(this.id, retained.map(t => t.messages), next, this.now())
      this.accept({ turns: retained, digest: next })
      this.failedSummaries = 0
      this.cooldown = clear ? undefined : { at: this.now(), turns: 0 }
      return { ...this.contextInfo(), usage: result?.usage }
    } finally {
      signal?.removeEventListener("abort", cancel)
      this.summarizing = undefined
    }
  }

  history(_question: string) {
    // 存储上限已经在 withTurn 中执行。预算由每步投影统一计算，不能在此静默丢掉一个旧轮次。
    return this.turns.flatMap(t => t.messages)
  }

  find(runId: unknown, messageId?: unknown) {
    const run = typeof runId === "string" ? this.runs.get(runId) :
      runId === undefined ? [...this.runs.values()].find(r => r.messageId === messageId) : undefined
    if (!run || (messageId !== undefined && run.messageId !== messageId)) throw missing()
    return run
  }

  start(messageId: string, mode: RunMode, traceId: string, log: Log,
    prepare: () => { work: Work; business: boolean; staged?: StagedSummary }, request?: object) {
    if (typeof messageId !== "string" || !uuid.test(messageId) || !["foreground", "background"].includes(mode)) {
      throw new RunError(400, "INVALID_RUN", "请提供有效的消息 ID 与运行模式")
    }
    const fingerprint = request ? digest(JSON.stringify(request)) : ""
    if (this.messages.has(messageId) && this.messages.get(messageId) !== fingerprint) {
      throw new RunError(409, "MESSAGE_CONFLICT", "消息 ID 已用于不同的请求")
    }
    if (this.messages.has(messageId)) throw new RunError(409, "DUPLICATE_MESSAGE", "这条消息已经处理，请读取原执行快照")
    if (this.busy) throw new RunError(409, "SESSION_BUSY", "请等待本会话的任务完成或先取消")
    if (this.messages.size >= 2048) throw new RunError(409, "SESSION_FULL", "会话已达到消息上限，请新建对话")
    // 参数检查、占用写入权和记录消息 ID 同步完成，失败的参数检查不消耗 ID。
    const { work, business, staged } = prepare()
    if (business && !this.business) {
      // 切换到专用客服模式后整个会话只存在于内存，重启不能恢复身份或授权。
      this.store?.remove(this.id)
      this.digest = undefined
      this.business = true
    }
    const after = this.cursor
    const run = this.controller({ messageId, mode, traceId, cursor: after, fingerprint }, log, undefined, staged)
    run.start(work)
    this.active = run
    this.messages.set(messageId, fingerprint)
    this.runs.set(run.id, run)
    log("info", "run.start", { runId: run.id, mode })
    return { run, after }
  }

  private controller(identity: Identity, log: Log, saved?: StoredRun, staged?: StagedSummary) {
    const store = this.business ? undefined : this.store
    let pending: ReturnType<Session["withTurn"]> | undefined
    return new RunController({
      messageId: identity.messageId, mode: identity.mode, traceId: identity.traceId, cursor: identity.cursor,
      persist: store && ((event, status) => {
        pending = event.type === "done" ? this.withTurn(event.messages, staged?.digest) : undefined
        store.record(this.id, identity, event, status, this.now(), pending?.turns.map(t => t.messages), pending?.digest)
      }),
      save: store && identity.mode === "background" ? (id, point) => {
        const skipped = store.save(id, point)
        if (skipped) log("warn", "checkpoint.skipped", { runId: id, bytes: skipped, step: point.step })
        return skipped
      } : undefined,
      finished: (ended, event, cause) => {
        if (this.active !== ended) return
        if (event.type === "done") {
          this.accept(pending ?? this.withTurn(event.messages, staged?.digest))
          if (this.cooldown) this.cooldown.turns++
          if (staged?.digest || (staged?.attempted && ++this.failedSummaries >= 2)) {
            this.failedSummaries = 0
            this.cooldown = { at: this.now(), turns: 0 }
          }
        }
        pending = undefined
        this.cursor = ended.seq
        this.active = undefined
        this.persistedAt = this.touched = this.now()
        this.trimRuns()
        log(cause ? "error" : "info", "run.end", { runId: ended.id, mode: identity.mode, status: ended.status,
          seq: ended.seq, ...(cause ? errorDetails(cause) : {}) })
      },
    }, saved)
  }

  restore(touched: number, history: Message[][], log: Log, resume: Resume) {
    if (!this.store) throw new Error("未配置会话存储")
    this.persistedAt = this.touched = touched
    this.digest = this.store.digest(this.id)
    if (this.digest?.summary) this.cooldown = this.store.archive.cooldown(this.id)
    for (const messages of history) this.accept(this.withTurn(messages))
    for (const item of this.store.submissions(this.id)) this.messages.set(item.messageId, item.fingerprint)
    for (const saved of this.store.load(this.id)) {
      const write: Log = (level, name, fields) => log(level, name, { ...fields, traceId: saved.traceId })
      const { cursor, messageId, traceId, mode } = saved
      const run = this.controller({ cursor, messageId, traceId, mode, fingerprint: this.messages.get(messageId)! }, write, saved)
      this.runs.set(run.id, run)
      this.cursor = run.seq
      if (run.ended) continue
      this.active = run
      if (saved.uncertain) {
        run.interrupt("NEEDS_REVIEW", "服务中断，部分工具调用没有确认结果。请核对执行轨迹，系统未自动重试。")
      } else if (saved.mode === "foreground") {
        run.cancel()
      } else if (saved.checkpoint && saved.checkpoint.deadline <= this.now()) {
        run.interrupt("EXPIRED", "任务已超过原定截止时间，未自动重试。")
      } else {
        const next = !saved.claimed && saved.checkpoint ? resume(this, saved, write) : undefined
        if (next) {
          run.recover(next.work, next.step)
          write("info", "run.recovered", { runId: run.id, step: next.step })
        } else {
          if (saved.events.some(e => e.type === "checkpoint_skipped")) {
            run.interrupt("CHECKPOINT_LIMIT", "上次检查点超过容量，服务中断后未重新调用工具。")
          } else run.interrupt("INTERRUPTED", "服务中断，没有可安全继续的检查点，未重发请求。")
        }
      }
    }
  }

  suspend() { this.summarizing?.abort(); this.active?.suspend() }

  private trimRuns() {
    let bytes = 0, count = 0
    for (const run of [...this.runs.values()].reverse()) {
      bytes += run.size
      if (++count > 4 || (count > 1 && bytes > 4_000_000)) this.runs.delete(run.id)
    }
  }
}

export class SessionManager {
  private readonly entries = new Map<string, { digest: string; session: Session }>()

  constructor(private readonly now = Date.now, private readonly dispose?: (key: string) => void,
    private readonly store?: SessionStore) {}

  get persistent() { return !!this.store }

  // 浏览器可按请求附带本标签页已有的其他会话凭证。验证不续期，模型与日志均拿不到凭证。
  historyAccess(current: Session, header: unknown) {
    if (!this.store || current.mock || current.hasBusiness) return
    const allowed = new Map<string, Session>()
    if (typeof header === "string") for (const item of header.split(",").slice(0, 63)) {
      const [id, token] = item.split(".")
      const entry = this.entries.get(id)
      if (entry && token && entry.session !== current && !entry.session.mock &&
          !entry.session.hasBusiness && entry.digest === digest(token)) allowed.set(id, entry.session)
    }
    return { archive: this.store.archive, current: current.id, others: () =>
      [...allowed].filter(([id, session]) => this.entries.get(id)?.session === session &&
        !session.hasBusiness && session.lastAccess > this.now() - retention).map(([id]) => id) }
  }

  memory(token: unknown, data: Record<string, unknown>) {
    if (!this.store) throw new RunError(409, "MEMORY_DISABLED", "持久化已关闭，无法管理个人记忆")
    return manageMemory(this.store, memoryOwner(token), data)
  }

  recall(token: unknown, question: string) {
    if (!this.store || token === undefined) return []
    return recall(this.store.memories(memoryOwner(token)), question)
  }

  close() {
    for (const { session } of this.entries.values()) session.suspend()
    this.entries.clear()
    this.store?.close()
  }

  restore(log: Log, resume: Resume) {
    if (!this.store) return
    for (const row of this.store.headers(this.now())) {
      const session = new Session(!!row.mock, this.now, this.store, row.id)
      session.restore(row.touched, JSON.parse(row.history), log, resume)
      this.entries.set(row.id, { digest: row.digest, session })
    }
  }

  private expire() {
    const now = this.now()
    for (const { session } of this.entries.values()) {
      if (!session.busy && session.lastAccess <= now - (this.store && !session.hasBusiness ? retention : 30 * 60_000)) this.remove(session)
    }
  }

  create(mock: boolean) {
    this.expire()
    if (this.entries.size >= 64) throw new RunError(429, "SESSION_LIMIT", "会话容量已满，请删除闲置对话或稍后重试")
    const session = new Session(mock, this.now, this.store)
    const token = randomBytes(32).toString("hex")
    const hash = digest(token)
    this.store?.create(session.id, hash, mock, this.now())
    this.entries.set(session.id, { digest: hash, session })
    return { sessionId: session.id, token }
  }

  get(id: unknown, authorization?: string) {
    this.expire()
    const entry = typeof id === "string" ? this.entries.get(id) : undefined
    // 本地能力凭证每个会话独立签发，单凭 sessionId、runId 或历史消息均不能访问。
    if (!entry || !authorization?.startsWith("Bearer ") || digest(authorization.slice(7)) !== entry.digest) throw missing()
    entry.session.touch()
    return entry.session
  }

  remove(session: Session) {
    if (session.busy) throw new RunError(409, "SESSION_BUSY", "请先取消正在执行的任务")
    this.store?.remove(session.id)
    this.entries.delete(session.id)
    this.dispose?.(session.chatKey)
  }
}
