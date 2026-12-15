import { strict as assert } from "assert"
import { createDeepSeekModel } from "./deepseek"
import { runTurn, type Message } from "./loop"
import { readStream } from "./stream"
import { calendarTools } from "./calendar"

async function* fragmented(frames: object[], complete = true) {
  const data =
    frames.map((f) => "data: " + JSON.stringify(f) + "\r\n\r\n").join("") +
    (complete ? "data: [DONE]\r\n\r\n" : "")
  // 故意在字段名和 JSON 字符串中间切分网络数据。
  for (let i = 0; i < data.length; i += 7) yield data.slice(i, i + 7)
}
const part = (delta: object, finish_reason: string | null = null) => ({ choices: [{ delta, finish_reason }] })

async function test() {
  const prior: Message[] = [
    { type: "user", text: "第一轮" },
    { type: "answer", text: "A", reasoning: "r0" },
  ]
  const first = [
    part({ reasoning_content: "r1" }),
    part({
      tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "get_", arguments: '{"time' } }],
    }),
    part({ tool_calls: [{ index: 0, function: { name: "time", arguments: 'Zone":"Asia/' } }] }),
    part({ tool_calls: [{ index: 0, function: { arguments: 'Shanghai"}' } }] }, "tool_calls"),
  ]
  const second = [
    part({ content: "12" }),
    part({ content: ":00" }, "stop"),
    { choices: [], usage: { prompt_tokens: 30, completion_tokens: 10 }, id: "req-test" },
  ]
  const events: string[] = []
  const requests: object[] = []
  const model = createDeepSeekModel(
    "test-only",
    async (_, body, options) => {
      requests.push(body)
      return readStream(fragmented(requests.length === 1 ? first : second), options!.emit)
    },
    {
      thinking: true,
      emit(event) {
        events.push(event.type === "delta" ? event.field : event.type)
        if (event.type === "usage") assert.deepEqual([event.input, event.output], [30, 10])
      },
    },
  )
  const tools = calendarTools(() => new Date("2026-01-15T04:00:00Z"))
  const result = await runTurn("几点？", model, tools, 4, {
    prior,
    onEvent(event) {
      events.push(event.type)
      if (event.type === "tool_start") assert.deepEqual(event.args, { timeZone: "Asia/Shanghai" })
    },
  })
  assert.equal(prior.length, 2)
  assert.equal(result.length, 4)
  assert.deepEqual(result[2], { type: "tool_result", name: "get_time", callId: "t1", value: "12:00:00" })
  assert.deepEqual(result[3], { type: "answer", text: "12:00" })
  assert.deepEqual(events, [
    "model_start",
    "reasoning",
    "model_end",
    "tool_start",
    "tool_end",
    "model_start",
    "text",
    "text",
    "usage",
    "model_end",
  ])
  const firstBody = requests[0] as { tools: { function: { name: string; parameters: object } }[] }
  assert.deepEqual(firstBody.tools.map(t => t.function.name), ["get_time", "get_weekday"])
  assert.deepEqual(firstBody.tools[0].function.parameters, tools.get("get_time")!.inputSchema)
  const req = requests[1] as { messages: Record<string, unknown>[] }
  assert.equal(req.messages[1].reasoning_content, "r0")
  assert.equal(req.messages[3].reasoning_content, "r1")
  assert.deepEqual(req.messages[3].tool_calls, [{
    id: "t1", type: "function", function: { name: "get_time", arguments: '{"timeZone":"Asia/Shanghai"}' },
  }])
  assert.equal(req.messages[4].tool_call_id, "t1")
  assert(!JSON.stringify(requests).includes("test-only"))
  await assert.rejects(
    readStream(fragmented(first, false), () => {}),
    /响应中断/,
  )
  await assert.rejects(
    readStream(fragmented([part({ tool_calls: [{ index: 1 }] }, "tool_calls")]), () => {}),
    { code: "MODEL_PROTOCOL" },
  )
  await assert.rejects(
    readStream(fragmented([part({ tool_calls: [{ index: 0, function: { arguments: [] } }] })]), () => {}),
    { code: "INVALID_TOOL_ARGS" },
  )
  const abort = new AbortController()
  let called = false
  await assert.rejects(
    runTurn(
      "停止",
      async () => {
        abort.abort()
        return { type: "tool_call", name: "get_time", callId: "t2" }
      },
      new Map([
        [
          "get_time",
          {
            description: "时钟",
            run: async () => {
              called = true
              return "12:00"
            },
          },
        ],
      ]),
      4,
      { signal: abort.signal },
    ),
    /已停止/,
  )
  assert.equal(called, false)
  console.log("网页运行测试通过，覆盖流式拼接、跨轮消息、用量、事件顺序、中断与停止")
}
test().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
