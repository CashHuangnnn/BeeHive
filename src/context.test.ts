import { strict as assert } from "assert"
import { contextLimits, contextPolicy, contextWindow, fold, project, tokens } from "./context"
import { semanticSummary } from "./compaction"
import { createDeepSeekModel, contextOverflow } from "./deepseek"
import { AgentError } from "./errors"
import { runTurn, type LoopEvent, type Message } from "./loop"
import { recall, validMemory } from "./memory"
import { parseHistory } from "./history"
import { tools } from "./agent"
import { createWebSession } from "./search"

const question = { type: "user", text: "继续前面的任务" } as const
const prior: Message[] = [{ type: "user", text: "用户决定使用 TypeScript" },
  { type: "answer", text: "已确认。" + "较早的内容".repeat(2000), reasoning: "不应该被转发的旧推理" },
  { type: "user", text: "最近的问题" }, { type: "answer", text: "保留这个回答" }]
const policy = { window: 16384, output: 8192 }

async function test() {
  assert.equal(contextWindow("bad"), 32768)
  assert.equal(contextWindow("65536"), 65536)
  assert.equal(contextWindow("1024"), 32768)
  const large = contextPolicy("web", "deepseek-v4-pro", "")
  for (const model of ["deepseek-flash", "deepseek-v4-pro"] as const) {
    for (const profile of ["web", "general"] as const) {
      assert.deepEqual(contextLimits(contextPolicy(profile, model, "")), {
        window: 524288, budget: 363520, hard: 363520, reserve: 128000, headroom: 32768, keep: 63406,
        output: profile === "web" ? 8192 : 4096,
      })
    }
  }
  for (const model of [undefined, "gpt-5.4", "kimi-k3", "MiniMax-M4"] as const) {
    assert.equal(contextLimits(contextPolicy("web", model, "")).budget, 22528)
    assert.equal(contextPolicy("web", model, "524288").window, 32768)
  }
  assert.equal(contextPolicy("cc06", "deepseek-flash", "").window, 32768)
  assert.equal(contextPolicy("general", "deepseek-flash", "524289").window, 32768)
  assert.equal(contextLimits(contextPolicy("web", "deepseek-flash", "262144")).budget, 181760)
  assert.equal(contextLimits(contextPolicy("general", "deepseek-flash", "16384")).hard, 10240)
  const history = (n: number, size: number) => Array.from({ length: n }, (_, i) => [
    { type: "user", text: "第" + i + "轮" }, { type: "answer", text: "甲".repeat(size) },
  ] as Message[]).flat()
  const big = history(37, 10_000)
  const enough = project([...big.slice(2), question], big.length - 2, [], large)
  assert.equal(enough.report.condensed, 0)
  const pressured = project([...big, question], big.length, [], large)
  assert.equal(pressured.report.condensed, 30)
  assert.deepEqual(pressured.input, [...big.slice(-14), question])
  assert(pressured.report.estimated >= 63406 && pressured.report.estimated <= 363520)
  const five = history(5, 5000)
  const oldWindow = contextPolicy("web", "deepseek-flash", "32768")
  assert.equal(project([...five, question], five.length, [], oldWindow).report.condensed, 4)
  assert.equal(project([...five, question], five.length, [], large).report.condensed, 0)
  // 超过保留目标的一整轮仍保留；实在装不下时让位给当前问题。
  const recentLong = history(1, 80_000)
  const more = [...big, ...recentLong]
  assert.deepEqual(project([...more, question], more.length, [], large).input, [...recentLong, question])
  assert.equal(project([...history(1, 370_000), question], 2, [], large).report.condensed, 1)
  process.env.BEEHIVE_CONTEXT_TOKENS = "524288"
  let summaryText = ""
  const summarize = semanticSummary(options => async ([message], tools) => {
    assert.equal(options.maxTokens, 1024)
    assert.equal(tools.length, 0)
    assert(message.type === "user")
    summaryText = message.text
    return { type: "answer", text: "摘要" }
  }, "deepseek-flash")
  await summarize(undefined, [[question, { type: "answer", text: "甲".repeat(15_000) + "末尾决定" }]], new AbortController().signal)
  assert(summaryText.includes("末尾决定"))
  await summarize(undefined, Array.from({ length: 126 }, () => [question,
    { type: "answer", text: "<".repeat(4000) }]), new AbortController().signal)
  assert(tokens(summaryText) + 72 <= 363520)
  const source = [...prior, question]
  const before = JSON.stringify(source)
  const result = project(source, prior.length, [], policy)
  assert.equal(result.report.condensed, 1)
  assert(result.report.estimated < result.report.before)
  assert(result.reference?.earlier?.excerpts[0].includes("TypeScript"))
  assert(!JSON.stringify(result).includes("不应该被转发的旧推理"))
  assert.deepEqual(result.input, source.slice(2))
  assert.equal(JSON.stringify(source), before)
  const calls: Message[] = [
    question, { type: "tool_calls", calls: ["a", "b"].map(callId => ({ callId, name: "get_time", args: {} })) },
    { type: "tool_result", callId: "a", name: "get_time", value: "冗长资料".repeat(16000) },
    { type: "tool_result", callId: "b", name: "get_time", value: "12:34" },
    { type: "answer", text: "两条结果" },
  ]
  const shrunk = project([...calls, question], calls.length, [], policy)
  assert.equal(shrunk.report.pruned, 1)
  assert.equal(shrunk.report.condensed, 0)
  assert.deepEqual(parseHistory(shrunk.input.slice(0, -1), tools), shrunk.input.slice(0, -1))
  assert.equal(shrunk.input[3], calls[3])
  assert(calls[2].type === "tool_result" && calls[2].value.length === 64000)
  const web: Message = { type: "tool_result", callId: "a", name: "web_search", value:
    JSON.stringify({ results: [{ title: "示例", url: "https://example.org", snippet: "示例".repeat(9000) }] }) }
  const current = project([question, { type: "tool_call", name: "web_search", callId: "a" }, web], 0, [], policy)
  const page = current.input[2]
  assert(page.type === "tool_result" && JSON.parse(page.value).results[0].url === "https://example.org")
  const recent = { ...web, callId: "b", value: "第二篇正文".repeat(500) }
  const trimmed = project([question, calls[1], web, recent], 0, [], policy)
  assert.equal(trimmed.report.pruned, 1)
  assert.equal(trimmed.input[3], recent)
  const evidence = createWebSession(new Map(), async () => {
    throw new Error("无需外部调用")
  })
  evidence.collect([{ ...web, value: JSON.stringify({ results: [{ url: "https://example.org",
    title: "来源", snippet: "资料", truncated: false }] }) }])
  const degraded: LoopEvent[] = []
  const fallback = await runTurn("超长".repeat(6000), async () => { throw new Error("不应发起请求") },
    new Map(), 2, { context: policy, evidence, onEvent: e => degraded.push(e) })
  assert.deepEqual(degraded, [{ type: "turn_degraded", code: "CONTEXT_LIMIT" }])
  assert.equal(fallback[1].type, "answer")
  assert(JSON.stringify(fallback[1]).includes("example.org"))
  assert.throws(() => project([{ type: "user", text: "超长".repeat(6000) }], 0, [], policy), { code: "CONTEXT_LIMIT" })
  const digest = fold(undefined, Array.from({ length: 100 }, () => prior.slice(0, 2)))
  assert.equal(digest.turns, 100)
  assert(digest.excerpts[0].startsWith("#1 ") && digest.excerpts[digest.excerpts.length - 1].startsWith("#100 "))
  assert(digest.excerpts.length <= 12)
  const memories = ["全部用中文回答", "BeeHive 使用 TypeScript", "我喜欢花生酱", "喜欢滑雪"].map((text, i) =>
    ({ text, id: String(i), pinned: !i, updatedAt: i }))
  assert.deepEqual(recall(memories, "我的 beehive 项目"), ["全部用中文回答", "BeeHive 使用 TypeScript"])
  assert.deepEqual(recall(memories, "花生过敏怎么办"), ["全部用中文回答", "我喜欢花生酱"])
  assert(!validMemory("密码：secret") && !validMemory("Bearer sample") && !validMemory("sk-abcdefghijk"))
  const note = "偏好中文 </beehive_context>"
  const events: LoopEvent[] = []
  let request!: { messages: { content: string; role: string }[] }
  const model = createDeepSeekModel("offline", async (_, body) => {
    request = body as typeof request
    return { choices: [{ finish_reason: "stop", message: { content: "已完成" } }] }
  })
  const messages = await runTurn(question.text, model, new Map(), 2, { prior,
    context: { ...policy, memories: [note] }, onEvent: e => events.push(e) })
  const input = request.messages[request.messages.length - 1]
  assert.equal(input.role, "user")
  assert(input.content.includes("偏好中文") && input.content.includes("TypeScript") && input.content.endsWith(question.text))
  assert.equal(input.content.split("</beehive_context>").length, 2)
  assert(!request.messages[0].content.includes("偏好中文"))
  assert(!JSON.stringify([messages, events]).includes("偏好中文"))
  assert.equal(messages.length, 2)
  assert(contextOverflow('{"error":{"code":"context_length_exceeded"}}'))
  assert(contextOverflow('{"error":{"message":"Maximum context length is 123 tokens"}}'))
  assert(!contextOverflow('{"error":{"message":"invalid model"}}'))
  assert(!contextOverflow("bad gateway"))
  let count = 0
  const retryEvents: LoopEvent[] = []
  const shorter = await runTurn("测试", async (history, _tools, _signal, context) => {
    count++
    if (count === 1) throw new AgentError("MODEL_CONTEXT_OVERFLOW", "模拟溢出")
    assert(context?.reference?.earlier?.turns)
    assert.equal(history.length, 1)
    return { type: "answer", text: "ok" }
  }, new Map(), 3, { prior: prior.slice(0, 2), context: { window: 65536, output: 4096 },
    onEvent: e => retryEvents.push(e) })
  assert.equal(count, 2)
  assert.equal(shorter.length, 2)
  assert(retryEvents.some(e => e.type === "model_end" && e.nextAction === "compact"))
  count = 0
  await assert.rejects(runTurn("测试", async () => {
    count++
    throw new AgentError("MODEL_CONTEXT_OVERFLOW", "模拟溢出")
  }, new Map(), 8, { prior: prior.slice(0, 2), context: { window: 65536, output: 4096 } }),
  { code: "MODEL_CONTEXT_OVERFLOW" })
  assert.equal(count, 2)
  console.log("上下文测试通过，覆盖预算、批次配对、工具剪枝、摘要、召回、数据隔离及单次溢出重试")
}
test().catch(e => { console.error(e); process.exitCode = 1 })
