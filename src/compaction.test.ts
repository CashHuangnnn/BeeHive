import { strict as assert } from "assert"
import { autoCompactor } from "./compaction"
import { project, type ContextReport, type Digest } from "./context"
import { runTurn, type Message } from "./loop"
import { TokenMeter } from "./token-meter"
import { startAgentTrace } from "./trace"
import { registerTools } from "./tools"

function history(sizes: number[]) {
  return sizes.flatMap((size): Message[] => [{ type: "user", text: "问" }, { type: "answer", text: "字".repeat(size) }])
}

function meter() {
  const state = new TokenMeter()
  const policy = { window: 16384, output: 8192, route: "flash", meter: state }
  const first: Message[] = [{ type: "user", text: "问题" }]
  const a = project(first, 0, [], policy)
  state.record(a.sample, a.report.before + 130)
  const extended: Message[] = [...first, { type: "answer", text: "答复" }, { type: "user", text: "继续" }]
  const b = project(extended, 2, [], policy)
  assert.equal(b.report.meter, "usage")
  assert.equal(b.report.adjustment, 130)
  assert.equal(b.report.before, project(extended, 2, [], { ...policy, meter: undefined }).report.before + 130)
  for (const changed of [{ route: "pro" }, { meter: new TokenMeter() }, { memories: ["新偏好"] }]) {
    assert.equal(project(extended, 2, [], { ...policy, ...changed }).report.meter, "estimate")
  }
  assert.equal(project(extended, 2, [], policy, false, undefined, "final").report.meter, "estimate")
  assert.equal(project(extended, 2, [], policy, true).report.meter, "estimate")
  assert.equal(project(extended.slice(1), 0, [], policy).report.meter, "estimate")
  state.record(a.sample, 20)
  assert.equal(project(first, 0, [], policy).report.adjustment, 0)
  state.record(a.sample, NaN)
  assert.equal(project(first, 0, [], policy).report.meter, "estimate")
  assert(!JSON.stringify(state).includes("问题"))
}

async function twice(fail: boolean) {
  const prior = history([5000, 500, 600, 600])
  const context = { window: 16384, output: 8192 }
  const staged: { digest?: Digest } = {}
  const trace = startAgentTrace(() => {}, "deepseek-flash", prior.length)
  const reports: ContextReport[] = []
  const sources: number[] = []
  const compact = autoCompactor(context, async (previous, older) => {
    sources.push(older.length)
    if (fail && previous) throw new Error("第二次失败")
    return { digest: { turns: (previous?.turns ?? 0) + older.length, excerpts: [],
      summary: previous ? "短摘要" : "摘".repeat(1300) }, usage: { input: 20, output: 3, cached: 4 } }
  }, staged, false)
  const result = await runTurn("甲".repeat(3500), async () => {
    trace.observe({ type: "usage", input: 50, output: 8, reasoning: 0, cached: 1 })
    return { type: "answer", text: "完成" }
  }, new Map(), 4, { prior, context, compact, onEvent: e => {
    trace.observe(e)
    if (e.type === "model_start" && e.context) reports.push(e.context)
  } })
  assert.deepEqual(sources, [1, 1])
  assert.deepEqual(result.map(m => m.type), ["user", "answer"])
  assert.equal(prior.length, 8)
  assert.equal(staged.digest?.turns, fail ? 1 : 2)
  assert.equal(reports[0].auto?.attempts, 2)
  assert.equal(reports[0].auto?.stopped, fail ? "error" : undefined)
  assert(reports[0].estimated <= reports[0].budget)
  assert.equal(trace.summary().usageComplete, !fail)
  assert.equal(trace.summary().totalTokens, fail ? 81 : 104)
  assert.equal(trace.summary().cachedTokens, fail ? 5 : 9)
}

async function afterTool() {
  const registry = registerTools([{ name: "read", description: "读取", policy: { kind: "read" },
    async run() { return "资料".repeat(2400) } }])
  const prior = history([1000, 1200, 1200, 1200])
  const context = { window: 16384, output: 8192 }
  const starts: ContextReport[] = []
  let calls = 0
  const compact = autoCompactor(context, async (_previous, older) => {
    calls++
    return { digest: { summary: "提炼后", turns: older.length, excerpts: [] } }
  }, {}, false)
  const result = await runTurn("继续", async () => starts.length === 1 ?
    { type: "tool_call", name: "read", args: {}, callId: "read1" } : { type: "answer", text: "完成" },
  registry, 4, { prior, context, compact, onEvent: e => {
    if (e.type === "model_start" && e.context) starts.push(e.context)
  }, checkpoint: p => { assert.deepEqual(p.messages.map(m => m.type), ["user", "tool_call", "tool_result"]) } })
  assert.equal(calls, 1)
  assert(!starts[0].auto)
  assert.equal(starts[1].auto?.outcome, "model")
  assert.deepEqual(result.map(m => m.type), ["user", "tool_call", "tool_result", "answer"])
}

async function main() {
  meter()
  await twice(false)
  await twice(true)
  await afterTool()
  console.log("Token 计量、工具后提炼、二次提炼、用量汇总和保留首次成功摘要测试通过")
}
main().catch(e => { console.error(e); process.exitCode = 1 })
