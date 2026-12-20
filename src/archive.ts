import { isHistoryTool, maskHistory } from "./history-tools"
import type { Database } from "./persistence"
import type { Digest } from "./context"
import type { Message } from "./loop"

type Row = { seq: number; turn: number; kind: string; body: string; at: number }
type Source = { first: number | null; last: number | null; missing: number }
const emptySource: Source = { first: null, last: null, missing: 0 }

// 保留完整的已提交消息，不保存推理文本、流式草稿或请求头。历史工具的返回值只引用原事件，避免递归复制。
function bodyOf(m: Message) {
  if (m.type === "user" || m.type === "answer") return m.text
  if (m.type === "tool_result" && isHistoryTool(m.name)) {
    return JSON.stringify({ ...m, value: "历史查询结果不重复归档" })
  }
  return JSON.stringify(m, (key, v) => key === "reasoning" ? undefined : v)
}

// session_events 独立于运行快照。id 只用于 FTS；对模型公开的是各会话自己的 seq。
export class SessionArchive {
  constructor(private db: Database) {}

  initialize() {
    this.db.exec("CREATE TABLE IF NOT EXISTS session_events(" +
      "id INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions ON DELETE CASCADE," +
      "seq INTEGER NOT NULL, turn INTEGER NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL," +
      "at INTEGER NOT NULL, UNIQUE(session,seq));" +
      "CREATE INDEX IF NOT EXISTS archive_turn ON session_events(session,turn,seq);" +
      "CREATE INDEX IF NOT EXISTS archive_summary ON session_events(session,seq) WHERE kind IN ('summary','clear');" +
      "CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(body,content='session_events',content_rowid='id',tokenize='trigram');" +
      "CREATE TRIGGER IF NOT EXISTS history_insert AFTER INSERT ON session_events BEGIN " +
      "INSERT INTO history_fts(rowid,body) VALUES(new.id,new.body); END;" +
      "CREATE TRIGGER IF NOT EXISTS history_delete AFTER DELETE ON session_events BEGIN " +
      "INSERT INTO history_fts(history_fts,rowid,body) VALUES('delete',old.id,old.body); END;")
  }

  // 在旧库仍有完整快照、且与会话尾部一致时，额外回填已从工作窗口移出的轮次。
  migrate() {
    const rows = this.db.prepare("SELECT id,history,touched FROM sessions").all() as
      { id: string; history: string; touched: number }[]
    for (const row of rows) {
      const retained: Message[][] = JSON.parse(row.history)
      const events = this.db.prepare("SELECT e.payload FROM events e JOIN runs r ON r.id=e.runId " +
        "WHERE r.session=? AND json_extract(e.payload,'$.type')='done' ORDER BY e.seq").all(row.id) as { payload: string }[]
      const recent = events.map(e => JSON.parse(e.payload).messages as Message[])
      const [old] = this.db.prepare("SELECT payload FROM summaries WHERE session=?").all(row.id) as { payload: string }[]
      const digest: Digest | undefined = old && JSON.parse(old.payload)
      const prior = digest && recent.length > retained.length && JSON.stringify(recent.slice(recent.length - retained.length)) === JSON.stringify(retained)
        ? recent.slice(Math.max(0, recent.length - retained.length - digest.turns), recent.length - retained.length) : []
      for (const messages of [...prior, ...retained]) this.append(row.id, messages, row.touched)
      if (digest) this.mark(row.id, retained.length, digest, row.touched)
    }
  }

  private cursor(session: string) {
    const [last] = this.db.prepare("SELECT seq,turn FROM session_events WHERE session=? ORDER BY seq DESC LIMIT 1")
      .all(session) as Row[]
    return last ?? { seq: 0, turn: 0 }
  }

  append(session: string, messages: Message[], at: number) {
    const last = this.cursor(session)
    const insert = this.db.prepare("INSERT INTO session_events(session,seq,turn,kind,body,at) VALUES(?,?,?,?,?,?)")
    for (const message of messages) insert.run(session, ++last.seq, last.turn + 1, message.type, maskHistory(bodyOf(message)), at)
  }

