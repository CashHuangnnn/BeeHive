import { strict as assert } from "assert"
import { AgentError } from "./errors"
import { runTurn, toolReply, type LoopEvent, type Model } from "./loop"
import { createLogger } from "./logger"
import { startAgentTrace } from "./trace"
import { registerTools, type Tool, type ToolCall } from "./tools"

const answer = { type: "answer", text: "完成" } as const
const call = (name: string, callId = name): ToolCall => ({ name, callId })
const read = { kind: "read", parallel: true } as const
const batch = (...calls: ToolCall[]): Model => async h => h.length === 1 ? toolReply(calls) : answer
const definition = (name: string, run: Tool["run"], policy?: Tool["policy"]) => ({ name, description: name, run, policy })

async function ordering() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  const order: string[] = []
  let active = 0, peak = 0
  const defs = ["slow", "fast", "third", "serial", "after"].map(name =>
    definition(name, async () => {
      order.push("start " + name)
      peak = Math.max(peak, ++active)
      if (name === "slow") await waiting
      if (name === "third") release()
      active--
      order.push("end " + name)
      return name
    }, name === "serial" ? { kind: "read" } : read))
  const logs: string[] = []
  const trace = startAgentTrace(createLogger({ output: s => logs.push(s) }).log, "mock", 0)
  const calls = defs.map(d => call(d.name, "private-" + d.name))
  const history = await runTurn("顺序", batch(...calls), registerTools(defs), 4, {
    limits: { concurrency: 2, timeoutMs: 2000 }, onEvent: trace.observe,
  })
  trace.end("ok")
  assert.equal(peak, 2)
  assert(order.indexOf("end fast") < order.indexOf("end slow"))
  assert(order.indexOf("start serial") > order.indexOf("end slow"))
  assert(order.indexOf("end serial") < order.indexOf("start after"))
  assert.deepEqual(history.filter(m => m.type === "tool_result").map(m => m.type === "tool_result" && m.value), defs.map(d => d.name))
  const rows = logs.map(s => JSON.parse(s))
  const starts = rows.filter(r => r.event === "tool.start")
  const ends = rows.filter(r => r.event === "tool.end")
  assert.equal(ends.length, calls.length)
  assert.equal(ends[0].name, "fast")
  for (const row of starts) assert.equal(ends.find(e => e.seq === row.seq).name, row.name)
  assert.doesNotMatch(logs.join(""), /private-/)
}

async function guards() {
  let writes = 0, reads = 0
  const tools = registerTools([
    definition("lookup", async () => String(++reads), read),
    definition("send_otp", async () => String(++writes), { kind: "action" }),
    definition("legacy", async () => String(++writes)),
    definition("auth", async () => { throw new AgentError("MCP_TOOL", "hidden", undefined, "AUTH_REQUIRED") }, { kind: "read" }),
  ])
  const lookup = call("lookup"), send = call("send_otp")
  for (const calls of [[lookup, call("other")], [send, lookup], [lookup, call("legacy")], [send, call("send_otp", "again")]]) {
    await assert.rejects(runTurn("deny", batch(...calls), tools), { code: "TOOL_DENIED" })
  }
  await assert.rejects(runTurn("cap", batch(...Array.from({ length: 9 }, (_, i) => call("lookup", String(i)))), tools), { code: "TOOL_LIMIT" })
  await assert.rejects(runTurn("cap", batch(lookup, call("lookup", "2")), tools, 4, { limits: { maxCalls: 1 } }), { code: "TOOL_LIMIT" })
  await assert.rejects(runTurn("cap", batch(lookup), tools, 4, { limits: { concurrency: 0 } }), RangeError)
  await assert.rejects(runTurn("last", batch(lookup, call("lookup", "2")), tools, 1), { code: "STEP_LIMIT" })
  assert.equal(reads + writes, 0)
  const auth = await runTurn("query", async (history, available) => {
    if (history.length === 1) return toolReply([call("auth")])
    assert.equal(available.length, 0)
    assert.doesNotMatch(JSON.stringify(history), /hidden/)
    return answer
  }, tools)
  assert(auth[2].type === "tool_result" && auth[2].error?.action === "ask_user")
  await assert.rejects(runTurn("unexpected send", async h => toolReply([h.length === 1 ? call("auth") : send]), tools), { code: "TOOL_DENIED" })
  assert.equal(writes, 0)
  await assert.rejects(runTurn("repeat", async h => toolReply([{ ...lookup, args: { extra: 1 }, callId: String(h.length) }]), tools),
    { code: "TOOL_REPEAT" })
  assert.equal(reads, 0)
  await assert.rejects(runTurn("repeat write", async () => toolReply([send]), tools), { code: "TOOL_DENIED" })
  assert.equal(writes, 1)
}

async function recovery() {
  let attempts = 0, writes = 0
  const events: LoopEvent[] = []
  const tools = registerTools([
    definition("good", async () => "ok", read),
    definition("flaky", async () => {
      if (++attempts === 1) throw new AgentError("MCP_HTTP", "private", 503)
      return "recovered"
    }, { ...read, retry: true }),
    definition("broken", async () => { throw new Error("private") }, read),
    definition("action", async () => { writes++; throw new AgentError("MCP_TIMEOUT", "private") }, { kind: "action" }),
  ])
  const result = await runTurn("recover", batch(call("flaky"), call("good"), call("broken")), tools, 4, {
    onEvent: e => events.push(e),
  })
  assert.equal(attempts, 2)
  assert.equal(events.filter(e => e.type === "tool_retry").length, 1)
  assert(result[2].type === "tool_result" && result[2].value === "recovered")
  assert(result[3].type === "tool_result" && result[3].value === "ok")
  assert(result[4].type === "tool_result" && result[4].error?.code === "TOOL_FAILED")
  assert.doesNotMatch(JSON.stringify({ events, result }), /private/)
  const uncertain = await runTurn("action", batch(call("action")), tools)
  assert.equal(writes, 1)
  assert(uncertain[2].type === "tool_result" && uncertain[2].error?.code === "OUTCOME_UNKNOWN")
  attempts = 0
  const limited = await runTurn("no retry", batch(call("flaky")), tools, 4, { limits: { maxRetries: 0 } })
  assert.equal(attempts, 1)
  assert(limited[2].type === "tool_result" && limited[2].error?.code === "TOOL_UNAVAILABLE")
}

