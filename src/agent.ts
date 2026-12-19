import { callsOf, toolReply, type Message, type Model, type Reply } from "./loop"
import { calendarTools } from "./calendar"
import { displayAmount } from "./sop06"
import { formatSearchResults } from "./search"

const cities = new Map([
  ["北京", "Asia/Shanghai"], ["上海", "Asia/Shanghai"], ["纽约", "America/New_York"],
  ["洛杉矶", "America/Los_Angeles"], ["伦敦", "Europe/London"], ["东京", "Asia/Tokyo"],
])
const zonePattern = new RegExp([...cities.keys(), "[A-Za-z_]+(?:/[A-Za-z0-9_+-]+)+", "\\bUTC\\b"].join("|"), "g")

function mockResult(history: readonly Message[], callId: string): Reply {
  let index = history.length - 1
  while (history[index]?.type === "tool_result") index--
  const reply = history[index]
  if (reply?.type !== "tool_call" && reply?.type !== "tool_calls") throw new Error("缺少调用记录")
  const calls = callsOf(reply)
  const user = history[index - 1]
  const answers: string[] = []
  for (const [i, call] of calls.entries()) {
    const result = history[index + 1 + i]
    if (result?.type !== "tool_result" || result.callId !== call.callId) throw new Error("工具结果不匹配")
    if (result.error) {
      // 可复现的纠错：只调整原问题中已有日期的分隔符，不推测缺失的日期。
      const date = user?.type === "user" && user.text.match(/\b\d{4}\/\d{2}\/\d{2}\b/)?.[0]
      if (result.error.action === "correct" && call.name === "get_weekday" && date) {
        return { type: "tool_call", name: call.name, callId, args: { date: date.replace(/\//g, "-") } }
      }
      switch (result.error.code) {
        case "INVALID_DATE": answers.push("日历中没有这个日期，请确认年月日。"); break
        case "INVALID_TOOL_ARGS": answers.push(call.name === "web_search"
          ? "请输入 1 至 240 个字符的公开检索词，勿包含凭证或个人信息。" : "这个查询的参数无效，请检查日期或时区名。"); break
        case "CC06_INPUT": answers.push("请在工具面板检查本次模拟凭证的格式。"); break
        case "AUTH_REQUIRED": answers.push("查询卡片前还需要核验身份。要继续核验吗？"); break
        default: answers.push(result.error.message)
      }
    } else if (call.name === "web_search") {
      answers.push(formatSearchResults(result.value))
    } else if (call.name === "identify_customer") {
      const status = JSON.parse(result.value).data.status
      answers.push(status === "IDENTIFIED" ? "已识别测试客户。查询卡片前仍需完成身份核验。" : "识别结果为 " + status)
    } else if (call.name === "get_card_info") {
      answers.push("查询完成，请在执行轨迹中查看模拟数据。")
    } else if (["send_otp", "verify_otp", "backup_verification"].includes(call.name)) {
      const data = JSON.parse(result.value).data
      if (data.status === "VERIFIED") answers.push("核验已通过。启用 query_transactions 后，可以发送「查询 2026-11-05 的交易」。")
      else if (data.status === "SENT") answers.push("模拟短信已发送，请在工具面板填写验证码。")
      else if (data.question?.text) answers.push(data.question.text + " 请在工具面板提交答案。")
      else answers.push("核验状态为 " + data.status + "，请查看本轮提示。")
    } else if (call.name === "query_transactions") {
      const d = JSON.parse(result.value).data
      if (d.mode === "SEARCH") {
        answers.push(d.matches.length ? "本页找到 " + d.matches.length + " 笔记录，请按时间、商户和金额确认要查的交易。" : "没有找到匹配的交易，请核对日期。")
      } else {
        const analysis = d.failure_analysis
        const failed = d.status === "FAILED" || d.status === "DECLINED"
        const exception = analysis?.conclusion === "ACCOUNTING_EXCEPTION"
        const reason = exception ? "账务记录有异常。" :
          failed && analysis?.cause_confirmed && analysis.reason ? analysis.reason :
          failed ? "尚无法确认失败原因。" : ""
        const debit = displayAmount(d.debited_amount_minor, d.currency)
        const reversed = displayAmount(d.reversed_amount_minor, d.currency)
        const posting = d.debit_status === "NOT_DEBITED" ? "记录显示未扣款。" :
          d.debit_status === "PENDING" ? "扣账待确认。" :
          (d.debit_status === "DEBITED" || d.debit_status === "REVERSED") && debit && reversed
            ? "记录显示已扣 " + debit + "，冲正金额为 " + reversed + "。" : "请进一步核实扣账状态。"
        const review = exception || analysis?.requires_human_review || d.requires_human_review
        answers.push("交易状态为 " + (d.status || "未知") + "。" + reason + posting + (review ? "需要人工核查对账。" : ""))
      }
    } else if (call.name === "get_weekday") {
      answers.push(String(call.args?.date) + " 是" + result.value + "。")
    } else {
      const zone = call.args?.timeZone
      const city = [...cities].find(([, value]) => value === zone)?.[0]
      const label = zone ? (city ? city + "（" + zone + "）" : zone) + " 的当前时间" : "本机时间"
      answers.push(label + "是 " + result.value + "。")
    }
  }
  return { type: "answer", text: answers.join("\n\n") }
}

// 模拟模型只生成调用请求，和在线模型走相同的调度、校验、执行和回传流程。
export const mockModel: Model = async (history, available) => {
  const last = history[history.length - 1]
  const callId = "mock_" + history.length
  if (last.type === "tool_result") return mockResult(history, callId)
  const text = last.type === "user" ? last.text : ""
  const request = (name: string, args: Record<string, unknown> = {}): Reply =>
    available.some(t => t.name === name) ? { type: "tool_call", name, callId, args }
      : { type: "answer", text: "请检查工具面板的核验进度和工具选择。" }
  // 工作台默认提供联网工具。模拟模型只在明确要求搜索时才向 Exa 发送关键词。
  const searchPrefix = /^(?:请)?(?:帮我)?(?:联网(?:搜索|检索|查找|查)?|网上搜|搜一下|搜索|检索|调研|web search\b)(?:一下)?[：:\s]*/i
  if (searchPrefix.test(text)) {
    if (!available.some(tool => tool.name === "web_search")) {
      return { type: "answer", text: "请先开启侧栏「设置」中的「联网搜索」，并在不含客服资料的对话中检索。" }
    }
    const query = text.replace(searchPrefix, "").trim()
    return query ? request("web_search", { query }) : { type: "answer", text: "请输入要检索的公开关键词。" }
  }
  if (text === "发送模拟验证码") return request("send_otp")
  if (text.startsWith("已通过工具面板提交模拟验证码")) return request("verify_otp")
  if (text === "开始备用核验" || text.startsWith("已通过工具面板提交本题的备用核验答案")) return request("backup_verification")
  if (text.startsWith("已在面板确认交易")) return request("query_transactions", { mode: "DETAIL" })
  if (/交易|刷卡/.test(text)) {
    const date = text.match(/\d{4}-\d\d-\d\d/)?.[0]
    if (!date) return { type: "answer", text: "请提供查询日期，例如「查询 2026-11-05 的交易」。" }
    return request("query_transactions", { mode: "SEARCH", occurred_on: date })
  }
  if (text === "识别测试客户" || text === "查询测试卡片") {
    const name = text === "识别测试客户" ? "identify_customer" : "get_card_info"
    if (!available.some(tool => tool.name === name)) return { type: "answer", text: "请先在工具面板启用 " + name }
    return { type: "tool_call", name, callId, args: name === "identify_customer" ? { language: "zh" } : {} }
  }
  if (/星期几|周几|礼拜几/.test(text)) {
    if (!available.some(tool => tool.name === "get_weekday")) return { type: "answer", text: "请先启用星期查询工具。" }
    const date = text.match(/\b\d{4}[-/]\d{2}[-/]\d{2}\b/)?.[0]
    if (!date) return { type: "answer", text: "请提供日期，例如 2026-01-15 是星期几？" }
    return { type: "tool_call", name: "get_weekday", callId, args: { date } }
  }
  if (/几点|时间/.test(text)) {
    if (!available.some(tool => tool.name === "get_time")) return { type: "answer", text: "请先启用时钟工具。" }
    const zones = (text.match(zonePattern) ?? []).map(name => cities.get(name) ?? name)
    if (!zones.length) return { type: "tool_call", name: "get_time", callId, args: {} }
    return toolReply(zones.map((timeZone, i) => ({
      name: "get_time", callId: i ? callId + "_" + i : callId, args: { timeZone },
    })))
  }
  return { type: "answer", text: "你好！你可以问我洛杉矶和纽约现在几点，或 2026-01-15 是星期几。" }
}

export const tools = calendarTools()
