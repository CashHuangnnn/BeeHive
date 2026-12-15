import type { Completion } from "./deepseek"
import { AgentError } from "./errors"

export type ProviderEvent =
  | { type: "delta"; field: "reasoning" | "text"; value: string }
  | { type: "usage"; input: number; output: number; reasoning: number; requestId?: string }

export type StreamOptions = {
  thinking: boolean
  signal?: AbortSignal
  emit: (event: ProviderEvent) => void
}

// HTTPS 分片和 SSE 行没有一一对应关系。先拼完整行，再合并工具调用片段。
export async function readStream(
  chunks: AsyncIterable<string>,
  emit: StreamOptions["emit"],
): Promise<Completion> {
  const choice: Completion["choices"][number] = { finish_reason: "", message: { content: "" } }
  const message = choice.message
  let pending = ""
  for await (const chunk of chunks) {
    const lines = (pending + chunk).split("\n")
    pending = lines.pop()!
    for (const line of lines) {
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (data === "[DONE]") {
        if (!choice.finish_reason) throw new AgentError("STREAM_INTERRUPTED", "模型流缺少结束标记")
        return { choices: [choice] }
      }
      if (!data) continue
      const frame = JSON.parse(data)
      if (frame.error) throw new AgentError("STREAM_INTERRUPTED", "模型服务中断了本次请求")
      const part = frame.choices?.[0]
      if (part?.finish_reason) choice.finish_reason = part.finish_reason
      const delta = part?.delta
      if (delta?.reasoning_content) {
        message.reasoning_content = (message.reasoning_content ?? "") + delta.reasoning_content
        emit({ type: "delta", field: "reasoning", value: delta.reasoning_content })
      }
      if (delta?.content) {
        message.content += delta.content
        emit({ type: "delta", field: "text", value: delta.content })
      }
      for (const fragment of delta?.tool_calls ?? []) {
        if (fragment.index !== 0) throw new Error("当前每一步只支持一个工具调用")
        const calls = (message.tool_calls ??= [{ id: "", type: "", function: { name: "", arguments: "" } }])
        const call = calls[0]
        call.id += fragment.id ?? ""
        call.type = fragment.type ?? call.type
        call.function.name += fragment.function?.name ?? ""
        const args = fragment.function?.arguments
        if (args !== undefined && typeof args !== "string") {
          throw new AgentError("INVALID_TOOL_ARGS", "工具参数分片必须是字符串")
        }
        call.function.arguments += args ?? ""
      }
      if (frame.usage) {
        emit({
          type: "usage",
          input: frame.usage.prompt_tokens,
          output: frame.usage.completion_tokens,
          reasoning: frame.usage.completion_tokens_details?.reasoning_tokens ?? 0,
          requestId: frame.id,
        })
      }
    }
  }
  throw new AgentError("STREAM_INTERRUPTED", "模型响应中断，请重试")
}
