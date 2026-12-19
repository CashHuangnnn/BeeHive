// Node 24 · 单任务、单写者。只在父进程新建的临时目录里做实验。
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawnSync } = require("node:child_process")

// 观察者模拟外部服务的调用记录。恢复逻辑不能读这里来判断上次是否成功。
function observe(action) {
  fs.appendFileSync("calls.log", action + "\n")
}

async function run(db, stopAt) {
  const { runTurn, toolReply } = require("../../dist/loop")
  const { createWebSession } = require("../../dist/search")
  const question = "比较两条模拟徒步路线的距离"
  const routes = { 森林线: 3, 湖畔线: 5 }
  const web = createWebSession(new Map(), async (name, { query }) => {
    assert.equal(name, "web_search_exa")
    observe("search")
    const km = routes[query]
    const text = "Title: " + query + "\nURL: https://example.org/" + km + "\nHighlights:\n全长 " + km + " 公里"
    return { content: [{ type: "text", text }] }
  })

  // 每个事件用一条 INSERT 原子提交，数据与阶段同时可见。
  db.exec(`PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, kind TEXT UNIQUE, payload TEXT NOT NULL)`)
  const save = (kind, data) => db.prepare("INSERT INTO events(kind, payload) VALUES (?, ?)").run(kind, JSON.stringify(data))
  const last = db.prepare("SELECT kind, payload FROM events ORDER BY seq DESC LIMIT 1").get()
  const crash = point => {
    if (point === stopAt) process.kill(process.pid, "SIGKILL")
  }

  // 恢复决策只看已提交的数据。只持有意图时，无法知道远端实际执行了几次。
  if (last?.kind === "done") return JSON.parse(last.payload)
  if (last?.kind === "search_started") return { state: "needs_review" }
  if (last) assert.equal(last.kind, "evidence_saved")
  const restored = last && JSON.parse(last.payload)

  // 给现有的 collect 加一层包装，在整批证据收齐后提交。实验只支持一次批量检索。
  const evidence = {
    ...web,
    collect(results) {
      const collected = web.collect(results)
      const sources = web.materials()
      assert.equal(sources.length, 2)
      crash("before_save")
      save("evidence_saved", { question, sources })
      crash("after_save")
      return collected
    }
  }

  // 模拟模型只决定调用与回答，不接触数据库。重启后不给它任何检索工具。
  const calls = Object.keys(routes).map((query, i) => ({ name: "web_search", callId: "search_" + i, args: { query } }))
  const model = async (_history, tools, _signal, context) => {
    if (context.phase === "normal") return toolReply(calls)
    assert.equal(context.phase, "final")
    assert.equal(tools.length, 0)
    const sources = restored ? restored.sources : web.materials()
    observe("summarize")
    return { type: "answer", text: sources.map(s => s.title + " " + s.snippet).join("，") }
  }
  if (!restored) save("search_started", { question, calls })
  const messages = restored
    ? await runTurn(restored.question, model, new Map(), 1)
    : await runTurn(question, model, web.registry, 2, { evidence })
  const answer = messages.at(-1)
  assert.equal(answer.type, "answer")
  const result = { state: "done", text: answer.text }
  crash("before_done")
  save("done", result)
  crash("before_ack")
  return result
}

async function worker(file, stopAt) {
  const { DatabaseSync } = require("node:sqlite")
  const db = new DatabaseSync(file)
  try {
    console.log(JSON.stringify(await run(db, stopAt)))
  } finally {
    db.close()
  }
}

function experiment(label, file, stopAt, expected, searches, summaries) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "beehive-09-"))
  const start = point => spawnSync(process.execPath, [__filename, "worker", file, point], { cwd, encoding: "utf8", timeout: 10000 })
  const counts = () => {
    const calls = fs.readFileSync(path.join(cwd, "calls.log"), "utf8").trim().split("\n")
    return [calls.filter(c => c === "search").length, calls.filter(c => c === "summarize").length]
  }
  const resume = () => {
    const child = start("resume")
    assert.equal(child.status, 0, child.stderr)
    return JSON.parse(child.stdout)
  }
  try {
    const first = start(stopAt)
    assert.equal(first.signal, "SIGKILL", first.stderr)
    const [beforeSearch, beforeSummary] = counts()
    assert.equal(beforeSearch, 2)
    const result = resume()
    assert.equal(result.state, expected)
    if (expected === "done") assert.equal(result.text, "森林线 全长 3 公里，湖畔线 全长 5 公里")
    if (file !== ":memory:") assert.deepEqual(resume(), result)
    assert.deepEqual(counts(), [searches, summaries])
    console.log(label, "→", result.state, "| 累计搜索/总结", searches, summaries,
      "| 恢复新增", searches - beforeSearch, summaries - beforeSummary)
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

if (process.argv[2] === "worker") {
  worker(process.argv[3], process.argv[4]).catch(err => { console.error(err); process.exitCode = 1 })
} else {
  experiment("内存对照组，重做任务", ":memory:", "after_save", "done", 4, 1)
  experiment("证据提交前中断", "task.db", "before_save", "needs_review", 2, 0)
  experiment("证据提交后中断", "task.db", "after_save", "done", 2, 1)
  experiment("总结生成后提交前中断", "task.db", "before_done", "done", 2, 2)
  experiment("完成后回包前中断", "task.db", "before_ack", "done", 2, 1)
}
