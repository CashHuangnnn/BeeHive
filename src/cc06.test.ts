import { strict as assert } from "assert"
import { Cc06 } from "./cc06"
import { mockModel, tools } from "./agent"
import { runTurn } from "./loop"
import { describeTools, executeTool, type ToolArgs, type ToolInfo } from "./tools"

async function test() {
  const recorded: ToolArgs[] = []
  const idNumber = "0000000000000001"
  const otp = "000012"
  const definitions: ToolInfo[] = ["identify_customer", "send_otp", "verify_otp", "get_card_info", "unexpected"].map(name => ({
    name, description: "untrusted",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        session_id: { type: "string" }, language: { enum: ["zh"] },
        id_number: { type: "string", pattern: "^[0-9]{16}$" }, otp: { type: "string", pattern: "^[0-9]{6}$" },
      },
      required: name === "identify_customer" ? ["id_number"] : name === "verify_otp" ? ["otp"] : [],
    },
  }))
  const cc = new Cc06(definitions, async (name, args) => {
    recorded.push(args)
    if (name === "identify_customer") {
      const data = { status: "IDENTIFIED", session_id: "exp_" + recorded.length, id_number: args.id_number }
      return { content: [{ type: "text", text: JSON.stringify({ status: "success", data }) }] }
    }
    if (name === "send_otp") return { structuredContent: { status: "success", data: { status: "SENT" } } }
    if (name === "verify_otp") return { structuredContent: { status: "success", data: { status: "VERIFIED", echo: otp } } }
    return { isError: true, structuredContent: { status: "error", error: { code: "AUTH_REQUIRED", message: otp } } }
  })
  const a = cc.bind(tools, "a", { idNumber })
  assert(!a.has("unexpected"))
  assert.doesNotMatch(JSON.stringify(describeTools(a)), /untrusted|session_id|id_number|"otp"/)
  const events: unknown[] = []
  const first = await runTurn("识别测试客户", mockModel, a, 4, { onEvent: e => events.push(e) })
  assert.deepEqual(recorded[0], { language: "zh", id_number: idNumber })
  const invoke = (chat: string, name: string, args = {}, inputs = {}) =>
    executeTool(cc.bind(tools, chat, inputs), { name, args, callId: "c" }, { step: 1 })
  await assert.rejects(invoke("b", "get_card_info"), { code: "CC06_IDENTIFY" })
  for (const args of [{ session_id: "exp_1" }, { id_number: idNumber }, { otp }]) {
    await assert.rejects(invoke("b", "identify_customer", args), { code: "INVALID_TOOL_ARGS" })
  }
  await assert.rejects(invoke("b", "identify_customer", {}, { idNumber: "123" }), { code: "CC06_INPUT" })
  const badCredential = await runTurn("识别测试客户", mockModel, cc.bind(tools, "b", { idNumber: "bad-secret" }))
  assert(badCredential[2].type === "tool_result" && badCredential[2].error?.action === "ask_user")
  assert.doesNotMatch(JSON.stringify(badCredential), /bad-secret/)
  assert.equal(recorded.length, 1)
  await invoke("b", "identify_customer", {}, { idNumber })
  await assert.rejects(invoke("a", "send_otp"), { code: "TOOL_DENIED" })
  await assert.rejects(invoke("a", "verify_otp", {}, { otp }), { code: "TOOL_DENIED" })
  await invoke("a", "send_otp", {}, { approvedAction: "send_otp" })
  const verify = await invoke("a", "verify_otp", {}, { otp })
  assert.deepEqual(recorded[3], { session_id: "exp_1", otp })
  // 浮点耗时里可能偶然出现 000012，只排除数字计时字段，仍检查所有工具数据。
  const visible = JSON.stringify({ events, first, verify }, (k, v) => k === "ms" && typeof v === "number" ? undefined : v)
  assert(!visible.includes(otp))
  assert.doesNotMatch(visible, /exp_|0000000000000001/)
  await assert.rejects(invoke("b", "get_card_info"), { code: "TOOL_DENIED" })
  await assert.rejects(invoke("a", "get_card_info"), { code: "MCP_TOOL", message: /AUTH_REQUIRED）$/ })
  assert.deepEqual(recorded[4], { session_id: "exp_1" })
  assert.equal(cc.view("a").phase, "blocked")
  assert.equal(cc.view("b").phase, "identified")
  console.log("CC06 测试通过，覆盖远程准入、宿主参数校验、脱敏、独立会话和业务拒绝")
}

test().catch(error => {
  console.error(error)
  process.exitCode = 1
})
