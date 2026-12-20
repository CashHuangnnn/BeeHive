import { strict as assert } from "assert"
import { tools } from "./agent"
import { SessionArchive } from "./archive"
import { createDeepSeekModel, type Completion } from "./deepseek"
import { planDisclosure } from "./disclosure"
import { withHistoryTools } from "./history-tools"
import { runTurn } from "./loop"
import type { Progress } from "./run"
import { createWebSession } from "./search"
import { Session } from "./session"
import { prepareTurn } from "./turn"

const registry = createWebSession(withHistoryTools(tools)).registry
const all = [...registry.keys()]
const question = "讲解一下deepseek harness的token meter工作机制和原理"
const history = ["search_history", "read_history", "get_context_summary"]
const query = (name: string, args: object) => ({ name, arguments: JSON.stringify(args) })
const web = query("web_search", { query: "DeepSeek Harness Token Meter" })
const find = query("search_history", { query: "固定端口" })
const mixed = [web, query("search_history", { query: "被拒绝的私有词" })]
type Step = ReturnType<typeof query>[]
type Request = { messages: { role: string; content: string }[]; tools?: { function: { name: string } }[]; reasoning_effort: string }

async function test() {
  for (const text of [question, "不要查历史对话，只联网搜索 DeepSeek 的公开文档", "调研历史上的今天", "DeepSeek 的版本历史", "讲解一下 DeepSeek Harness 的上下文摘要机制", "怎么实现一个 token meter"]) {
    assert.equal(planDisclosure(text, registry)?.scope, "public")
  }
  for (const text of ["昨晚咱俩定的端口是多少", "查看聊天记录", "我之前告诉你的端口是多少", "查其他对话并联网搜索", "/history 固定端口",
    "What did we discuss in our last conversation?"]) {
    assert.equal(planDisclosure(text, registry)?.scope, "history")
  }

  await runTurn(question, async (_, visible) => {
    assert.deepEqual(visible.map(t => t.name), ["get_time", "get_weekday", "web_search"])
    return { type: "answer", text: "直接回答" }
  }, registry)
  const db = new (require("node:sqlite").DatabaseSync)(":memory:")
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES('a')")
  const archive = new SessionArchive(db)
  archive.initialize()
  archive.append("a", [{ type: "user", text: "固定端口 4319" }, { type: "answer", text: "好的" }], 1)
  let searches = 0
  async function simulate(text: string, script: Step[], names = all) {
    const events: Progress[] = [], requests: Request[] = [], saved: unknown[] = [], logs: unknown[] = []
    const { work } = prepareTurn({ question: text, tools: names, model: "deepseek-v4-pro", reasoningEffort: "max" },
      "a", (_, name, fields) => logs.push([name, fields]), options =>
        createDeepSeekModel("offline", async (_, body): Promise<Completion> => {
          const calls = script[requests.length]
          assert(calls, "不能额外请求模型")
          requests.push(body as Request)
          options.emit({ type: "usage", input: 1307, output: 371, reasoning: 270 })
          return { choices: [calls.length ? { finish_reason: "tool_calls", message: { content: null,
            tool_calls: calls.map((fn, i) => ({ id: "id-" + i, type: "function", function: fn })) } } :
            { finish_reason: "stop", message: { content: "回答" } }] }
        }, options), { search: async (_, args) => {
          assert.equal(args.query, "DeepSeek Harness Token Meter")
          searches++
          return { content: [{ type: "text", text: "Title: Meter\nURL: https://example.org/docs\nHighlights:\n正文" }] }
        } }, new Session(false, Date.now), undefined, { archive, current: "a", others: () => [] })
    const result = await work(new AbortController().signal, e => events.push(e), p => saved.push(p))
    const starts = events.filter(e => e.type === "model_start")
    assert.equal(requests.length, script.length)
    assert.deepEqual(starts.map(e => e.tools), requests.map(req => req.tools?.map(t => t.function.name) ?? []))
    assert.doesNotMatch(JSON.stringify([requests, events, saved, logs, result]), /被拒绝的私有词/)
    return { starts, events, result, requests, saved, ran: events.flatMap(e => e.type === "tool_start" ? [e.name] : []) }
  }

  for (const request of ["不要联网，请直接回答", "不用查历史对话，别上网", "Don't browse, just explain it"]) {
    const local = await simulate(request, [[]])
    assert.equal(local.starts[0].disclosure, "local")
    assert.deepEqual(local.starts[0].tools, ["tool_search"])
  }
  const replay = await simulate(question, [mixed, [web], []])
  assert.deepEqual(replay.starts.map(e => e.phase), ["normal", "correct", "normal"])
  assert.deepEqual(replay.starts[0].tools, ["web_search", "tool_search"])
  assert.equal(replay.starts[0].deferred, 2)
  assert.equal(replay.requests[0].reasoning_effort, "max")
  assert(replay.starts[0].context!.estimated < 501)
  assert.equal(replay.starts[1].context?.meter, "estimate")
  assert.match(replay.requests[1].messages[0].content, /全部未执行/)
  assert(replay.starts[2].tools.includes("web_fetch"))
  assert.doesNotMatch(JSON.stringify(replay.requests), /search_history|read_history|get_context_summary/)
  assert.deepEqual(replay.ran, ["web_search"])
  assert.equal(replay.saved.length, 1)
  assert(replay.events.some(e => e.type === "model_end" && e.reason === "tool_scope_conflict"))
  assert.equal(replay.result.metrics.totalTokens, 1678 * 3)
  const repeated = await simulate(question, [mixed, mixed, []])
  assert.deepEqual(repeated.starts.map(e => e.phase), ["normal", "correct", "final"])
  assert.deepEqual(repeated.ran, [])
  assert.deepEqual(repeated.starts[2].tools, [])

  const recall = await simulate("查历史对话中的固定端口，再联网", [mixed, [find], [query("read_history", { seq: 1 })], []])
  assert.equal(recall.result.metrics.profile, "general")
  assert.deepEqual(recall.ran, ["search_history", "read_history"])
  assert(!recall.starts[0].tools.includes("read_history"))
  assert(!recall.requests[0].messages[0].content.includes("read_history"))
  assert(recall.starts[2].tools.includes("read_history"))
  assert.doesNotMatch(JSON.stringify(recall.requests), /web_search|web_fetch|公开关键词/)
  const empty = await simulate("/history 查原文", [[query("search_history", { query: "不存在" })], []])
  assert(!empty.starts[1].tools.includes("read_history"))
  const direct = await simulate("/history 查原文 seq=1", [[query("read_history", { seq: 1 })], []])
  assert.deepEqual(direct.ran, ["read_history"])
  const disabled = await simulate("/history 固定端口", [[]], [])
  assert.deepEqual(disabled.starts[0].tools, [])
  assert.equal(disabled.starts[0].disclosure, "history_unavailable")
  const denied = await simulate("/history 我的记录", [[]], ["web_search", "web_fetch"])
  assert.deepEqual(denied.starts[0].tools, [])
  assert.equal(denied.starts[0].disclosure, "history_unavailable")
  await assert.rejects(simulate(question, [mixed], all.filter(n => !history.includes(n))), { code: "TOOL_DENIED" })
  await assert.rejects(simulate(question, [[...mixed, query("unknown", {})]]), { code: "TOOL_DENIED" })
  await assert.rejects(simulate(question, [[query("read_history", { session: "a".repeat(16), seq: 1 })]]), { code: "TOOL_DENIED" })
  await assert.rejects(simulate(question, [[query("search_history", {})]]), { code: "INVALID_TOOL_ARGS" })
  assert.equal(searches, 1)
  db.close()
  console.log("工具披露测试通过，覆盖首步声明、历史来源、整批拦截、有限纠正、真实权限和校准隔离")
}
test().catch(e => { console.error(e); process.exitCode = 1 })
