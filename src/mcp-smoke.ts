import { randomUUID } from "crypto"
import { readFileSync } from "fs"
import { resolve } from "path"
import { mockModel, tools } from "./agent"
import { loadCc06 } from "./cc06"
import { AgentError } from "./errors"
import { runTurn } from "./loop"
import { selectTools } from "./tools"

// 从相邻项目的合成数据示例读取，不从聊天、命令行参数或真实客户库取证件号。
function fixtureId() {
  const doc = resolve(__dirname, "../../BumbleBee/mcp/server/SOP06.md")
  const value = readFileSync(doc, "utf8").match(/"id_number"\s*:\s*"([0-9]{16})"/)?.[1]
  if (!value) throw new Error("fixture")
  return value
}

async function smoke() {
  const cc06 = await loadCc06()
  if (!cc06) throw new AgentError("MCP_CONFIG", "请先设置 CC06_MCP_CONFIG")
  const chat = randomUUID()
  const idNumber = fixtureId()
  const registry = cc06.bind(tools, chat, { idNumber })
  const remote = [...registry.keys()].filter(name => !tools.has(name))
  console.log("CC06 已注册 " + remote.length + " 个工具，另有本地工具 " + tools.size + " 个")
  console.log(remote.join(", "))
  const prior = await runTurn("识别测试客户", mockModel, selectTools(registry, ["identify_customer"]))
  const result = prior[2]
  if (result?.type !== "tool_result" || JSON.parse(result.value).data.status !== "IDENTIFIED" ||
      JSON.stringify(prior).includes("exp_") || JSON.stringify(prior).includes(idNumber)) {
    throw new AgentError("MCP_TOOL", "未确认合成客户识别成功或结果未脱敏")
  }
  console.log("对话 A · identify_customer → IDENTIFIED，未向模型返回业务会话 ID")
  for (const key of [chat, randomUUID()]) {
    const selected = selectTools(cc06.bind(tools, key), ["get_card_info"])
    const phase = cc06.view(key).phase
    if (phase !== (key === chat ? "identified" : "identify")) throw new AgentError("CC06_SESSION", "客户状态未正确隔离")
    let started = false
    try {
      await runTurn("查询测试卡片", async () => ({ type: "tool_call", name: "get_card_info", callId: "denied" }),
        selected, 4, { prior: key === chat ? prior : [], onEvent: e => { if (e.type === "tool_start") started = true } })
      throw new AgentError("MCP_TOOL", "未核验时调用意外通过")
    } catch (error) {
      if (started || !(error instanceof AgentError) || error.code !== "TOOL_DENIED") throw error
    }
    console.log(key === chat ? "对话 A · 已识别，未核验查卡请求在宿主拦截" : "对话 B · 未识别，未继承对话 A 的权限")
  }
}

smoke().catch(err => {
  console.error(err instanceof AgentError ? err.code + " " + err.message : "试跑失败，请检查合成样例和本机配置")
  process.exitCode = 1
})
