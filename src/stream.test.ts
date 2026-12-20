import { strict as assert } from "assert"
import { readStream, streamLimits, type StreamStats } from "./stream"

const frame = (delta: object, finish_reason: string | null = null) =>
  "data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + "\n\n"
const done = "data: [DONE]\n\n"
const end = frame({}, "stop") + done
const noop = () => {}
async function* parts(text: string, width = 0) {
  const bytes = Buffer.from(text)
  if (!width) { yield bytes; return }
  let i = 0
  while (i < bytes.length) {
    const n = 1 + (i * 37 + 13) % width
    yield bytes.subarray(i, i + n)
    i += n
  }
}
const parse = (raw: string, limits: Partial<typeof streamLimits> = {}) => readStream(parts(raw), noop, { limits })

async function protocol() {
  for (const sep of ["\r", "\r\n", "\n"]) {
    const raw = '\uFEFF: ping\n\nevent: message\ndata: {"choices":\ndata: [{"delta":{"content":"蜂🐝"}}]}\n\n' +
      frame({}, "stop") + 'data: {"choices":[],"usage":{"prompt_tokens":55,"completion_tokens":8}}\n\n' + done
    for (const width of [1, 3, 5, 17, 57]) {
      const events: string[] = []
      const text = raw.replace(/\n/g, sep)
      let stats: StreamStats | undefined
      const out = await readStream(parts(text, width), e => events.push(e.type), { reportStream: e => { stats = e } })
      assert.equal(out.choices[0].message.content, "蜂🐝")
      assert.deepEqual(events, ["delta", "usage"])
      assert.equal(stats?.frames, 3)
      assert.equal(stats?.textBytes, 7)
      assert(stats?.firstDeltaMs !== undefined)
    }
  }
  for (const raw of [frame({}, "stop"), end.trimEnd(), done]) {
    await assert.rejects(parse(raw), { code: "STREAM_INTERRUPTED" })
  }
  for (const raw of ['data: {"choices":\n\n', frame({}, "stop") + frame({ content: "重复" }) + done,
    frame({ tool_calls: [{ index: 0, function: { arguments: '{"query":' } }] }, "tool_calls") + done]) {
    await assert.rejects(parse(raw), { code: "MODEL_PROTOCOL" })
  }
  await assert.rejects(parse(frame({ tool_calls: [{ index: 0, id: "broken", type: "function",
    function: { name: "get_time", arguments: "{" } }] })), { code: "MODEL_PROTOCOL" })
  async function* invalid() { yield Buffer.from([0xff, 10, 10]) }
  await assert.rejects(readStream(invalid(), noop), { code: "MODEL_PROTOCOL" })
}

async function limits() {
  const raw = ": ping\n\n" + frame({ content: "甲", reasoning_content: "乙" }) + end
  const n = Buffer.byteLength(raw)
  await parse(raw, { wire: n })
  await assert.rejects(parse(raw, { wire: n - 1 }), { code: "MODEL_STREAM_SIZE_LIMIT" })
  const line = ":".padEnd(100, "x")
  await parse(line + "\n\n" + end, { line: 100 })
  await assert.rejects(parse(line + "x", { line: 100 }), { code: "MODEL_STREAM_LINE_LIMIT" })
  await parse(line + "\n" + line + "\n\n" + end, { event: 200 })
  await assert.rejects(parse(line + "\n" + line + "x", { event: 200 }), { code: "MODEL_STREAM_EVENT_LIMIT" })
  await parse(raw, { payload: 6 })
  await assert.rejects(parse(raw, { payload: 5 }), { code: "MODEL_PAYLOAD_LIMIT" })
  const tools = frame({ tool_calls: [0, 1].map(index => ({
    index, id: "x" + index, type: "function", function: { name: "get_time", arguments: "{}" },
  })) }, "tool_calls") + done
  await parse(tools, { arguments: 2, batch: 4 })
  for (const limits of [{ arguments: 1 }, { batch: 3 }]) {
    await assert.rejects(parse(tools, limits), { code: "MODEL_TOOL_ARGS_LIMIT" })
  }
  async function* massive() {
    const block = Buffer.from((":" + "x".repeat(4094) + "\n").repeat(16))
    for (let i = 0; i < 256; i++) yield block
    yield "\n"
  }
  // 总量包含注释和换行，独立于有效载荷和单事件上限。
  await assert.rejects(readStream(massive(), noop, { limits: { event: streamLimits.wire } }),
    { code: "MODEL_STREAM_SIZE_LIMIT" })
}

async function clocks() {
  let closed = false
  async function* wait() {
    yield ": keepalive\n"
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  async function* heartbeats() {
    while (true) {
      yield ": ping\n"
      await new Promise(resolve => setTimeout(resolve, 2))
    }
  }
  await assert.rejects(readStream(wait(), noop, { limits: { idleMs: 15 }, abort: () => { closed = true } }),
    { code: "MODEL_STREAM_IDLE" })
  assert(closed)
  await assert.rejects(readStream(heartbeats(), noop, { limits: { idleMs: 100, progressMs: 25 } }),
    { code: "MODEL_STREAM_STALLED" })
  const controller = new AbortController()
  const reading = readStream(wait(), noop, { signal: controller.signal })
  controller.abort()
  await assert.rejects(reading, { code: "CANCELLED" })
}

async function main() {
  await protocol()
  await limits()
  await clocks()
  console.log("SSE 测试通过，覆盖 UTF-8 切包、三种换行、多行数据、结束状态、各层容量、心跳、停滞和取消")
}
main().catch(e => { console.error(e); process.exitCode = 1 })
