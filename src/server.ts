import { createServer, IncomingMessage, ServerResponse } from "http"
import { randomUUID } from "crypto"
import { readFileSync } from "fs"
import { join } from "path"
import { performance } from "perf_hooks"
import { runTurn, type LoopEvent, type Message, type Model } from "./loop"
import type { ProviderEvent, StreamOptions } from "./stream"
import { createLogger, type Log } from "./logger"
import { elapsed, startAgentTrace } from "./trace"
import { errorDetails } from "./errors"
import { mockModel, tools } from "./agent"
import { describeTools, selectTools, validateArgs, type ToolRegistry } from "./tools"
import { loadCc06, type Cc06 } from "./cc06"
import { createDeepSeekModel } from "./deepseek"
import { loadDeepSeekKey } from "./config"

const port = Number(process.env.PORT || 4317)
const root = join(__dirname, "..")
// 只允许访问这些公开文件，项目根目录和密钥永远不作为静态资源提供。
const files = new Map([
  ["/", ["web/index.html", "text/html"]],
  ["/style.css", ["web/style.css", "text/css"]],
  ["/app.js", ["web/app.js", "text/javascript"]],
  ["/bee.svg", ["web/bee.svg", "image/svg+xml"]],
  ["/icons.js", ["node_modules/lucide/dist/umd/lucide.min.js", "text/javascript"]],
  ["/markdown.js", ["node_modules/markdown-it/dist/markdown-it.min.js", "text/javascript"]],
])

function parseHistory(raw: unknown, registry: ToolRegistry): Message[] {
  if (!Array.isArray(raw) || raw.length > 120) throw new Error("对话过长，请新建对话")
  const result: Message[] = []
  let expected = "user"
  let pending: { callId: string; name: string } | undefined
  for (const m of raw) {
    const reason = typeof m?.reasoning === "string" ? { reasoning: m.reasoning } : {}
    if (expected === "user" && m?.type === "user" && typeof m.text === "string") {
      result.push({ type: "user", text: m.text })
      expected = "reply"
    } else if (expected === "reply" && m?.type === "answer" && typeof m.text === "string") {
      result.push({ type: "answer", text: m.text, ...reason })
      expected = "user"
    } else if (
      expected === "reply" &&
      m?.type === "tool_call" &&
      typeof m.callId === "string" &&
      m.callId
    ) {
      // 历史可引用本轮已关闭的工具。只校验和重建消息，不重新执行。
      const tool = registry.get(m.name)
      if (!tool) throw new Error("历史中的工具未注册")
      pending = { callId: m.callId, name: m.name }
      result.push({
        type: "tool_call",
        ...pending,
        args: validateArgs(tool, m.args),
        ...reason,
        ...(typeof m.text === "string" ? { text: m.text } : {}),
      })
      expected = "result"
    } else if (
      expected === "result" &&
      m?.type === "tool_result" &&
      pending &&
      m.callId === pending.callId &&
      m.name === pending.name &&
      typeof m.value === "string"
    ) {
      result.push({ type: "tool_result", ...pending, value: m.value })
      pending = undefined
      expected = "reply"
    } else throw new Error("历史消息格式错误，请新建对话")
  }
  if (expected !== "user") throw new Error("上一轮对话未完成")
  return result
}

type OnlineModel = (options: StreamOptions) => Model
type Integrations = { cc06?: Cc06; unavailable?: boolean }

async function chat(req: IncomingMessage, res: ServerResponse, log: Log, onlineModel: OnlineModel, { cc06 }: Integrations) {
  let body = ""
  req.setEncoding("utf8")
  for await (const chunk of req) {
    body += chunk
    if (body.length > 512_000) throw new Error("消息过长，请尝试新建对话")
  }
  const data = JSON.parse(body)
  if (typeof data?.question !== "string" || !data.question.trim() || data.question.length > 16000) {
    throw new Error("请输入 1 到 16000 个字符")
  }
  const mock = data.mock === true
  const chatKey = typeof data.chatId === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(data.chatId)
    ? (mock ? "mock:" : "live:") + data.chatId : ""
  const registry = cc06?.bind(tools, chatKey, {
    idNumber: typeof data.idNumber === "string" ? data.idNumber : undefined,
    otp: typeof data.otp === "string" ? data.otp : undefined,
  }) ?? tools
  const prior = parseHistory(data.prior ?? [], registry)
  // 旧客户端传 true 或不传 tools 时仍只开启本地工具，MCP 必须逐个点名。
  const enabled = selectTools(Array.isArray(data.tools) ? registry : tools, data.tools)
  if (!chatKey && [...enabled.keys()].some(name => !tools.has(name))) throw new Error("使用 CC06 需要有效的对话 ID")
  if (res.destroyed) return
  const abort = new AbortController()
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no" })
  const start = performance.now()
  const trace = startAgentTrace(log, mock ? "mock" : "deepseek-flash", prior.length)
  // 断开时先结束正在进行的步骤，再结算整条 HTTP 请求。
  res.prependOnceListener("close", () => {
    if (!res.writableFinished) {
      abort.abort()
      trace.end("cancelled")
    }
  })
  function emit(event: LoopEvent | ProviderEvent | { type: "done"; messages: Message[] }) {
    if (event.type !== "done") trace.observe(event)
    if (!res.destroyed) res.write(JSON.stringify({ ...event, offset: performance.now() - start }) + "\n")
  }
  const signal = abort.signal
  try {
    const model = mock ? mockModel : onlineModel({ emit, signal, thinking: data.thinking !== false })
    const messages = await runTurn(data.question.trim(), model, enabled, 4, {
      prior,
      signal,
      onEvent: emit,
    })
    emit({ type: "done", messages })
    trace.end("ok")
    res.end()
  } catch (error) {
    trace.end(signal.aborted ? "cancelled" : "error")
    throw error
  }
}

