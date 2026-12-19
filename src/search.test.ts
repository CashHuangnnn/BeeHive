import { strict as assert } from "assert"
import { mockModel, tools } from "./agent"
import { createDeepSeekModel } from "./deepseek"
import { AgentError } from "./errors"
import { runTurn } from "./loop"
import { withWebSearch } from "./search"
import { executeTool } from "./tools"

async function test() {
  const results = [
    "Title: 假链接\nURL: javascript:alert(1)",
    "Title: 携带身份的链接\nURL: https://user:pass@example.org",
    "Title: 官方 [文档](https://evil.invalid/)\nURL: https://example.org/guide\nPublished: N/A\nAuthor: N/A\nHighlights:\n一段摘要",
    "Title: 重复\nURL: https://example.org/guide",
    "Title: 长摘要\nURL: https://example.org/faq\nText: " + "词".repeat(1000),
    "Title: 第三篇\nURL: https://example.org/news\nText: 内容",
  ].join("\n\n---\n\n")
  let starts = 0
  const name = "web_search"
  const registry = withWebSearch(tools, async (tool, args, signal) => {
    starts++
    assert.equal(tool, "web_search_exa")
    assert.deepEqual(Object.keys(args).sort(), ["numResults", "query"])
    assert.equal(args.query, "TypeScript 泛型")
    assert(signal && !signal.aborted)
    return { content: [{ type: "text", text: results }] }
  })
  const invoke = (args: Record<string, unknown>) =>
    executeTool(registry, { name, args, callId: "q" }, { step: 1 })
  const query = "TypeScript 泛型"
  for (const invalid of [{}, { query: "  " }, { query: "x".repeat(241) }, { query, limit: 11 }, { query, limit: 0 },
    { query, url: "https://elsewhere.invalid" }, { query: "x\nY" }, { query: "Bearer example" }, { query: "0".repeat(16) }]) {
    await assert.rejects(invoke(invalid), { code: "INVALID_TOOL_ARGS" })
  }
  assert.equal(starts, 0)
  const value = JSON.parse(await invoke({ query, limit: 2 }))
  assert.equal(value.results.length, 2)
  assert.equal(value.results[0].snippet, "一段摘要")
  assert.equal(value.results[1].url, "https://example.org/faq")
  assert.equal(value.results[1].snippet.length, 800)
  assert.equal(value.results[1].truncated, true)
  assert.equal(value.results[0].truncated, false)
  const mock = await runTurn("联网搜索：" + query, mockModel, registry)
  assert(mock[3].type === "answer")
  assert.match(mock[3].text, /https:\/\/example.org\/guide/)
  assert(!mock[3].text.includes("](https://evil.invalid/"))
  const beforeLocal = starts
  const local = await runTurn("2026-01-15 是星期几？", mockModel, registry)
  assert(local[1].type === "tool_call" && local[1].name === "get_weekday")
  const chat = await runTurn("你好", mockModel, registry)
  assert(chat[1].type === "answer")
  assert.equal(starts, beforeLocal)
  const empty = await runTurn("搜索 " + query, mockModel, withWebSearch(tools,
    async () => ({ content: [{ type: "text", text: "No results found." }] })))
  assert(empty[3].type === "answer" && empty[3].text.includes("没有找到"))
  for (const code of ["SEARCH_LIMIT", "SEARCH_UNAVAILABLE"]) {
    const history = await runTurn("调研一下" + query, mockModel, withWebSearch(tools, async () => {
      if (code === "SEARCH_LIMIT") throw new AgentError("MCP_HTTP", "private-error", 429)
      return { content: [{ type: "text", text: "private-error" }] }
    }))
    assert(history[2].type === "tool_result" && history[2].error?.code === code)
    assert(!JSON.stringify(history).includes("private-error"))
  }
  let step = 0
  const online = createDeepSeekModel("offline", async (_, body) => {
    const messages = (body as { messages: { role: string; content: string }[] }).messages
    assert.equal(messages[0].role, "system")
    if (++step === 1) return { choices: [{ finish_reason: "tool_calls", message: { content: null,
      tool_calls: [{ id: "search", type: "function", function: { name, arguments: JSON.stringify({ query }) } }],
    } }] }
    assert.equal(messages[3].role, "tool")
    assert.equal(JSON.parse(messages[3].content).results.length, 3)
    return { choices: [{ finish_reason: "stop", message: { content: "见[文档](https://example.org/guide)" } }] }
  })
  await runTurn(query, online, registry)
  assert.equal(step, 2)
  assert.equal(starts, 3)
  console.log("联网搜索测试通过，覆盖参数、来源过滤、文本边界、模拟与在线适配器、限流及失败反馈")
}
test().catch(err => { console.error(err); process.exitCode = 1 })
