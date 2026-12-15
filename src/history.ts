import { toolReply, type Message } from "./loop"
import { failedResult, readIssue } from "./recovery"
import { checkBatch, MAX_BATCH, validateArgs, type ToolCall, type ToolRegistry } from "./tools"

function invalid(): never {
  throw new Error("历史消息或工具调用配对无效，请新建对话")
}

function readCall(raw: unknown, registry: ToolRegistry): ToolCall {
  if (!raw || typeof raw !== "object") return invalid()
  const { name, callId, args, invalidArgs } = raw as Record<string, unknown>
  if (typeof name !== "string" || typeof callId !== "string") return invalid()
  const tool = registry.get(name)
  if (!tool) return invalid()
  if (invalidArgs === true) {
    // 参数错误只回放空占位符，且下一条对应结果必须标记为校验失败。
    if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length) return invalid()
    return { name, callId, args: {}, invalidArgs: true }
  }
  return { name, callId, args: validateArgs(tool, args) }
}

// 历史只用于组装模型上下文，不执行工具，也不恢复任何身份或权限。
export function parseHistory(raw: unknown, registry: ToolRegistry): Message[] {
  if (!Array.isArray(raw) || raw.length > 120) throw new Error("对话过长，请新建对话")
  const result: Message[] = []
  let expectingUser = true
  const pending: ToolCall[] = []
  for (const m of raw) {
    if (pending.length) {
      const call = pending.shift()!
      if (m?.type !== "tool_result" || m.name !== call.name || m.callId !== call.callId || typeof m.value !== "string") return invalid()
      if (m.error !== undefined) {
        const issue = readIssue(m.error?.code)
        if (call.invalidArgs && !["INVALID_TOOL_ARGS", "INVALID_DATE"].includes(issue.code)) return invalid()
        const canonical = failedResult(call, issue)
        if (canonical.value !== m.value) return invalid()
        result.push(canonical)
      } else {
        if (call.invalidArgs) return invalid()
        result.push({ type: "tool_result", name: call.name, callId: call.callId, value: m.value })
      }
    } else if (expectingUser) {
      if (m?.type !== "user" || typeof m.text !== "string") return invalid()
      result.push({ type: "user", text: m.text })
      expectingUser = false
    } else {
      const extra = typeof m?.reasoning === "string" ? { reasoning: m.reasoning } : {}
      if (m?.type === "answer" && typeof m.text === "string") {
        result.push({ type: "answer", text: m.text, ...extra })
        expectingUser = true
      } else if (m?.type === "tool_call" || m?.type === "tool_calls") {
        const items: unknown[] = m.type === "tool_call" ? [m] : m.calls
        if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH) return invalid()
        const calls = items.map(item => readCall(item, registry))
        checkBatch(calls)
        pending.push(...calls)
        result.push(toolReply(calls, { ...extra, ...(typeof m.text === "string" ? { text: m.text } : {}) }))
      } else return invalid()
    }
  }
  if (!expectingUser || pending.length) return invalid()
  return result
}
