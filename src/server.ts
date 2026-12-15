import { createServer, IncomingMessage, ServerResponse } from "http"
import { readFileSync } from "fs"
import { join } from "path"
import { performance } from "perf_hooks"
import { runTurn, type Message } from "./loop"
import { mockModel, tools } from "./agent"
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

function parseHistory(raw: unknown): Message[] {
  if (!Array.isArray(raw) || raw.length > 120) throw new Error("对话过长，请新建对话")
  const result: Message[] = []
  let expected = "user"
  let pending = ""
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
      tools.has(m.name) &&
      typeof m.callId === "string" &&
      m.callId
    ) {
      pending = m.callId
      result.push({
        type: "tool_call",
        callId: pending,
        name: m.name,
        ...reason,
        ...(typeof m.text === "string" ? { text: m.text } : {}),
      })
      expected = "result"
    } else if (
      expected === "result" &&
      m?.type === "tool_result" &&
      m.callId === pending &&
      tools.has(m.name) &&
      typeof m.value === "string"
    ) {
      result.push({ type: "tool_result", callId: pending, name: m.name, value: m.value })
      expected = "reply"
    } else throw new Error("历史消息格式错误，请新建对话")
  }
  if (expected !== "user") throw new Error("上一轮对话未完成")
  return result
}

async function chat(req: IncomingMessage, res: ServerResponse) {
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
  const prior = parseHistory(data.prior ?? [])
  const abort = new AbortController()
  res.on("close", () => abort.abort())
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no" })
  const start = performance.now()
  function emit(event: object) {
    if (!res.destroyed) res.write(JSON.stringify({ ...event, offset: performance.now() - start }) + "\n")
  }
  const signal = abort.signal
  const model =
    data.mock === true
      ? mockModel
      : createDeepSeekModel(loadDeepSeekKey(), undefined, {
          emit,
          signal,
          thinking: data.thinking !== false,
        })
  const messages = await runTurn(data.question.trim(), model, data.tools === false ? new Map() : tools, 4, {
    prior,
    signal,
    onEvent: emit,
  })
  emit({ type: "done", messages })
  res.end()
}

export const server = createServer(async (req, res) => {
  const host = req.headers.host
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; style-src 'self' 'unsafe-inline'",
  )
  res.setHeader("Referrer-Policy", "no-referrer")
  if (
    ![`127.0.0.1:${port}`, `localhost:${port}`].includes(host ?? "") ||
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
      res.end(JSON.stringify({ online: Boolean(loadDeepSeekKey()) }))
    } else if (
      req.method === "POST" &&
      path === "/api/chat" &&
      req.headers["content-type"] === "application/json" &&
      req.headers["x-beehive"] === "chat"
    ) {
      await chat(req, res)
    } else res.writeHead(404).end()
  } catch (error) {
    if (res.destroyed) return
    if (!res.headersSent) res.writeHead(400, { "Content-Type": "application/x-ndjson; charset=utf-8" })
    const message =
      error instanceof SyntaxError
        ? "消息解析失败"
        : error instanceof Error
          ? error.message
          : "请求失败，请重试"
    res.end(JSON.stringify({ type: "error", message: message.replace(/sk-[\w-]{12,}/g, "[已隐藏]") }) + "\n")
  }
})

if (require.main === module) {
  server.listen(port, "127.0.0.1", () => console.log(`BeeHive  http://127.0.0.1:${port}`))
}
