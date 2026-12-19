import { AgentError, ModelRejection, type BudgetReason } from "./errors"
import { failedResult, issue } from "./recovery"
import type { createWebSession } from "./search"
import { checkBatch, validateArgs, type ToolCall, type ToolRegistry } from "./tools"

export type WebEvidence = ReturnType<typeof createWebSession>
export type WebBudget = ReturnType<WebEvidence["budget"]>
type RequestBudget = WebBudget & { batchCapacity: number; remainingCalls: number }

export class BudgetRejection extends ModelRejection {
  constructor(readonly limit: BudgetReason, readonly recordable: boolean) {
    super("TOOL_LIMIT", limit, "本批请求超过可用额度，整批未执行")
  }
}

// 只对本轮已获准、参数合法的只读批次提供预算反馈。未超限的请求仍走调度器原有校验。
export function checkWebBatch(calls: ToolCall[], budget: RequestBudget, evidence: WebEvidence,
  authorized: ToolRegistry, enabled: ToolRegistry) {
  checkBatch(calls)
  const reason = !budget.remainingSources && calls.some(c => c.name === "web_search") ? "source_cap" :
    calls.filter(c => c.name === "web_fetch").length > budget.remainingFetches ? "fetch_cap" :
    calls.length > budget.remainingCalls ? "turn_call_cap" :
    calls.length > budget.batchCapacity ? "batch_cap" : undefined
  if (!reason) return

  let recordable = true
  for (const call of calls) {
    const tool = authorized.get(call.name)
    if (tool?.policy?.kind !== "read") throw new AgentError("TOOL_DENIED", "不允许对本批工具进行预算纠错")
    if (!enabled.has(call.name)) {
      const capped = (call.name === "web_search" && !budget.remainingSources) ||
        (call.name === "web_fetch" && !budget.remainingFetches)
      if (!capped || tool !== evidence.registry.get(call.name)) throw new AgentError("TOOL_DENIED", "当前阶段禁止调用")
      // 已从本步声明中移除的工具，只反馈固定额度说明，不写入调用历史。
      recordable = false
    }
    if (call.invalidArgs) throw new AgentError("INVALID_TOOL_ARGS", "工具参数格式不正确")
    const args = validateArgs(tool, call.args)
    tool.authorize?.(args)
  }
  throw new BudgetRejection(reason, recordable)
}

// 整批拒绝没有执行尝试，不能写入单项失败缓存，否则重选原批中的页面会被当作重复失败。
export function skippedResults(calls: ToolCall[], reason: BudgetReason) {
  return calls.map(call => {
    if (reason !== "fetch_cap") return failedResult(call, issue("CALL_CAP"))
    return failedResult(call, issue(call.name === "web_fetch" ? "FETCH_CAP" : "BATCH_SKIPPED"))
  })
}

export function budgetNotice(reason: BudgetReason) {
  const why = {
    source_cap: "请求继续搜索会超出本轮来源上限。",
    fetch_cap: "请求读取的正文页数超出剩余额度。",
    batch_cap: "单步请求过多。",
    turn_call_cap: "请求数超出本轮剩余调用额度。",
    protocol_batch_cap: "单步请求超出协议上限。",
  }
  return "上批请求全部未执行。" + why[reason]
}
