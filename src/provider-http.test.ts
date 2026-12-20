import { strict as assert } from "assert"
import { once } from "events"
import { mkdtempSync, rmSync } from "fs"
import type { AddressInfo } from "net"
import { tmpdir } from "os"
import { join } from "path"
import { createBeeHiveServer } from "./server"
import { ProviderKeys } from "./provider-keys"
import { AgentError } from "./errors"

declare function fetch(url: string, options?: object): Promise<{ status: number; text(): Promise<string> }>
async function test() {
  const dir = mkdtempSync(join(tmpdir(), "bee-provider-http-"))
  const logs: string[] = []
  const key = "synthetic-provider-key-789"
  const store = () => new ProviderKeys(join(dir, "keys"), () => undefined)
  const calls: string[] = []
  let reject = false
  const server = createBeeHiveServer((...a) => logs.push(JSON.stringify(a)), options => async (history, tools) => {
    calls.push(options.model!)
    assert.equal(tools.length, 0)
    assert.deepEqual(history, [{ type: "user", text: "Reply with only OK." }])
    if (reject) throw new AgentError("MODEL_HTTP", key, 401)
    return { type: "answer", text: key }
  }, {}, undefined, store())
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port
  async function call(body?: object | string, status = 200, origin = base) {
    const response = await fetch(base + (body ? "/api/providers" : "/api/status"), body ? {
      method: "POST", headers: { "Content-Type": "application/json", "X-BeeHive": "chat", Origin: origin },
      body: typeof body === "string" ? body : JSON.stringify(body),
    } : {})
    const data = await response.text()
    assert.equal(response.status, status)
    assert(!data.includes(key))
    return data && JSON.parse(data)
  }
  try {
    process.env.BEEHIVE_CONTEXT_TOKENS = "524288"
    const status = await call()
    assert.equal(status.online, false)
    assert.equal(status.models["deepseek-flash"].contextWindow, 524288)
    assert.deepEqual(status.models["deepseek-v4-pro"].inputBudget, { general: 363520, web: 363520 })
    assert.equal(status.models["kimi-k3"].contextWindow, 32768)
    const save = { provider: "kimi", region: "global", action: "save", apiKey: key }
    const probe = { provider: "kimi", action: "test", model: "kimi-k3" }
    await call(probe, 409)
    await call(save, 403, "https://example.org")
    await call({ ...save, provider: "__proto__" }, 400)
    await call({ ...save, provider: "../openai" }, 400)
    await call({ ...save, region: "https://example.org" }, 400)
    await call({ ...save, apiKey: "Bearer " + key }, 400)
    await call('{"apiKey":"' + key + '"', 400)
    await call({ ...save, apiKey: key.repeat(1000) }, 413)
    assert(!store().get("kimi"))
    const saved = await call(save)
    assert.equal(calls.length, 0)
    assert.equal(store().get("kimi")?.key, key)
    assert((await call()).online)
    assert.equal(saved.providers.find((p: { id: string }) => p.id === "kimi").region, "global")
    await call({ ...probe, model: "gpt-5.4" }, 400)
    assert.equal(calls.length, 0)
    await call(probe)
    reject = true
    const failure = await call(probe, 502)
    assert.equal(failure.code, "PROBE_FAILED")
    assert.deepEqual(calls, ["kimi-k3", "kimi-k3"])
    await call({ ...save, apiKey: key + "-2", region: "cn" })
    assert.deepEqual(store().get("kimi"), { key: key + "-2", region: "cn" })
    await call({ provider: "kimi", action: "delete" })
    assert.equal((await call()).online, false)
    assert(!store().get("kimi"))
    assert(!logs.join("").includes(key))
    console.log("密钥接口测试通过，覆盖保存、站点切换、跨域拒绝、验证、错误脱敏、删除和状态刷新")
  } finally {
    const stopped = once(server, "close")
    server.close()
    await stopped
    rmSync(dir, { recursive: true, force: true })
  }
}
test().catch(error => { console.error(error); process.exitCode = 1 })
