import { strict as assert } from "assert"
import { fork, type ChildProcess } from "child_process"
import { randomUUID } from "crypto"
import { once } from "events"
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "fs"
import type { AddressInfo } from "net"
import { tmpdir } from "os"
import { join } from "path"
import { retention, SessionStore } from "./persistence"
import { createBeeHiveServer } from "./server"
import { resumeTurn } from "./resume"
import { SessionManager } from "./session"
import { startAgentTrace } from "./trace"
import type { Answer } from "./run"

// 只使用本机子进程和替身上游。计数由假服务单独记录，不通过被测数据库推断调用次数。
const log = () => {}
const wait = () => new Promise<never>(() => {})
const search = (query: string) => ({ callId: query, name: "web_search", args: { query } })
function serve(directory: string) {
  const count = (name: string) => appendFileSync(join(directory, "calls"), name + "\n")
  const server = createBeeHiveServer(log, options => async (history, tools, _signal, context) => {
    const question = history.filter(m => m.type === "user").pop()!
    assert(question.type === "user")
    if (question.text === "history") return { type: "answer", text: history.map(m => m.type).join(",") }
    if (question.text === "private") {
      options.emit({ type: "delta", field: "reasoning", value: "never-store-reasoning" })
      return { type: "answer", text: "已保存", reasoning: "never-store-reasoning" }
    }
    if (question.text === "pending") return { type: "tool_call", ...search("unknown") }
    if (question.text === "no-tools") return wait()
    if (history[history.length - 1].type === "user") {
      return { type: "tool_calls", calls: [search(question.text + "-a"), search(question.text + "-b")] }
    }
    if (context?.phase !== "final") {
      options.emit({ type: "delta", field: "text", value: "never-store-partial" })
      return wait()
    }
    assert.equal(tools.length, 0)
    assert.equal(history.filter(m => m.type === "tool_result").length, 2)
    assert.equal(options.model, "deepseek-v4-pro")
    assert.equal(options.reasoningEffort, "high")
    count("summary-" + question.text)
    if (question.text === "twice") return wait()
    return { type: "answer", text: "只总结已保存的两条资料" }
  }, { search: async (_, { query }) => {
    count(String(query))
    if (query === "unknown") return wait()
    const text = "Title: 实验\nURL: https://example.org/" + query + "\nHighlights:\n模拟证据"
    return { content: [{ type: "text", text }] }
  } }, join(directory, "session.db"))
  server.listen(0, "127.0.0.1", () => process.send!((server.address() as AddressInfo).port))
  process.on("disconnect", () => process.exit())
}

type Auth = { sessionId: string; token: string }
declare function fetch(url: string, options: object): Promise<{
  status: number; text(): Promise<string>; body: { cancel(): Promise<void> }
}>

