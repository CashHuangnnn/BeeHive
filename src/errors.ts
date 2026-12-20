// code 用于排障，message 用于界面。日志不复制可能包含输入数据的 message。
type ErrorCode =
  | "CONTEXT_LIMIT" | "MODEL_CONTEXT_OVERFLOW"
  | "MODEL_HTTP" | "MODEL_TIMEOUT" | "MODEL_CONFIG" | "MODEL_INCOMPLETE"
  | "MODEL_STREAM_SIZE_LIMIT" | "MODEL_STREAM_LINE_LIMIT" | "MODEL_STREAM_EVENT_LIMIT"
  | "MODEL_PAYLOAD_LIMIT" | "MODEL_TOOL_ARGS_LIMIT" | "MODEL_HEADER_TIMEOUT" | "MODEL_NETWORK"
  | "MODEL_STREAM_IDLE" | "MODEL_STREAM_STALLED"
  | "STREAM_INTERRUPTED" | "TOOL_DENIED" | "INVALID_TOOL_ARGS" | "STEP_LIMIT"
  | "MCP_CONFIG" | "MCP_HTTP" | "MCP_TIMEOUT" | "MCP_PROTOCOL" | "MCP_TOOL" | "CC06_SESSION"
  | "MODEL_PROTOCOL" | "TOOL_LIMIT" | "TOOL_REPEAT" | "TOOL_TIMEOUT" | "TOOL_FAILED"
  | "TURN_TIMEOUT" | "CANCELLED" | "CC06_INPUT" | "CC06_IDENTIFY"
  | "SEARCH_UNAVAILABLE" | "SEARCH_LIMIT" | "FETCH_UNAVAILABLE" | "INVALID_ANSWER" | "RESEARCH_TIMEOUT" | "MODEL_LENGTH"

export class AgentError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly upstreamStatus?: number, readonly businessCode?: string, readonly retryAfterMs?: number) {
    super(message)
  }
}

export type BudgetReason = "source_cap" | "fetch_cap" | "batch_cap" | "turn_call_cap" | "protocol_batch_cap"
export type RejectionReason = BudgetReason | "tool_scope_conflict" | "empty_text" | "markup_in_text" | "markup_in_reasoning" | "tool_call_in_answer_only"

export class ModelRejection extends AgentError {
  constructor(code: "TOOL_LIMIT" | "INVALID_ANSWER", readonly reason: RejectionReason, message: string) {
    super(code, message)
  }
}

export function errorDetails(error: unknown) {
  // 只保留项目栈帧的位置，去掉异常文本、函数参数和机器的绝对路径。
  const stack: string[] = []
  if (error instanceof Error && typeof error.stack === "string") {
    // V8 的 stack 以完整异常信息开头，message 自身可能包含多行。
    const frames = error.stack.split("\n").slice(error.message.split("\n").length)
    for (const frame of frames) {
      const location = frame.match(/^\s+at .*[/\\](?:dist|src)[/\\]([\w.-]+\.[jt]s:\d+:\d+)\)?$/)?.[1]
      if (location) stack.push(location)
      if (stack.length === 6) break
    }
  }
  if (error instanceof AgentError) return { code: error.code, upstreamStatus: error.upstreamStatus, stack }
  const code = (error as NodeJS.ErrnoException | null)?.code
  const known = ["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "EADDRINUSE", "EACCES", "ENOENT"]
  if (code && known.includes(code)) return { code, stack }
  return { code: error instanceof SyntaxError ? "INVALID_JSON" : "UNEXPECTED", stack }
}
