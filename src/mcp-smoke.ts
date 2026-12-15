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
    try {
      await runTurn("查询测试卡片", mockModel, selected, 4, { prior: key === chat ? prior : [] })
    } catch (err) {
      if (err instanceof AgentError) {
        if (key === chat && err.code === "MCP_TOOL" && /AUTH_(REQUIRED|LEVEL_INSUFFICIENT|FACTOR_REQUIRED)/.test(err.message)) {
          console.log("对话 A · get_card_info → " + err.message + "，会话已复用")
          continue
        }
        if (key !== chat && err.code === "CC06_SESSION") {
          console.log("对话 B · 无业务会话，已在发起请求前拦截")
          continue
        }
      }
      throw err
    }
    throw new AgentError("MCP_TOOL", "前置核验检查结果不符合预期")
  }
}

smoke().catch(err => {
  console.error(err instanceof AgentError ? err.code + " " + err.message : "试跑失败，请检查合成样例和本机配置")
  process.exitCode = 1
})