async function restartTest() {
  const directory = mkdtempSync(join(tmpdir(), "beehive-restart-"))
  let proc: ChildProcess | undefined
  let base = ""
  async function boot() {
    proc = fork(__filename, [directory], { stdio: ["ignore", "inherit", "inherit", "ipc"] })
    const [port] = await Promise.race([once(proc, "message"), once(proc, "exit").then(() => {
      throw new Error("测试服务启动失败")
    })])
    base = "http://127.0.0.1:" + port + "/api/"
  }
  async function stop() {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
    const exit = once(proc, "exit")
    proc.kill("SIGKILL")
    await exit
  }
  async function post(path: string, auth?: Auth, data: object = {}, status = 200, detach = false) {
    const res = await fetch(base + path, { method: "POST", headers: {
      "Content-Type": "application/json", "X-BeeHive": "chat", ...(auth && { Authorization: "Bearer " + auth.token }),
    }, body: JSON.stringify({ ...data, sessionId: auth?.sessionId }) })
    assert.equal(res.status, status)
    if (detach) return res.body.cancel()
    return JSON.parse((await res.text()).trim().split("\n").pop()!)
  }
  const calls = () => readFileSync(join(directory, "calls"), "utf8").trim().split("\n").sort()
  const newSession = (): Promise<Auth> => post("sessions", undefined, { mock: false })
  const job = (question: string) => ({ messageId: randomUUID(), mode: "background", tools: ["web_search"],
    model: "deepseek-v4-pro", reasoningEffort: "high", question })
  async function start(question: string) {
    const auth = await newSession()
    const data = job(question)
    const key = { messageId: data.messageId }
    await post("runs", auth, data, 200, true)
    const snapshot = await post("runs/snapshot", auth, key)
    assert.equal(snapshot.status, "running")
    return { auth, data, key, snapshot }
  }
  try {
    await boot()
    assert.throws(() => new SessionStore(join(directory, "session.db")), /已有运行实例/)
    const auth = await newSession()
    const first = job("private")
    const done = await post("runs", auth, first)
    assert.equal(done.type, "done")
    const a = await start("research")
    const b = await start("pending")
    const c = await start("twice")
    const d = await start("no-tools")
    const cancelled = await start("cancel")
    await post("runs/cancel", cancelled.auth, cancelled.key)
    const before = calls()
    assert.equal(before.length, 7)
    await stop()
    for (const file of readdirSync(directory)) {
      const contents = readFileSync(join(directory, file))
      for (const s of [auth.token, a.auth.token, "never-store-reasoning", "never-store-partial"]) {
        assert(!contents.includes(Buffer.from(s)))
      }
    }
    await boot()
    const result = await post("runs/snapshot", a.auth, a.key)
    assert.equal((await post("runs/events", a.auth, { ...a.key, after: a.snapshot.seq }, 409)).code, "SNAPSHOT_REQUIRED")
    assert.equal(result.runId, a.snapshot.runId)
    assert.equal(result.status, "completed")
    assert(result.seq > a.snapshot.seq)
    assert.equal(result.events.filter((e: { type: string }) => e.type === "run_recovered").length, 1)
    assert.equal(result.events.at(-1).messages.at(-1).text, "只总结已保存的两条资料")
    assert.equal(result.events.at(-1).metrics.searches, 2)
    assert.equal((await post("runs/snapshot", b.auth, b.key)).events.at(-1).code, "NEEDS_REVIEW")
    assert.equal((await post("runs/snapshot", d.auth, d.key)).events.at(-1).code, "INTERRUPTED")
    assert.equal((await post("runs/snapshot", cancelled.auth, cancelled.key)).status, "cancelled")
    assert.equal((await post("runs", a.auth, a.data, 409)).code, "DUPLICATE_MESSAGE")
    assert.equal((await post("runs", a.auth, { ...a.data, question: "changed" }, 409)).code, "MESSAGE_CONFLICT")
    await post("runs/snapshot", { ...a.auth, token: b.auth.token }, a.key, 404)
    assert.equal((await post("runs/snapshot", auth, { runId: done.runId })).status, "completed")
    assert.equal((await post("runs", auth, job("history"))).messages.at(-1).text, "user,answer,user")
    assert.equal((await post("runs", a.auth, job("history"))).messages.at(-1).text,
      "user,tool_calls,tool_result,tool_result,answer,user")
    await post("sessions/delete", auth)
    await stop()
    await boot()
    await post("runs/snapshot", auth, { runId: done.runId }, 404)
    assert.equal((await post("runs/snapshot", c.auth, c.key)).events.at(-1).code, "INTERRUPTED")
    assert.deepEqual(await post("runs/snapshot", a.auth, a.key), result)
    assert.deepEqual(calls(), [...before, "summary-research", "summary-twice"].sort())
    console.log("跨进程恢复通过，覆盖 SIGKILL、只总结一次、回执不明、再次崩溃、历史、去重、删除与权限隔离")
  } finally {
    await stop()
    rmSync(directory, { recursive: true, force: true })
  }
}

