import { strict as assert } from "assert"
import { SessionArchive } from "./archive"
import { AgentError } from "./errors"
import { withHistoryTools } from "./history-tools"
import { runTurn, type Message } from "./loop"
import { executeTool } from "./tools"

async function test() {
  const db = new (require("node:sqlite").DatabaseSync)(":memory:")
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE sessions(id TEXT PRIMARY KEY,history TEXT,touched INTEGER);" +
    "CREATE TABLE summaries(session TEXT,payload TEXT); CREATE TABLE runs(id TEXT,session TEXT);" +
    "CREATE TABLE events(runId TEXT,seq INTEGER,payload TEXT)")
  const archive = new SessionArchive(db)
  archive.initialize()
  const pair = (text: string): Message[] => [{ type: "user", text }, { type: "answer", text: "完成" }]
  const retained = [pair("仍在窗口")]
  db.prepare("INSERT INTO sessions VALUES('a',?,0),('b','[]',0)").run(JSON.stringify(retained))
  db.prepare("INSERT INTO summaries VALUES('a',?)").run(JSON.stringify({ turns: 5, excerpts: ["旧摘要"] }))
  db.exec("INSERT INTO runs VALUES('one','a')")
  for (const [index, messages] of [pair("仅在快照"), ...retained].entries()) {
    db.prepare("INSERT INTO events VALUES('one',?,?)").run(index, JSON.stringify({ type: "done", messages }))
  }
  archive.migrate()
  assert.deepEqual(archive.summary("a").source, { first: 1, last: 2, missing: 4 })
  assert.equal(archive.read("a", 1, 0)?.text, "仅在快照")
  archive.mark("a", 1, undefined, 1)
  assert(!archive.summary("a"))
  const credential = "sk-" + "b".repeat(32)
  const long = "😀".repeat(3999) + "固定端口是 4319 " + credential
  archive.append("a", [
    { type: "user", text: long },
    { type: "tool_call", name: "read_history", callId: "test", args: { seq: 1 }, reasoning: "私有推理" },
    { type: "tool_result", name: "read_history", callId: "test", value: "其他对话的正文" },
    { type: "answer", text: "本地地址", reasoning: "私有推理" },
  ], 2)
  archive.mark("a", 1, { turns: 1, excerpts: ["第二轮"] }, 3)
  assert.deepEqual(archive.summary("a").source, { first: 3, last: 4, missing: 0 })
  assert.equal(archive.summary("a").previous, undefined)
  archive.append("b", pair("固定端口是其他值"), 3)
  for (const q of ["固定端口", "端口", "4319", "端"]) {
    const hits = archive.search(["a"], q, 5)
    assert.equal(hits.length, 1)
    assert.equal(hits[0].session, "a")
    assert(hits[0].excerpt.includes(q))
    assert(!hits[0].excerpt.includes(credential))
  }
  for (const q of ["私有推理", "其他对话的正文", '" OR "xxx', credential]) {
    assert.deepEqual(archive.search(["a"], q, 5), [])
  }
  const seq = archive.search(["a"], "4319", 1)[0].seq
  const page = archive.read("a", seq, 0)!
  assert.equal(page.nextOffset, 4000)
  assert(page.text.endsWith("固"))
  assert.equal(archive.read("a", seq, 4000)?.text, "定端口是 4319 [已隐藏]")
  assert(!archive.read("a", seq, 4000)?.nextOffset)
  let granted = true
  const tools = withHistoryTools(new Map(), { archive, current: "a", others: () => granted ? ["b"] : [] })
  const invoke = (name: string, args: object) => executeTool(tools, { name, args: { ...args }, callId: "h" }, { step: 1 })
  const searches = JSON.parse(await invoke("search_history", { scope: "others", query: "端口" }))
  const alias = searches.matches[0].session
  assert.match(alias, /^[a-f0-9]{16}$/)
  assert.equal(JSON.parse(await invoke("read_history", { session: alias, seq: 1 })).text, "固定端口是其他值")
  granted = false
  await assert.rejects(invoke("read_history", { session: alias, seq: 1 }), { code: "TOOL_DENIED" })
  await assert.rejects(invoke("search_history", { query: "端口", limit: 100 }), { code: "INVALID_TOOL_ARGS" })
  let webCalls = 0
  const registry = new Map(tools)
  registry.set("web_search", { description: "联网", async run() { webCalls++; return "结果" } })
  const local = { name: "search_history", args: { query: "端口" }, callId: "a" }
  const web = { name: "web_search", args: {}, callId: "b" }
  await assert.rejects(runTurn("查端口", async () => ({ type: "tool_calls", calls: [local, web] }),
    registry), e => e instanceof AgentError && e.code === "TOOL_DENIED")
  await assert.rejects(runTurn("查端口", async (messages, tools) => {
    if (messages.length === 1) return { type: "tool_call", ...local }
    assert(!tools.some(t => t.name === "web_search"))
    return { type: "tool_call", ...web }
  }, registry), { code: "TOOL_DENIED" })
  assert.equal(webCalls, 0)
  db.exec("DELETE FROM sessions WHERE id='a'")
  assert(!archive.read("a", seq, 0))
  assert.deepEqual(archive.search(["a"], "固定端口", 5), [])
  db.exec("INSERT INTO history_fts(history_fts,rank) VALUES('integrity-check',1)")
  db.close()
  console.log("会话归档测试通过，覆盖迁移缺口、摘要来源、中文全文检索、分页、授权撤销、联网隔离和删除")
}
test().catch(e => { console.error(e); process.exitCode = 1 })
