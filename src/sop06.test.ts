import { strict as assert } from "assert"
import { mockModel } from "./agent"
import { Cc06 } from "./cc06"
import { createDeepSeekModel } from "./deepseek"
import { parseHistory } from "./history"
import { runTurn, type LoopEvent } from "./loop"
import { Sop06, type Inputs } from "./sop06"
import { describeTools, executeTool, type ToolArgs, type ToolInfo } from "./tools"

const tx = "query_transactions"
const sms = "send_otp"
const backup = "backup_verification"
const handoff = "request_human_handoff"
const marker = "private-test-marker"
const match = { event_id: "e1", card_last4: "0123", occurred_at: "2026-11-05T10:14:59+08:00",
  amount_minor: 500000, merchant_name: "商户", currency: "IDR" }
const customer = "test-account"
const fields: Record<string, string[]> = {
  identify_customer: ["id_number"], send_otp: [], verify_otp: ["otp"], backup_verification: ["answer", "fallback_reason"],
  get_card_info: ["card_last4"], compare_transaction_amount: ["card_last4", "event_id"],
  query_transactions: ["mode", "card_last4", "event_id", "occurred_on"], request_human_handoff: ["reason", "event_id", "card_last4"],
}
const definitions: ToolInfo[] = Object.entries(fields).map(([name, keys]) => ({
  name, description: "stub", inputSchema: {
    type: "object", additionalProperties: false, required: name === tx ? ["mode"] : [],
    properties: Object.fromEntries(["session_id", ...keys].map(k => [k, { type: "string" }])),
  },
}))

