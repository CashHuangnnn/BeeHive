import type { Model, Tool } from "./loop"

// 用两条规则代替模型 API，这样能单独观察循环如何运转。
export const mockModel: Model = async (history, available) => {
  const last = history[history.length - 1]
  if (last.type === "tool_result") {
    return { type: "answer", text: `本机时间是 ${last.value}。` }
  }
  if (last.type === "user" && /几点|时间/.test(last.text)) {
    if (!available.some((tool) => tool.name === "get_time"))
      return { type: "answer", text: "请先启用时钟工具。" }
    return { type: "tool_call", name: "get_time", callId: "mock_" + history.length }
  }
  return { type: "answer", text: "你好！你可以问我现在几点了。" }
}

export const tools = new Map<string, Tool>([
  [
    "get_time",
    {
      description: "读取用户电脑的当前本地时间，格式为 HH:mm:ss。用户问现在几点时使用。",
      run: async () => new Date().toLocaleTimeString("zh-CN", { hour12: false }),
    },
  ],
])