// 每个请求的闭包持有自己的 ID。只记录已知路由，不记录完整 URL 和请求头。
function traceRequest(req: IncomingMessage, res: ServerResponse, write: Log) {
  const traceId = randomUUID()
  res.setHeader("X-Trace-Id", traceId)
  const log: Log = (level, event, fields) => write(level, event, { ...fields, traceId })
  const start = performance.now()
  const path = req.url ?? ""
  const route = files.has(path) || path === "/api/chat" || path === "/api/status" ? path : "unknown"
  const method = req.method === "GET" || req.method === "POST" ? req.method : "other"
  const level = files.has(path) ? "debug" : "info"
  let serverError = false
  log(level, "request.start", { route, method })

  function finish(cancelled: boolean) {
    const status = res.headersSent ? res.statusCode : undefined
    const outcome = cancelled ? "cancelled" : serverError || res.statusCode >= 400 ? "error" : "ok"
    const severity = outcome === "ok" ? level : serverError || res.statusCode >= 500 ? "error" : "warn"
    log(severity, "request.end", { route, method, status, outcome, ms: elapsed(start) })
  }
  res.once("finish", () => finish(false))
  res.once("close", () => {
    if (!res.writableFinished) finish(true)
  })
  function fail(error: unknown, invalidInput: boolean) {
    serverError = !invalidInput
    if (invalidInput) {
      log("warn", "request.error", { code: error instanceof SyntaxError ? "INVALID_JSON" : "INVALID_REQUEST" })
    } else {
      log("error", "request.error", errorDetails(error))
    }
  }
  return { log, fail }
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, write: Log, onlineModel: OnlineModel, integrations: Integrations) {
  const { log, fail } = traceRequest(req, res, write)
  const host = req.headers.host
  const localPort = req.socket.localPort
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; style-src 'self' 'unsafe-inline'",
  )
  res.setHeader("Referrer-Policy", "no-referrer")
  if (
    ![`127.0.0.1:${localPort}`, `localhost:${localPort}`].includes(host ?? "") ||
    (req.headers.origin && req.headers.origin !== `http://${host}`)
  ) {
    res.writeHead(403).end()
    return
  }
  try {
    const path = req.url ?? ""
    const file = files.get(path)
    if (req.method === "GET" && file) {
      res.setHeader("Content-Type", file[1] + "; charset=utf-8")
      res.end(readFileSync(join(root, file[0])))
    } else if (req.method === "GET" && path === "/api/status") {
      res.setHeader("Content-Type", "application/json")
      const registry = integrations.cc06?.bind(tools) ?? tools
      res.end(JSON.stringify({
        online: Boolean(loadDeepSeekKey()),
        tools: describeTools(registry).map(t => ({ ...t, source: tools.has(t.name) ? "native" : "cc06" })),
        cc06Unavailable: integrations.unavailable,
      }))
    } else if (
      req.method === "POST" &&
      path === "/api/chat" &&
      req.headers["content-type"] === "application/json" &&
      req.headers["x-beehive"] === "chat"
    ) {
      await chat(req, res, log, onlineModel, integrations)
    } else res.writeHead(404).end()
  } catch (error) {
    if (res.destroyed) return
    const invalidInput = req.url === "/api/chat" && !res.headersSent
    fail(error, invalidInput)
    if (!res.headersSent) res.writeHead(invalidInput ? 400 : 500, { "Content-Type": "application/x-ndjson; charset=utf-8" })
    const message =
      error instanceof SyntaxError
        ? "消息解析失败"
        : error instanceof Error
          ? error.message
          : "请求失败，请重试"
    res.end(JSON.stringify({ type: "error", message: message.replace(/sk-[\w-]{12,}/g, "[已隐藏]") }) + "\n")
  }
}

export function createBeeHiveServer(
  log: Log,
  onlineModel: OnlineModel = options => createDeepSeekModel(loadDeepSeekKey(), undefined, options),
  integrations: Integrations = {},
) {
  return createServer((req, res) => handleRequest(req, res, log, onlineModel, integrations))
}

const logger = createLogger({
  level: process.env.LOG_LEVEL,
  directory: process.env.LOG_FILE === "off" ? undefined : join(root, "logs"),
})
const integrations: Integrations = {}
export const server = createBeeHiveServer(logger.log, undefined, integrations)

async function start() {
  try {
    const cc06 = await loadCc06()
    if (cc06) {
      const registry = cc06.bind(tools)
      integrations.cc06 = cc06
      logger.log("info", "mcp.ready", { server: "cc06", tools: registry.size - tools.size })
    }
  } catch (err) {
    integrations.unavailable = true
    logger.log("warn", "mcp.unavailable", { server: "cc06", ...errorDetails(err) })
  }
  server.on("error", error => {
    logger.log("error", "server.error", errorDetails(error))
    process.exitCode = 1
  })
  server.listen(port, "127.0.0.1", () => logger.log("info", "server.start", { url: `http://127.0.0.1:${port}` }))
}

if (require.main === module) void start()
