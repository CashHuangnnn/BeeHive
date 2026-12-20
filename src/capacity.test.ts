import { strict as assert } from "assert"
import { EventEmitter } from "events"
import type { ServerResponse } from "http"
import { ndjsonWriter } from "./ndjson"
import { RunController, snapshotLimits, type Answer, type RunEvent } from "./run"
import { startAgentTrace } from "./trace"

class Observer extends EventEmitter {
  output = ""
  destroyed = false
  writableEnded = false
  blocked = true
  write(data: string) { this.output += data; return !this.blocked }
  end() { this.writableEnded = true }
  destroy() { this.destroyed = true; this.emit("close") }
}

async function slowClients() {
  const attach = (client: Observer, queueBytes = 4096) =>
    ndjsonWriter(client as unknown as ServerResponse, { drainMs: 25, queueBytes })
  const slow = new Observer(), live = new Observer()
  live.blocked = false
  const one = attach(slow), two = attach(live)
  for (let seq = 1; seq <= 5; seq++) {
    const event = { type: seq === 5 ? "done" : "delta", seq, value: "蜜蜂" }
    one.write(event)
    two.write(event)
  }
  one.end()
  two.end()
  assert(live.writableEnded)
  assert(!slow.writableEnded)
  assert.equal(slow.output.trim().split("\n").length, 1)
  slow.blocked = false
  slow.emit("drain")
  assert(slow.writableEnded)
  assert.equal(slow.output, live.output)
  const blocked = new Observer()
  const writer = attach(blocked, 32)
  writer.write({ type: "delta" })
  const pastLimit = { type: "delta", value: "字".repeat(15) }
  writer.write(pastLimit)
  assert(blocked.destroyed)
  const stalled = new Observer()
  attach(stalled).write({ type: "delta" })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert(stalled.destroyed)
  assert.equal(stalled.listenerCount("drain"), 0)
}

async function snapshot(kind: "events" | "bytes" | "terminal" | "reject") {
  const persisted: string[] = []
  const metrics = startAgentTrace(() => {}, "mock", 0).summary()
  let completions = 0
  const example = new RunController({ messageId: "m", traceId: "t", mode: "background", cursor: 0,
    persist(e) { if (e.type === "done" || e.type === "error") persisted.push(e.type) },
    finished() { completions++ },
  })
  const text = kind === "reject" ? "a".repeat(snapshotLimits.bytes) :
    kind === "terminal" ? "大".repeat(340000) : "完整答案"
  const answer: Answer = { type: "done", outcome: "ok", metrics, messages: [
    { type: "user", text: "测试" }, { type: "answer", text, reasoning: "不保存重复推理" },
  ] }
  const recent: RunEvent[] = []
  example.start(async (_signal, emit) => {
    emit({ type: "model_start", step: 1, messages: 1, tools: [] })
    if (kind === "events") {
      for (let i = 0; i < 17000; i++) emit({ type: "delta", field: i % 2 ? "text" : "reasoning", value: "字" })
    } else if (kind !== "reject") {
      for (let i = 0; i < (kind === "bytes" ? 5 : 3); i++) {
        emit({ type: "delta", field: "reasoning", value: "a".repeat(1_000_000) })
      }
    }
    emit({ type: "model_end", step: 1, ms: 1, action: "answer" })
    return answer
  })
  example.subscribe(0, e => { if (e.type === "error" || e.type === "done") recent.push(e) })
  await new Promise(resolve => setImmediate(resolve))
  const snap = example.snapshot()
  assert(Buffer.byteLength(JSON.stringify(snap)) <= snapshotLimits.bytes)
  assert(snap.events.length <= snapshotLimits.events)
  assert.equal(completions, 1)
  assert.equal(recent.length, 1)
  const end = snap.events[snap.events.length - 1]
  assert.equal(end.seq, snap.seq)
  if (kind === "reject") {
    assert.deepEqual(persisted, ["error"])
    assert(end.type === "error" && end.code === "SNAPSHOT_LIMIT")
  } else {
    assert.deepEqual(persisted, ["done"])
    assert(end.type === "done")
    assert.deepEqual(end.messages[1], { type: "answer", text })
  }
}

async function test() {
  await slowClients()
  for (const kind of ["events", "bytes", "terminal", "reject"] as const) await snapshot(kind)
  console.log("下游容量测试通过，覆盖背压、断开、独立观察者、预览收缩、超大终态及唯一提交")
}
test().catch(e => { console.error(e); process.exitCode = 1 })
