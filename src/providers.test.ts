import { strict as assert } from "assert"
import { mkdtempSync, rmSync, statSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { createChatModel, onlineForTurn, type Transport } from "./chat-completions"
import { createDeepSeekModel } from "./deepseek"
import { semanticSummary } from "./compaction"
import { runTurn } from "./loop"
import { ProviderKeys } from "./provider-keys"
import { efforts, models, modelSettings, minimalEffort, type ProviderId } from "./models"
import { loadPrices } from "./trace"
import { readStream } from "./stream"

const directory = mkdtempSync(join(tmpdir(), "bee-providers-"))
const fallback = "env-secret-synthetic"
const keys = new ProviderKeys(directory, name => name === "OPENAI_API_KEY" ? fallback : undefined)
const endpoint = {
  deepseek: "https://api.deepseek.com/chat/completions", openai: "https://api.openai.com/v1/chat/completions",
  kimi: "https://api.moonshot.cn/v1/chat/completions", minimax: "https://api.minimax.cn/v1/chat/completions",
}
type Body = { model: string; reasoning_effort?: string; thinking?: object; max_tokens?: number;
  max_completion_tokens?: number; stream: boolean; stream_options: { include_usage: boolean }
  messages: { role: string; content: string; reasoning_content?: string; tool_call_id?: string }[] }
const response = { choices: [{ finish_reason: "stop", message: { content: "OK" } }] }
const noop = () => {}
async function test() {
  for (const provider of Object.keys(endpoint) as ProviderId[]) {
    keys.save(provider, provider + "-synthetic", ["minimax", "kimi"].includes(provider) ? "cn" : "global")
    assert.equal(statSync(join(directory, provider + ".json")).mode & 0o777, 0o600)
  }
  assert.equal(statSync(directory).mode & 0o777, 0o700)
  assert(!JSON.stringify(keys.status()).includes("synthetic"))
  assert.throws(() => keys.save("openai", "new-test-key", "cn"))
  assert.throws(() => keys.save("openai", "a\nb-unsafe", "global"))
  assert.equal(keys.get("openai")?.key, "openai-synthetic")
  assert.throws(() => createDeepSeekModel("test-key", undefined, { model: "gpt-5.4-mini", thinking: false, emit: noop }))
  for (const [model, info] of Object.entries(models)) {
    for (const reasoningEffort of Object.keys(efforts)) {
      if (!(info.efforts as readonly string[]).includes(reasoningEffort)) {
        assert.throws(() => modelSettings({ model, reasoningEffort }))
        continue
      }
      const settings = modelSettings({ model, reasoningEffort })
      if (info.provider !== "deepseek") assert.equal(loadPrices(() => "4", settings.model), undefined)
      const adapter = onlineForTurn(keys, async (url, key, raw) => {
        assert.equal(url, endpoint[info.provider])
        assert.equal(key, info.provider + "-synthetic")
        const body = raw as Body
        assert.equal(body.model, model)
        assert.equal(body.stream, true)
        assert(body.stream_options.include_usage)
        assert.equal(body.reasoning_effort, info.provider === "deepseek" && reasoningEffort === "none" ? undefined : reasoningEffort)
        assert.equal("thinking" in body, info.provider === "deepseek")
        const modern = info.provider !== "deepseek"
        assert.equal(body.max_completion_tokens, modern ? 4096 : undefined)
        assert.equal(body.max_tokens, modern ? undefined : 4096)
        assert(!JSON.stringify(body).includes(key))
        return response
      })({ ...settings, emit: noop })
      await runTurn("问题", adapter, new Map())
    }
    const settings = modelSettings({ model })
    const requests: Body[] = []
    const send: Transport = async (_url, _key, raw, options) => {
      requests.push(raw as Body)
      if (requests.length > 1) return response
      async function* stream() {
        const first = { index: 0, id: "call_23", type: "function", function: { name: "clock", arguments: "{" } }
        const last = { index: 0, function: { arguments: "}" } }
        for (const delta of [{ reasoning_content: "本轮推理" }, { tool_calls: [first] }, { tool_calls: [last] }]) {
          yield "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n"
        }
        yield 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
      }
      return readStream(stream(), options!.emit)
    }
    const online = onlineForTurn(keys, send)
    const messages = await runTurn("问题", online({ ...settings, emit: noop }),
      new Map([["clock", { description: "时间", run: async () => "12:34" }]]), 3, {
        prior: [{ type: "user", text: "较早消息" }, { type: "answer", text: "旧答案", reasoning: "旧推理" }],
        context: { window: 32768, output: 4096 },
      })
    assert.equal(messages.length, 4)
    assert.equal(requests.length, 2)
    const wire = JSON.stringify(requests[1])
    assert(wire.includes("旧答案") && !wire.includes("旧推理"))
    assert.equal(wire.includes("本轮推理"), info.provider !== "openai")
    assert(requests[1].messages.some(m => m.role === "tool" && m.tool_call_id === "call_23"))
    await semanticSummary(online, model)(undefined, [messages], new AbortController().signal)
    const summary = requests[2]
    assert.equal(summary.model, model)
    assert.equal(summary.reasoning_effort ?? "none", minimalEffort(model))
    const repair = online({ ...settings, emit: noop })
    await repair(messages.slice(0, 3), [], undefined, { phase: "repair", batchCapacity: 0, materials: [] })
    assert.equal(requests[3].reasoning_effort ?? "none", minimalEffort(model))
  }
  const fixed = onlineForTurn(keys, async (_url, key) => {
    assert.equal(key, "openai-synthetic")
    return response
  })
  const options = { ...modelSettings({ model: "gpt-5.4" }), emit: noop }
  fixed(options)
  keys.remove("openai")
  assert.equal(keys.get("openai")?.key, fallback)
  await runTurn("继续", fixed(options), new Map())
  assert.throws(() => fixed({ ...modelSettings({ model: "kimi-k3" }), emit: noop }))
  for (const model of ["kimi-k3", "MiniMax-M4"]) {
    const invoke = createChatModel({ key: "global-secret", region: "global" }, { ...modelSettings({ model }), emit: noop },
      async (url, _key, body) => {
        assert.equal(url, "https://" + (model === "kimi-k3" ? "api.moonshot.ai" : "api.minimax.io") + "/v1/chat/completions")
        assert(JSON.stringify(body).includes("已保存的结果"))
        assert(!(body as Body).messages.some(m => m.role === "tool"))
        return response
      })
    await invoke([{ type: "user", text: "恢复" }, { type: "tool_call", callId: "a", name: "clock" },
      { type: "tool_result", name: "clock", value: "已保存的结果", callId: "a" }], [], undefined,
    { phase: "final", batchCapacity: 0, recovering: true })
  }
  console.log("多服务商测试通过，覆盖模型参数、站点、密钥隔离、流式工具回传、补答、提炼和恢复")
}
test().catch(e => { console.error(e); process.exitCode = 1 }).finally(() => rmSync(directory, { recursive: true, force: true }))
