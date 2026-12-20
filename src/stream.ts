import { performance } from "perf_hooks"
import { TextDecoder } from "util"
import type { Completion } from "./chat-completions"
import type { Effort, ModelId } from "./models"
import { MAX_BATCH } from "./tools"
import { AgentError, ModelRejection } from "./errors"

export const MAX_RESPONSE_BYTES = 2_000_000 // 非流式 JSON
export const streamLimits = {
  wire: 16 * 1024 * 1024, line: 256 * 1024, event: 1024 * 1024,
  payload: 1024 * 1024, arguments: 64 * 1024, batch: 256 * 1024,
  headerMs: 30_000, idleMs: 45_000, progressMs: 90_000,
}

export type StreamStats = {
  bytes: number; frames: number; textBytes: number; reasoningBytes: number; toolBytes: number
  firstDeltaMs?: number; maxGapMs: number
}
export type ProviderEvent =
  | { type: "delta"; field: "reasoning" | "text"; value: string; attemptId?: number }
  | { type: "usage"; input: number; output: number; reasoning: number; cached?: number; requestId?: string }

export type StreamOptions = {
  model?: ModelId
  reasoningEffort?: Effort
  thinking: boolean
  maxTokens?: number
  signal?: AbortSignal
  emit: (event: ProviderEvent) => void
  reportStream?: (stats: StreamStats) => void
}

type Controls = {
  limits?: Partial<typeof streamLimits>
  started?: number
  reportStream?: StreamOptions["reportStream"]
  signal?: AbortSignal
  abort?: () => void
}
const malformed = (message: string) => new AgentError("MODEL_PROTOCOL", message)
const interrupted = () => new AgentError("STREAM_INTERRUPTED", "模型响应中断，未收到完整的结束标记")

