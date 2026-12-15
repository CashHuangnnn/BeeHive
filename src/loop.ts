import { performance } from "perf_hooks"
import { AgentError } from "./errors"
import { describeTools, executeTool, type ToolCall, type ToolEvent, type ToolInfo, type ToolRegistry } from "./tools"
export type { Tool } from "./tools"

// 第一版每一步只允许模型选择一个动作。
export type Reply =
  | { type: "answer"; text: string; reasoning?: string }
  | ({ type: "tool_call"; reasoning?: string; text?: string } & ToolCall)

export type Message =
  | { type: "user"; text: string }
  | Reply
  | { type: "tool_result"; name: string; callId: string; value: string }

export type Model = (history: readonly Message[], tools: readonly ToolInfo[]) => Promise<Reply>

export type LoopEvent =
  | { type: "model_start"; step: number; messages: number; tools: string[] }
  | { type: "model_end"; step: number; ms: number; action: Reply["type"] }
  | ToolEvent

type TurnOptions = {
  prior?: readonly Message[]
  onEvent?: (event: LoopEvent) => void
  signal?: AbortSignal
}

export async function runTurn(
  question: string,
  model: Model,
  tools: ToolRegistry,
  maxSteps = 4,
  options: TurnOptions = {},
): Promise<Message[]> {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) {
    throw new RangeError("maxSteps 必须是正安全整数")
  }
  const { prior = [], onEvent, signal } = options
  const history: Message[] = [...prior, { type: "user", text: question }]
  const available = describeTools(tools)

  for (let step = 1; step <= maxSteps; step++) {
    if (signal?.aborted) throw new Error("已停止生成")
    const start = performance.now()
    onEvent?.({ type: "model_start", step, messages: history.length, tools: available.map((t) => t.name) })
    const reply = await model(history, available)
    if (signal?.aborted) throw new Error("已停止生成")
    onEvent?.({ type: "model_end", step, action: reply.type, ms: performance.now() - start })
    history.push(reply)
    if (reply.type === "answer") return history.slice(prior.length)

    // 工具结果还需要一次模型调用才能变成回答。最后一步不再启动工具。
    if (step === maxSteps) break
    const value = await executeTool(tools, reply, { step, signal, onEvent })
    // 下一步调用模型时，它就能看到这次工具返回的值。
    history.push({ type: "tool_result", name: reply.name, callId: reply.callId, value })
  }

  throw new AgentError("STEP_LIMIT", `达到步数上限（${maxSteps}），仍未得到最终回答`)
}