async function storageTest() {
  const directory = mkdtempSync(join(tmpdir(), "beehive-commit-"))
  const store = new SessionStore(join(directory, "test.db"))
  try {
    const sessions = new SessionManager(Date.now, undefined, store)
    const auth = sessions.create(true)
    const session = sessions.get(auth.sessionId, "Bearer " + auth.token)
    const answer: Answer = { type: "done", outcome: "ok", metrics: startAgentTrace(log, "mock", 0).summary(),
      messages: [{ type: "user", text: "问题" }, { type: "answer", text: "回答" }] }
    const record = store.record.bind(store)
    store.record = (...args) => {
      if (args[2].type === "done") throw new Error("模拟磁盘不可写")
      record(...args)
    }
    const run = session.start(randomUUID(), "background", randomUUID(), log,
      () => ({ business: false, work: async () => answer })).run
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(run.status, "failed")
    assert.deepEqual(session.history("next"), [])
    assert.equal(store.load(session.id)[0].status, "failed")
    session.start(randomUUID(), "background", randomUUID(), log, () => ({ business: true, work: async () => answer }))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(store.headers(Date.now()).length, 0)
    store.record = record
    let now = Date.now()
    const open = () => new SessionManager(() => now, undefined, store)
    const original = open()
    const idle = original.create(true)
    const durable = original.get(idle.sessionId, "Bearer " + idle.token)
    const start = (mode: "foreground" | "background", id = randomUUID()) =>
      durable.start(id, mode, randomUUID(), log, () => ({ business: false, work: async () => answer }))
    const evicted = randomUUID()
    start("background", evicted)
    await new Promise(resolve => setImmediate(resolve))
    for (let i = 0; i < 13; i++) {
      start("background")
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(store.load(idle.sessionId).length, 4)
    const running = (mode: "foreground" | "background", oversize = false) => {
      const entry = original.create(true)
      const item = original.get(entry.sessionId, "Bearer " + entry.token)
      const { run } = item.start(randomUUID(), mode, randomUUID(), log, () => ({
        business: false,
        work: async (_signal, emit, save) => {
          emit({ type: "model_start", step: 1, messages: 1, tools: ["get_time"] })
          save?.({ version: 1, profile: "general", deadline: now + 100, step: 1, remainingCalls: 11, messages: [
            { type: "user", text: "几点了" },
            { type: "tool_call", name: "get_time", callId: "clock", args: {} },
            { type: "tool_result", name: "get_time", callId: "clock", value: "12:00:00" },
          ] })
          // 中途只查询了工具目录，不能清掉已经落库的有效证据，也不能形成待核对的业务回执。
          if (!oversize) emit({ type: "tool_start", step: 2, callId: "discover", name: "tool_search", args: {} })
          if (oversize) save?.({ version: 1, profile: "general", deadline: now + 5000, step: 2, remainingCalls: 10,
            messages: [{ type: "user", text: "保".repeat(670_000) }] })
          return wait()
        },
      }))
      return { ...entry, runId: run.id }
    }
    const huge = running("background", true)
    const expired = running("background")
    const foreground = running("foreground")
    await new Promise(resolve => setImmediate(resolve))
    now += 101
    const after = open()
    after.restore(log, resumeTurn(() => { throw new Error("过期与前台任务均禁止重新调用模型") }))
    const missing = after.get(huge.sessionId, "Bearer " + huge.token).find(huge.runId).snapshot()
    const terminal = missing.events[missing.events.length - 1]
    assert(terminal.type === "error" && terminal.code === "CHECKPOINT_LIMIT")
    assert(missing.events.some(e => e.type === "checkpoint_skipped" && e.bytes > 2_000_000))
    const restored = after.get(idle.sessionId, "Bearer " + idle.token)
    assert.equal(restored.history("新问题").length, 24)
    assert.throws(() => restored.find(undefined, evicted), { code: "NOT_FOUND" })
    assert.throws(() => restored.start(evicted, "background", randomUUID(), log,
      () => ({ business: false, work: async () => answer })), { code: "DUPLICATE_MESSAGE" })
    const ended = after.get(expired.sessionId, "Bearer " + expired.token).find(expired.runId).snapshot()
    assert.equal(ended.status, "failed")
    const last = ended.events[ended.events.length - 1]
    assert(last.type === "error" && last.code === "EXPIRED")
    assert.equal(after.get(foreground.sessionId, "Bearer " + foreground.token).find(foreground.runId).status, "cancelled")
    now += retention
    assert.throws(() => after.get(idle.sessionId, "Bearer " + idle.token), { code: "NOT_FOUND" })
    assert.equal(store.headers(now).length, 0)
    console.log("持久化状态测试通过，覆盖提交失败、客服隔离、历史裁剪、检查点过期、前台取消与数据清理")
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
}
if (process.argv[2]) serve(process.argv[2])
else storageTest().then(restartTest).catch(error => { console.error(error); process.exitCode = 1 })
