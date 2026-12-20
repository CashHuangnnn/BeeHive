import { ndjsonWriter, subscriberLimits } from "./ndjson"
import { flashMode, searchLimits } from "./tool-search"
import { streamLimits } from "./stream"
import { semanticSummary } from "./compaction"
import { withHistoryTools } from "./history-tools"
import { contextLimits, contextPolicy } from "./context"
import { createServer, IncomingMessage, ServerResponse } from "http"
import { randomUUID } from "crypto"
import { readFileSync } from "fs"
import { join } from "path"
import { performance } from "perf_hooks"
import { createLogger, type Log } from "./logger"
import { elapsed } from "./trace"
import { AgentError, errorDetails } from "./errors"
import { tools } from "./agent"
import { withWebSearch } from "./search"
import { describeTools } from "./tools"
import { loadCc06 } from "./cc06"
import { SessionManager } from "./session"
import { SessionStore } from "./persistence"
import { resumeTurn } from "./resume"
import { RunError, type RunController, type RunEvent } from "./run"
import { prepareTurn, source, type OnlineModel, type Integrations } from "./turn"
import { onlineForTurn } from "./chat-completions"
import { ProviderKeys } from "./provider-keys"
import { providerAction } from "./provider-api"
import { loadSetting } from "./config"
import { models, efforts, defaultModel, defaultEffort, type ModelId } from "./models"

const port = Number(process.env.PORT || 4319)
const root = join(__dirname, "..")
// 只允许访问这些公开文件，项目根目录和密钥永远不作为静态资源提供。
const files = new Map([
  ["/", ["web/index.html", "text/html"]],
  ["/style.css", ["web/style.css", "text/css"]],
  ["/app.js", ["web/app.js", "text/javascript"]],
  ["/providers.js", ["web/providers.js", "text/javascript"]],
  ["/memory.js", ["web/memory.js", "text/javascript"]],
  ["/runs.js", ["web/runs.js", "text/javascript"]],
  ["/horizon.svg", ["web/horizon.svg", "image/svg+xml"]],
  ["/bee.svg", ["web/bee.svg", "image/svg+xml"]],
  ["/icons.js", ["node_modules/lucide/dist/umd/lucide.min.js", "text/javascript"]],
  ["/markdown.js", ["node_modules/markdown-it/dist/markdown-it.min.js", "text/javascript"]],
])

const endpoints = new Set(["/api/providers", "/api/memories", "/api/sessions/context", "/api/chat", "/api/cc06/state", "/api/sessions", "/api/sessions/delete",
  "/api/runs", "/api/runs/snapshot", "/api/runs/events", "/api/runs/cancel"])
const ndjson = { "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no" }

function json(res: ServerResponse, value: unknown) {
  res.setHeader("Content-Type", "application/json; charset=utf-8")
  res.end(JSON.stringify(value))
}

// 只有前台发起请求的连接拥有随断开取消的语义。重连、观察者和后台请求均独立解绑。
function streamRun(res: ServerResponse, run: RunController, after: number, initiating = false) {
  const writer = ndjsonWriter(res)
  const write = (event: RunEvent) => {
    if (res.destroyed || res.writableEnded) return
    if (!res.headersSent) res.writeHead(200, ndjson)
    writer.write(event)
    if (event.type === "done" || event.type === "cancelled" || event.type === "error") writer.end()
  }
  const unsubscribe = run.subscribe(after, write)
  res.once("close", () => {
    unsubscribe()
    if (initiating && run.mode === "foreground" && !res.writableFinished) run.cancel()
  })
  if (!res.headersSent) {
    res.writeHead(200, ndjson)
    res.flushHeaders()
  }
  if (run.ended) writer.end()
}

