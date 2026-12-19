import { request, type IncomingMessage } from "http"
import { request as requestHttps } from "https"
import { AgentError } from "./errors"
import type { ToolArgs, ToolInfo } from "./tools"

export type McpResult = {
  isError?: boolean
  structuredContent?: unknown
  content?: { type: string; text?: string }[]
}
export type McpCall = (name: string, args: ToolArgs, signal?: AbortSignal) => Promise<McpResult>

// Streamable HTTP 子集。只发起请求，不订阅后台通知。
const version = "2025-11-25"
const invalid = () => new AgentError("MCP_PROTOCOL", "MCP 响应格式或协议版本不兼容")

async function readReply(res: IncomingMessage, id: number) {
  const type = res.headers["content-type"]?.split(";")[0].trim()
  if (type !== "text/event-stream" && type !== "application/json") throw invalid()
  let pending = ""
  let bytes = 0
  res.setEncoding("utf8")
  for await (const chunk of res) {
    bytes += Buffer.byteLength(chunk)
    if (bytes > 2_000_000) throw invalid()
    pending += chunk
    if (type === "application/json") continue
    const frames = pending.split(/\r?\n\r?\n/)
    pending = frames.pop()!
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart()).join("\n")
      if (!data) continue
      const reply = JSON.parse(data)
      if (reply?.id === id) return reply
    }
  }
  if (type === "application/json") return JSON.parse(pending)
  throw invalid()
}

export function createMcpClient(url: string, authorization?: string, timeoutMs = 15_000) {
  const protocol = new URL(url).protocol
  if (protocol !== "https:" && protocol !== "http:") throw new AgentError("MCP_CONFIG", "不支持的 MCP 协议")
  const send = protocol === "https:" ? requestHttps : request
  // 每次发现/调用独立握手并释放 Hub 会话，CRM 会话由上层维护。写操作不自动重试。
  async function session<T>(
    job: (rpc: (method: string, params: object) => Promise<any>) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    let transportId: string | undefined
    let sequence = 0
    async function rpc(method: string, params: object) {
      const closing = method === "DELETE"
      const notify = method === "notifications/initialized"
      const id = notify ? undefined : ++sequence
      const req = send(url, {
        method: closing ? "DELETE" : "POST",
        signal: closing ? undefined : signal,
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          ...(method === "initialize" ? {} : { "MCP-Protocol-Version": version }),
          ...(transportId ? { "Mcp-Session-Id": transportId } : {}),
        },
      })
      const timer = setTimeout(() => req.destroy(new AgentError("MCP_TIMEOUT", "MCP 请求超时")),
        closing ? 1500 : timeoutMs)
      try {
        const res = await new Promise<IncomingMessage>((resolve, reject) => {
          req.once("error", reject)
          req.once("response", resolve)
          req.end(closing ? undefined : JSON.stringify({ jsonrpc: "2.0", id, method, params }))
        })
        const status = res.statusCode ?? 0
        if (status < 200 || status >= 300) {
          throw new AgentError("MCP_HTTP", "MCP 请求失败（HTTP " + status + "）", status)
        }
        if (closing || notify) return
        if (method === "initialize") {
          const key = res.headers["mcp-session-id"]
          if (key !== undefined && (typeof key !== "string" || !/^[!-~]+$/.test(key))) throw invalid()
          transportId = key
        }
        const reply = await readReply(res, id!)
        if (reply?.jsonrpc !== "2.0" || reply.id !== id || reply.error ||
          !reply.result || typeof reply.result !== "object") throw invalid()
        return reply.result
      } catch (err) {
        if (signal?.aborted) throw new Error("已停止生成")
        if (err instanceof AgentError) throw err
        if (err instanceof SyntaxError) throw invalid()
        throw new AgentError("MCP_HTTP", "连接 MCP 服务失败，请检查网络和服务状态")
      } finally {
        clearTimeout(timer)
        req.destroy()
      }
    }

    try {
      const init = await rpc("initialize", {
        protocolVersion: version, capabilities: {}, clientInfo: { name: "BeeHive", version: "1.0" },
      })
      if (init.protocolVersion !== version || !init.capabilities?.tools) throw invalid()
      await rpc("notifications/initialized", {})
      return await job(rpc)
    } finally {
      if (transportId) await rpc("DELETE", {}).catch(() => undefined)
    }
  }

  const call: McpCall = (name, args, signal) =>
    session(rpc => rpc("tools/call", { name, arguments: args }), signal)
  const list = () => session(async rpc => {
    const tools: ToolInfo[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await rpc("tools/list", { cursor })
      if (!Array.isArray(page.tools)) throw invalid()
      tools.push(...page.tools)
      cursor = page.nextCursor
      if (cursor !== undefined) {
        if (typeof cursor !== "string" || seen.has(cursor) || seen.size >= 20) throw invalid()
        seen.add(cursor)
      }
    } while (cursor)
    return tools
  })
  return { list, call }
}