// 原始字节先分行再解码。任何尚未闭合的行或事件都有独立上限，不保存已处理的 SSE 帧。
export async function readStream(
  chunks: AsyncIterable<string | Uint8Array>, emit: StreamOptions["emit"], controls: Controls = {},
): Promise<Completion> {
  const limits = { ...streamLimits, ...controls.limits }
  const choice: Completion["choices"][number] = { finish_reason: "", message: { content: "" } }
  const message = choice.message
  const stats: StreamStats = { bytes: 0, frames: 0, textBytes: 0, reasoningBytes: 0, toolBytes: 0, maxGapMs: 0 }
  const argBytes = new Array<number>(MAX_BATCH).fill(0)
  let batchBytes = 0
  const started = controls.started ?? performance.now()
  let active = performance.now(), progress = active
  function advance(delta: boolean) {
    const now = performance.now()
    stats.maxGapMs = Math.max(stats.maxGapMs, Math.round(now - progress))
    if (delta) stats.firstDeltaMs ??= Math.round(now - started)
    progress = now
  }
  function account(field: "textBytes" | "reasoningBytes" | "toolBytes", size: number) {
    stats[field] += size
    if (stats.textBytes + stats.reasoningBytes + stats.toolBytes > limits.payload) {
      throw new AgentError("MODEL_PAYLOAD_LIMIT", "模型正文、推理和工具内容合计超过容量")
    }
    if (size) advance(true)
  }
  function dispatch(data: string) {
    active = performance.now()
    if (data === "[DONE]") {
      if (!choice.finish_reason) throw interrupted()
      const calls = message.tool_calls ?? []
      for (const call of calls) {
        if (!call) throw malformed("工具调用索引不连续")
        if (choice.finish_reason === "tool_calls") {
          try { JSON.parse(call.function.arguments) } catch { throw malformed("工具参数不是完整的 JSON") }
        }
      }
      if (calls.length && choice.finish_reason === "stop") throw malformed("工具调用与结束原因不一致")
      return true
    }
    let frame
    try { frame = JSON.parse(data) } catch { throw malformed("模型流事件格式无效") }
    if (!frame || typeof frame !== "object" || Array.isArray(frame) || frame.error) throw malformed("模型返回异常流事件")
    if (!Array.isArray(frame.choices) || frame.choices.length > 1 || (!frame.choices.length && !frame.usage)) {
      throw malformed("模型流候选格式无效")
    }
    stats.frames++
    const part = frame.choices[0]
    if (frame.choices.length && (!part || typeof part !== "object" || Array.isArray(part) ||
      (part.index != null && part.index !== 0) || choice.finish_reason)) throw malformed("模型流候选序号或顺序无效")
    const delta = part?.delta
    if ((delta != null && (typeof delta !== "object" || Array.isArray(delta))) ||
        (delta?.reasoning_content != null && typeof delta.reasoning_content !== "string") ||
        (delta?.content != null && typeof delta.content !== "string")) throw malformed("模型文本分片格式无效")
    if (delta?.reasoning_content) {
      account("reasoningBytes", Buffer.byteLength(delta.reasoning_content))
      message.reasoning_content = (message.reasoning_content ?? "") + delta.reasoning_content
      emit({ type: "delta", field: "reasoning", value: delta.reasoning_content })
    }
    if (delta?.content) {
      account("textBytes", Buffer.byteLength(delta.content))
      message.content += delta.content
      emit({ type: "delta", field: "text", value: delta.content })
    }
    if (delta?.tool_calls != null && !Array.isArray(delta.tool_calls)) throw malformed("工具分片列表无效")
    for (const fragment of delta?.tool_calls ?? []) {
      const index = fragment?.index
      if (!Number.isSafeInteger(index) || index < 0) throw malformed("工具调用索引无效")
      if (index >= MAX_BATCH) throw new ModelRejection("TOOL_LIMIT", "protocol_batch_cap", "单步工具请求过多")
      const calls = (message.tool_calls ??= [])
      const call = (calls[index] ??= { id: "", type: "", function: { name: "", arguments: "" } })
      if ((fragment.type != null && fragment.type !== "function") ||
          (fragment.id != null && typeof fragment.id !== "string") ||
          (fragment.function != null && (typeof fragment.function !== "object" || Array.isArray(fragment.function))) ||
          (fragment.function?.name != null && typeof fragment.function.name !== "string")) throw malformed("工具调用分片无效")
      const args = fragment.function?.arguments
      if (args !== undefined && typeof args !== "string") throw new AgentError("INVALID_TOOL_ARGS", "工具参数分片必须是字符串")
      const n = Buffer.byteLength(args ?? "")
      argBytes[index] += n
      batchBytes += n
      if (argBytes[index] > limits.arguments || batchBytes > limits.batch) {
        throw new AgentError("MODEL_TOOL_ARGS_LIMIT", "工具参数超过单项或整批容量，未执行该批调用")
      }
      account("toolBytes", n + Buffer.byteLength(fragment.id ?? "") + Buffer.byteLength(fragment.function?.name ?? ""))
      call.id += fragment.id ?? ""
      call.type = fragment.type ?? call.type
      call.function.name += fragment.function?.name ?? ""
      call.function.arguments += args ?? ""
    }
    if (part?.finish_reason != null) {
      if (typeof part.finish_reason !== "string" || !part.finish_reason) throw malformed("模型结束原因无效")
      choice.finish_reason = part.finish_reason
      advance(false)
    }
    if (frame.usage) {
      const usage = frame.usage
      if ([usage.prompt_tokens, usage.completion_tokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
        emit({ type: "usage", input: usage.prompt_tokens, output: usage.completion_tokens,
          reasoning: usage.completion_tokens_details?.reasoning_tokens ?? 0,
          cached: usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens,
          requestId: typeof frame.id === "string" ? frame.id.slice(0, 256) : undefined })
      }
    }
    return false
  }

  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let first = true, cr = false, eventBytes = 0, lineBytes = 0
  let data: string[] = [], parts: Uint8Array[] = []
  function add(part: Uint8Array) {
    if (!part.length) return
    lineBytes += part.length
    if (lineBytes > limits.line) throw new AgentError("MODEL_STREAM_LINE_LIMIT", "模型流单行超过容量")
    if (eventBytes + lineBytes > limits.event) throw new AgentError("MODEL_STREAM_EVENT_LIMIT", "模型流单个事件超过容量")
    parts.push(part)
  }
  function line() {
    let value: string
    try { value = decoder.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts, lineBytes)) }
    catch { throw malformed("模型流包含无效 UTF-8") }
    if (first) value = value.replace(/^\uFEFF/, "")
    first = false
    eventBytes += lineBytes
    parts = []
    lineBytes = 0
    if (!value) {
      eventBytes = 0
      if (!data.length) return false
      const payload = data.join("\n")
      data = []
      return dispatch(payload)
    }
    if (value.startsWith(":")) active = performance.now()
    else if (value === "data" || value.startsWith("data:")) data.push(value.slice(5).replace(/^ /, ""))
    return false
  }

  const iterator = chunks[Symbol.asyncIterator]()
  const { signal } = controls
  function read() {
    const idle = active + limits.idleMs, stall = progress + limits.progressMs
    const wait = Math.min(idle, stall) - performance.now()
    const timeout = () => idle <= stall ? new AgentError("MODEL_STREAM_IDLE", "模型流长时间没有事件或心跳") :
      new AgentError("MODEL_STREAM_STALLED", "模型流长时间没有有效进展")
    if (signal?.aborted) throw new AgentError("CANCELLED", "已停止生成")
    if (wait <= 0) throw timeout()
    let cleanup: () => void
    return new Promise<IteratorResult<string | Uint8Array>>((resolve, reject) => {
      const cancel = () => reject(new AgentError("CANCELLED", "已停止生成"))
      const timer = setTimeout(() => reject(timeout()), Math.ceil(wait))
      signal?.addEventListener("abort", cancel, { once: true })
      cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", cancel)
      }
      iterator.next().then(resolve, err => reject(err instanceof AgentError ? err : interrupted()))
    }).finally(() => cleanup())
  }
  try {
    for (;;) {
      const next = await read()
      if (next.done) throw interrupted()
      const bytes = typeof next.value === "string" ? Buffer.from(next.value) : next.value
      stats.bytes += bytes.length
      if (stats.bytes > limits.wire) throw new AgentError("MODEL_STREAM_SIZE_LIMIT", "模型流累计传输量超过容量")
      let start = 0
      for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i]
        if (cr) {
          cr = false
          if (b === 10) { start = i + 1; continue }
        }
        if (b !== 10 && b !== 13) continue
        add(bytes.subarray(start, i))
        if (line()) return { choices: [choice] }
        cr = b === 13
        start = i + 1
      }
      add(bytes.subarray(start))
    }
  } catch (error) {
    controls.abort?.()
    if (error instanceof AgentError && error.code === "STREAM_INTERRUPTED" && message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        if (!call?.id || call.type !== "function" || !call.function.name) throw malformed("工具调用分片未完成")
        try { JSON.parse(call.function.arguments) } catch { throw malformed("工具参数未完整传输") }
      }
    }
    throw error
  } finally {
    advance(false)
    controls.reportStream?.(stats)
    void iterator.return?.().catch(() => {})
  }
}
