import { strict as assert } from "assert"
import { createDeepSeekModel } from "./deepseek"
import { runTurn } from "./loop"
import { calendarTools } from "./calendar"
import { models, modelSettings } from "./models"
import { loadPrices } from "./trace"

async function test() {
  assert.deepEqual(modelSettings({}), { model: "deepseek-flash", thinking: true, reasoningEffort: "low" })
  assert.equal(modelSettings({ thinking: false }).reasoningEffort, "none")
  for (const [model, info] of Object.entries(models)) {
    if (info.provider !== "deepseek") continue
    for (const reasoningEffort of info.efforts) {
      const selected = modelSettings({ model, reasoningEffort })
      const adapter = createDeepSeekModel("offline", async (_, body) => {
        const request = body as { model: string; thinking: object; reasoning_effort?: string }
        assert.equal(request.model, model)
        assert.deepEqual(request.thinking, { type: reasoningEffort === "none" ? "disabled" : "enabled" })
        if (reasoningEffort === "none") assert(!("reasoning_effort" in request))
        else assert.equal(request.reasoning_effort, reasoningEffort)
        return { choices: [{ finish_reason: "stop", message: { content: "ok" } }] }
      }, { ...selected, emit() {} })
      await runTurn("验证参数", adapter, new Map())
    }
  }
  const flashPrices = (key: string) => key.startsWith("DEEPSEEK_PRO_") ? undefined : "2"
  assert.equal(loadPrices(flashPrices)?.input, 2)
  assert.equal(loadPrices(flashPrices, "deepseek-v4-pro"), undefined)
  assert.equal(loadPrices(key => key.startsWith("DEEPSEEK_PRO_") ? "5" : "2", "deepseek-v4-pro")?.output, 5)
  // 模拟 HTTP 层，验证完整的两次请求。测试不会联网。
  const call = { id: "call_42", type: "function", function: { name: "get_time", arguments: "{}" } }
  const tools = new Map([["get_time", { description: "查时间", policy: { kind: "read" as const }, run: async () => "12:34:56" }]])
  const requests: object[] = []
  const model = createDeepSeekModel("test-only", async (_, body) => {
    requests.push(body)
    if (requests.length === 1) {
      return { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [call] } }] }
    }
    return { choices: [{ finish_reason: "stop", message: { content: "现在是 12:34:56。" } }] }
  })
  const history = await runTurn("几点？", model, tools)
  assert.equal(requests.length, 2)
  assert.deepEqual(history[3], { type: "answer", text: "现在是 12:34:56。" })
  assert.deepEqual(requests[0], {
    model: "deepseek-flash", thinking: { type: "disabled" }, max_tokens: 512,
    messages: [{ role: "user", content: "几点？" }],
    tools: [{
      type: "function",
      function: {
        name: "get_time", description: "查时间",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    }],
  })
  assert.deepEqual(requests[1], {
    ...requests[0],
    messages: [
      { role: "user", content: "几点？" },
      { role: "assistant", content: null, tool_calls: [call] },
      { role: "tool", tool_call_id: "call_42", content: "12:34:56" },
    ],
  })

  assert.throws(() => createDeepSeekModel(undefined), /DEEPSEEK_API_KEY/)
  const invalidArgs = { ...call, function: { name: "get_time", arguments: '{"x":1}' } }
  const invalid = createDeepSeekModel("test-only", async () => ({
    choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [invalidArgs] } }],
  }))
  const invalidHistory = await runTurn("几点？", async (h, t) => h.length === 1
    ? invalid(h, t) : { type: "answer", text: "请核对参数" }, tools)
  assert(invalidHistory[2].type === "tool_result" && invalidHistory[2].error?.code === "INVALID_TOOL_ARGS")
  for (const raw of ['{"timeZone":', '[]', 'null', '"UTC"', '42', '']) {
    const malformed = createDeepSeekModel("test-only", async () => ({
      choices: [{ finish_reason: "tool_calls", message: {
        content: null, tool_calls: [{ ...call, function: { name: "get_time", arguments: raw } }],
      } }],
    }))
    await assert.rejects(runTurn("几点？", malformed, calendarTools()), { code: "TOOL_REPEAT" })
  }
  const truncated = createDeepSeekModel("test-only", async () => ({
    choices: [{ finish_reason: "length", message: { content: "未完成" } }],
  }))
  await assert.rejects(runTurn("你好", truncated, tools), /length/)
  console.log("DeepSeek 离线测试通过，覆盖工具回传、缺少密钥、非法参数和回答截断")
}

test().catch(error => {
  console.error(error)
  process.exitCode = 1
})
