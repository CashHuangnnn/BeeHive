import { createHash, randomBytes, randomUUID } from "crypto"
import { errorDetails } from "./errors"
import type { Log } from "./logger"
import type { Message } from "./loop"
import { RunController, RunError, type RunMode, type Work } from "./run"
import { retention, type Identity, type SessionStore, type StoredRun } from "./persistence"

export type Resume = (session: Session, saved: StoredRun, log: Log) => { work: Work; step: number } | undefined
const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const missing = () => new RunError(404, "NOT_FOUND", "会话或执行不存在，可能已过期或被删除")
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

// 一个会话绑定一种模型模式，只有服务端已提交的完整轮次才能进入下一次模型调用。
export class Session {
  private cursor = 0
  private active?: RunController
  private readonly runs = new Map<string, RunController>()
  private readonly messages = new Map<string, string>()
  private turns: { messages: Message[]; length: number }[] = []
  private business = false
  private touched: number
  private persistedAt: number

  constructor(readonly mock: boolean, private readonly now: () => number,
    private readonly store?: SessionStore, readonly id: string = randomUUID()) {
    this.persistedAt = this.touched = now()
  }

  get chatKey() { return "managed:" + this.id }
  get busy() { return !!this.active }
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

  private withTurn(messages: Message[]) {
    const turns = [...this.turns, { messages, length: JSON.stringify(messages).length }]
    let count = 0, length = 0
    for (let i = turns.length - 1; i >= 0; i--) {
      count += turns[i].messages.length
      length += turns[i].length
      if (turns.length - i > 12 || count > 120 || length > 400_000) {
        return turns.slice(i + 1)
      }
    }
    return turns
  }

  history(question: string) {
    let remaining = 400_000 - JSON.stringify(question).length
    const prior: Message[] = []
    for (let i = this.turns.length - 1; i >= 0; i--) {
      remaining -= this.turns[i].length
      if (remaining < 0) break
      prior.unshift(...this.turns[i].messages)
    }
    return prior
  }

  find(runId: unknown, messageId?: unknown) {
    const run = typeof runId === "string" ? this.runs.get(runId) :
      runId === undefined ? [...this.runs.values()].find(r => r.messageId === messageId) : undefined
    if (!run || (messageId !== undefined && run.messageId !== messageId)) throw missing()
    return run
  }

  start(messageId: string, mode: RunMode, traceId: string, log: Log,
    prepare: () => { work: Work; business: boolean }, request?: object) {
    if (typeof messageId !== "string" || !uuid.test(messageId) || !["foreground", "background"].includes(mode)) {
      throw new RunError(400, "INVALID_RUN", "请提供有效的消息 ID 与运行模式")
    }
    const fingerprint = request ? digest(JSON.stringify(request)) : ""
    if (this.messages.has(messageId) && this.messages.get(messageId) !== fingerprint) {
      throw new RunError(409, "MESSAGE_CONFLICT", "消息 ID 已用于不同的请求")
    }
    if (this.messages.has(messageId)) throw new RunError(409, "DUPLICATE_MESSAGE", "这条消息已经处理，请读取原执行快照")
    if (this.active) throw new RunError(409, "SESSION_BUSY", "请等待本会话的任务完成或先取消")
    if (this.messages.size >= 2048) throw new RunError(409, "SESSION_FULL", "会话已达到消息上限，请新建对话")
    // 参数检查、占用写入权和记录消息 ID 同步完成，失败的参数检查不消耗 ID。
    const { work, business } = prepare()
    if (business && !this.business) {
      // 切换到专用客服模式后整个会话只存在于内存，重启不能恢复身份或授权。
      this.store?.remove(this.id)
      this.business = true
    }
    const after = this.cursor
    const run = this.controller({ messageId, mode, traceId, cursor: after, fingerprint }, log)
    run.start(work)
    this.active = run
    this.messages.set(messageId, fingerprint)
    this.runs.set(run.id, run)
    log("info", "run.start", { runId: run.id, mode })
    return { run, after }
  }

  private controller(identity: Identity, log: Log, saved?: StoredRun) {
    const store = this.business ? undefined : this.store
    return new RunController({
      messageId: identity.messageId, mode: identity.mode, traceId: identity.traceId, cursor: identity.cursor,
      persist: store && ((event, status) => store.record(this.id, identity, event, status, this.now(),
        event.type === "done" ? this.withTurn(event.messages).map(t => t.messages) : undefined)),
      save: store && identity.mode === "background" ? (id, point) => store.save(id, point) : undefined,
      finished: (ended, event, cause) => {
        if (this.active !== ended) return
        if (event.type === "done") this.turns = this.withTurn(event.messages)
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
    for (const messages of history) this.turns = this.withTurn(messages)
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
          run.interrupt("INTERRUPTED", "服务中断，没有可安全继续的检查点，未重发请求。")
        }
      }
    }
  }

  suspend() { this.active?.suspend() }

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