async function post(req: IncomingMessage, res: ServerResponse, log: Log, onlineModel: OnlineModel,
  integrations: Integrations, sessions: SessionManager, keys: ProviderKeys) {
  let body = ""
  req.setEncoding("utf8")
  for await (const chunk of req) {
    body += chunk
    if (req.url === "/api/providers" && body.length > 16_384) throw new RunError(413, "KEY_SIZE", "密钥设置内容过长")
    if (body.length > 512_000) throw new Error("消息过长，请尝试新建对话")
  }
  if (res.destroyed) return
  const data = JSON.parse(body)
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("请求格式错误")
  const path = req.url
  if (path === "/api/providers") {
    const controller = new AbortController()
    res.once("close", () => controller.abort())
    return json(res, await providerAction(data, keys, onlineModel, controller.signal))
  }
  const memoryToken = req.headers["x-beehive-memory"]
  if (path === "/api/memories") return json(res, { items: sessions.memory(memoryToken, data) })
  if (path === "/api/sessions") {
    if (typeof data.mock !== "boolean") throw new Error("请选择模型模式")
    return json(res, sessions.create(data.mock))
  }
  if (path !== "/api/chat" && (path !== "/api/cc06/state" || data.sessionId !== undefined)) {
    const session = sessions.get(data.sessionId, req.headers.authorization)
    if (path === "/api/sessions/context") {
      if (data.action === "inspect") return json(res, session.contextInfo())
      if (data.action === "compact" || data.action === "clear" || data.action === "summarize") {
        const controller = new AbortController()
        res.once("close", () => controller.abort())
        const summarize = data.action === "summarize" ? semanticSummary(onlineModel, data.model) : undefined
        return json(res, await session.compact(data.action === "clear", summarize, controller.signal))
      }
      throw new RunError(400, "CONTEXT_ACTION", "不支持的上下文操作")
    }
    if (path === "/api/sessions/delete") {
      sessions.remove(session)
      return json(res, { deleted: true })
    }
    if (path === "/api/cc06/state") {
      if (!integrations.cc06) throw new Error("请检查客服服务")
      return json(res, integrations.cc06.view(session.chatKey))
    }
    if (path === "/api/runs") {
      if (data.prior !== undefined || data.chatId !== undefined || (data.mock !== undefined && data.mock !== session.mock)) {
        throw new Error("受管会话由服务端维护历史和模型模式")
      }
      const { run, after } = session.start(data.messageId, data.mode, String(res.getHeader("X-Trace-Id")), log,
        () => prepareTurn(data, session.chatKey, log, onlineModel, integrations, session,
          question => sessions.recall(memoryToken, question), sessions.historyAccess(session, req.headers["x-beehive-history"])),
        { question: data.question, mode: data.mode, model: data.model, tools: data.tools,
          thinking: data.thinking, reasoningEffort: data.reasoningEffort, autoCompact: data.autoCompact, toolSearchFlash: data.toolSearchFlash })
      return streamRun(res, run, after, true)
    }
    const run = session.find(data.runId, data.messageId)
    if (path === "/api/runs/events") return streamRun(res, run, data.after)
    if (path === "/api/runs/cancel") run.cancel()
    return json(res, run.snapshot())
  }
  // 兼容旧客户端。旧版 chatId 与受管会话的客服命名空间完全隔离。
  const mock = data?.mock === true
  const chatKey = typeof data?.chatId === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(data.chatId)
    ? (mock ? "mock:" : "live:") + data.chatId : ""
  const { cc06 } = integrations
  if (path === "/api/cc06/state") {
    if (!chatKey || !cc06) throw new Error("请检查客服服务和对话 ID")
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify(cc06.view(chatKey)))
    return
  }
  const { work } = prepareTurn(data, chatKey, log, onlineModel, integrations)
  const controller = new AbortController()
  res.writeHead(200, ndjson)
  res.prependOnceListener("close", () => {
    if (!res.writableFinished) controller.abort()
  })
  const start = performance.now()
  const writer = ndjsonWriter(res)
  const send = (event: { type: string }) => {
    const row = { ...event, offset: performance.now() - start }
    writer.write(row)
  }
  send(await work(controller.signal, send))
  writer.end()
}

