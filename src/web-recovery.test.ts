import { strict as assert } from "assert"
import { calendarTools } from "./calendar"
import { profiles } from "./budget"
import { createDeepSeekModel, type Completion } from "./deepseek"
import { parseHistory } from "./history"
import { runTurn, toolReply, type LoopEvent } from "./loop"
import { createWebSession } from "./search"
import { readStream } from "./stream"
import { MAX_BATCH, type ToolCall } from "./tools"
import { startAgentTrace } from "./trace"

const web = profiles.web
const answer = (content: string, reasoning_content?: string): Completion =>
  ({ choices: [{ finish_reason: "stop", message: { content, reasoning_content } }] })
const success = answer("根据报道，仍需核实。")
const search = (id: string) => ({ name: "web_search", callId: id, args: { query: "公开关键词" + id, limit: 8 } })
const pages = (n: number, prefix = "page") => Array.from({ length: n }, (_, i) =>
  ({ name: "web_fetch", callId: prefix + i, args: { url: "https://example.org/a" + i } }))
const batch = (...calls: ToolCall[]): Completion => ({ choices: [{ finish_reason: "tool_calls", message: {
  content: null, reasoning_content: "不应进入补答", tool_calls: calls.map(c => ({
    id: c.callId, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
  })),
} }] })
const first = batch(search("a"), search("b"))
const more = batch(search("again"))
const four = batch(...pages(4))
const markup = "<｜｜DSML｜｜ calls>"
const question = "调研一下无限星这家公司"
const time = { name: "get_time", callId: "clock" }
type Request = { messages: { role: string; content: string }[]; tools?: { function: { name: string } }[] }

function fixture() {
  const local = new Map(calendarTools())
  let writes = 0
  local.set("send", { policy: { kind: "action" }, description: "写操作", run: async () => String(++writes) })
  const session = createWebSession(local, async (name, args) => {
    const id = String(args.query).slice(-1)
    const text = name === "web_search_exa" ? Array.from({ length: 8 }, (_, i) =>
      "Title: 示例" + id + i + "\nURL: https://example.org/" + id + i + "\nPublished: 2026-01-01\nHighlights:\n材料"
    ).join("\n---\n") : "# 示例\nURL: " + (args.urls as string[])[0] + "\n\n页面内容" + "长".repeat(5000)
    return { content: [{ type: "text", text }] }
  })
  return { session, writes: () => writes }
}

// 使用真实 DeepSeek 适配器，替换供应商响应。两组各 8 个候选页面合并为 10 条来源。
async function replay(outputs: Completion[], maxSteps: number = web.maxSteps, maxCalls: number = web.limits.maxCalls) {
  const { session } = fixture()
  const requests: Request[] = []
  const rejected: Extract<LoopEvent, { type: "model_end" }>[] = []
  const logs: string[] = []
  const trace = startAgentTrace((_, name, fields) => logs.push(JSON.stringify({ name, ...fields })), "deepseek-flash", 0)
  const model = createDeepSeekModel("offline", async (_, body) => {
    requests.push(body as Request)
    const output = requests.length === 1 ? first : outputs[requests.length - 2]
    assert(output, "发生了计划之外的模型请求")
    return output
  }, { thinking: true, emit() {} })
  const history = await runTurn(question, model, session.registry, maxSteps, {
    evidence: session, reserveMs: web.reserveMs, limits: { ...web.limits, maxCalls },
    onEvent(e) {
      trace.observe(e)
      if (e.type === "model_end" && e.action === "rejected") rejected.push(e)
    },
  })
  trace.end("ok")
  assert.equal(requests.length, outputs.length + 1)
  assert.deepEqual(parseHistory(history, session.registry), history)
  assert.equal(session.stats().searches, 2)
  assert.equal(session.stats().sources, 10)
  assert.match(requests[1].messages[0].content, /10 条来源，尚未读取网页正文/)
  assert.doesNotMatch(logs.join(""), /公开关键词|example\.org|无限星|页面内容|DSML|根据报道|不应进入补答/)
  const last = history[history.length - 1]
  assert(last.type === "answer")
  if (trace.degraded) assert.match(last.text, /未能生成可靠.*\n[\s\S]*example\.org/)
  else assert.equal(last.text, "根据报道，仍需核实。")
  return { requests, rejected, history, stats: session.stats(), totals: trace.summary(), degraded: trace.degraded,
    actions: rejected.map(e => [e.reason, e.nextAction]) }
}

