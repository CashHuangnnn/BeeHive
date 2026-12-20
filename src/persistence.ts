import { chmodSync, mkdirSync } from "fs"
import { dirname } from "path"
import type { Message } from "./loop"
import type { Memory } from "./memory"
import type { Digest } from "./context"
import { TOOL_SEARCH } from "./tools"
import { SessionArchive } from "./archive"
import { RunError, type Checkpoint, type RunEvent, type RunStatus, type SavedRun } from "./run"

// 项目的旧版 @types/node 没有 node:sqlite。只声明本模块需要的同步接口。
type Value = string | number | null
export interface Database {
  exec(sql: string): void
  prepare(sql: string): {
    run(...args: Value[]): { changes: number }
    all(...args: Value[]): unknown[]
  }
  close(): void
}
type Header = { id: string; digest: string; mock: number; touched: number; history: string }
type Row = Omit<SavedRun, "events"> & { checkpoint: string | null; claimed: number; reserved: number }
export type StoredRun = SavedRun & { checkpoint?: Checkpoint; claimed: boolean; uncertain: boolean }
export type Identity = Pick<SavedRun, "cursor" | "messageId" | "traceId" | "mode"> & { fingerprint: string }
export const retention = 7 * 86_400_000

// 不持久化推理文本或未完成的输出分片。专用客服会话在 Session 层排除。
function encode(value: unknown) {
  return JSON.stringify(value, (key, v) => key === "reasoning" && typeof v === "string" ? undefined : v)
}

export class SessionStore {
  readonly archive: SessionArchive
  private readonly db!: Database
  private readonly lock: Database
  private readonly reserved = new Map<string, number>()

