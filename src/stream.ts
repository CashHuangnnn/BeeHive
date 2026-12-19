import type { Completion } from "./deepseek"
import type { Effort, ModelId } from "./models"
import { MAX_BATCH } from "./tools"
import { AgentError, ModelRejection } from "./errors"

export const MAX_RESPONSE_BYTES = 2_000_000

export type ProviderEvent =
  | { type: "delta"; field: "reasoning" | "text"; value: string }
  | { type: "usage"; input: number; output: number; reasoning: number; cached?: number; requestId?: string }

export type StreamOptions = {
  model?: ModelId
  reasoningEffort?: Effort
  thinking: boolean
  maxTokens?: number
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
  let bytes = 0
  for await (const chunk of chunks) {
    bytes += Buffer.byteLength(chunk)
    if (bytes > MAX_RESPONSE_BYTES) throw new AgentError("MODEL_PROTOCOL", "模型响应超过大小限制")
    const lines = (pending + chunk).split("\n")
    pending = lines.pop()!
    for (const line of lines) {
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (data === "[DONE]") {
        if (!choice.finish_reason) throw new AgentError("STREAM_INTERRUPTED", "模型流缺少结束标记")
        // 分片可以乱序到达，完成后索引必须从 0 连续排列。
        const calls = message.tool_calls ?? []
        for (const call of calls) if (!call) throw new AgentError("MODEL_PROTOCOL", "工具调用索引不连续")
        return { choices: [choice] }
      }
      if (!data) continue
      let frame
      try { frame = JSON.parse(data) } catch {
        throw new AgentError("MODEL_PROTOCOL", "模型流事件格式无效")
      }
      if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
        throw new AgentError("MODEL_PROTOCOL", "模型流事件格式无效")
      }
      if (frame.error) throw new AgentError("STREAM_INTERRUPTED", "模型服务中断了本次请求")
      const part = frame.choices?.[0]
      if (part?.finish_reason) choice.finish_reason = part.finish_reason
      const delta = part?.delta
      if ((delta?.reasoning_content != null && typeof delta.reasoning_content !== "string") ||
          (delta?.content != null && typeof delta.content !== "string")) {
        throw new AgentError("MODEL_PROTOCOL", "模型文本分片格式无效")
      }
      if (delta?.reasoning_content) {
        message.reasoning_content = (message.reasoning_content ?? "") + delta.reasoning_content
        emit({ type: "delta", field: "reasoning", value: delta.reasoning_content })
      }
      if (delta?.content) {
        message.content += delta.content
        emit({ type: "delta", field: "text", value: delta.content })
      }
      if (delta?.tool_calls != null && !Array.isArray(delta.tool_calls)) {
        throw new AgentError("MODEL_PROTOCOL", "工具分片列表无效")
      }
      for (const fragment of delta?.tool_calls ?? []) {
        const index = fragment?.index
        if (!Number.isSafeInteger(index) || index < 0) throw new AgentError("MODEL_PROTOCOL", "工具调用索引无效")
        if (index >= MAX_BATCH) throw new ModelRejection("TOOL_LIMIT", "protocol_batch_cap", "单步工具请求过多")
        const calls: NonNullable<typeof message.tool_calls> = (message.tool_calls ??= [])
        const call = (calls[index] ??= { id: "", type: "", function: { name: "", arguments: "" } })
        if ((fragment.type != null && fragment.type !== "function") ||
            (fragment.id != null && typeof fragment.id !== "string") ||
            (fragment.function?.name != null && typeof fragment.function.name !== "string")) {
          throw new AgentError("MODEL_PROTOCOL", "工具调用分片无效")
        }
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
          cached: frame.usage.prompt_cache_hit_tokens ?? frame.usage.prompt_tokens_details?.cached_tokens,
          requestId: frame.id,
        })
      }
    }
  }
  throw new AgentError("STREAM_INTERRUPTED", "模型响应中断，请重试")
}
