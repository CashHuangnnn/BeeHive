import { strict as assert } from "assert"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { AgentError, errorDetails } from "./errors"
import { createLogger } from "./logger"
import { startAgentTrace } from "./trace"

async function test() {
  const lines: string[] = []
  const output = (line: string) => lines.push(line)
  const { log } = createLogger({ output })
  log("debug", "hidden")
  createLogger({ output, level: "WARN" }).log("info", "hidden")
  assert.equal(lines.length, 0)
  const trace = startAgentTrace(log, "mock", 0)
  const secret = "private-sk-fake-key-123456"
  trace.observe({ type: "model_start", step: 1, messages: 1, tools: ["get_time"] })
  trace.observe({ type: "delta", field: "reasoning", value: secret })
  trace.observe({ type: "delta", field: "text", value: secret })
  trace.observe({ type: "usage", input: 17, output: 8, reasoning: 2, requestId: secret })
  trace.observe({ type: "model_end", step: 1, action: "tool_call", ms: 24 })
  trace.observe({ type: "tool_start", step: 1, name: "get_time", args: { secret }, callId: secret })
  trace.observe({ type: "tool_end", step: 1, callId: secret, value: secret, ms: 4 })
  trace.observe({ type: "model_start", step: 2, messages: 3, tools: ["get_time"] })
  trace.end("cancelled")
  trace.end("error")
  const records = lines.map(line => JSON.parse(line))
  assert.deepEqual(records.map(r => r.event), [
    "agent.start", "model.start", "model.usage", "model.end", "tool.start", "tool.end",
    "model.start", "model.end", "agent.end",
  ])
  assert.equal(records[2].reasoningTokens, 2)
  assert.equal(records[7].outcome, "cancelled")
  assert.equal(records[8].toolCalls, 1)
  assert.equal(records[8].steps, 2)
  const details = errorDetails(new AgentError("MODEL_HTTP", secret, 429))
  log("error", "request.error", details)
  assert.equal(details.upstreamStatus, 429)
  assert(details.stack.some(frame => frame.startsWith("logger.test.js:")))
  // 异常信息可能换行，甚至包含长得像栈帧的用户输入。
  const multiline = new Error(`invalid\n    at demo (/example/src/${secret}.js:12:3)`)
  log("error", "request.error", errorDetails(multiline))
  assert(!lines.join("").includes(secret))
  assert(!lines.join("").includes(__dirname))

  const directory = mkdtempSync(join(tmpdir(), "beehive-log-"))
  try {
    const file = join(directory, "beehive.jsonl")
    // 把阈值设为一条记录以下，每新增一行都触发轮转。重建实例模拟重启。
    const options = { output, directory, maxBytes: 1 }
    const first = createLogger(options)
    for (let step = 1; step <= 4; step++) first.log("info", "model.start", { step })
    await first.flush()
    const next = createLogger(options)
    next.log("info", "model.start", { step: 5 })
    await next.flush()
    assert.equal(readdirSync(directory).length, 4)
    assert.deepEqual(["", ".1", ".2", ".3"].map(suffix =>
      JSON.parse(readFileSync(file + suffix, "utf8")).step
    ), [5, 4, 3, 2])

    const broken = createLogger({ output, directory: file })
    broken.log("info", "request.start")
    await broken.flush()
    broken.log("info", "request.end")
    assert.deepEqual(lines.slice(-2).map(line => JSON.parse(line).event), ["logger.file_disabled", "request.end"])
  } finally {
    rmSync(directory, { recursive: true })
  }
  console.log("日志测试通过，覆盖分级、隐私、取消、堆栈、轮转和文件写入失败")
}

test().catch(error => {
  console.error(error)
  process.exitCode = 1
})
