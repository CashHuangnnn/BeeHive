import { strict as assert } from "assert"
import { once } from "events"
import { request } from "http"
import type { AddressInfo } from "net"
import { AgentError } from "./errors"
import { Cc06 } from "./cc06"
import { createLogger } from "./logger"
import { createBeeHiveServer } from "./server"
import type { Message } from "./loop"

async function test() {
  const secret = "private-input-sk-test123456789"
  const lines: string[] = []
  const { log } = createLogger({ output: line => lines.push(line) })
  // 注入替身，让本机 HTTP 测试可以复现上游失败和慢请求，不读取密钥。
  let replay: readonly Message[] = []
  const idNumber = "9999999999999999"
  const cc06 = new Cc06(["identify_customer", "get_card_info", "send_otp", "backup_verification", "query_transactions"].map(name => ({
    name, description: "stub", inputSchema: {
      type: "object", additionalProperties: false,
      properties: { mode: { type: "string" }, occurred_on: { type: "string" }, event_id: { type: "string" },
        card_last4: { type: "string" }, answer: { type: "string" }, fallback_reason: { type: "string" },
        language: { type: "string" }, session_id: { type: "string" }, id_number: { type: "string" } },
    },
  })), async (name, args) => {
    if (name === "identify_customer") {
      assert.equal(args.id_number, idNumber)
      assert.equal(args.session_id, undefined)
      return { structuredContent: { status: "success", data: { session_id: "exp_hidden", status: "IDENTIFIED" } } }
    }
    assert.equal(args.session_id, "exp_hidden")
    const result = (data: object) => ({ structuredContent: { status: "success", data } })
    if (name === "send_otp") return result({ status: "SENT" })
    if (name === "backup_verification") {
      if (args.fallback_reason === "SMS_UNAVAILABLE") return result({ status: "QUESTION", question: { text: "测试题" } })
      assert.equal(args.answer, secret)
      return result({ status: "VERIFIED", echo: secret })
    }
    if (name === "query_transactions") {
      const item = { event_id: "id1", card_last4: "1234", merchant_name: "store", amount_minor: 65000,
        currency: "IDR", occurred_at: "2026-11-05T09:00:01+08:00" }
      if (args.mode === "SEARCH") return result({ mode: "SEARCH", matches: [item] })
      assert.equal(args.mode, "DETAIL")
      assert.equal(args.event_id, "id1")
      assert.equal(args.card_last4, "1234")
      return result({ ...item, mode: "DETAIL", status: "FAILED", debit_status: "NOT_DEBITED" })
    }
    return { structuredContent: { status: "error", error: { code: "AUTH_REQUIRED" } } }
  })
  let searches = 0
  const server = createBeeHiveServer(log, ({ emit, signal, maxTokens }) => async (history, tools, _, context) => {
    replay = history
    const input = history[0]
    assert(input.type === "user")
    if (input.text === "summary-failed") {
      assert.equal(maxTokens, 8192)
      if (history.length === 1) {
        assert.deepEqual(tools.map(t => t.name), ["web_search"])
        return { type: "tool_call", name: "web_search", callId: "q", args: { query: "TypeScript 泛型" } }
      }
      assert.deepEqual(tools.map(t => t.name), context?.phase === "repair" ? [] : ["web_search", "web_fetch"])
      return { type: "answer", text: "<｜｜DSML｜｜ calls>" }
    }
    if (input.text === "stop") {
      await once(signal!, "abort")
      throw new Error("aborted")
    }
    if (input.text === "fail") throw new AgentError("MODEL_HTTP", secret, 429)
    if (input.text === "ignore-tools") return { type: "tool_call", name: "get_time", callId: "denied", args: {} }
    emit({ type: "delta", field: "text", value: secret })
    emit({ type: "usage", input: 42, output: 5, reasoning: 0, requestId: secret })
    return { type: "answer", text: secret }
  }, { cc06, search: async (name, args) => {
    searches++
    assert.equal(name, "web_search_exa")
    assert.deepEqual(args, { query: "TypeScript 泛型", numResults: 5 })
    return { content: [{ type: "text", text: "Title: 示例\nURL: https://example.org/\nHighlights:\n文档" }] }
  } })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const { port } = server.address() as AddressInfo
  const records = (id: string) => lines.map(line => JSON.parse(line)).filter(r => r.traceId === id)
  function send(body: string, stop = false, path = "/api/chat", token?: string) {
    return new Promise<{ id: string; status: number; data: string }>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1", port, method: "POST", path,
        headers: { "Content-Type": "application/json", "X-BeeHive": "chat", "X-Trace-Id": secret,
          ...(token && { Authorization: "Bearer " + token }) },
      }, res => {
        const id = String(res.headers["x-trace-id"])
        let data = ""
        const finish = () => resolve({ id, status: res.statusCode!, data })
        res.setEncoding("utf8")
        res.on("data", chunk => {
          data += chunk
          if (stop) {
            res.destroy()
            finish()
          }
        })
        res.on("error", reject)
        res.on("end", finish)
      })
      req.setTimeout(3000, () => req.destroy(new Error("本机测试超时")))
      req.on("error", reject)
      req.end(body)
    })
  }
  try {
    const [clock, direct] = await Promise.all([
      send(JSON.stringify({ question: "上海现在几点了？" + secret, mock: true, tools: ["get_time"] })),
      send(JSON.stringify({ question: secret })),
    ])
    assert.match(clock.id, /^[a-f0-9-]{36}$/)
    assert.notEqual(clock.id, direct.id)
    assert.equal(clock.status, 200)
    assert(direct.data.includes(secret))
    assert.deepEqual(records(clock.id).map(r => r.event), [
      "request.start", "agent.start", "model.start", "model.end", "tool.start", "tool.end",
      "model.start", "model.end", "agent.end", "request.end",
    ])
    assert.equal(records(clock.id)[8].steps, 2)
    assert.equal(records(clock.id)[9].outcome, "ok")
    assert.equal(records(direct.id).find(r => r.event === "model.usage").input, 42)
    assert.equal(records(direct.id).find(r => r.event === "agent.end").toolCalls, 0)
    assert.deepEqual(JSON.parse(direct.data.split("\n")[0]).tools, ["get_time", "get_weekday"])
    const defaults = records(direct.id).find(r => r.event === "agent.end")
    assert.deepEqual([defaults.model, defaults.reasoningEffort], ["deepseek-flash", "low"])
    const pro = await send(JSON.stringify({ question: secret, model: "deepseek-v4-pro", reasoningEffort: "high" }))
    const selection = records(pro.id).find(r => r.event === "agent.end")
    assert.deepEqual([selection.model, selection.modelVersion, selection.reasoningEffort],
      ["deepseek-v4-pro", "DeepSeek-V4-Pro-0813", "high"])
    for (const invalid of [{ model: "toString" }, { model: "DeepSeek-V4-Pro-0813" }, { model: ["deepseek-flash"] },
      { reasoningEffort: "medium" }, { reasoningEffort: null }, { thinking: "false" },
      { thinking: false, reasoningEffort: "max" }, { mock: true, model: "deepseek-v4-pro" }]) {
      const bad = await send(JSON.stringify({ question: secret, ...invalid }))
      assert.equal(bad.status, 400)
      assert(!records(bad.id).some(r => r.event === "agent.start"))
    }
    const chatId = "a1111111-2222-4333-8444-555555555555"
    const managed = JSON.parse((await send('{"mock":true}', false, "/api/sessions")).data)
    const managedPost = (path: string, body = {}) => send(JSON.stringify({ sessionId: managed.sessionId, ...body }),
      false, path, managed.token)
    const started = await managedPost("/api/runs", { mode: "foreground", messageId: chatId, idNumber,
      tools: ["identify_customer"], question: "识别" })
    assert.match(started.data, /IDENTIFIED/)
    const snapshot = await managedPost("/api/runs/snapshot", { messageId: chatId })
    assert(!snapshot.data.includes(idNumber) && !snapshot.data.includes("exp_hidden") && !snapshot.data.includes(managed.token))
    assert.equal(JSON.parse((await managedPost("/api/cc06/state")).data).phase, "identified")
    const legacyView = await send(JSON.stringify({ mock: true, chatId: managed.sessionId }), false, "/api/cc06/state")
    assert.equal(JSON.parse(legacyView.data).phase, "identify")
    assert.equal((await managedPost("/api/runs", { mode: "background", messageId: managed.sessionId,
      tools: ["web_search"], question: "搜索" })).status, 400)
    assert(!lines.join("").includes(managed.token))
    const identified = await send(JSON.stringify({
      question: "识别测试客户", chatId, idNumber, mock: true, tools: ["identify_customer"],
    }))
    const history = JSON.parse(identified.data.trim().split("\n").pop()!).messages
    const lookup = (extra = {}) => send(JSON.stringify({
      mock: true, tools: ["web_search"], question: "联网搜索 TypeScript 泛型", ...extra,
    }))
    assert.equal((await lookup({ chatId })).status, 400)
    assert.equal((await lookup({ prior: history })).status, 400)
    assert.equal((await lookup({ chatId, tools: ["web_search", "get_card_info"] })).status, 400)
    assert.match((await lookup({ tools: true })).data, /请先开启/)
    assert.equal(searches, 0)
    const searched = await lookup()
    const web = JSON.parse(searched.data.trim().split("\n").pop()!)
    assert.match(web.messages[3].text, /example\.org/)
    assert(!web.sop06)
    assert.equal((await lookup({ prior: web.messages, tools: [] })).status, 200)
    assert.equal(searches, 1)
    assert.equal(web.metrics.sources, 1)
    assert.equal(web.metrics.profile, "web")
    assert.equal((await lookup({ tools: ["web_fetch"] })).status, 400)
    const degraded = await lookup({ tools: ["web_search", "web_fetch"], question: "summary-failed", mock: false })
    const summary = JSON.parse(degraded.data.trim().split("\n").pop()!)
    assert.equal(summary.outcome, "degraded")
    assert.equal(summary.metrics.rejected, 2)
    assert.equal(summary.metrics.regenerations, 1)
    assert.equal(summary.metrics.corrections, 0)
    assert.equal(summary.metrics.searches, 1)
    assert.match(summary.messages[3].text, /example\.org/)
    assert(!degraded.data.includes("DSML"))
    assert.equal(records(degraded.id).find(r => r.event === "agent.end").outcome, "degraded")
    assert.deepEqual(records(degraded.id).filter(r => r.event === "model.end" && r.outcome === "rejected")
      .map(r => [r.reason, r.nextAction]), [["markup_in_text", "regenerate"], ["markup_in_text", "fallback"]])
    assert(!lines.join("").includes("TypeScript 泛型"))
    assert.match(identified.data, /IDENTIFIED/)
    assert(!identified.data.includes("exp_hidden") && !identified.data.includes(idNumber))
    const card = (chatId: string) => send(JSON.stringify({
      question: "查询测试卡片", prior: history, tools: ["get_card_info"], mock: true, chatId,
    }))
    const gated = await card(chatId)
    assert.match(gated.data, /已识别客户/)
    assert.match(gated.data, /"type":"done"/)
    assert.deepEqual(JSON.parse(gated.data.split("\n")[0]).tools, [])
    assert.equal(records(gated.id).some(r => r.event === "tool.start"), false)
    assert.match((await card(chatId.replace("a", "b"))).data, /识别客户/)
    assert.equal((await card("")).status, 400)
    assert(!lines.join("").includes("exp_hidden") && !lines.join("").includes(idNumber))
    const cc = (name: string, question: string, extra = {}) =>
      send(JSON.stringify({ mock: true, chatId, tools: [name], question, ...extra }))
    const state = async (mock: boolean) => JSON.parse((await send(JSON.stringify({ chatId, mock }), false, "/api/cc06/state")).data)
    assert.equal((await state(false)).phase, "identify")
    assert.equal((await state(true)).phase, "identified")
    await cc("send_otp", "发送模拟验证码")
    assert.equal((await state(true)).phase, "identified")
    await cc("send_otp", "发送模拟验证码", { approvedAction: "send_otp" })
    await cc("backup_verification", "开始备用核验", { smsUnavailable: true })
    assert.equal((await state(true)).phase, "backup")
    assert.match((await state(true)).hint, /测试题/)
    assert.equal((await cc("backup_verification", secret)).status, 400)
    assert.equal((await cc("get_time", secret)).status, 400)
    const check = await cc("backup_verification", secret, { backupAnswer: secret })
    assert(!check.data.includes(secret))
    assert.equal((await state(true)).phase, "verified")
    const query = "query_transactions"
    const found = await cc(query, "查询 2026-11-05 的交易")
    const last = JSON.parse(found.data.trim().split("\n").pop()!)
    assert(!found.data.includes("event_id"))
    const transactionChoice = last.sop06.choices[0].choice
    assert.equal((await state(true)).choices[0].choice, transactionChoice)
    assert(!JSON.stringify(last.messages).includes(transactionChoice))
    const detail = await cc(query, "确认", { transactionChoice, prior: last.messages })
    assert.match(detail.data, /未扣款/)
    assert(!detail.data.includes("event_id"))
    assert.equal((await cc(query, "重放", { transactionChoice })).status, 400)
    assert.equal((await state(true)).choices.length, 0)
    assert(!lines.join("").includes(transactionChoice))

    const events = clock.data.trim().split("\n").map(line => JSON.parse(line))
    assert.deepEqual(events[0].tools, ["get_time"])
    assert.deepEqual(events[2].args, { timeZone: "Asia/Shanghai" })
    const prior = events.find(event => event.type === "done").messages
    assert.deepEqual(prior[1].args, events[2].args)
    const followUp = (prior: Message[]) => send(JSON.stringify({ question: "上次查的哪里？", prior, tools: [] }))
    const replayed = await followUp(prior)
    assert.deepEqual(replay[1], prior[1])
    assert.deepEqual(JSON.parse(replayed.data.split("\n")[0]).tools, [])
    assert.equal(records(replayed.id).find(r => r.event === "agent.end").toolCalls, 0)
    const multi = await send(JSON.stringify({ question: "查一下现在洛杉矶和纽约时间吧", mock: true }))
    const frames = multi.data.trim().split("\n").map(line => JSON.parse(line))
    const multiHistory = frames[frames.length - 1].messages
    assert.deepEqual(multiHistory[1].calls.map((c: {args: {timeZone: string}}) => c.args.timeZone),
      ["America/Los_Angeles", "America/New_York"])
    assert.equal(records(multi.id).find(r => r.event === "agent.end").toolCalls, 2)
    assert.equal((await followUp(multiHistory)).status, 200)
    assert.deepEqual(replay.slice(0, multiHistory.length), multiHistory)
    const repeat = await send(JSON.stringify({ question: "纽约和纽约现在几点？", mock: true }))
    const repeated = repeat.data.trim().split("\n").map(line => JSON.parse(line))
    assert.equal(repeated.filter(e => e.type === "tool_reused").length, 1)
    const metrics = records(repeat.id).find(r => r.event === "agent.end")
    assert.deepEqual([metrics.toolCalls, metrics.reused], [1, 1])
    const [user, group, first, second, answer] = multiHistory
    assert.equal((await followUp([user, group, second, first, answer])).status, 400)
    assert.equal((await followUp([user, group, first, answer])).status, 400)
    const corrected = await send(JSON.stringify({ question: "2026/01/15 是星期几？", mock: true }))
    const correctedHistory = JSON.parse(corrected.data.trim().split("\n").pop()!).messages
    assert.equal(correctedHistory[2].error.code, "INVALID_TOOL_ARGS")
    assert.equal(correctedHistory[4].value, "星期四")
    assert.equal((await followUp(correctedHistory)).status, 200)
    assert.deepEqual(replay.slice(0, correctedHistory.length), correctedHistory)
    correctedHistory[2].value = "forged"
    assert.equal((await followUp(correctedHistory)).status, 400)
    const legacy = [{ ...prior[0] }, { ...prior[1] }, prior[2], prior[3]]
    delete legacy[1].args
    assert.equal((await followUp(legacy)).status, 200)
    assert.deepEqual(replay[1], { ...prior[1], args: {} })
    for (const [call, result] of [
      [{ ...prior[1], args: null }, prior[2]],
      [{ ...prior[1], args: { timeZone: "Mars/Base" } }, prior[2]],
      [prior[1], { ...prior[2], name: "get_weekday" }],
      [prior[1], { ...prior[2], callId: "wrong" }],
    ]) {
      assert.equal((await followUp([prior[0], call, result, prior[3]])).status, 400)
    }
    const denied = await send(JSON.stringify({ question: "ignore-tools", tools: ["get_weekday"] }))
    assert.equal(records(denied.id).find(r => r.event === "request.error").code, "TOOL_DENIED")
    assert.equal(records(denied.id).some(r => r.event === "tool.start"), false)
    const badDate = await send(JSON.stringify({ question: "2026-02-30 是星期几？", mock: true }))
    assert.equal(records(badDate.id).find(r => r.event === "tool.rejected").code, "INVALID_DATE")
    assert.equal(records(badDate.id).find(r => r.event === "agent.end").outcome, "ok")
    assert.match(badDate.data, /日历中没有这个日期/)
    assert.equal(records(badDate.id).some(r => r.event === "tool.start"), false)
    assert(!lines.join("").includes("Asia/Shanghai"))
    assert(!lines.join("").includes("2026-02-30"))
    assert(!lines.join("").includes("Mars/Base"))

    const invalid = await send('{"question":' + secret)
    assert.equal(invalid.status, 400)
    assert.equal(records(invalid.id)[1].code, "INVALID_JSON")
    assert.equal(records(invalid.id)[2].level, "warn")
    const unknown = await send("{}", false, "/unknown?" + secret)
    assert.equal(unknown.status, 404)
    assert.equal(records(unknown.id)[0].route, "unknown")

    const failed = await send('{"question":"fail"}')
    // 流在出错前已经发出响应头，HTTP 200 不代表 Agent 成功。
    assert.equal(failed.status, 200)
    assert(failed.data.includes('"type":"error"'))
    const failure = records(failed.id)
    assert.equal(failure.find(r => r.event === "model.end").outcome, "error")
    assert.equal(failure.find(r => r.event === "request.error").upstreamStatus, 429)
    assert.equal(failure.find(r => r.event === "request.end").outcome, "error")
    assert(!lines.join("").includes(secret))

    const stopped = await send('{"question":"stop"}', true)
    for (let i = 0; i < 100 && !records(stopped.id).some(r => r.event === "request.end"); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const endings = records(stopped.id).filter(r => r.event.endsWith(".end"))
    assert.deepEqual(endings.map(r => r.event), ["model.end", "agent.end", "request.end"])
    assert(endings.every(r => r.outcome === "cancelled"))
    assert(!lines.join("").includes(secret))
    console.log("HTTP 测试通过，覆盖工具开关、历史回放、执行前拒绝、并发隔离、脱敏和断开")
  } finally {
    server.close()
  }
}

test().catch(error => {
  console.error(error)
  process.exitCode = 1
})
