import { strict as assert } from "assert"
import { runTurn, type Model } from "./loop"

async function test() {
  const greet: Model = async () => ({ type: "answer", text: "你好" })
  const direct = await runTurn("Hi", greet, new Map(), 1)
  assert.deepEqual(direct.map(m => m.type), ["user", "answer"])

  // 固定时钟让测试不依赖运行时间。
  const tools = new Map([["get_time", { description: "查时间", policy: { kind: "read" as const }, run: async () => "12:34" }]])
  const askTime: Model = async history => {
    const last = history[history.length - 1]
    if (last.type === "tool_result") return { type: "answer", text: last.value }
    return { type: "tool_call", name: "get_time", callId: "test_1" }
  }
  const result = await runTurn("几点了？", askTime, tools, 2)
  assert.deepEqual(result, [
    { type: "user", text: "几点了？" },
    { type: "tool_call", name: "get_time", callId: "test_1" },
    { type: "tool_result", name: "get_time", callId: "test_1", value: "12:34" },
    { type: "answer", text: "12:34" },
  ])

  const denied: string[] = []
  await assert.rejects(
    runTurn("几点了？", askTime, new Map(), 4, { onEvent: e => denied.push(e.type) }),
    /未授权的工具/,
  )
  assert.deepEqual(denied, ["model_start", "model_end"])

  // 即使模型一直请求工具，最后一步也不能启动一次没有机会回传的操作。
  for (const limit of [1, 2, 4]) {
    let requests = 0
    let executions = 0
    const events: string[] = []
    const repeat: Model = async (_, available) => {
      assert.equal(available.length, requests + 1 === limit ? 0 : 1)
      return { type: "tool_call", name: "counter", callId: String(++requests) }
    }
    const counter = new Map([["counter", { description: "计数", policy: { kind: "read" as const }, run: async () => String(++executions) }]])
    await assert.rejects(
      runTurn("继续", repeat, counter, limit, { onEvent: e => events.push(e.type) }),
      new RegExp(`达到步数上限（${limit}）`),
    )
    assert.equal(requests, limit)
    assert.equal(executions, limit - 1)
    assert.equal(events.filter(type => type === "tool_start").length, executions)
    assert.equal(events.filter(type => type === "tool_end").length, executions)
    assert.deepEqual(events.slice(-2), ["model_start", "model_end"])
  }
  for (const limit of [0, -1, 1.5, NaN, Infinity]) {
    await assert.rejects(runTurn("Hi", greet, new Map(), limit), /maxSteps/)
  }
  console.log("循环测试通过，覆盖直接回答、工具回传、拒绝执行、步数上限与轨迹")
}

test().catch(error => {
  console.error(error)
  process.exitCode = 1
})
