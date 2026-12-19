import { AgentError } from "./errors"

// 只向模型和页面公开固定文案。上游异常文本、堆栈、原始参数不进入错误结果。
const feedback = {
  FETCH_CAP: ["correct", "请求读取的页数超出剩余额度，整批未执行。请按当前额度重选最相关的来源，或直接回答。"],
  CALL_CAP: ["correct", "请求数量超过当前可用额度，整批未执行。请缩小请求范围，或直接回答。"],
  BATCH_SKIPPED: ["report", "同批其他请求超出额度，本项也未执行。"],
  FETCH_UNAVAILABLE: ["report", "本页正文读取失败。请保留其余来源，使用摘要时明确说明，勿声称已核对原文。"],
  SEARCH_UNAVAILABLE: ["report", "本次联网检索未成功，请稍后重试。没有可引用的搜索结果。"],
  SEARCH_LIMIT: ["report", "Exa 搜索服务已限流，请稍后再试。本次没有取得检索结果。"],
  INVALID_TOOL_ARGS: ["correct", "参数不符合工具声明。请根据原问题和 Schema 只修正失败的调用，缺少信息时询问用户，不要猜测。"],
  INVALID_DATE: ["ask_user", "日历中没有这个日期，请用户确认年月日。"],
  CC06_IDENTIFY: ["ask_user", "请在当前对话中先识别测试客户。仅在工具面板填写模拟证件号。"],
  CC06_INPUT: ["ask_user", "请用户在工具面板检查并填写本次模拟凭证，不要在聊天中收集。"],
  AUTH_REQUIRED: ["ask_user", "查询前需要完成身份核验。询问用户是否愿意继续，等待确认，不要自行发送验证码。"],
  AUTH_LEVEL_INSUFFICIENT: ["ask_user", "当前核验级别不足，请用户完成所需的身份核验。"],
  AUTH_FACTOR_REQUIRED: ["ask_user", "还需要完成身份核验，请用户确认下一步。"],
  NOT_FOUND: ["ask_user", "未找到匹配记录，请用户核对查询条件。"],
  INVALID_PARAM: ["correct", "查询条件不符合业务要求，请核对工具声明和用户提供的条件。"],
  MCP_TOOL: ["report", "业务服务拒绝了请求，请说明本次操作未获确认，勿自行重试。"],
  TOOL_TIMEOUT: ["report", "等待工具响应超时，无法确认结果。请告知用户，不要重试。"],
  TOOL_UNAVAILABLE: ["report", "工具暂时不可用，请说明哪些结果无法获取，不要重试。"],
  TOOL_FAILED: ["report", "本次查询失败，请保留其余结果并说明缺失的信息。"],
  OUTCOME_UNKNOWN: ["report", "无法确认操作是否已生效。请用户核对状态，不要重复提交。"],
} as const

type Code = keyof typeof feedback
export type ToolIssue = { code: Code; message: string; action: "correct" | "ask_user" | "report" }

export function issue(code: Code): ToolIssue {
  const [action, message] = feedback[code]
  return { code, message, action }
}

export function isTransient(err: unknown) {
  return err instanceof AgentError && (err.code === "MCP_TIMEOUT" ||
    (err.code === "MCP_HTTP" && (!err.upstreamStatus || [502, 503, 504].includes(err.upstreamStatus))))
}

// 未识别的异常、权限、配置、协议和会话一致性错误直接终止。可回传不代表可重试。
export function classify(err: unknown, readOnly: boolean): ToolIssue | undefined {
  if (!(err instanceof AgentError)) return readOnly ? issue("TOOL_FAILED") : undefined
  if (err.code === "INVALID_TOOL_ARGS") return issue(err.businessCode === "INVALID_DATE" ? "INVALID_DATE" : "INVALID_TOOL_ARGS")
  if (err.code === "CC06_IDENTIFY" || err.code === "CC06_INPUT") return issue(err.code)
  if (err.code === "SEARCH_UNAVAILABLE" || err.code === "SEARCH_LIMIT" || err.code === "FETCH_UNAVAILABLE") return issue(err.code)
  if (err.code === "TOOL_TIMEOUT") return issue(readOnly ? "TOOL_TIMEOUT" : "OUTCOME_UNKNOWN")
  if (isTransient(err) || (err.code === "MCP_HTTP" && err.upstreamStatus === 429)) {
    return issue(readOnly ? "TOOL_UNAVAILABLE" : "OUTCOME_UNKNOWN")
  }
  if (err.code === "MCP_TOOL") {
    switch (err.businessCode) {
      case "AUTH_REQUIRED":
      case "AUTH_LEVEL_INSUFFICIENT":
      case "AUTH_FACTOR_REQUIRED":
      case "NOT_FOUND":
        return issue(err.businessCode)
      case "INVALID_PARAM":
        if (readOnly) return issue("INVALID_PARAM")
    }
    return issue("MCP_TOOL")
  }
}

export function readIssue(raw: unknown): ToolIssue {
  if (typeof raw !== "string" || !Object.prototype.hasOwnProperty.call(feedback, raw)) {
    throw new Error("工具错误码无效")
  }
  return issue(raw as Code)
}

export type ToolResult = {
  type: "tool_result"
  name: string
  callId: string
  value: string
  error?: ToolIssue
}

export function failedResult(call: { name: string; callId: string }, error: ToolIssue): ToolResult {
  return { type: "tool_result", name: call.name, callId: call.callId, error, value: JSON.stringify({ success: false, error }) }
}
