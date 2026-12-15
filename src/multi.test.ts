import { strict as assert } from "assert"
import { mockModel } from "./agent"
import { calendarTools } from "./calendar"
import { createDeepSeekModel } from "./deepseek"
import { parseHistory } from "./history"
import { runTurn, type LoopEvent } from "./loop"
import { readStream } from "./stream"

const time = "2026-01-15T12:00:00Z"
const question = "查一下现在洛杉矶和纽约时间吧"
const zones = ["America/Los_Angeles", "America/New_York"]
const calls = zones.map((timeZone, index) => ({
  id: "id_" + index, type: "function", function: { name: "get_time", arguments: JSON.stringify({ timeZone }) },
}))
const done = { choices: [{ finish_reason: "stop", message: { content: "已汇总" } }] }

async function* stream(frames: object[]) {
  const body = frames.map(f => "data: " + JSON.stringify(f) + "\n\n").join("") + "data: [DONE]\n\n"
  for (let i = 0; i < body.length; i += 9) yield body.slice(i, i + 9)
}
function delta(tool_calls: object[], finish_reason: string | null = null) {
  return { choices: [{ delta: { tool_calls }, finish_reason }] }
}

async function test() {
  let reads = 0
  const registry = calendarTools(() => { reads++; return new Date(time) })
  const events: LoopEvent[] = []
  const requests: object[] = []
  const model = createDeepSeekModel("offline", async (_, body) => {
    requests.push(body)
    if (requests.length === 2) return done
    // 第二项先到，名字与参数交错，最后一帧同时包含两条调用。
    return readStream(stream([
      { choices: [{ delta: { reasoning_content: "shared" } }] },
      delta([{ index: 1, id: "id_1", type: "function", function: { name: "get_", arguments: '{"time' } }]),
      delta([{ index: 0, id: "id_0", type: "function", function: { name: "get_time", arguments: '{"timeZone":"America/' } }]),
      delta([{ index: 1, function: { name: "time", arguments: 'Zone":"America/New_York"}' } },
        { index: 0, function: { arguments: 'Los_Angeles"}' } }], "tool_calls"),
    ]), () => {})
  }, { thinking: true, emit: () => {} })
  const result = await runTurn(question, model, registry, 4, { onEvent: e => events.push(e) })
  assert.equal(reads, 2)
  assert.equal(requests.length, 2)
  assert.deepEqual(result.map(m => m.type), ["user", "tool_calls", "tool_result", "tool_result", "answer"])
  assert.deepEqual((requests[1] as { messages: unknown[] }).messages, [
    { role: "user", content: question },
    { role: "assistant", tool_calls: calls, content: null, reasoning_content: "shared" },
    { role: "tool", tool_call_id: "id_0", content: "04:00:00" },
    { role: "tool", tool_call_id: "id_1", content: "07:00:00" },
  ])
  assert.deepEqual(events.filter(e => e.type.startsWith("tool_")).map(e => e.type),
    ["tool_start", "tool_start", "tool_end", "tool_end"])
  assert.deepEqual(parseHistory(result, registry), result)
  assert.equal(reads, 2)
  const [u, batch, a, b, answer] = result
  for (const invalid of [[u, batch, b, a, answer], [u, batch, a, answer], [u, batch, a, a, answer],
      [u, batch, a, { ...b, name: "get_weekday" }, answer]]) {
    assert.throws(() => parseHistory(invalid, registry))
  }

  const mock = await runTurn(question, mockModel, registry)
  assert(mock[4].type === "answer")
  assert.match(mock[4].text, /洛杉矶.*04:00:00/)
  assert.match(mock[4].text, /纽约.*07:00:00/)

  for (const index of [-1, 0.5, "0", 8, 1e9, undefined]) {
    await assert.rejects(readStream(stream([delta([{ index }], "tool_calls")]), () => {}))
  }
  await assert.rejects(readStream(stream([delta([{ index: 1, ...calls[1] }], "tool_calls")]), () => {}),
    { code: "MODEL_PROTOCOL" })
  await assert.rejects(readStream(stream([{ choices: [{ delta: { content: {} } }] }]), () => {}),
    { code: "MODEL_PROTOCOL" })
  for (const id of ["", "id_0", "bad\nid"]) {
    const bad = createDeepSeekModel("stub", async () => ({
      choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [calls[0], { ...calls[1], id }] } }],
    }))
    await assert.rejects(runTurn(question, bad, registry), { code: "MODEL_PROTOCOL" })
  }
  assert.equal(reads, 4, "无效 ID 不得启动同批任何工具")

  // 非流式，保留首个成功结果，只补查第二个。损坏的原文不进入回放或下一次模型请求。
  for (const raw of ['{"secret":"do-not-forward"', '{"timeZone":"bad","otp":"do-not-forward"}']) {
    const bad = { ...calls[1], function: { name: "get_time", arguments: raw } }
    const bodies: object[] = []
    const retry = createDeepSeekModel("offline", async (_, body) => {
      bodies.push(body)
      if (bodies.length === 3) return done
      const tool_calls = bodies.length === 1 ? [calls[0], bad] : [{ ...calls[1], id: "repair" }]
      return { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls } }] }
    })
    const start: number = reads
    const history = await runTurn(question, retry, registry)
    assert.equal(reads - start, 2)
    assert.deepEqual(parseHistory(history, registry), history)
    assert.doesNotMatch(JSON.stringify({ bodies, history }), /do-not-forward/)
    const feedback = (bodies[1] as { messages: { content: string; tool_call_id: string }[] }).messages
    assert.equal(feedback[2].content, "04:00:00")
    assert.equal(feedback[3].tool_call_id, "id_1")
    assert.equal(JSON.parse(feedback[3].content).error.code, "INVALID_TOOL_ARGS")
    assert(history[5].type === "tool_result" && history[5].value === "07:00:00")
  }
  console.log("多调用协议测试通过，覆盖双时区、乱序分片、回放、错误隔离和单项修正")
}

test().catch(error => {
  console.error(error)
  process.exitCode = 1
})
