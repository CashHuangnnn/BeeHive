import { strict as assert } from "assert"
import { profiles, webLimits } from "./budget"
import { createDeepSeekModel } from "./deepseek"
import { parseHistory } from "./history"
import { runTurn, toolReply, type LoopEvent, type Model, type ToolReply } from "./loop"
import { createWebSession } from "./search"
import { readStream, type ProviderEvent } from "./stream"
import { executeTool } from "./tools"
import { loadPrices, startAgentTrace } from "./trace"

const search = (query: string) => ({ name: "web_search", callId: query, args: { query, limit: 10 } })
const page = (url: string, callId = "p") => ({ name: "web_fetch", callId, args: { url } })
const text = (text: string) => ({ content: [{ type: "text", text }] })
const result = (id: string) => "Title: " + id + "\nURL: https://example.org/" + id +
  "\nPublished: 2026-01-01\nHighlights:\n" + "摘".repeat(900)
const markup = '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="web_search">坏指令</｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>'
const web = profiles.web

async function replay(bad: string, finish: string, fix: boolean) {
  const events: (LoopEvent | ProviderEvent)[] = []
  const session = createWebSession(new Map(), async (_, args) => text(result(String(args.query))))
  let step = 0
  const model = createDeepSeekModel("offline", async (_, body, options) => {
    const request = body as { thinking: object; tools?: object[]; messages: { role: string; content: string; tool_call_id: string }[]; max_tokens: number }
    assert.equal(request.max_tokens, step < 2 ? 8192 : 4096)
    assert.equal((body as { model: string }).model, "deepseek-v4-pro")
    if (step < 2) assert.equal((body as { reasoning_effort: string }).reasoning_effort, "max")
    else assert(!("reasoning_effort" in body))
    assert(!JSON.stringify(request).includes("DSML"))
    const first = ++step === 1
    if (first) assert.equal(request.tools?.length, 1)
    else {
      assert.equal(request.tools, undefined)
      assert.match(request.messages[0].content, /仅生成最终回答/)
      assert(!request.messages[0].content.includes("先用公开关键词"))
      if (step === 2) assert.deepEqual(request.messages.filter(m => m.role === "tool").map(m => m.tool_call_id), ["a", "b"])
      else {
        assert.deepEqual(request.messages.map(m => m.role), ["system", "user"])
        assert.doesNotMatch(JSON.stringify(request), /tool_call|reasoning_content/)
        assert.match(request.messages[1].content, /原问题：调研/)
        assert.match(request.messages[1].content, /"ref":1.*https:\/\/example.org\/a.*2026-01-01.*仅摘要/)
        assert.deepEqual(request.thinking, { type: "disabled" })
      }
    }
    const content = step === 3 && fix ? "综合回答 <示例>" : bad
    const deltas = first ? [{ tool_calls: ["a", "b"].map((id, index) => ({
      index, id, type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: id }) },
    })) }] : [...content].map(content => ({ content }))
    async function* frames() {
      for (const delta of deltas) yield "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n"
      const finish_reason = first ? "tool_calls" : step === 2 ? finish : "stop"
      yield "data: " + JSON.stringify({ choices: [{ finish_reason }], usage: {
        prompt_tokens: 20, completion_tokens: 5, prompt_cache_hit_tokens: 10,
      } }) + "\n\ndata: [DONE]\n\n"
    }
    return readStream(frames(), options!.emit)
  }, { model: "deepseek-v4-pro", thinking: true, reasoningEffort: "max", emit: e => events.push(e), maxTokens: web.maxTokens })
  // 复现旧的 2 次额度，证明修复不依赖加预算。坏内容被逐字符拆成 SSE 帧。
  const history = await runTurn("调研", model, session.registry, web.maxSteps, {
    evidence: session, limits: { maxCalls: 2 }, onEvent: e => events.push(e),
  })
  assert.equal(step, 3)
  assert.equal(session.stats().searches, 2)
  assert.deepEqual(events.flatMap(e => e.type === "model_start" ? [e.phase] : []), ["normal", "final", "repair"])
  assert(!JSON.stringify([events, history]).includes("DSML"))
  assert.deepEqual(parseHistory(history, session.registry), history)
  const answer = history[history.length - 1]
  assert(answer.type === "answer")
  if (fix) {
    assert.equal(answer.text, "综合回答 <示例>")
    assert(!events.some(e => e.type === "turn_degraded"))
  } else {
    assert.match(answer.text, /未能生成可靠/)
    assert.match(answer.text, /https:\/\/example.org\/a/)
    assert(events.some(e => e.type === "turn_degraded"))
  }
  const trace = startAgentTrace(() => {}, "deepseek-v4-pro", 0, { prices: loadPrices(key => key.includes("OUTPUT") ? "4" : "1") })
  events.forEach(trace.observe)
  const totals = trace.summary()
  assert.equal(totals.regenerations, 1)
  assert.equal(totals.corrections, 0)
  assert.equal(totals.totalTokens, 75)
  assert.equal(totals.cachedTokens, 30)
  assert.equal(totals.costCny, 120 / 1_000_000)
  assert.equal(trace.degraded, !fix)
}

