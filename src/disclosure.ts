import { AgentError, ModelRejection } from "./errors"
import { isHistoryTool } from "./history-tools"
import type { ToolResult } from "./recovery"
import { checkBatch, validateArgs, type ToolCall, type ToolRegistry } from "./tools"

export const isWebTool = (name: string) => name === "web_search" || name === "web_fetch"
export type Disclosure = "public" | "local" | "history" | "history_unavailable"
export type DisclosurePlan = { scope: Disclosure; directRead: boolean }

// 只用本轮用户原文选择候选集。旧对话、网页、工具返回值和模型自述都不能切换范围。
const historyPatterns = [
  /^\/history(?:\s|$)|\b(?:search_history|read_history|get_context_summary)\b/i,
  /(?:其他|其它|别的|另一个|之前|上次|上个|上一[轮次]|上一段|以前|过去|旧|当前|本|这段|我们的|我的)的?(?:对话|聊天|会话)/,
  /(?:查|看|翻|搜|找|读|回顾|回忆|回溯|总结|提取|我的|我们的).{0,10}(?:(?:聊天|对话|会话)(?:记录|历史|摘要)|历史(?:对话|会话|聊天)|上下文摘要)/,
  /^(?:(?:聊天|对话|会话)(?:记录|历史|摘要)|历史(?:对话|会话|聊天)|上下文摘要)$/,
  /(?:昨晚|昨天|前天|上周|上回|那天).{0,8}(?:咱俩|咱们|我们|我俩|你我|你说|我说|我问|提到|聊的|定的|约好)/,
  /(?:记得我|我们(?:上次|之前|刚才|以前)|我(?:上次|之前|刚才|以前).{0,12}(?:提|说|聊|问|告诉|发|让))/,
  /(?:上次|之前|刚才|以前|上一轮)(?:我|你|咱们|(?:说|聊|讨论|提到|约定|定下)(?:过|的|了))/,
  /\b(?:previous|last|past|earlier|other|our|my)\s+(?:chats?|conversations?|sessions?)\b/i,
  /\b(?:(?:check|search|read|find|my|our)\s+(?:the\s+)?(?:chat|conversation|session)\s+(?:history|summary)|(?:I|we|you)\s+(?:said|discussed|mentioned|agreed|talked about)\s+(?:before|earlier|last time))\b/i,
]

export function planDisclosure(question: string, authorized: ToolRegistry): DisclosurePlan | undefined {
  const history = [...authorized.keys()].some(isHistoryTool)
  // 同名第三方操作不能套用内置只读工具的自动纠正流程，仍使用执行层的严格隔离。
  for (const [name, tool] of authorized) {
    if ((isHistoryTool(name) || isWebTool(name)) && tool.policy?.kind !== "read") return
  }
  const web = authorized.has("web_search")
  // 明确的拒绝优先于正向触发词。禁用历史不等于允许转发私人问题。
  const denyHistory = /(?:不要|别|禁止|不用|无需|不许|不准|不想|不需要)[^，。；、,;!?！？\n]{0,8}(?:旧对话|历史|聊天记录|之前的对话|会话记录|记忆)|(?:do not|don['’]t|never)[^,;.!?\n]{0,18}(?:history|past chats|previous conversations)/i.test(question)
  const denyWeb = /(?:不要|别|禁止|不用|无需|不许|不准|不想|不需要)[^，。；、,;!?！？\n]{0,5}(?:联网|上网|搜网|网络搜索|网上查)|(?:do not|don['’]t|never)[^,;.!?\n]{0,12}(?:browse|search the web)/i.test(question)
  const publicOnly = /(?:联网|上网|网上|公开资料|公开文档|search the web)/i.test(question)
  if (denyHistory) return { scope: publicOnly && web && !denyWeb ? "public" : "local", directRead: false }
  if (!historyPatterns.some(pattern => pattern.test(question))) {
    if (!history && !web) return
    return { scope: web && !denyWeb ? "public" : "local", directRead: false }
  }
  return {
    scope: history ? "history" : "history_unavailable",
    directRead: /(?:\bseq\b|序号)\s*[:=：#]?\s*\d+|\bread_history\b/i.test(question) ||
      !(authorized.has("search_history") || authorized.has("get_context_summary")),
  }
}

// 只根据带来源的成功回执推进阶段。授权、别名有效性和分页参数仍由工具检查。
export function hasHistorySource(result: ToolResult) {
  if (result.error || (result.name !== "search_history" && result.name !== "get_context_summary")) return false
  try {
    const data = JSON.parse(result.value)
    return result.name === "search_history"
      ? Array.isArray(data?.matches) && data.matches.some((m: { seq?: number }) => Number.isSafeInteger(m?.seq))
      : Number.isSafeInteger(data?.source?.first)
  } catch { return false }
}

export function disclosedTools(available: ToolRegistry, plan: DisclosurePlan | undefined, hasSource: boolean) {
  const visible = new Map(available)
  if (!plan) return visible
  for (const name of visible.keys()) {
    if (isWebTool(name) && plan.scope !== "public") visible.delete(name)
    if (isHistoryTool(name) && plan.scope !== "history") visible.delete(name)
  }
  if (!hasSource && !plan.directRead) visible.delete("read_history")
  return visible
}

// 只纠正已授权、参数有效、被本步披露策略隐藏的只读请求。整批丢弃，不回放参数。
export function rejectScopeConflict(calls: ToolCall[], available: ToolRegistry, visible: ToolRegistry, mixedSearch = false) {
  if (!mixedSearch && !calls.some(c => available.has(c.name) && !visible.has(c.name))) return
  checkBatch(calls)
  for (const call of calls) {
    const tool = available.get(call.name)
    if (tool?.policy?.kind !== "read") throw new AgentError("TOOL_DENIED", "本批工具未获准执行")
    if (call.invalidArgs) throw new AgentError("INVALID_TOOL_ARGS", "工具参数格式不正确")
    const args = validateArgs(tool, call.args)
    tool.authorize?.(args)
  }
  throw new ModelRejection("INVALID_ANSWER", "tool_scope_conflict", "模型请求了当前步骤未提供的工具，本批未执行")
}
