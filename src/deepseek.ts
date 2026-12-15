import { request } from "https"
import type { IncomingMessage } from "http"
import { readStream, type StreamOptions } from "./stream"
import type { Message, Model, Reply } from "./loop"

// BeeHive 的历史记录 → DeepSeek Chat Completions 的消息。
function toMessage(message: Message, thinking: boolean) {
  const extra =
    thinking && (message.type === "answer" || message.type === "tool_call")
      ? { reasoning_content: message.reasoning ?? "" }
      : {}
  switch (message.type) {
    case "user":
      return { role: "user", content: message.text }
    case "answer":
      return { role: "assistant", content: message.text, ...extra }
    case "tool_call":
      return {
        role: "assistant",
        content: message.text ?? null,
        ...extra,
        tool_calls: [
          {
            id: message.callId,
            type: "function",
            function: { name: message.name, arguments: "{}" },
          },
        ],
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

// DeepSeek 返回值 → 循环认识的两种动作。先只支持单个无参数工具。
function toReply(response: Completion): Reply {
  const choice = response?.choices?.[0]
  if (!choice?.message) throw new Error("DeepSeek 未返回消息")
  const { content, tool_calls: calls } = choice.message
  const extra = choice.message.reasoning_content ? { reasoning: choice.message.reasoning_content } : {}
  if (choice.finish_reason === "stop" && !calls?.length && typeof content === "string" && content.trim()) {
    return { type: "answer", text: content, ...extra }
  }
  if (choice.finish_reason !== "tool_calls") {
    throw new Error(`DeepSeek 没有完成回答（${choice.finish_reason}）`)
  }
  if (!Array.isArray(calls) || calls.length !== 1) throw new Error("当前每一步只支持一个工具调用")
  const call = calls[0]
  if (
    call?.type !== "function" ||
    typeof call.id !== "string" ||
    !call.id ||
    typeof call.function?.name !== "string" ||
    !call.function.name
  ) {
    throw new Error("DeepSeek 工具调用缺少有效的 ID 或名称")
  }
  if (typeof call.function.arguments !== "string" || !/^\s*\{\s*\}\s*$/.test(call.function.arguments)) {
    throw new Error("当前只支持无参数工具，已拒绝执行")
  }
  return {
    type: "tool_call",
    name: call.function.name,
    callId: call.id,
    ...(content ? { text: content } : {}),
    ...extra,
  }
}

export function createDeepSeekModel(
  key: string | undefined,
  send = postCompletion,
  options?: StreamOptions,
): Model {
  const apiKey = key?.trim()
  if (!apiKey) throw new Error("请在 .env.local 或环境变量中设置 DEEPSEEK_API_KEY，离线演示用 npm run mock")
  return async (history, tools) => {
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
              tools: tools.map((tool) => ({
                type: "function",
                function: {
                  ...tool,
                  parameters: { type: "object", properties: {}, additionalProperties: false },
                },
              })),
            }
          : {}),
      },
      options,
    )
    return toReply(response)
  }
}

// 固定官方 HTTPS 地址。失败时只报告状态，不打印请求头或原始响应。
async function postCompletion(apiKey: string, body: object, options?: StreamOptions): Promise<Completion> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(
      "https://api.deepseek.com/chat/completions",
      {
        method: "POST",
        signal: options?.signal,
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          reject(new Error(`DeepSeek 请求失败（HTTP ${res.statusCode}）`))
          return
        }
        res.setEncoding("utf8")
        resolve(res)
      },
    )
    req.on("error", reject)
    req.setTimeout(options ? 90_000 : 30_000, () => req.destroy(new Error("DeepSeek 请求超时")))
    req.end(JSON.stringify(body))
  })
  if (options) return readStream(response, options.emit)
  let data = ""
  for await (const chunk of response) data += chunk
  try {
    return JSON.parse(data)
  } catch {
    throw new Error("DeepSeek 响应不是有效的 JSON")
  }
}
