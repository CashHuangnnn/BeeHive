import { request } from "https"
import type { IncomingMessage } from "http"
import { MAX_RESPONSE_BYTES, readStream, type StreamOptions } from "./stream"
import { callsOf, toolReply, type Message, type Model, type Reply } from "./loop"
import { AgentError } from "./errors"
import { checkBatch, MAX_BATCH, type ToolCall } from "./tools"

// BeeHive 的历史记录 → DeepSeek Chat Completions 的消息。
function toMessage(message: Message, thinking: boolean) {
  const extra =
    thinking && message.type !== "user" && message.type !== "tool_result"
      ? { reasoning_content: message.reasoning ?? "" }
      : {}
  switch (message.type) {
    case "user":
      return { role: "user", content: message.text }
    case "answer":
      return { role: "assistant", content: message.text, ...extra }
    case "tool_call":
    case "tool_calls":
      return {
        role: "assistant",
        content: message.text ?? null,
        ...extra,
        tool_calls: callsOf(message).map(call => ({
          id: call.callId, type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
        })),
      }
    case "tool_result":
      return { role: "tool", tool_call_id: message.callId, content: message.value }
  }
}

export type Completion = {
  choices: {
    finish_reason: string
    message: {
      content: string | null
      reasoning_content?: string
      tool_calls?: {
        id: string
        type: string
        function: { name: string; arguments: string }
      }[]
    }
  }[]
}

// 等流式分片拼好再解析。这里只校验协议，具体工具的参数由运行层校验。
function parseCall(call: NonNullable<Completion["choices"][number]["message"]["tool_calls"]>[number]): ToolCall {
  if (call?.type !== "function" || typeof call.function?.arguments !== "string") {
    throw new AgentError("MODEL_PROTOCOL", "工具调用格式无效")
  }
  const base = { name: call.function.name, callId: call.id }
  try {
    const args = JSON.parse(call.function.arguments)
    if (args && typeof args === "object" && !Array.isArray(args)) return { ...base, args }
  } catch { /* 只标记这一项，解析异常可能包含原始输入 */ }
  return { ...base, invalidArgs: true }
}

function toReply(response: Completion): Reply {
  const choice = response?.choices?.[0]
  if (!choice?.message) throw new AgentError("MODEL_PROTOCOL", "DeepSeek 未返回消息")
  const { content, tool_calls: calls } = choice.message
  if ((content != null && typeof content !== "string") || (calls != null && !Array.isArray(calls)) ||
      (choice.message.reasoning_content != null && typeof choice.message.reasoning_content !== "string")) {
    throw new AgentError("MODEL_PROTOCOL", "DeepSeek 消息格式无效")
  }
  const extra = choice.message.reasoning_content ? { reasoning: choice.message.reasoning_content } : {}
  if (choice.finish_reason === "stop" && !calls?.length && typeof content === "string" && content.trim()) {
    return { type: "answer", text: content, ...extra }
  }
  if (choice.finish_reason !== "tool_calls") {
    throw new AgentError("MODEL_INCOMPLETE", `DeepSeek 没有完成回答（${choice.finish_reason}）`)
  }
  if (!Array.isArray(calls) || !calls.length) throw new AgentError("MODEL_PROTOCOL", "模型未提供工具调用")
  if (calls.length > MAX_BATCH) throw new AgentError("TOOL_LIMIT", "单步工具请求过多")
  const parsed = calls.map(parseCall)
  checkBatch(parsed)
  return toolReply(parsed, { ...(content ? { text: content } : {}), ...extra })
}

export function createDeepSeekModel(
  key: string | undefined,
  send = postCompletion,
  options?: StreamOptions,
): Model {
  const apiKey = key?.trim()
  if (!apiKey) throw new AgentError("MODEL_CONFIG", "请在 .env.local 或环境变量中设置 DEEPSEEK_API_KEY，离线演示用 npm run mock")
  return async (history, tools, signal) => {
    const thinking = options?.thinking ?? false
    const response = await send(
      apiKey,
      {
        model: "deepseek-flash",
        thinking: { type: thinking ? "enabled" : "disabled" },
        ...(thinking ? { reasoning_effort: "low" } : {}),
        ...(options ? { stream: true, stream_options: { include_usage: true } } : {}),
        max_tokens: options ? 4096 : 512,
        messages: history.map((message) => toMessage(message, thinking)),
        ...(tools.length
          ? {
              tools: tools.map(({ name, description, inputSchema }) => ({
                type: "function",
                function: { name, description, parameters: inputSchema },
              })),
            }
          : {}),
      },
      options,
      signal,
    )
    return toReply(response)
  }
}

// 固定官方 HTTPS 地址。失败时只报告状态，不打印请求头或原始响应。
async function postCompletion(apiKey: string, body: object, options?: StreamOptions, turnSignal?: AbortSignal): Promise<Completion> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(
      "https://api.deepseek.com/chat/completions",
      {
        method: "POST",
        signal: turnSignal ?? options?.signal,
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          reject(new AgentError("MODEL_HTTP", `DeepSeek 请求失败（HTTP ${res.statusCode}）`, res.statusCode))
          return
        }
        res.setEncoding("utf8")
        resolve(res)
      },
    )
    req.on("error", reject)
    req.setTimeout(options ? 90_000 : 30_000, () => req.destroy(new AgentError("MODEL_TIMEOUT", "DeepSeek 请求超时")))
    req.end(JSON.stringify(body))
  })
  if (options) return readStream(response, options.emit)
  let data = ""
  let bytes = 0
  for await (const chunk of response) {
    bytes += Buffer.byteLength(chunk)
    if (bytes > MAX_RESPONSE_BYTES) throw new AgentError("MODEL_PROTOCOL", "模型响应超过大小限制")
    data += chunk
  }
  try {
    return JSON.parse(data)
  } catch {
    throw new AgentError("MODEL_PROTOCOL", "DeepSeek 响应不是有效的 JSON")
  }
}