// 每个请求的闭包持有自己的 ID。只记录已知路由，不记录完整 URL 和请求头。
function traceRequest(req: IncomingMessage, res: ServerResponse, write: Log) {
  const traceId = randomUUID()
  res.setHeader("X-Trace-Id", traceId)
  const log: Log = (level, event, fields) => write(level, event, { ...fields, traceId })
  const start = performance.now()
  const path = req.url ?? ""
  const route = files.has(path) || path === "/api/status" || endpoints.has(path) ? path : "unknown"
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
      log("warn", "request.error", { code: error instanceof RunError ? error.code : error instanceof SyntaxError ? "INVALID_JSON" : "INVALID_REQUEST" })
    } else {
      log("error", "request.error", errorDetails(error))
    }
  }
  return { log, fail }
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, write: Log, onlineModel: OnlineModel, integrations: Integrations, sessions: SessionManager, keys: ProviderKeys) {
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
      const catalog = withWebSearch(sessions.persistent ? withHistoryTools(tools) : tools, integrations.search)
      const registry = integrations.cc06?.bind(catalog) ?? catalog
      const providers = keys.status()
      const configuredWindow = loadSetting("BEEHIVE_CONTEXT_TOKENS") ?? ""
      const catalogModels = Object.fromEntries((Object.keys(models) as ModelId[]).map(id => {
        const general = contextLimits(contextPolicy("general", id, configuredWindow))
        const web = contextLimits(contextPolicy("web", id, configuredWindow))
        return [id, { ...models[id], contextWindow: general.window, inputBudget: { general: general.budget, web: web.budget } }]
      }))
      res.end(JSON.stringify({
        providers, online: providers.some(p => p.configured), persistent: sessions.persistent,
        models: catalogModels, efforts, defaultModel, defaultEffort,
        transport: { stream: streamLimits, subscriber: subscriberLimits },
        toolSearch: { ...searchLimits, flash: flashMode(loadSetting("BEEHIVE_TOOL_SEARCH_FLASH")) },
        tools: describeTools(registry).map(t => ({ ...t, source: source(t.name), ...(registry.get(t.name)?.deferred && { deferred: true }) })),
        cc06Unavailable: integrations.unavailable,
      }))
    } else if (
      req.method === "POST" &&
      endpoints.has(path) &&
      req.headers["content-type"] === "application/json" &&
      req.headers["x-beehive"] === "chat"
    ) {
      await post(req, res, log, onlineModel, integrations, sessions, keys)
    } else res.writeHead(404).end()
  } catch (error) {
    if (res.destroyed) return
    const invalidInput = endpoints.has(req.url ?? "") && !res.headersSent
    fail(error, invalidInput)
    if (!res.headersSent) res.writeHead(error instanceof RunError ? error.status : invalidInput ? 400 : 500, { "Content-Type": "application/x-ndjson; charset=utf-8" })
    const message =
      error instanceof SyntaxError
        ? "消息解析失败"
        : error instanceof AgentError || (invalidInput && error instanceof Error)
          ? error.message
          : "请求失败，请通过日志 ID 排查"
    res.end(JSON.stringify({ type: "error", code: error instanceof RunError || error instanceof AgentError ? error.code : undefined, message: message.replace(/sk-[\w-]{12,}/g, "[已隐藏]") }) + "\n")
  }
}

export function createBeeHiveServer(
  log: Log,
  onlineModel?: OnlineModel,
  integrations: Integrations = {},
  database?: string,
  keys = new ProviderKeys(),
) {
  const store = database ? new SessionStore(database) : undefined
  const sessions = new SessionManager(Date.now, key => integrations.cc06?.forget(key), store)
  const http = createServer((req, res) => handleRequest(req, res, log, onlineModel ?? onlineForTurn(keys), integrations, sessions, keys))
  if (store) {
    http.once("listening", () => sessions.restore(log, resumeTurn(onlineModel ?? (options => onlineForTurn(keys)(options)))))
  }
  http.once("close", () => sessions.close())
  return http
}

const logger = createLogger({
  level: process.env.LOG_LEVEL,
  directory: process.env.LOG_FILE === "off" ? undefined : join(root, "logs"),
})
const integrations: Integrations = {}
const database = require.main === module && loadSetting("BEEHIVE_PERSISTENCE") !== "off"
  ? join(root, ".beehive", "sessions.sqlite") : undefined
export const server = createBeeHiveServer(logger.log, undefined, integrations, database)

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
