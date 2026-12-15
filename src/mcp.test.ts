import { strict as assert } from "assert"
import { once } from "events"
import { createServer } from "http"
import type { AddressInfo } from "net"
import { createMcpClient } from "./mcp"

async function test() {
  let sessions = 0, closed = 0, calls = 0
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer test-only") return res.writeHead(401).end()
    assert.equal(req.url, "/mcp")
    assert(req.headers.accept?.includes("text/event-stream"))
    if (req.method === "DELETE") {
      closed++
      assert.equal(req.headers["mcp-session-id"], "hub-" + sessions)
      return res.writeHead(204).end()
    }
    let body = ""
    for await (const chunk of req) body += chunk
    const { method, params, id } = JSON.parse(body)
    const json = (result: object) => res.writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, result }))
    if (method === "initialize") {
      assert.equal(req.headers["mcp-session-id"], undefined)
      res.setHeader("Mcp-Session-Id", "hub-" + ++sessions)
      return json({ protocolVersion: params.protocolVersion, capabilities: { tools: {} } })
    }
    assert.equal(req.headers["mcp-session-id"], "hub-" + sessions)
    assert.equal(req.headers["mcp-protocol-version"], "2025-11-25")
    if (method === "notifications/initialized") {
      assert.equal(id, undefined)
      return res.writeHead(202).end()
    }
    if (method === "tools/list") {
      if (params.cursor) return json({ tools: [{ name: "second" }] })
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" })
      res.write(': ping\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n')
      res.write('data: {"jsonrpc":"2.0",\r\ndata: "id":' + id + ',"result":{"tools":[{"na')
      setTimeout(() => res.end('me":"first"}],"nextCursor":"next"}}\r\n\r\n'), 5)
      return
    }
    assert.equal(method, "tools/call")
    calls++
    if (params.name === "timeout") return
    if (params.name === "broken") return res.writeHead(200, { "Content-Type": "application/json" }).end("{")
    if (params.name === "wrong-id") return res.writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: -1, result: {} }))
    assert.deepEqual(params.arguments, { q: "query" })
    return json({ content: [{ type: "text", text: "ok" }] })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/mcp"
    const client = createMcpClient(url, "Bearer test-only", 1000)
    assert.deepEqual((await client.list()).map(t => t.name), ["first", "second"])
    assert.equal((await client.call("first", { q: "query" })).content?.[0].text, "ok")
    await assert.rejects(client.call("broken", {}), { code: "MCP_PROTOCOL" })
    await assert.rejects(client.call("wrong-id", {}), { code: "MCP_PROTOCOL" })
    await assert.rejects(client.call("timeout", {}), { code: "MCP_TIMEOUT" })
    await assert.rejects(createMcpClient(url, "Bearer wrong").list(), { code: "MCP_HTTP", upstreamStatus: 401 })
    assert.equal(closed, sessions)
    assert.equal(calls, 4)
    console.log("MCP HTTP 测试通过，覆盖鉴权、握手、JSON 与 SSE 分片、分页、超时、错误和连接清理")
  } finally {
    server.close()
  }
}

test().catch(error => {
  console.error(error)
  process.exitCode = 1
})
