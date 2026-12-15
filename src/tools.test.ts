import { strict as assert } from "assert"
import { mockModel } from "./agent"
import { calendarTools } from "./calendar"
import { runTurn, type Model } from "./loop"
import { describeTools, registerTools, selectTools, type ToolArgs } from "./tools"

async function test() {
  let reads = 0
  const registry = calendarTools(() => {
    reads++
    return new Date("2026-01-15T00:12:34Z")
  })
  const clock = selectTools(registry, ["get_time"])
  assert.equal(registry.size, 2)
  assert.equal(selectTools(registry, false).size, 0)
  assert.equal(selectTools(registry, true).size, 2)
  assert.deepEqual(describeTools(clock).map(t => Object.keys(t)), [["name", "description", "inputSchema"]])
  for (const names of [["unknown"], ["get_time", "get_time"], null, "get_time"]) {
    assert.throws(() => selectTools(registry, names))
  }
  const same = { name: "same", description: "test", run: async () => "ok" }
  assert.throws(() => registerTools([same, same]), /重复/)

  for (const [question, zone, value] of [
    ["上海现在几点？", "Asia/Shanghai", "08:12:34"],
    ["America/New_York 现在几点？", "America/New_York", "19:12:34"],
    ["UTC 时间", "UTC", "00:12:34"],
  ]) {
    const messages = await runTurn(question, mockModel, clock)
    assert.deepEqual(messages[1], { type: "tool_call", name: "get_time", callId: "mock_1", args: { timeZone: zone } })
    assert.deepEqual(messages[2], { type: "tool_result", name: "get_time", callId: "mock_1", value })
  }
  assert.equal(reads, 3)
  const day = await runTurn("2024-02-29 是星期几？", mockModel, registry)
  assert.deepEqual(day[3], { type: "answer", text: "2024-02-29 是星期四。" })

  // 故意让模型无视工具说明。观察真正的执行次数，避免只测到了错误提示。
  function insist(name: string, args: ToolArgs): Model {
    return async () => ({ type: "tool_call", name, callId: "call1", args })
  }
  const invalid: [string, ToolArgs][] = [
    ["get_time", { timeZone: "Mars/Base" }],
    ["get_time", { timeZone: "CST" }],
    ["get_time", { timeZone: null }],
    ["get_time", { timeZone: 5 }],
    ["get_time", { timeZone: "UTC", extra: true }],
    ["get_time", JSON.parse('{"__proto__":{}}')],
    ["get_weekday", {}],
    ["get_weekday", { date: "2026-02-30" }],
    ["get_weekday", { date: "2026/01/15" }],
  ]
  for (const [name, args] of invalid) {
    const events: string[] = []
    const model: Model = async (history, available) => {
      if (history.length === 1) return insist(name, args)(history, available)
      const last = history[history.length - 1]
      assert(last.type === "tool_result" && last.error)
      assert(["INVALID_TOOL_ARGS", "INVALID_DATE"].includes(last.error.code))
      return { type: "answer", text: last.error.message }
    }
    await runTurn("错误输入", model, registry, 2, { onEvent: e => events.push(e.type) })
    assert.deepEqual(events, ["model_start", "model_end", "tool_error", "model_start", "model_end"])
  }
  await assert.rejects(
    runTurn("未授权", insist("get_time", {}), selectTools(registry, ["get_weekday"])),
    { code: "TOOL_DENIED" },
  )
  assert.equal(reads, 3)
  console.log("工具系统测试通过，覆盖注册、可见范围、固定时钟、日期和执行前拒绝")
}

test().catch(error => {
  console.error(error)
  process.exitCode = 1
})
