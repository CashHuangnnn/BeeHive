import { performance } from "perf_hooks"
import { cancelled, withDeadline } from "./deadline"
import { AgentError } from "./errors"
import type { ToolResult } from "./recovery"
import { TurnScheduler, turnLimits, type TurnLimits } from "./scheduler"
import { describeTools, type ToolCall, type ToolEvent, type ToolInfo, type ToolRegistry } from "./tools"
export type { Tool } from "./tools"

// 一个 assistant 消息对应一个模型步骤。保留单调用格式，兼容既有客户端和对话。
export type ToolReply = { reasoning?: string; text?: string } & (
  | ({ type: "tool_call" } & ToolCall)
  | { type: "tool_calls"; calls: ToolCall[] }
)
export type Reply = { type: "answer"; text: string; reasoning?: string } | ToolReply
export type Message = { type: "user"; text: string } | Reply | ToolResult

export function callsOf(reply: ToolReply): ToolCall[] {
  if (reply.type === "tool_calls") return reply.calls
  const { name, callId, args, invalidArgs } = reply
  return [{ name, callId, ...(args !== undefined ? { args } : {}), ...(invalidArgs ? { invalidArgs } : {}) }]
}

export function toolReply(calls: ToolCall[], extra: { text?: string; reasoning?: string } = {}): ToolReply {
  return calls.length === 1
    ? { type: "tool_call", ...calls[0], ...extra }
    : { type: "tool_calls", calls, ...extra }
}

export type Model = (history: readonly Message[], tools: readonly ToolInfo[], signal?: AbortSignal) => Promise<Reply>

export type LoopEvent =
  | { type: "model_start"; step: number; messages: number; tools: string[] }
  | { type: "model_end"; step: number; ms: number; action: Reply["type"]; count?: number }
  | ToolEvent

type TurnOptions = {
  prior?: readonly Message[]
  onEvent?: (event: LoopEvent) => void
  signal?: AbortSignal
  limits?: Partial<TurnLimits>
}

export async function runTurn(
  question: string,
  model: Model,
  tools: ToolRegistry,
  maxSteps = 4,
  options: TurnOptions = {},
): Promise<Message[]> {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw new RangeError("maxSteps 必须是正安全整数")
  const { prior = [], onEvent } = options
  const limits = turnLimits(options.limits)
  const history: Message[] = [...prior, { type: "user", text: question }]
  return withDeadline(options.signal, limits.timeoutMs, new AgentError("TURN_TIMEOUT", "本轮执行超时"), async signal => {
    const scheduler = new TurnScheduler(tools, limits, signal, onEvent)
    for (let step = 1; step <= maxSteps; step++) {
      if (signal.aborted) throw cancelled()
      const enabled: ToolRegistry = step === maxSteps ? new Map() : scheduler.available()
      const available = describeTools(enabled)
      const start = performance.now()
      onEvent?.({ type: "model_start", step, messages: history.length, tools: available.map(t => t.name) })
      const reply = await model(history, available, signal)
      if (signal.aborted) throw cancelled()
      onEvent?.({ type: "model_end", step, ms: performance.now() - start, action: reply.type,
        count: reply.type === "answer" ? 0 : reply.type === "tool_call" ? 1 : reply.calls.length })
      if (reply.type === "answer") return [...history.slice(prior.length), reply]
      // 工具结果还需要一次模型调用才能变成回答。最后一步不再启动工具。
      if (step === maxSteps) break
      const { calls, results } = await scheduler.run(callsOf(reply), step, enabled)
      const extra = { ...(reply.text !== undefined ? { text: reply.text } : {}),
        ...(reply.reasoning !== undefined ? { reasoning: reply.reasoning } : {}) }
      history.push(toolReply(calls, extra), ...results)
    }
    throw new AgentError("STEP_LIMIT", `达到步数上限（${maxSteps}），仍未得到最终回答`)
  })
}
