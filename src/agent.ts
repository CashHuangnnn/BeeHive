import type { Model } from "./loop"
import { calendarTools } from "./calendar"

const cities = new Map([
  ["北京", "Asia/Shanghai"], ["上海", "Asia/Shanghai"], ["纽约", "America/New_York"],
  ["伦敦", "Europe/London"], ["东京", "Asia/Tokyo"],
])

// 模拟模型只生成调用请求，和在线模型走相同的参数校验及执行流程。
export const mockModel: Model = async (history, available) => {
  const last = history[history.length - 1]
  if (last.type === "tool_result") {
    const call = history[history.length - 2]
    const args = call?.type === "tool_call" ? call.args : undefined
    if (last.name === "identify_customer") {
      const status = JSON.parse(last.value).data.status
      return { type: "answer", text: status === "IDENTIFIED" ? "已识别测试客户。查询卡片前仍需完成身份核验。" : "识别结果为 " + status }
    }
    if (last.name === "get_card_info") return { type: "answer", text: "查询完成，请在执行轨迹中查看模拟数据。" }
    if (last.name === "get_weekday") return { type: "answer", text: `${args?.date} 是${last.value}。` }
    const label = args?.timeZone ? `${args.timeZone} 的当前时间` : "本机时间"
    return { type: "answer", text: `${label}是 ${last.value}。` }
  }
  const text = last.type === "user" ? last.text : ""
  const callId = "mock_" + history.length
  // 明确的演示口令。模拟模型不会自动发送短信或发起转人工。
  if (text === "识别测试客户" || text === "查询测试卡片") {
    const name = text === "识别测试客户" ? "identify_customer" : "get_card_info"
    if (!available.some(tool => tool.name === name)) return { type: "answer", text: "请先在工具面板启用 " + name }
    return { type: "tool_call", name, callId, args: name === "identify_customer" ? { language: "zh" } : {} }
  }
  if (/星期几|周几|礼拜几/.test(text)) {
    if (!available.some(tool => tool.name === "get_weekday")) return { type: "answer", text: "请先启用星期查询工具。" }
    const date = text.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0]
    if (!date) return { type: "answer", text: "请提供日期，例如 2026-01-15 是星期几？" }
    return { type: "tool_call", name: "get_weekday", callId, args: { date } }
  }
  if (/几点|时间/.test(text)) {
    if (!available.some(tool => tool.name === "get_time")) return { type: "answer", text: "请先启用时钟工具。" }
    const zone = text.match(/\b(?:[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+|UTC)\b/)?.[0]
    const timeZone = zone ?? Array.from(cities).find(([city]) => text.includes(city))?.[1]
    return { type: "tool_call", name: "get_time", callId, args: timeZone ? { timeZone } : {} }
  }
  return { type: "answer", text: "你好！你可以问我上海现在几点，或 2026-01-15 是星期几。" }
}

export const tools = calendarTools()
