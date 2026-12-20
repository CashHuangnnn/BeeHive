import { strict as assert } from "assert"
import { createHash, randomUUID, randomBytes } from "crypto"
import { Cc06 } from "./cc06"
import { once } from "events"
import { mkdtempSync, readFileSync, rmSync } from "fs"
import type { AddressInfo } from "net"
import { tmpdir } from "os"
import { join } from "path"
import { createBeeHiveServer } from "./server"
import type { Reference } from "./context"

type Auth = { sessionId: string; token: string }
declare function fetch(url: string, options: object): Promise<{ status: number; text(): Promise<string> }>

async function test() {
  process.env.BEEHIVE_CONTEXT_TOKENS = "32768"
  const directory = mkdtempSync(join(tmpdir(), "bee-memory-"))
  const db = join(directory, "test.db")
  // 用上一个版本的会话表和凭证启动，验证升级不会使已有浏览器失去上下文。
  const legacy = { sessionId: randomUUID(), token: randomBytes(32).toString("hex") }
  const oldDb = new (require("node:sqlite").DatabaseSync)(db)
  oldDb.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, digest TEXT NOT NULL, mock INTEGER NOT NULL,
    touched INTEGER NOT NULL, history TEXT NOT NULL DEFAULT '[]'); PRAGMA user_version=1;`)
  oldDb.prepare("INSERT INTO sessions VALUES(?,?,?,?,?)").run(legacy.sessionId,
    createHash("sha256").update(legacy.token).digest("hex"), 0, Date.now(),
    JSON.stringify([[{ type: "user", text: "旧问题" }, { type: "answer", text: "旧回答" }]]))
  const full = { sessionId: randomUUID(), token: randomBytes(32).toString("hex") }
  oldDb.prepare("INSERT INTO sessions VALUES(?,?,?,?,?)").run(full.sessionId,
    createHash("sha256").update(full.token).digest("hex"), 0, Date.now(),
    JSON.stringify(Array.from({ length: 128 }, (_, i) => [
      { type: "user", text: "问题" + i }, { type: "answer", text: "回答" + i },
    ])))
  oldDb.close()
  const logs: string[] = []
  let ref: Reference | undefined
  let breakSummary = false
  let breakAnswer = false
  let summaries = 0
  let seenTools: string[] = []
  const observations: string[] = []
  const make = () => createBeeHiveServer((_level, name, fields) => logs.push(JSON.stringify([name, fields])),
    options => async (messages, tools, _signal, context) => {
      if (options.maxTokens === 1024) {
        summaries++
        assert(!options.thinking)
        assert.equal(tools.length, 0)
        assert(!JSON.stringify(messages).includes("记忆测试暗号"))
        if (breakSummary) throw new Error("模拟压缩故障")
        options.emit({ type: "usage", input: 25, output: 7, reasoning: 0 })
        return { type: "answer", text: "有效的模型摘要" }
      }
      seenTools = tools.map(t => t.name)
      const current = [...messages].reverse().find(m => m.type === "user")
      if (current?.type === "user" && current.text === "看看能用的本地能力") {
        const last = messages[messages.length - 1]
        if (last.type === "user") {
          assert.deepEqual(seenTools, ["tool_search"])
          return { type: "tool_call", name: "tool_search", callId: "discover", args: { query: "星期" } }
        }
        assert(last.type === "tool_result" && last.name === "tool_search" && !last.error)
        assert(seenTools.includes("get_weekday") && !seenTools.includes("get_time"))
      }
      if (current?.type === "user" && current.text === "读取其他对话") {
        const last = messages[messages.length - 1]
        assert.equal(context?.disclosure, "history")
        assert(!context?.web && !seenTools.includes("web_search") && !seenTools.includes("web_fetch"))
        if (last.type === "user") {
          assert(seenTools.includes("search_history") && !seenTools.includes("read_history"))
          return { type: "tool_call", name: "search_history", callId: "find", args: { scope: "others", query: "第一条记录" } }
        }
        if (last.type === "tool_result" && !last.error) {
          observations.push(last.value)
          const hit = JSON.parse(last.value).matches?.[0]
          if (hit) return { type: "tool_calls", calls: [
            { name: "read_history", callId: "read", args: { session: hit.session, seq: hit.seq } },
            { name: "get_context_summary", callId: "summary", args: { session: hit.session } },
          ] }
          if (last.name === "get_context_summary") {
            const read = messages[messages.length - 2]
            if (read.type === "tool_result") observations.push(read.value)
          }
        }
      }
      ref = context?.reference
      if (breakAnswer) throw new Error("模拟主请求失败")
      options.emit({ type: "usage", input: current?.type === "user" && current.text === "校准" ? 360 : 42, output: 9, reasoning: 0 })
      return { type: "answer", text: "正常回答", reasoning: "不应持久化推理" }
    }, { cc06: new Cc06([{ name: "identify_customer", description: "模拟身份工具",
      inputSchema: { type: "object", properties: { session_id: { type: "string" },
        id_number: { type: "string" } }, additionalProperties: false } }],
    async () => { throw new Error("不应执行客服操作") }) }, db)
  let server = make()
  async function boot() {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
  }
  async function stop() {
    const stopped = once(server, "close")
    server.close()
    await stopped
  }
  const a = randomBytes(32).toString("hex"), b = randomBytes(32).toString("hex")
  async function call(path: string, body: object, auth?: Auth, key?: string, expected = 200, delegated?: Auth) {
    const response = await fetch("http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/" + path, {
      method: "POST", headers: { "Content-Type": "application/json", "X-BeeHive": "chat",
        ...(delegated && { "X-BeeHive-History": delegated.sessionId + "." + delegated.token }),
        ...(auth && { Authorization: "Bearer " + auth.token }), ...(key && { "X-BeeHive-Memory": key }) },
      body: JSON.stringify({ ...body, sessionId: auth?.sessionId }),
    })
    assert.equal(response.status, expected)
    return JSON.parse((await response.text()).trim().split("\n").pop()!)
  }
  const memory = (data: object, key = a, expected = 200) => call("memories", data, undefined, key, expected)
  const session = (): Promise<Auth> => call("sessions", { mock: false })
  const send = (auth: Auth, question: string, key?: string, autoCompact?: boolean) => call("runs",
    { messageId: randomUUID(), mode: "background", question, tools: [], autoCompact }, auth, key)
  const context = (auth: Auth, action = "inspect", status = 200) =>
    call("sessions/context", { action }, auth, undefined, status)
  try {
    await boot()
    assert.equal((await context(legacy)).retained, 1)
    const lookup = { messageId: randomUUID(), mode: "background", tools: ["get_time", "get_weekday"],
      question: "看看能用的本地能力", toolSearchFlash: "off" }
    const discovered = await call("runs", lookup, await session())
    assert.equal(discovered.type, "done")
    assert.equal(discovered.metrics.toolSearches, 1)
    assert.equal(discovered.metrics.flashRequests, 0)
    assert.doesNotMatch(JSON.stringify(discovered.messages), /tool_search|星期/)
    await call("runs", { ...lookup, tools: ["tool_search"] }, await session(), undefined, 400)
    await call("runs", { ...lookup, toolSearchFlash: "max" }, await session(), undefined, 400)
    await call("memories", { action: "list" }, undefined, undefined, 403)
    const entry = { action: "save", pinned: true, text: "记忆测试暗号" }
    const { items } = await memory(entry)
    assert.equal(items.length, 1)
    const id = items[0].id
    await memory(entry, a, 409)
    await memory({ ...entry, text: "密码：不要保存" }, a, 400)
    await memory({ ...entry, text: "BeeHive 目标", pinned: false })
    assert.deepEqual((await memory({ action: "list" }, b)).items, [])
    await memory({ action: "delete", id }, b, 404)
    const first = await session()
    const answer = await send(first, "第一条记录", a)
    assert.deepEqual(ref?.notes, [entry.text])
    assert(!JSON.stringify(answer).includes(entry.text))
    const second = await session()
    await send(second, "BeeHive 进展", a)
    assert.deepEqual(ref?.notes, [entry.text, "BeeHive 目标"])
    await send(second, "其他问题", b)
    assert(!ref?.notes)
    const privateChat = await session()
    await call("runs", { messageId: randomUUID(), mode: "background", question: "客服", tools: ["identify_customer"] },
      privateChat, a)
    assert((await context(privateChat)).business)
    await context(privateChat, "compact", 409)
    await send(privateChat, "BeeHive 进展", a)
    assert(!ref?.notes)
    for (let i = 1; i <= 129; i++) await send(first, "问题" + i, undefined, false)
    const old = await context(first)
    assert.equal(old.retained, 128)
    assert.equal(old.digest.turns, 2)
    assert(old.digest.excerpts[0].includes("第一条记录"))
    assert(!JSON.stringify(old).includes("不应持久化推理"))
    assert.equal(summaries, 0)
    await stop()
    server = make()
    await boot()
    assert.deepEqual(await context(first), old)
    const storageResult = await send(full, "已经达到工作历史限制")
    assert.equal(storageResult.type, "done")
    const storage = await context(full)
    assert.equal(storage.retained, 97)
    assert.equal(storage.digest.turns, 32)
    assert.equal(storage.digest.summary, "有效的模型摘要")
    assert(logs.some(line => line.includes('"trigger":"storage"')))
    const calibration = await session()
    await send(calibration, "校准")
    await send(calibration, "继续校准")
    assert(logs.some(line => line.includes('"meter":"usage"')))
    const reader = await session()
    const readOther = async (other?: Auth) => {
      observations.length = 0
      const event = await call("runs", { messageId: randomUUID(), mode: "background",
        question: "读取其他对话", ...(other && { tools: ["search_history", "read_history", "get_context_summary",
          "web_search", "web_fetch"] }) }, reader, undefined, 200, other)
      assert.equal(event.type, "done")
      assert(!JSON.stringify(event).includes(first.token))
      return observations.map(o => JSON.parse(o))
    }
    assert.deepEqual((await readOther())[0].matches, [])
    assert.deepEqual((await readOther({ ...first, token: b }))[0].matches, [])
    const [hits, digest, original] = await readOther(first)
    assert.deepEqual(seenTools.filter(t => t.endsWith("history") || t === "get_context_summary"),
      ["search_history", "read_history", "get_context_summary"])
    assert.equal(hits.matches.length, 1)
    assert.equal(hits.matches[0].seq, 1)
    assert.notEqual(hits.matches[0].session, first.sessionId)
    assert.deepEqual(digest.source, { first: 1, last: 4, missing: 0 })
    assert.equal(original.text, "第一条记录")
    assert.deepEqual((await readOther())[0].matches, [])
    await send(reader, "禁用工具")
    assert.deepEqual(seenTools, [])
    const mixed = { messageId: randomUUID(), mode: "background", question: "客服", tools: ["identify_customer", "search_history"] }
    await call("runs", mixed, reader, undefined, 400)
    await call("runs", { ...mixed, tools: ["search_history"] }, await call("sessions", { mock: true }), undefined, 400)
    await context(privateChat, "inspect", 404)
    await send(first, "继续", a, false)
    assert(ref?.earlier?.excerpts[0].includes("第一条记录"))
    assert.deepEqual(ref?.notes, [entry.text])
    const local = await context(first, "compact")
    assert.equal(local.retained, 2)
    assert.equal(local.digest.turns, 129)
    assert.equal((await context(first, "clear")).digest, undefined)
    await send(first, "测试模型")
    const state = await context(first)
    breakSummary = true
    const failed = await context(first, "summarize", 502)
    assert.equal(failed.code, "COMPACTION_FAILED")
    assert(!failed.message.includes("模拟压缩故障"))
    assert.deepEqual(await context(first), state)
    breakSummary = false
    const result = await context(first, "summarize")
    assert.equal(result.usage.output, 7)
    assert.equal(result.digest.summary, "有效的模型摘要")
    assert.equal(result.retained, 2)
    // 在 32K 联网档位，计入尚不可用的 web_fetch 会误越过 22,528 的阈值。
    const edge = await session()
    const condensed = () => ref?.earlier?.turns ?? 0
    const beforeEdge = summaries
    for (let i = 0; i < 3; i++) await send(edge, "甲".repeat(7360))
    const web = await call("runs", { messageId: randomUUID(), mode: "background",
      question: "继续", tools: ["web_search", "web_fetch"] }, edge)
    assert.equal(web.type, "done")
    assert.equal(summaries, beforeEdge)
    assert.equal(condensed(), 0)
    await call("runs", { messageId: randomUUID(), mode: "background",
      question: "继续", tools: [], autoCompact: "false" }, edge, undefined, 400)
    const long = await session()
    const auto = () => call("runs", { messageId: randomUUID(), mode: "background",
      question: "继续", tools: [], autoCompact: true }, long, a)
    const before = summaries
    await auto()
    for (let i = 1; i <= 3; i++) await call("runs", { messageId: randomUUID(), mode: "background",
      question: "长文".repeat(5200), tools: [], autoCompact: false }, long, a)
    assert.equal(summaries, before)
    const intact = await context(long)
    assert.equal(intact.retained, 4)
    assert(!intact.digest)
    assert(ref?.earlier?.excerpts.length)
    breakAnswer = true
    assert.equal((await auto()).type, "error")
    assert.equal(summaries, before + 1)
    assert.deepEqual(await context(long), intact)
    breakAnswer = false
    breakSummary = true
    const localFallback = await auto()
    assert.equal(localFallback.type, "done")
    assert.equal(localFallback.metrics.usageComplete, false)
    assert(!ref?.earlier?.summary)
    assert(ref?.earlier?.excerpts.length)
    breakSummary = false
    // 省略 autoCompact 的普通受管在线请求应自动提炼并计入本轮用量。
    const completed = await send(long, "继续", a)
    assert.equal(completed.type, "done")
    assert.equal(completed.metrics.totalTokens, 25 + 7 + 42 + 9)
    assert(completed.metrics.usageComplete)
    assert.equal(summaries, before + 3)
    assert.equal(ref?.earlier?.summary, "有效的模型摘要")
    const afterAuto = await context(long)
    assert.equal(afterAuto.digest.summary, "有效的模型摘要")
    assert.equal(afterAuto.retained + afterAuto.digest.turns, 6)
    await stop()
    server = make()
    await boot()
    assert.deepEqual(await context(long), afterAuto)
    const beforeCooldown = summaries
    for (let i = 0; i < 4; i++) await send(long, "冷".repeat(10500), a)
    assert.equal(summaries, beforeCooldown)
    await send(long, "再提炼", a)
    assert.equal(summaries, beforeCooldown + 1)
    // 显式关闭提炼后，切换小窗口只裁剪本次发送副本，重启后仍可再用原文。
    process.env.BEEHIVE_CONTEXT_TOKENS = "524288"
    const large = await session()
    for (let i = 0; i < 24; i++) await send(large, "甲".repeat(15_000))
    assert.equal((await context(large)).retained, 24)
    assert.equal(condensed(), 0)
    await call("runs", { messageId: randomUUID(), mode: "background", question: "短窗口", tools: [],
      model: "gpt-5.4", autoCompact: false }, large)
    assert(condensed() > 0)
    await stop()
    server = make()
    await boot()
    await send(large, "重新使用 DeepSeek")
    assert.equal(condensed(), 0)
    await call("runs", { messageId: randomUUID(), mode: "background", question: "乙".repeat(15_000),
      tools: [], autoCompact: false }, large)
    assert(condensed() > 0)
    assert.equal((await context(large)).retained, 27)
    process.env.BEEHIVE_CONTEXT_TOKENS = "32768"
    await memory({ ...entry, id, text: "更新后的偏好" })
    await send(second, "提问", a)
    assert.deepEqual(ref?.notes, ["更新后的偏好"])
    assert(!ref?.earlier)
    await memory({ action: "delete", id })
    await send(second, "提问", a)
    assert(!ref?.notes)
    await memory({ action: "clear" })
    assert.deepEqual((await memory({ action: "list" })).items, [])
    assert(!logs.join("").includes(first.token))
    await call("sessions/delete", {}, first)
    assert.deepEqual((await readOther(first))[0].matches, [])
    await context(first, "inspect", 404)
    assert(!logs.join("").includes(entry.text) && !logs.join("").includes(a))
    console.log("记忆 HTTP 测试通过，覆盖旧库升级、跨对话原文检索、授权隔离、重启、提炼冷却、用量、失败回滚、编辑和清除")
  } finally {
    if (server.listening) await stop()
    assert(!readFileSync(db).includes(Buffer.from(a)))
    rmSync(directory, { recursive: true, force: true })
  }
}
test().catch(e => { console.error(e); process.exitCode = 1 })
