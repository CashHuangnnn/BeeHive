import { strict as assert } from "assert"
import { tools } from "./agent"
import { createDeepSeekModel, type Completion } from "./deepseek"
import { AgentError } from "./errors"
import { runTurn, toolReply, type LoopEvent } from "./loop"
import type { Progress } from "./run"
import { Session } from "./session"
import { flashMode, rankTools, SEARCH, searchLimits, TurnToolSearch, type DiscoveryOptions } from "./tool-search"
import { executeTool, registerTools, type ToolRegistry } from "./tools"
import { startAgentTrace } from "./trace"
import { prepareTurn, type OnlineModel } from "./turn"

const lookup = (query: string) => ({ name: SEARCH, callId: "s", args: { query } })
const clock = { name: "get_time", args: { timeZone: "UTC" }, callId: "t" }
const answer = { type: "answer", text: "完成" } as const
const ask = async (state: TurnToolSearch, query: string, catalog: ToolRegistry = tools, signal?: AbortSignal) => {
  const { visible } = state.project(catalog, true, false)
  return JSON.parse(await executeTool(visible, lookup(query), { step: 1, signal }))
}

async function local() {
  assert.equal(flashMode(undefined), "none")
  assert.equal(flashMode("low"), "low")
  assert.equal(flashMode("unknown"), "off")
  const noFlash: DiscoveryOptions = { flash: { effort: "none", online: () => { throw new Error("不应进入语义匹配") } } }
  const state = new TurnToolSearch("你好", noFlash)
  assert.deepEqual([...state.project(tools, true, false).visible.keys()], [SEARCH])
  assert.deepEqual((await ask(state, "当地时区")).loaded, ["get_time"])
  assert.deepEqual([...state.project(tools, true, false).visible.keys()], ["get_time", SEARCH])
  assert.deepEqual((await ask(state, "get_weekday")).loaded, ["get_weekday"])
  assert.deepEqual([...state.project(tools, true, false).visible.keys()], [...tools.keys()])
  assert(!state.project(new Map(), true, false).visible.size)
  assert(!new TurnToolSearch("其他", {}).project(tools, false, false).visible.size)
  assert(new TurnToolSearch("上海和纽约几点？", {}).project(tools, true, false).visible.has("get_time"))
  assert.deepEqual((await ask(new TurnToolSearch("", {}), "NoSuchCapability")).loaded, [])
  await assert.rejects(ask(new TurnToolSearch("", {}), "Bearer abcdefgh123456"), { code: "INVALID_TOOL_ARGS" })
  const def = { group: "演示", keywords: [] }
  assert.throws(() => registerTools([{ name: "write", description: "写", deferred: def,
    policy: { kind: "action" }, run: async () => "bad" }]))
  assert.throws(() => registerTools([{ name: SEARCH, description: "冲突", run: async () => "bad" }]))
  const catalog = registerTools(Array.from({ length: 8 }, (_, i) => ({
    name: "read_" + i, description: i ? "查询库存" : "库存".repeat(1500), policy: { kind: "read" as const },
    deferred: def, run: async () => "ok",
  })))
  const many = new TurnToolSearch("", {})
  assert.deepEqual((await ask(many, "read_0", catalog)).loaded, [])
  assert.equal((await ask(many, "库存", catalog)).loaded.length, searchLimits.topK)
  assert(!many.project(catalog, true, false).visible.has(SEARCH))
  assert.equal(rankTools("日期", tools)[0].name, "get_weekday")
}