async function research() {
  let active = 0, peak = 0
  const url = "https://example.org/common"
  const session = createWebSession(new Map(), async (tool, args) => {
    if (tool === "web_fetch_exa") {
      assert.deepEqual(args, { urls: [url], maxCharacters: webLimits.pageChars })
      return text("# 标题\nURL: " + url + "\nPublished: 2026-01-01\n\n证据\n\n" +
        "[Showing characters 0 to 996. Call web_fetch_exa with this URL and offset=996 to read more.]")
    }
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setTimeout(resolve, args.query === "a" ? 25 : 1))
    active--
    return text([result("common#" + args.query), ...Array.from({ length: 8 }, (_, i) =>
      result(String(args.query) + i))].join("\n\n---\n\n"))
  })
  let step = 0
  const model: Model = async (history, available) => {
    if (++step === 1) {
      assert.deepEqual(available.map(t => t.name), ["web_search"])
      return toolReply(["a", "b", "c", "d", "e"].map(search))
    }
    if (step === 2) {
      assert.deepEqual(available.map(t => t.name), ["web_fetch"])
      assert.equal(peak, 3)
      const ids = new Set<string>()
      for (const [index, message] of history.slice(2).entries()) {
        assert(message.type === "tool_result")
        assert.equal(message.callId, "abcde"[index])
        const { results, omitted } = JSON.parse(message.value)
        assert.equal(omitted, 7)
        assert.equal(results.length, 2)
        assert.equal(results[0].publishedAt, "2026-01-01")
        for (const source of results) ids.add(source.url)
      }
      assert.equal(ids.size, 10)
      assert(ids.has(url))
      return toolReply([page(url)])
    }
    const last = history[history.length - 1]
    assert(last.type === "tool_result")
    assert.deepEqual(JSON.parse(last.value), { provider: "Exa", url, text: "证据", truncated: true })
    return { type: "answer", text: "完成" }
  }
  const history = await runTurn("测试", model, session.registry, web.maxSteps, { ...web, evidence: session })
  assert.deepEqual(session.stats(), { searches: 5, fetches: 1, sources: 10, clippedSnippets: 10, clippedPages: 1 })
  assert.deepEqual(session.budget(), { remainingFetches: 2, pagesRead: 1, sources: 10, remainingSources: 0 })
  assert.equal(session.materials().find(s => s.url === url)?.excerpt, "证据")
  assert.deepEqual(parseHistory(history, session.registry), history)

  const another = createWebSession(new Map(), async () => { throw new Error("不应执行") })
  await assert.rejects(runTurn("继续", async () => toolReply([page(url)]), another.registry, 4, {
    prior: history, evidence: another,
  }), { code: "TOOL_DENIED" })
  for (const target of [url + "?extra=1", "http://127.0.0.1/", "https://example.org/other"]) {
    await assert.rejects(executeTool(session.registry, page(target), { step: 4 }), { code: "TOOL_DENIED" })
  }
  assert.equal(another.stats().fetches, 0)
  assert.equal(session.stats().fetches, 1)
}

async function boundaries() {
  const session = createWebSession(new Map(), async () => text(result("one")))
  const first: ToolReply = toolReply([search("one")])
  let steps = 0
  let aborted = false
  const last = await runTurn("慢请求", async (_, available, signal) => {
    if (++steps === 1) return first
    if (steps === 2) return new Promise(() => signal!.addEventListener("abort", () => { aborted = true }))
    assert.equal(available.length, 0)
    return { type: "answer", text: "仅依据已有证据回答" }
  }, session.registry, 4, { evidence: session, limits: { timeoutMs: 1050 }, reserveMs: 1000 })
  assert.equal(last.length, 4)
  assert.equal(steps, 3)
  assert(aborted)
  const invalidPage = createWebSession(new Map(), async name => name === "web_search_exa" ?
    text(result("one")) : text("# wrong\nURL: https://other.org/\n\n不要采纳"))
  const partial = await runTurn("摘要可用", async (h, available) => {
    if (h.length === 1) return first
    if (h.length === 3) return toolReply([page("https://example.org/one")])
    assert.equal(available.length, 0)
    const last = h[h.length - 1]
    assert(last.type === "tool_result" && last.error?.code === "FETCH_UNAVAILABLE")
    return { type: "answer", text: "依据摘要作答" }
  }, invalidPage.registry, 4, { evidence: invalidPage })
  assert(!JSON.stringify(partial).includes("不要采纳"))
  assert.equal(invalidPage.stats().sources, 1)
  let attempts = 0
  await assert.rejects(runTurn("空答", async () => {
    attempts++
    return { type: "answer", text: " " }
  }, new Map()), { code: "INVALID_ANSWER" })
  assert.equal(attempts, 2)
  let writes = 0
  const actions = new Map([["send", { description: "测试写操作", run: async () => String(++writes) }]])
  await assert.rejects(runTurn("禁止重放", async (h, _, __, ctx) =>
    h.length === 1 || ctx?.phase === "repair" ? toolReply([{ name: "send", callId: "s" }]) :
      { type: "answer", text: markup }, actions), { code: "INVALID_ANSWER" })
  assert.equal(writes, 1)
}

async function test() {
  await replay(markup, "stop", true)
  await replay("<|DSML|function_calls>", "stop", false)
  await replay("  ", "stop", true)
  await replay("未完成", "length", true)
  await research()
  await boundaries()
  console.log("检索回归通过，覆盖分片标记、补答与降级、并发去重、正文授权、用量和时间预留")
}
test().catch(error => { console.error(error); process.exitCode = 1 })
