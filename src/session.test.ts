import { strict as assert } from "assert"
import { randomUUID } from "crypto"
import { SessionManager, type Session } from "./session"
import type { Answer, Progress, RunEvent, Work } from "./run"
import { startAgentTrace } from "./trace"

const log = () => {}
const metrics = startAgentTrace(log, "mock", 0).summary()
const answer = (text: string, outcome: Answer["outcome"] = "ok"): Answer => ({
  type: "done", outcome, metrics, messages: [{ type: "user", text: "问题" }, { type: "answer", text }],
})
const start = (session: Session, work: Work, id: string = randomUUID()) =>
  session.start(id, "background", randomUUID(), log, () => ({ work, business: false }))
const tick = () => new Promise(resolve => setImmediate(resolve))

async function test() {
  let now = 0
  const manager = new SessionManager(() => now)
  const a = manager.create(true), b = manager.create(false)
  const one = manager.get(a.sessionId, "Bearer " + a.token)
  const two = manager.get(b.sessionId, "Bearer " + b.token)
  assert.throws(() => manager.get(a.sessionId, "Bearer " + b.token), { code: "NOT_FOUND" })
  let emit!: (e: Progress) => void, resolve!: (result: Answer) => void
  let aborted = false
  const messageId = randomUUID()
  const { run, after } = start(one, (signal, send) => new Promise(done => {
    emit = send
    resolve = done
    signal.addEventListener("abort", () => { aborted = true })
  }), messageId)
  assert.equal(run.status, "running")
  assert.throws(() => manager.remove(one), { code: "SESSION_BUSY" })
  assert.throws(() => start(one, async () => answer("重复"), messageId), { code: "DUPLICATE_MESSAGE" })
  assert.throws(() => start(one, async () => answer("并发写入")), { code: "SESSION_BUSY" })
  assert.throws(() => two.find(run.id), { code: "NOT_FOUND" })
  const other = start(two, async () => answer("独立会话", "degraded")).run
  const first: number[] = [], second: RunEvent[] = []
  const detach = run.subscribe(after, e => first.push(e.seq))
  run.subscribe(after, e => second.push(e))
  await tick()
  detach()
  assert.equal(other.status, "degraded")
  assert.deepEqual(two.history("继续"), answer("独立会话").messages)
  assert.deepEqual(one.history("继续"), [])
  emit({ type: "delta", field: "text", value: "甲" })
  const snap = run.snapshot()
  for (let i = 0; i < 300; i++) emit({ type: "delta", field: "text", value: "乙" })
  assert.equal(snap.events.length, 2)
  assert(snap.events[1].type === "delta" && snap.events[1].value === "甲")
  assert.equal(run.snapshot().events.length, 2)
  assert.throws(() => run.subscribe(snap.seq, log), { code: "SNAPSHOT_REQUIRED" })
  assert.throws(() => run.subscribe(run.seq + 1, log), { code: "INVALID_CURSOR" })
  const resumeAt = run.seq
  emit({ type: "delta", field: "text", value: "丙" })
  const resumed: number[] = []
  run.subscribe(resumeAt, e => resumed.push(e.seq))
  resolve(answer("旧回答"))
  run.cancel()
  run.cancel()
  assert(aborted)
  assert.equal(one.busy, false)
  const newer = start(one, async () => answer("新回答"))
  emit({ type: "delta", field: "text", value: "迟到消息" })
  await tick()
  assert.equal(run.status, "cancelled")
  assert.deepEqual(first, [1])
  assert.deepEqual(resumed, [resumeAt + 1, resumeAt + 2])
  assert.equal(second.length, run.seq)
  assert.equal(second[second.length - 1].type, "cancelled")
  assert.equal(newer.after, run.seq)
  newer.run.cancel()
  assert.equal(newer.run.status, "completed")
  assert.deepEqual(one.history("继续"), answer("新回答").messages)
  const failed = start(one, async () => { throw new Error("private failure") }).run
  await tick()
  assert.equal(failed.status, "failed")
  assert(!JSON.stringify(failed.snapshot()).includes("private failure"))
  assert.deepEqual(one.history("继续"), answer("新回答").messages)
  for (let i = 0; i < 15; i++) {
    start(one, async () => answer(String(i)))
    await tick()
  }
  assert.equal(one.history("继续").length, 24)
  assert.throws(() => one.find(run.id), { code: "NOT_FOUND" })
  assert.throws(() => start(one, async () => answer("重复"), messageId), { code: "DUPLICATE_MESSAGE" })
  now += 30 * 60_000
  assert.throws(() => manager.get(a.sessionId, "Bearer " + a.token), { code: "NOT_FOUND" })
  console.log("会话测试通过，覆盖单写入者、独立执行、重复提交、取消竞态、快照水位、缓冲缺口与过期")
}
test().catch(error => { console.error(error); process.exitCode = 1 })