  private latest(session: string) {
    const [row] = this.db.prepare("SELECT seq,turn,kind,body,at FROM session_events WHERE session=? " +
      "AND kind IN ('summary','clear') ORDER BY seq DESC LIMIT 1").all(session) as Row[]
    return row
  }

  // 与工作历史、运行终态共用事务。摘要范围按真实轮号计算，清除后不复用旧摘要的来源。
  mark(session: string, retained: number, digest: Digest | undefined, at: number) {
    const previous = this.latest(session)
    if (!digest && previous?.kind !== "summary") return
    const last = this.cursor(session)
    const through = last.turn - retained
    const prior = previous?.kind === "summary" ? JSON.parse(previous.body) : undefined
    if (digest && prior?.through === through && JSON.stringify(prior.digest) === maskHistory(JSON.stringify(digest))) return
    const source: Source = { ...emptySource }
    if (digest) {
      const start = Math.max(0, through - digest.turns)
      const [range] = this.db.prepare("SELECT min(seq) AS first,max(seq) AS last FROM session_events " +
        "WHERE session=? AND turn>? AND turn<=? AND kind IN ('user','answer')").all(session, start, through) as Source[]
      Object.assign(source, range, { missing: digest.turns - (through - start) })
    }
    this.db.prepare("INSERT INTO session_events(session,seq,turn,kind,body,at) VALUES(?,?,?,?,?,?)")
      .run(session, last.seq + 1, last.turn, digest ? "summary" : "clear",
        maskHistory(JSON.stringify({ digest, through, source, previous: prior ? previous.seq : undefined })), at)
  }

  cooldown(session: string) {
    const row = this.latest(session)
    if (row?.kind === "summary") return { at: row.at, turns: this.cursor(session).turn - row.turn }
  }

  summary(session: string) {
    const row = this.latest(session)
    return row?.kind === "summary" ? { seq: row.seq, at: row.at, ...JSON.parse(row.body) } : undefined
  }

  search(sessions: string[], query: string, limit: number) {
    if (!sessions.length) return []
    const ids = sessions.map(() => "?").join(",")
    // 三字以上走字面量 FTS，双字（例如“端口”）在授权会话内按子串查找。只返回命中位置附近的短摘录。
    const fts = [...query].length >= 3
    const from = fts ? "history_fts JOIN session_events e ON e.id=history_fts.rowid" : "session_events e"
    const match = fts ? "history_fts MATCH ?" : "instr(lower(e.body),lower(?))>0"
    const sql = "SELECT e.session,e.seq,e.turn,e.kind,e.at, " +
      "max(0,instr(lower(e.body),lower(?))-61) AS offset, " +
      "substr(e.body,max(1,instr(lower(e.body),lower(?))-60),200) AS excerpt FROM " + from +
      " WHERE " + match + " AND e.session IN (" + ids + ") AND e.kind IN ('user','answer','tool_result')" +
      " ORDER BY " + (fts ? "rank," : "") + " e.at DESC,e.seq DESC LIMIT ?"
    return this.db.prepare(sql).all(query, query, fts ? '"' + query.replace(/"/g, '""') + '"' : query, ...sessions, limit) as
      { session: string; seq: number; turn: number; kind: string; at: number; offset: number; excerpt: string }[]
  }

  read(session: string, seq: number, offset: number) {
    const [row] = this.db.prepare("SELECT seq,turn,kind,at,substr(body,?,4000) AS text,length(body) AS size " +
      "FROM session_events WHERE session=? AND seq=?").all(offset + 1, session, seq) as
      (Omit<Row,"body"> & { text: string; size: number })[]
    if (!row) return
    return { ...row, offset, nextOffset: offset + 4000 < row.size ? offset + 4000 : undefined }
  }
}