  constructor(file: string) {
    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => Database }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    // 独立锁库持有单写者锁。进程退出后由操作系统释放，避免 PID 文件残留。
    this.lock = new DatabaseSync(file + ".lock")
    try {
      this.lock.exec("BEGIN EXCLUSIVE")
    } catch {
      this.lock.close()
      throw new Error("当前 BeeHive 数据库已有运行实例")
    }
    try {
      this.db = new DatabaseSync(file)
      this.archive = new SessionArchive(this.db)
      chmodSync(file, 0o600)
      this.initialize()
    } catch (error) {
      this.db?.close()
      this.lock.close()
      throw error
    }
  }

  private initialize() {
    const [version] = this.rows<{ user_version: number }>("PRAGMA user_version")
    if (version.user_version > 3) throw new Error("本地会话库版本过高")
    this.db.exec(`PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS sessions(
        id TEXT PRIMARY KEY, digest TEXT NOT NULL, mock INTEGER NOT NULL,
        touched INTEGER NOT NULL, history TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS submissions(
        session TEXT REFERENCES sessions ON DELETE CASCADE, messageId TEXT, fingerprint TEXT NOT NULL,
        PRIMARY KEY(session, messageId));
      CREATE TABLE IF NOT EXISTS runs(
        id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions ON DELETE CASCADE,
        messageId TEXT NOT NULL, traceId TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL,
        cursor INTEGER NOT NULL, seq INTEGER NOT NULL, reserved INTEGER NOT NULL DEFAULT 0,
        startedAt INTEGER NOT NULL, checkpoint TEXT, claimed INTEGER NOT NULL DEFAULT 0,
        UNIQUE(session, messageId));
      CREATE UNIQUE INDEX IF NOT EXISTS one_active ON runs(session) WHERE status='running';
      CREATE TABLE IF NOT EXISTS events(
        runId TEXT REFERENCES runs ON DELETE CASCADE, seq INTEGER, payload TEXT NOT NULL,
        PRIMARY KEY(runId, seq));
      CREATE TABLE IF NOT EXISTS receipts(
        runId TEXT REFERENCES runs ON DELETE CASCADE, step INTEGER, callId TEXT, name TEXT NOT NULL,
        status TEXT NOT NULL, eventSeq INTEGER NOT NULL, PRIMARY KEY(runId, step, callId));
      CREATE TABLE IF NOT EXISTS summaries(
        session TEXT PRIMARY KEY REFERENCES sessions ON DELETE CASCADE, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memories(
        owner TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, pinned INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL, PRIMARY KEY(owner,id), UNIQUE(owner,text));
      `)
    try {
      this.archive.initialize()
      if (version.user_version < 3) this.archive.migrate()
      this.db.exec("PRAGMA user_version=3; COMMIT;")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  private rows<T>(sql: string, ...args: Value[]) {
    return this.db.prepare(sql).all(...args) as T[]
  }

  private write(sql: string, ...args: Value[]) {
    try {
      return this.db.prepare(sql).run(...args).changes
    } catch {
      throw new RunError(503, "STORAGE_ERROR", "本机会话库写入失败，请检查磁盘可用空间和文件权限")
    }
  }

  private transaction(action: () => void) {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      action()
      this.db.exec("COMMIT")
    } catch (error) {
      try { this.db.exec("ROLLBACK") } catch { /* SQLite 可能已自动回滚 */ }
      throw error
    }
  }

  create(id: string, digest: string, mock: boolean, now: number) {
    this.write("INSERT INTO sessions(id,digest,mock,touched) VALUES(?,?,?,?)", id, digest, Number(mock), now)
  }

  touch(id: string, now: number) {
    this.write("UPDATE sessions SET touched=? WHERE id=?", now, id)
  }

  remove(id: string) {
    this.write("DELETE FROM sessions WHERE id=?", id)
  }

  memories(owner: string): Memory[] {
    return this.rows<Omit<Memory, "pinned"> & { pinned: number }>(
      "SELECT id,text,pinned,updatedAt FROM memories WHERE owner=? ORDER BY pinned DESC,updatedAt DESC,id", owner)
      .map(m => ({ ...m, pinned: !!m.pinned }))
  }

  saveMemory(owner: string, entry: Memory) {
    this.write(`INSERT INTO memories(owner,id,text,pinned,updatedAt) VALUES(?,?,?,?,?)
      ON CONFLICT(owner,id) DO UPDATE SET text=excluded.text,pinned=excluded.pinned,updatedAt=excluded.updatedAt`,
      owner, entry.id, entry.text, Number(entry.pinned), entry.updatedAt)
  }

  removeMemory(owner: string, id?: string) {
    if (id) this.write("DELETE FROM memories WHERE owner=? AND id=?", owner, id)
    else this.write("DELETE FROM memories WHERE owner=?", owner)
  }

  digest(session: string): Digest | undefined {
    const [row] = this.rows<{ payload: string }>("SELECT payload FROM summaries WHERE session=?", session)
    return row && JSON.parse(row.payload)
  }

  private saveHistory(session: string, history: Message[][], digest: Digest | undefined, now: number) {
    this.archive.mark(session, history.length, digest, now)
    this.check(this.write("UPDATE sessions SET history=?,touched=? WHERE id=?", encode(history), now, session))
    if (digest) this.write("INSERT OR REPLACE INTO summaries(session,payload) VALUES(?,?)", session, encode(digest))
    else this.write("DELETE FROM summaries WHERE session=?", session)
  }

  compact(session: string, history: Message[][], digest: Digest | undefined, now: number) {
    this.transaction(() => this.saveHistory(session, history, digest, now))
  }

  headers(now: number) {
    this.write("DELETE FROM sessions WHERE touched<=?", now - retention)
    return this.rows<Header>("SELECT * FROM sessions ORDER BY touched")
  }

  submissions(session: string) {
    return this.rows<{ messageId: string; fingerprint: string }>(
      "SELECT messageId,fingerprint FROM submissions WHERE session=?", session)
  }

  load(session: string): StoredRun[] {
    return this.rows<Row>("SELECT * FROM runs WHERE session=? ORDER BY cursor", session).map(row => {
      const events = this.rows<{ payload: string }>("SELECT payload FROM events WHERE runId=? ORDER BY seq", row.id)
        .map(item => JSON.parse(item.payload) as RunEvent)
      const uncertain = this.rows("SELECT 1 FROM receipts WHERE runId=? AND status IN ('pending','unknown') LIMIT 1", row.id).length > 0
      let checkpoint: Checkpoint | undefined
      if (row.checkpoint) {
        try { checkpoint = JSON.parse(row.checkpoint) } catch { /* 无法验证的检查点按中断处理 */ }
      }
      return { ...row, events, checkpoint, uncertain, claimed: !!row.claimed,
        seq: row.status === "running" ? Math.max(row.seq, row.reserved) : row.seq }
    })
  }

  save(id: string, point: Checkpoint) {
    const payload = encode(point)
    const bytes = Buffer.byteLength(payload)
    if (bytes > 2_000_000) {
      // 无法恢复这一批时必须同时作废旧检查点。当前进程仍可以继续无重放地生成回答。
      this.check(this.write("UPDATE runs SET checkpoint=NULL WHERE id=? AND status='running' AND claimed=0", id))
      return bytes
    }
    this.check(this.write("UPDATE runs SET checkpoint=? WHERE id=? AND status='running' AND claimed=0", payload, id))
  }

  private check(count: number) {
    if (count !== 1) throw new RunError(409, "STALE_RUN", "执行状态已改变")
  }

  record(session: string, identity: Identity, event: RunEvent, status: RunStatus, now: number, history?: Message[][], digest?: Digest) {
    const { runId: id, seq } = event
    // 只为流式序号预留水位，不逐 token 写库。崩溃后跳过预留段，旧游标先重读快照。
    if (event.type === "delta") {
      if ((this.reserved.get(id) ?? 0) < seq) {
        this.check(this.write("UPDATE runs SET reserved=? WHERE id=? AND status='running'", seq + 255, id))
        this.reserved.set(id, seq + 255)
      }
      return
    }
    this.transaction(() => {
      if (event.type === "run_start") {
        const { messageId, traceId, mode, cursor, fingerprint } = identity
        this.write("INSERT INTO submissions VALUES(?,?,?)", session, messageId, fingerprint)
        this.write(`INSERT INTO runs(id,session,messageId,traceId,mode,status,cursor,seq,startedAt)
          VALUES(?,?,?,?,?,'running',?,?,?)`, id, session, messageId, traceId, mode, cursor, seq, now)
      } else {
        this.check(this.write(`UPDATE runs SET seq=?,status=? WHERE id=? AND session=?
          AND status='running' AND seq<?`, seq, status, id, session, seq))
      }
      if (event.type === "run_recovered") {
        this.check(this.write("UPDATE runs SET claimed=1,checkpoint=NULL WHERE id=? AND claimed=0", id))
      }
      // 目录查询只改变本轮内存中的可见工具，无业务操作，不使上一次有效证据失效。
      if (event.type === "tool_start" && event.name !== TOOL_SEARCH) {
        // 新批次已经发出，旧检查点不能越过它执行。
        this.write("UPDATE runs SET checkpoint=NULL WHERE id=?", id)
        this.write("INSERT INTO receipts VALUES(?,?,?,?,'pending',?)", id, event.step, event.callId, event.name, seq)
      }
      if ((event.type === "tool_end" && !event.discovery) || (event.type === "tool_error" && event.started && event.name !== TOOL_SEARCH)) {
        this.check(this.write(`UPDATE receipts SET status=?,eventSeq=?
          WHERE runId=? AND step=? AND callId=? AND status='pending'`,
          event.type === "tool_end" ? "succeeded" : "failed", seq, id, event.step, event.callId))
      }
      this.write("INSERT INTO events VALUES(?,?,?)", id, seq, encode(event))
      if (status !== "running") {
        this.write("UPDATE runs SET checkpoint=NULL WHERE id=?", id)
        this.write("UPDATE receipts SET status='unknown' WHERE runId=? AND status='pending'", id)
        if (history && event.type === "done") {
          this.archive.append(session, event.messages, now)
          this.saveHistory(session, history, digest, now)
        }
        else this.touch(session, now)
        // 单独保留提交 ID，快照淘汰后仍不能重复执行旧消息。
        const sizes = this.rows<{ id: string; bytes: number }>(`SELECT r.id,SUM(length(CAST(e.payload AS BLOB))) bytes
          FROM runs r JOIN events e ON e.runId=r.id WHERE r.session=? GROUP BY r.id ORDER BY r.cursor DESC`, session)
        let bytes = 0
        sizes.forEach((run, i) => {
          bytes += run.bytes
          if (i >= 4 || (i > 0 && bytes > 4_000_000)) this.write("DELETE FROM runs WHERE id=?", run.id)
        })
      }
    })
    if (status !== "running") this.reserved.delete(id)
  }

  close() {
    try { this.db.close() } finally { this.lock.close() }
  }
}