async function test() {
  const calls: { name: string; args: ToolArgs }[] = []
  const success = (data: object) => ({ structuredContent: { status: "success", data } })
  const cc = new Cc06(definitions, async (name, args) => {
    calls.push({ name, args })
    if (name === "identify_customer") return success({ session_id: "exp_private", status: "IDENTIFIED" })
    assert.equal(args.session_id, "exp_private")
    if (name === sms) return success({ status: "SENT" })
    if (name === backup) {
      if (args.answer !== undefined) {
        assert.equal(args.answer, marker)
        return success({ status: "VERIFIED", answer: marker, echo: "captured " + marker })
      }
      assert.equal(args.fallback_reason, "SMS_UNAVAILABLE")
      return success({ status: "QUESTION", question: { text: "本地测试题" } })
    }
    if (name === tx && args.mode === "SEARCH" && args.occurred_on === "2026-11-06") {
      return success({ mode: "SEARCH", matches: [{ ...match, event_id: "e3", occurred_at: "2026-11-06T11:00:00+08:00" }] })
    }
    if (name === tx && args.mode === "SEARCH") return success({ mode: "SEARCH", matches: [match,
      { ...match, event_id: "e2", occurred_at: "2026-11-05T10:14:58+08:00" }] })
    if (name === tx) return success({ ...match, mode: "DETAIL" })
    if (name === handoff) return success({ next_action: "TRANSFER_TO_HUMAN", transferred: false })
    return success({})
  })
  const registry = (inputs: Inputs = {}, key = customer) => cc.bind(new Map(), key, inputs)
  const invoke = (name: string, args: ToolArgs = {}, inputs: Inputs = {}, key = customer) =>
    executeTool(registry(inputs, key), { name, args, callId: "call" }, { step: 1 })
  const visible = (inputs: Inputs = {}) => [...registry(inputs)].filter(([, t]) => t.available!()).map(([name]) => name)
  const release = cc.reserve(customer)
  assert.throws(() => cc.reserve(customer), { code: "CC06_SESSION" })
  release()
  cc.reserve(customer)()
  assert.deepEqual(visible(), ["identify_customer"])
  assert.doesNotMatch(JSON.stringify(describeTools(registry())), /"answer"|"fallback_reason"|"event_id"/)
  await assert.rejects(runTurn("未核验", async () => ({ type: "tool_call", name: tx, args: { mode: "SEARCH" }, callId: "c" }),
    registry()), { code: "TOOL_DENIED" })
  assert.equal(calls.length, 0)
  await invoke("identify_customer", {}, { idNumber: "test" })
  await assert.rejects(invoke(sms), { code: "TOOL_DENIED" })
  await assert.rejects(invoke(backup, {}, { smsUnavailable: true }), { code: "TOOL_DENIED" })
  await invoke(sms, {}, { approvedAction: sms })
  await assert.rejects(invoke(backup), { code: "TOOL_DENIED" })
  await assert.rejects(invoke(backup, { fallback_reason: "SMS_UNAVAILABLE" }), { code: "INVALID_TOOL_ARGS" })
  await invoke(backup, {}, { smsUnavailable: true })
  assert.equal(cc.view(customer).phase, "backup")
  await assert.rejects(invoke(backup, { answer: marker }), { code: "INVALID_TOOL_ARGS" })
  assert.equal(calls.length, 3)

  // 真实适配器 + 离线模型传输。专用凭证只出现在 MCP 入参中。
  const requests: object[] = []
  const events: LoopEvent[] = []
  const model = createDeepSeekModel("offline", async (_, body) => {
    requests.push(body)
    if (requests.length === 1) return { choices: [{ finish_reason: "tool_calls", message: {
      content: null, tool_calls: [{ id: "b", type: "function", function: { name: backup, arguments: "{}" } }],
    } }] }
    return { choices: [{ finish_reason: "stop", message: { content: "核验完成" } }] }
  })
  const history = await runTurn("提交本题", model, registry({ backupAnswer: marker }), 4, { onEvent: e => events.push(e) })
  assert.equal(cc.view(customer).phase, "verified")
  assert.equal(calls[3].args.answer, marker)
  assert.deepEqual(parseHistory(history, registry()), history)
  assert.throws(() => parseHistory([history[0], { ...history[1], args: { answer: marker } }, ...history.slice(2)], registry()))
  assert.doesNotMatch(JSON.stringify({ requests, events, history }), /private-test-marker|exp_private/)
  assert.deepEqual(visible(), ["get_card_info", tx])
  await assert.rejects(invoke(tx, { mode: "DETAIL" }), { code: "TOOL_DENIED" })
  const search = { mode: "SEARCH", occurred_on: "2026-11-05" }
  const searchCall = { name: tx, args: search, callId: "search" }
  await assert.rejects(runTurn("先搜索再越权", async () => ({ type: "tool_calls",
    calls: [searchCall, { name: tx, callId: "forged", args: { mode: "DETAIL" } }] }), registry()), { code: "TOOL_DENIED" })
  assert.equal(calls.length, 4)
  let step = 0
  const pages = await runTurn("分两次搜索，重复第一条", async () => {
    if (++step === 1) return { type: "tool_calls", calls: [searchCall,
      { ...searchCall, callId: "other", args: { ...search, occurred_on: "2026-11-06" } }] }
    if (step === 2) return { type: "tool_call", ...searchCall, callId: "repeated" }
    return { type: "answer", text: "请选择" }
  }, registry())
  assert.equal(cc.view(customer).choices.length, 3)
  assert.doesNotMatch(JSON.stringify(pages), /event_id/)
  const old = cc.view(customer).choices[0].choice
  await invoke(tx, search)
  const choices = cc.view(customer).choices
  assert.equal(choices.length, 2)
  assert.notEqual(choices[0].choice, old)
  assert.match(choices[1].label, /10:14:58/)
  const selected = { transactionChoice: choices[0].choice }
  assert.deepEqual(visible(selected), [tx])
  const detail = { mode: "DETAIL" }
  await assert.rejects(invoke(tx, detail, { transactionChoice: old }), { code: "TOOL_DENIED" })
  await assert.rejects(invoke(tx, detail, selected, "other"), { code: "TOOL_DENIED" })
  await assert.rejects(invoke(tx, { ...detail, event_id: "e2" }, selected), { code: "INVALID_TOOL_ARGS" })
  await assert.rejects(invoke(tx, { ...detail, card_last4: "9999" }, selected), { code: "TOOL_DENIED" })
  assert.equal(calls.length, 7)
  await invoke(tx, detail, selected)
  assert.deepEqual(calls[7].args, { mode: "DETAIL", session_id: "exp_private", event_id: "e1", card_last4: "0123" })
  assert.equal(cc.view(customer).phase, "detail")
  await assert.rejects(invoke(tx, detail, selected), { code: "TOOL_DENIED" })
  await invoke("compare_transaction_amount")
  assert.equal(calls[8].args.event_id, "e1")
  await assert.rejects(invoke(handoff), { code: "TOOL_DENIED" })
  await invoke(handoff, { reason: "ACCOUNTING_EXCEPTION" }, { approvedAction: handoff })
  assert.equal(calls[9].args.event_id, "e1")
  assert.equal(cc.view(customer).phase, "handoff")
  assert.deepEqual(visible(), [])
  const state = new Sop06()
  state.accept("identify_customer", {}, { status: "LIMIT_REACHED" })
  assert.equal(state.view().phase, "blocked")
  assert.throws(() => state.accept(tx, search, { mode: "SEARCH", matches: [match, match] }), { code: "MCP_PROTOCOL" })
  // 客服回复要区分交易状态和账务状态，不能从 FAILED 推断未扣款。
  const reply = async (data: object) => {
    const result = await mockModel([
      { type: "user", text: "确认" },
      { type: "tool_call", name: tx, callId: "d", args: detail },
      { type: "tool_result", name: tx, callId: "d", value: JSON.stringify({ data: { ...match, mode: "DETAIL", ...data } }) },
    ], [])
    assert(result.type === "answer")
    return result.text
  }
  assert.match(await reply({ status: "FAILED", debit_status: "NOT_DEBITED",
    failure_analysis: { cause_confirmed: true, reason: "终端响应超时。" } }), /终端响应超时。记录显示未扣款/)
  assert.match(await reply({ status: "FAILED", debit_status: "DEBITED", debited_amount_minor: 235000, reversed_amount_minor: 0,
    failure_analysis: { conclusion: "ACCOUNTING_EXCEPTION" } }), /已扣 235,000 IDR，冲正金额为 0 IDR。需要人工核查对账/)
  assert.doesNotMatch(await reply({ status: "PENDING", debit_status: "PENDING" }), /失败|未扣款|undefined|null/)
  assert.match(await reply({ status: "REVERSED", debit_status: "REVERSED",
    debited_amount_minor: 3000, reversed_amount_minor: 3000 }), /冲正金额为 3,000 IDR/)
  console.log("SOP06 测试通过，覆盖授权、核验隐私、确认归属、失效、重放、额度及转人工")
}
test().catch(error => { console.error(error); process.exitCode = 1 })
