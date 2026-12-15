import { callsOf, toolReply, type Message, type Model, type Reply } from "./loop"
import { calendarTools } from "./calendar"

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
        case "INVALID_TOOL_ARGS": answers.push("这个查询的参数无效，请检查日期或时区名。"); break
        case "CC06_INPUT": answers.push("请在工具面板检查本次模拟凭证的格式。"); break
        case "AUTH_REQUIRED": answers.push("查询卡片前还需要核验身份。要继续核验吗？"); break
        default: answers.push(result.error.message)
      }
    } else if (call.name === "identify_customer") {
      const status = JSON.parse(result.value).data.status
      answers.push(status === "IDENTIFIED" ? "已识别测试客户。查询卡片前仍需完成身份核验。" : "识别结果为 " + status)
    } else if (call.name === "get_card_info") {
      answers.push("查询完成，请在执行轨迹中查看模拟数据。")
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