async function semantic(effort: "none" | "low") {
  const events: Progress[] = [], logs: unknown[] = [], saved: unknown[] = []
  const wire: any[] = []
  const model = "deepseek-v4-pro"
  const online: OnlineModel = options => createDeepSeekModel("offline", async (_, body): Promise<Completion> => {
    wire.push(body)
    if (options.model === "deepseek-flash") {
      options.emit({ type: "delta", field: "text", value: "辅助输出不应可见" })
      options.emit({ type: "usage", input: 70, output: 3, cached: 10, reasoning: 0 })
      return { choices: [{ finish_reason: "stop", message: { content: "[0]" } }] }
    }
    options.emit({ type: "usage", input: 300, output: 10, cached: 20, reasoning: 3 })
    const call = wire.length === 1 ? lookup("钟表读数") : wire.length === 3 ? clock : undefined
    return { choices: [call ? { finish_reason: "tool_calls", message: { content: null,
      tool_calls: [{ id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] } } :
      { finish_reason: "stop", message: { content: "结束" } }] }
  }, options)
  const session = new Session(false, Date.now)
  const { work } = prepareTurn({ question: "私有上下文", tools: [...tools.keys()], model, toolSearchFlash: effort },
    "local", (_, name, fields) => logs.push([name, fields]), online, {}, session, () => ["绝密记忆"])
  const result = await work(new AbortController().signal, e => events.push(e), p => saved.push(p))
  assert.deepEqual(wire.map(r => r.model), [model, "deepseek-flash", model, model])
  assert.equal(wire[1].tools, undefined)
  assert.equal(wire[1].thinking.type, effort === "none" ? "disabled" : "enabled")
  assert.equal(wire[1].reasoning_effort, effort === "low" ? "low" : undefined)
  assert.equal(wire[1].messages.length, 1)
  assert.doesNotMatch(JSON.stringify(wire[1]), /私有上下文|绝密记忆|web_search|history|timeZone/)
  assert.deepEqual(wire[0].tools.map((t: any) => t.function.name), [SEARCH])
  assert(wire[2].tools.some((t: any) => t.function.name === "get_time"))
  assert.equal(wire[2].messages.at(-1).tool_call_id, "s")
  assert.equal(wire[3].messages.at(-1).tool_call_id, "t")
  assert.equal(result.metrics.totalTokens, 1003)
  assert.equal(result.metrics.usageComplete, true)
  assert.equal(result.metrics.flashRequests, 1)
  assert.equal(saved.length, 1)
  assert.doesNotMatch(JSON.stringify([saved, result.messages]), /tool_search|钟表读数/)
  assert.doesNotMatch(JSON.stringify([events, logs]), /辅助输出不应可见|钟表读数/)
  const price = { input: 10, cached: 5, output: 20 }
  const flashPrices = { input: 1, cached: .5, output: 2 }
  const trace = startAgentTrace(() => {}, model, 0, { prices: price, flashPrices })
  events.forEach(trace.observe)
  assert(Math.abs(trace.summary().costCny! - ((280 * 10 + 20 * 5 + 10 * 20) * 3 + 71) / 1e6) < 1e-10)
}

// 在真实模型调用前就能验证候选投影、隐私和预算边界，避免按名称排序时漏掉目录尾部。
async function catalogs() {
  let calls = 0, allow = true
  const catalog = (count: number) => registerTools(Array.from({ length: count }, (_, i) => ({
    name: "inspect_" + String(i).padStart(2, "0"), description: "核对库存",
    policy: { kind: "read" as const }, deferred: { group: "仓储", keywords: [] },
    inputSchema: { type: "object" as const, properties: { private_parameter: { type: "string" } }, additionalProperties: false as const },
    modelSchema: { type: "object" as const, properties: {}, additionalProperties: false as const },
    available: () => i !== 82 || allow, run: async () => { throw new Error("不得执行") },
  })))
  const large = catalog(83)
  assert(rankTools("private_parameter", large).every(row => !row.score))
  const options: DiscoveryOptions = { flash: { effort: "none", online: () => async messages => {
    calls++
    const prompt = messages[0]
    assert(prompt.type === "user")
    const { choices } = JSON.parse(prompt.text.split("\n")[1])
    assert.doesNotMatch(prompt.text, /private_parameter/)
    if (calls === 1) {
      assert.equal(choices.length, 83)
      return { type: "answer", text: "[82]" }
    }
    assert.equal(choices.length, searchLimits.candidates)
    return { type: "answer", text: "invalid" }
  } } }
  const state = new TurnToolSearch("", options)
  assert.deepEqual((await ask(state, "现货余量", large)).loaded, ["inspect_82"])
  allow = false
  assert(!state.project(new Map([...large].filter(([, t]) => t.available?.())), true, false).visible.has("inspect_82"))
  assert.deepEqual((await ask(new TurnToolSearch("", options), "库存", large)).loaded, ["inspect_00", "inspect_01", "inspect_02"])
  assert.deepEqual((await ask(new TurnToolSearch("", options), "现货余量", catalog(100))).loaded, [])
  assert.equal(calls, 2)
}

async function limits() {
  let flashCalls = 0
  const fake = (response: string): DiscoveryOptions => ({ flash: { effort: "none", online: () => async () => {
    flashCalls++
    if (response === "timeout") throw new AgentError("MODEL_TIMEOUT", "模拟超时")
    return { type: "answer", text: response }
  } } })
  for (const bad of ["[2]", "[0,0]", "[-1]", "null", '["get_time"]', "timeout"]) {
    const state = new TurnToolSearch("", fake(bad))
    assert.deepEqual((await ask(state, "钟表读数")).loaded, [])
    assert.deepEqual((await ask(state, "钟表读数")).loaded, [])
    assert(!state.project(tools, true, false).visible.has(SEARCH))
  }
  assert.equal(flashCalls, 6)
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const controller = new AbortController()
  const waiting = ask(new TurnToolSearch("", { flash: { effort: "low", online: () => async () => {
    started()
    return new Promise<never>(() => {})
  } } }), "钟表读数", tools, controller.signal)
  await ready
  controller.abort()
  await assert.rejects(waiting, { code: "CANCELLED" })

  const events: LoopEvent[] = []
  await runTurn("其他", async (_, available) => {
    if (events.length === 1) return toolReply([lookup("get_time"), clock])
    assert(!available.some(t => t.name === "get_time"))
    return answer
  }, tools, 4, { discovery: {}, onEvent: e => events.push(e) })
  assert(events.some(e => e.type === "model_end" && e.reason === "tool_scope_conflict"))
  assert(!events.some(e => e.type === "tool_start"))
  await assert.rejects(runTurn("其他", async () => toolReply([lookup("get_time"), { ...clock, name: "unknown" }]),
    tools, 4, { discovery: {} }), { code: "TOOL_DENIED" })
  const session = new Session(false, Date.now)
  assert.throws(() => prepareTurn({ question: "你好", toolSearchFlash: "arbitrary" }, "", () => {}, () => async () => answer, {}, session))
  for (const [model, mode, server] of [["deepseek-v4-pro", "off", "none"], ["gpt-5.4-mini", "none", "none"],
    ["deepseek-v4-pro", "low", "off"]]) {
    process.env.BEEHIVE_TOOL_SEARCH_FLASH = server
    const { work } = prepareTurn({ question: "测试", model, toolSearchFlash: mode }, "", () => {},
      options => async history => {
        assert.equal(options.model, model)
        return history.length === 1 ? toolReply([lookup("钟表读数")]) : answer
      }, {}, session)
    const result = await work(new AbortController().signal, () => {})
    assert.equal(result.metrics.flashRequests, 0)
  }
}

async function test() {
  process.env.BEEHIVE_TOOL_SEARCH_FLASH = "none"
  await local()
  await semantic("none")
  await semantic("low")
  await catalogs()
  await limits()
  console.log("工具搜索测试通过，覆盖本地召回、延迟加载、Flash 计量与隔离、超时降级、取消、权限及持久化边界")
}
test().catch(e => { console.error(e); process.exitCode = 1 })
