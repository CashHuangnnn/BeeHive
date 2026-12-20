import { strict as assert } from "assert"
import { randomUUID } from "crypto"
import { once } from "events"
import { request, type IncomingMessage } from "http"
import type { AddressInfo } from "net"
import type { Message, Reply } from "./loop"
import type { RunEvent } from "./run"
import { createBeeHiveServer } from "./server"

async function test() {
  const logs: string[] = []
  const calls: (readonly Message[])[] = []
  const pending = new Map<string, (reply: Reply) => void>()
  const server = createBeeHiveServer((_, name, fields) => { logs.push(JSON.stringify({ name, ...fields })) },
    ({ emit, signal, model, reasoningEffort, thinking }) => async (history, tools, _, context) => {
      if (context?.web) {
        if (context.phase === "repair") {
          assert.equal(tools.length, 0)
          assert.equal(context.materials?.length, 10)
          return { type: "answer", text: "恢复后的回答" }
        }
        if (context.phase === "final" || context.phase === "correct") return { type: "answer", text: " " }
        return { type: "tool_call", name: "web_search", callId: "search-id", args: { query: "public-search", limit: 10 } }
      }
      const last = history[history.length - 1]
      assert(last.type === "user")
      if (last.text === "select") return { type: "answer", text: [model, reasoningEffort, thinking, history.length].join("/") }
      calls.push(history)
      if (last.text === "next") return { type: "answer", text: "ok" }
      emit({ type: "delta", field: "text", value: "片段" })
      return new Promise((resolve, reject) => {
        pending.set(last.text, resolve)
        signal!.addEventListener("abort", () => { pending.delete(last.text); reject(new Error("aborted")) })
      })
    }, { search: async () => ({ content: [{ type: "text", text: Array.from({ length: 10 }, (_, i) =>
      "Title: 示例\nURL: https://example.org/" + i + "\nHighlights:\n材料").join("\n---\n") }] }) })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const { port } = server.address() as AddressInfo
  type Auth = { sessionId: string; token: string }
  function open(path: string, data: object, auth?: Auth) {
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ method: "POST", host: "127.0.0.1", port, path: "/api/" + path,
        headers: { "Content-Type": "application/json", "X-BeeHive": "chat",
          ...(auth && { Authorization: "Bearer " + auth.token }) } }, res => {
        res.setEncoding("utf8")
        resolve(res)
      })
      req.setTimeout(4000, () => req.destroy(new Error("响应超时")))
      req.on("error", reject)
      req.end(JSON.stringify({ sessionId: auth?.sessionId, ...data }))
    })
  }
  async function read(res: IncomingMessage) {
    let body = ""
    for await (const chunk of res) body += chunk
    return body.trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
  }
  async function post(path: string, data: object, auth?: Auth, status = 200) {
    const response = await open(path, data, auth)
    assert.equal(response.statusCode, status)
    return (await read(response))[0]
  }
  const start = (question: string, mode = "background") => ({ question, mode, messageId: randomUUID(), tools: [] })
  try {
    const a: Auth = await post("sessions", { mock: false })
    const b: Auth = await post("sessions", { mock: false })
    const job = start("background-private")
    const stream = await open("runs", job, a)
    assert.equal(stream.statusCode, 200)
    const key = { messageId: job.messageId }
    const snap = await post("runs/snapshot", key, a)
    assert.equal(snap.status, "running")
    assert.equal(snap.traceId, stream.headers["x-trace-id"])
    assert.equal(snap.events[0].type, "run_start")
    const target = { runId: snap.runId }
    const watcher = await open("runs/events", { ...target, after: snap.seq }, a)
    const detached = await open("runs/events", { ...target, after: snap.seq }, a)
    detached.destroy()
    stream.destroy()
    assert.equal((await post("runs", job, a, 409)).code, "DUPLICATE_MESSAGE")
    assert.equal((await post("runs", start("other"), a, 409)).code, "SESSION_BUSY")
    for (const route of ["runs/snapshot", "runs/events", "runs/cancel"]) {
      await post(route, target, b, 404)
      await post(route, target, { ...a, token: b.token }, 404)
      await post(route, { ...target, sessionId: a.sessionId }, undefined, 404)
    }
    await post("runs", { ...start("forged"), prior: [] }, b, 400)
    await post("runs", { ...start("forged"), mock: true }, b, 400)
    const front = start("foreground-private", "foreground")
    const frontStream = await open("runs", front, b)
    const frontKey = { messageId: front.messageId }
    const frontSnap = await post("runs/snapshot", frontKey, b)
    const frontWatcher = await open("runs/events", { ...frontKey, after: frontSnap.seq }, b)
    frontStream.destroy()
    assert.equal((await read(frontWatcher)).pop().type, "cancelled")
    assert.equal((await post("runs/snapshot", frontKey, b)).status, "cancelled")
    assert(!pending.has(front.question))
    assert.equal(calls.length, 2)
    pending.get(job.question)!({ type: "answer", text: "完成" })
    const events: RunEvent[] = await read(watcher)
    assert.equal(events[0].seq, snap.seq + 1)
    assert.equal(events[events.length - 1].type, "done")
    const done = await post("runs/cancel", target, a)
    assert.equal(done.status, "completed")
    assert.equal(done.seq, snap.seq + events.length)
    assert.deepEqual(await read(await open("runs/events", { ...target, after: done.seq }, a)), [])
    assert.equal((await read(await open("runs", start("next"), a))).pop().type, "done")
    assert.deepEqual(calls[2].map(m => m.type), ["user", "answer", "user"])
    assert.equal((await read(await open("runs", start("next"), b))).pop().type, "done")
    assert.equal(calls[3].length, 1)
    const online: Auth = await post("sessions", { mock: false })
    const select = start("select")
    await post("runs", { ...select, model: "unsupported" }, online, 400)
    const pro = (await read(await open("runs", { ...select, model: "deepseek-v4-pro", reasoningEffort: "max" }, online))).pop()
    assert.equal(pro.messages[1].text, "deepseek-v4-pro/max/true/1")
    const flash = (await read(await open("runs", { ...start("select"), thinking: false }, online))).pop()
    assert.equal(flash.messages[1].text, "deepseek-flash/none/false/3")
    const original = await post("runs/snapshot", { runId: pro.runId }, online)
    assert.equal(original.events.pop().metrics.reasoningEffort, "max")
    assert.equal(pro.metrics.modelVersion, "DeepSeek-V4-Pro-0813")
    const stop = start("explicit-cancel")
    const started = await open("runs", stop, a)
    const cancelled = await post("runs/cancel", { messageId: stop.messageId }, a)
    assert.equal(cancelled.status, "cancelled")
    assert.equal((await read(started)).pop().type, "cancelled")
    assert.deepEqual(await post("runs/cancel", { runId: cancelled.runId }, a), cancelled)
    await post("sessions/delete", {}, a)
    await post("runs/snapshot", target, a, 404)
    const web: Auth = await post("sessions", { mock: false })
    const query = { ...start("web-question"), tools: ["web_search", "web_fetch"] }
    const recovered = await read(await open("runs", query, web))
    const result = recovered[recovered.length - 1]
    assert.equal(result.outcome, "ok")
    assert.equal(result.messages[3].text, "恢复后的回答")
    assert.equal(result.metrics.searches, 1)
    assert.equal(result.metrics.corrections, 1)
    assert.equal(result.metrics.regenerations, 1)
    const snapshot = await post("runs/snapshot", { messageId: query.messageId }, web)
    assert.equal(snapshot.status, "completed")
    assert.deepEqual(snapshot.events, recovered)
    assert.deepEqual(recovered.filter(e => e.action === "rejected").map(e => [e.reason, e.nextAction]), [
      ["source_cap", "correct_request"], ["empty_text", "regenerate"],
    ])
    for (const secret of [a.token, b.token, job.question, front.question, web.token, query.question,
      "public-search", "example.org", "恢复后的回答"]) assert(!logs.join("").includes(secret))
    console.log("运行 HTTP 测试通过，覆盖前后台断开、重连补发、取消、凭证与历史隔离、去重和删除")
  } finally {
    server.close()
  }
}
test().catch(error => { console.error(error); process.exitCode = 1 })