async function retryBounds() {
  let attempts = 0
  const unavailable = (status: number): Tool["run"] => async () => {
    attempts++
    throw new AgentError("MCP_HTTP", "hidden", status)
  }
  const safe = { ...read, retry: true }
  const registry = registerTools([
    definition("flaky", unavailable(502), safe),
    definition("throttled", unavailable(429), safe),
    definition("noRetry", unavailable(503), read),
    definition("denied", unavailable(403), safe),
  ])
  const calls = [call("flaky"), call("flaky", "other"), call("throttled"), call("noRetry")]
  const events: LoopEvent[] = []
  await runTurn("shared", batch(...calls), registry, 4, {
    limits: { maxRetries: 1 }, onEvent: event => events.push(event),
  })
  assert.equal(attempts, calls.length + 1)
  assert.equal(events.filter(e => e.type === "tool_retry").length, 1)
  assert.equal(events.filter(e => e.type === "tool_error").length, 4)
  attempts = 0
  await runTurn("policy", batch(call("throttled"), call("noRetry")), registry)
  await assert.rejects(runTurn("fail closed", batch(call("denied")), registry), { code: "MCP_HTTP" })
  assert.equal(attempts, 3)

  const parent = new AbortController()
  await assert.rejects(runTurn("cancel backoff", batch(call("flaky")), registry, 4, {
    signal: parent.signal, onEvent: e => { if (e.type === "tool_retry") parent.abort() },
  }), { code: "CANCELLED" })
  assert.equal(attempts, 4)
}

async function cancellation() {
  let starts = 0, aborted = 0
  const parent = new AbortController()
  const tools = registerTools([
    definition("slow", async (_, signal) => {
      starts++
      signal!.addEventListener("abort", () => { aborted++ }, { once: true })
      if (starts === 2) parent.abort()
      return new Promise<string>(() => {})
    }, { ...read, timeoutMs: 50 }),
  ])
  const callSlow = call("slow")
  const expired = await runTurn("timeout", batch(callSlow), tools)
  assert(expired[2].type === "tool_result" && expired[2].error?.code === "TOOL_TIMEOUT")
  assert.equal(aborted, 1)
  starts = aborted = 0
  const pending = batch(callSlow, call("slow", "2"), call("slow", "3"))
  await assert.rejects(runTurn("stop", pending, tools, 4, { signal: parent.signal, limits: { concurrency: 2 } }), { code: "CANCELLED" })
  assert.deepEqual([starts, aborted], [2, 2])
  await assert.rejects(runTurn("deadline", async () => new Promise(() => {}), tools, 4, { limits: { timeoutMs: 20 } }), { code: "TURN_TIMEOUT" })
}

async function deduplication() {
  let starts = 0
  const lookup = {
    ...definition("lookup", async () => String(++starts), { ...read, deduplicate: true }),
    inputSchema: { type: "object" as const, additionalProperties: false as const, properties: {
      city: { type: "string" }, page: { type: "integer" },
    } },
  }
  const registry = registerTools([lookup])
  const events: LoopEvent[] = []
  const req = (callId: string, page = 1): ToolCall => ({
    name: "lookup", callId, args: callId === "b" ? { page, city: "NY" } : { city: "NY", page },
  })
  let step = 0
  const result = await runTurn("dedupe", async (_, tools) => {
    if (++step === 1) return toolReply([req("a"), req("b"), req("page2", 2)])
    if (step === 2) return toolReply([req("repeat")])
    assert.equal(tools.length, 0)
    return answer
  }, registry, 4, { onEvent: e => events.push(e) })
  assert.equal(starts, 2)
  assert.deepEqual(result.flatMap(m => m.type === "tool_result" ? [[m.callId, m.value]] : []),
    [["a", "1"], ["b", "1"], ["page2", "2"], ["repeat", "1"]])
  assert.equal(events.filter(e => e.type === "tool_reused").length, 2)
  await runTurn("fresh", batch(req("new")), registry)
  assert.equal(starts, 3)
  await assert.rejects(runTurn("limit", batch(req("1"), req("2"), req("3")), registry, 4,
    { limits: { maxBatch: 2 } }), { code: "TOOL_LIMIT" })
  assert.equal(starts, 3)
  const failure = registerTools([{ ...lookup, run: async () => { starts++; throw new Error("private") } }])
  const both = await runTurn("duplicate errors", batch(req("1"), req("2")), failure)
  assert.equal(starts, 4)
  assert.deepEqual(both.flatMap(m => m.type === "tool_result" ? [m.error?.code] : []), ["TOOL_FAILED", "TOOL_FAILED"])
}

async function test() {
  await deduplication()
  await ordering()
  await guards()
  await recovery()
  await retryBounds()
  await cancellation()
  console.log("调度测试通过，覆盖并发上限、保序、串行屏障、权限、部分失败、重试、超时和取消")
}
test().catch(error => { console.error(error); process.exitCode = 1 })