async function recovery() {
  const direct = await replay([success])
  assert.equal(direct.totals.rejected, 0)
  assert.equal(direct.stats.fetches, 0)
  assert.match(direct.requests[1].messages[0].content, /本步最多读取 3 页/)
  const read = await replay([batch(...pages(3)), success])
  assert.equal(read.stats.fetches, 3)
  assert.match(read.requests[2].messages[0].content, /已读取 3 页正文/)
  const full = await replay([more, success])
  assert.deepEqual(full.actions, [["source_cap", "correct_request"]])
  assert.deepEqual(full.requests[2].tools?.map(t => t.function.name), ["web_fetch"])
  assert.match(full.requests[2].messages[0].content, /不能再搜索/)
  assert(!JSON.stringify(full.history).includes("again"))
  assert.equal((await replay([more, batch(...pages(2)), success])).stats.fetches, 2)

  const corrected = await replay([batch(...pages(4), time), batch(...pages(3, "chosen")), answer(" "), success])
  assert.deepEqual(corrected.actions, [["fetch_cap", "correct_request"], ["empty_text", "regenerate"]])
  assert.equal(corrected.stats.fetches, 3)
  assert.equal(corrected.rejected[0].requestedFetches, 4)
  assert.equal(corrected.rejected[0].remainingFetches, 3)
  assert.equal(corrected.rejected[0].batchCapacity, 5)
  assert.equal(corrected.rejected[0].remainingCalls, 10)
  assert.equal(corrected.rejected[1].remainingCalls, 7)
  assert.deepEqual(corrected.history.flatMap(m => m.type === "tool_result" && m.error ? [m.error.code] : []),
    ["FETCH_CAP", "FETCH_CAP", "FETCH_CAP", "FETCH_CAP", "BATCH_SKIPPED"])
  const repair = corrected.requests[4]
  assert.equal(repair.tools, undefined)
  assert.deepEqual(repair.messages.map(m => m.role), ["system", "user"])
  assert.match(repair.messages[1].content, /原问题：调研一下无限星这家公司.*\n.*\n.*页面内容.*"excerptTruncated":true/)
  assert.doesNotMatch(JSON.stringify(repair), /不应进入补答|公开关键词|tool_call|FETCH_CAP|reasoning_content/)

  for (const [over, bad, reason] of [
    [more, more, "tool_call_in_answer_only"], [four, answer(" "), "empty_text"],
    [four, answer(markup), "markup_in_text"], [four, answer("文本", markup), "markup_in_reasoning"],
  ] as const) {
    const result = await replay([over, over, bad, success])
    const cap = over === more ? "source_cap" : "fetch_cap"
    assert.deepEqual(result.actions, [[cap, "correct_request"], [cap, "finalize"], [reason, "regenerate"]])
    assert.equal(result.rejected[2].finishReason, bad.choices[0].finish_reason)
    assert.equal(result.rejected[2].hasToolCalls, bad === more)
    assert.equal(result.stats.fetches, 0)
    assert.equal(result.totals.corrections, 1)
    assert.equal(result.totals.regenerations, 1)
    assert.equal(result.requests[3].tools, undefined)
    assert.equal(result.requests[4].tools, undefined)
    assert.equal(result.degraded, false)
  }
  assert.equal((await replay([four, success])).stats.fetches, 0)
  const failed = await replay([four, four, answer(""), answer(markup)])
  assert(failed.degraded)
  assert.equal(failed.rejected[3].nextAction, "fallback")
  const final = await replay([four, answer("")], 3)
  assert.deepEqual(final.actions, [["fetch_cap", "finalize"], ["empty_text", "fallback"]])
  assert(final.degraded)
  assert.deepEqual((await replay([batch(...pages(2)), success], 8, 3)).actions, [["turn_call_cap", "correct_request"]])
  const clocks = Array.from({ length: MAX_BATCH + 1 }, (_, i) => ({ ...time, callId: "time" + i }))
  assert.deepEqual((await replay([batch(...clocks.slice(0, 6)), success])).actions, [["batch_cap", "correct_request"]])
  const tooMany = batch(...clocks)
  assert.deepEqual((await replay([tooMany, tooMany, tooMany])).actions,
    [["protocol_batch_cap", "finalize"], ["protocol_batch_cap", "regenerate"], ["protocol_batch_cap", "fallback"]])
}

async function guards() {
  for (const call of [{ name: "send", callId: "s" }, { name: "unknown", callId: "u" },
    { name: "web_fetch", callId: "x", args: { url: "https://example.org/unauthorized" } },
    { name: "web_search", callId: "bad", args: { query: " " } }]) {
    const { session, writes } = fixture()
    let steps = 0
    await assert.rejects(runTurn(question, async () => ++steps === 1 ? toolReply([search("a"), search("b")]) :
      toolReply([...pages(4), call]), session.registry, 8, { ...web, evidence: session }),
      { code: call.name === "web_search" ? "INVALID_TOOL_ARGS" : "TOOL_DENIED" })
    assert.equal(steps, 2)
    assert.equal(writes(), 0)
    assert.equal(session.stats().fetches, 0)
  }
  const { session } = fixture()
  const abort = new AbortController()
  let step = 0
  await assert.rejects(runTurn(question, async () => ++step === 1 ? toolReply([search("a"), search("b")]) :
    toolReply(pages(4)), session.registry, 8, { ...web, evidence: session, signal: abort.signal,
      onEvent: e => { if (e.type === "model_end" && e.action === "rejected") abort.abort() } }), { code: "CANCELLED" })
  assert.equal(step, 2)
  assert.equal(session.stats().fetches, 0)

  const empty = fixture().session
  const ends: Extract<LoopEvent, { type: "model_end" }>[] = []
  async function* stream() {
    yield 'data: {"choices":[{"delta":{"tool_calls":[{"index":' + MAX_BATCH + '}]}}]}\n\n'
  }
  const model = createDeepSeekModel("offline", () => readStream(stream(), () => {}))
  await assert.rejects(runTurn(question, model, empty.registry, 8, { ...web, evidence: empty,
    onEvent(e) { if (e.type === "model_end") ends.push(e) } }), { code: "TOOL_LIMIT" })
  assert.equal(ends.length, 3)
  assert(ends.every(e => e.reason === "protocol_batch_cap" && e.requestedCalls === undefined))
  assert.equal(ends[2].nextAction, "fail")
}

recovery().then(guards).then(() => console.log("检索恢复测试通过，覆盖来源与读页额度、独立补答、拒绝原因、回放、权限和取消"))
  .catch(error => { console.error(error); process.exitCode = 1 })
