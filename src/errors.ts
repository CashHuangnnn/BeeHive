// code 用于排障，message 用于界面。日志不复制可能包含输入数据的 message。
type ErrorCode =
  | "MODEL_HTTP" | "MODEL_TIMEOUT" | "MODEL_CONFIG" | "MODEL_INCOMPLETE"
  | "STREAM_INTERRUPTED" | "TOOL_DENIED" | "INVALID_TOOL_ARGS" | "STEP_LIMIT"
  | "MCP_CONFIG" | "MCP_HTTP" | "MCP_TIMEOUT" | "MCP_PROTOCOL" | "MCP_TOOL" | "CC06_SESSION"
  | "MODEL_PROTOCOL" | "TOOL_LIMIT" | "TOOL_REPEAT" | "TOOL_TIMEOUT" | "TOOL_FAILED"
  | "TURN_TIMEOUT" | "CANCELLED" | "CC06_INPUT" | "CC06_IDENTIFY"

export class AgentError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly upstreamStatus?: number, readonly businessCode?: string) {
    super(message)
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
