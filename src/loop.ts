import { performance } from "perf_hooks"

// 第一版每一步只允许模型选择一个动作。
export type Reply =
  | { type: "answer"; text: string; reasoning?: string }
  | { type: "tool_call"; name: string; callId: string; reasoning?: string; text?: string }

export type Message =
  | { type: "user"; text: string }
  | Reply
  | { type: "tool_result"; name: string; callId: string; value: string }

type ToolInfo = { name: string; description: string }
export type Model = (history: readonly Message[], tools: readonly ToolInfo[]) => Promise<Reply>
export type Tool = { description: string; run: () => Promise<string> }

type LoopEvent =
  | { type: "model_start"; step: number; messages: number; tools: string[] }
  | { type: "model_end"; step: number; ms: number; action: Reply["type"] }
  | { type: "tool_start"; step: number; name: string; callId: string; args: object }
  | { type: "tool_end"; step: number; callId: string; value: string; ms: number }

type TurnOptions = {
  prior?: readonly Message[]
  onEvent?: (event: LoopEvent) => void
  signal?: AbortSignal
}

export async function runTurn(
  question: string,
  model: Model,
  tools: ReadonlyMap<string, Tool>,
  maxSteps = 4,
  options: TurnOptions = {},
): Promise<Message[]> {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) {
    throw new RangeError("maxSteps 必须是正安全整数")
  }
  const { prior = [], onEvent, signal } = options
  const history: Message[] = [...prior, { type: "user", text: question }]
  // 模型只收到名称和说明。执行函数留在本地。
  const available = Array.from(tools, ([name, tool]) => ({ name, description: tool.description }))

  for (let step = 1; step <= maxSteps; step++) {
    if (signal?.aborted) throw new Error("已停止生成")
    const start = performance.now()
    onEvent?.({ type: "model_start", step, messages: history.length, tools: available.map((t) => t.name) })
    const reply = await model(history, available)
    if (signal?.aborted) throw new Error("已停止生成")
    onEvent?.({ type: "model_end", step, action: reply.type, ms: performance.now() - start })
    history.push(reply)
    if (reply.type === "answer") return history.slice(prior.length)

    // 模型只能请求工具，实际能执行哪些工具由调用方决定。
    const tool = tools.get(reply.name)
    if (!tool) throw new Error(`未授权的工具：${reply.name}`)
    // 工具结果还需要一次模型调用才能变成回答。最后一步不再启动工具。
    if (step === maxSteps) break

    const toolStart = performance.now()
    onEvent?.({ type: "tool_start", step, name: reply.name, callId: reply.callId, args: {} })
    const value = await tool.run()
    onEvent?.({ type: "tool_end", step, callId: reply.callId, value, ms: performance.now() - toolStart })
    // 下一步调用模型时，它就能看到这次工具返回的值。
    history.push({ type: "tool_result", name: reply.name, callId: reply.callId, value })
  }

  throw new Error(`达到步数上限（${maxSteps}），仍未得到最终回答`)
}
