import { readFileSync } from "fs"
import { resolve } from "path"
import { loadSetting } from "./config"
import { Sop06, type Inputs } from "./sop06"
import { AgentError } from "./errors"
import { createMcpClient, type McpCall, type McpResult } from "./mcp"
import { registerTools, validateArgs, type ToolArgs, type ToolInfo, type ToolRegistry } from "./tools"

// 本地准入清单同时覆盖上游面向其他宿主的说明。字段、枚举、必填项取自 tools/list。
const descriptions = new Map([
  ["identify_customer", "识别模拟客户。证件号由工具面板单独提供，禁止在聊天中索要。识别成功后仍需核验。"],
  ["send_otp", "向模拟客户发送短信验证码。仅在用户明确要求时发送一次。"],
  ["verify_otp", "核验本轮工具面板中的验证码，禁止在聊天中索要或生成验证码。"],
  ["backup_verification", "短信核验不可用时使用备用核验。回答由工具面板私下提交。只调用空参数，提示用户在工具面板填写，不要在聊天中索要或猜测。"],
  ["get_card_info", "核验后列出信用卡，或根据用户确认的卡尾号查看详情。"],
  ["compare_transaction_amount", "核对刚确认的交易与当前额度，仅调用空参数，不据此推断历史额度。"],
  ["query_transactions", "按日期用 SEARCH 找到候选，让用户在页面确认后再查详情。CODE 仅查字典。"],
  ["request_human_handoff", "用户明确要求后生成转人工请求。不可声称人工坐席已接通。"],
])
const hidden = new Set(["session_id", "id_number", "otp", "answer", "fallback_reason", "event_id"])
// 必须同时满足业务只读和同一会话可重试。即便是查询也不并发访问同一 CRM 会话。
const queries = new Set(["get_card_info", "compare_transaction_amount", "query_transactions"])
type Payload = { status: string; data?: Record<string, unknown>; error?: { code?: unknown } }

// 备用回答是任意文本。只取下一题、枚举与进度，防止上游新增的回显字段带出答案。
function backupResult(data: Record<string, unknown>, secrets: string[]) {
  const { status, question, last_result, passed, required, consecutive_failures, failure_limit } = data
  const text = (question as { text?: unknown } | undefined)?.text
  const result: Record<string, unknown> = { status }
  if (typeof text === "string") {
    result.question = { text: secrets.reduce((s, secret) => s.split(secret).join("[已隐藏]"), text) }
  }
  if (typeof last_result === "string" && ["CORRECT", "INCORRECT", "UNCLEAR", "SKIPPED"].includes(last_result)) {
    result.last_result = last_result
  }
  for (const [key, count] of Object.entries({ passed, required, consecutive_failures, failure_limit })) {
    if (Number.isSafeInteger(count)) result[key] = count
  }
  return result
}

function unpack(result: McpResult): Payload {
  const candidates: unknown[] = [result.structuredContent]
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        try { candidates.push(JSON.parse(part.text)) } catch { /* 不转发自由文本错误 */ }
      }
    }
  }
  for (const item of candidates) {
    if (item && typeof item === "object" && ["success", "error"].includes((item as Payload).status)) {
      return item as Payload
    }
  }
  throw new AgentError(result.isError ? "MCP_TOOL" : "MCP_PROTOCOL", "CC06 没有返回可识别的业务结果")
}

function adapt(info: ToolInfo) {
  const { name, inputSchema: schema } = info
  if (!schema || schema.type !== "object" || !schema.properties?.session_id ||
      schema.additionalProperties !== false) {
    throw new AgentError("MCP_PROTOCOL", "CC06 参数声明与预期不符")
  }
  const exposed = (k: string) => !hidden.has(k) && name !== "compare_transaction_amount" &&
    !(name === "request_human_handoff" && k === "card_last4")
  const properties = Object.fromEntries(Object.entries(schema.properties).filter(([k]) => exposed(k)))
  const required = schema.required?.filter(exposed)
  const inputSchema = { ...schema, properties, required }
  return { name, description: descriptions.get(name)!, inputSchema, original: schema }
}

export class Cc06 {
  private readonly sessions = new Map<string, { id: string; expires: number; flow: Sop06 }>()
  private readonly busy = new Set<string>()
  private readonly definitions: ReturnType<typeof adapt>[]

  constructor(discovered: ToolInfo[], private readonly call: McpCall) {
    this.definitions = discovered.filter(t => descriptions.has(t.name)).map(adapt)
    if (!this.definitions.some(t => t.name === "identify_customer")) {
      throw new AgentError("MCP_PROTOCOL", "CC06 未提供客户识别工具")
    }
  }

  private readonly turns = new Set<string>()

  forget(chatKey: string) {
    this.sessions.delete(chatKey)
  }

  // 一轮可能跨多次模型请求。整轮互斥，防止两次提交同时消费同一个选择。
  reserve(chatKey: string) {
    if (this.turns.has(chatKey)) throw new AgentError("CC06_SESSION", "请等待当前对话的上一轮结束")
    this.turns.add(chatKey)
    return () => this.turns.delete(chatKey)
  }

  private current(chatKey: string) {
    const session = this.sessions.get(chatKey)
    if (session && session.expires > Date.now()) return session
    this.sessions.delete(chatKey)
  }

  view(chatKey: string) {
    return (this.current(chatKey)?.flow ?? new Sop06()).view()
  }

  // 仅共享工具定义。每轮重新绑定对话和一次性输入，不修改全局注册表。
  bind(local: ToolRegistry, chatKey = "", inputs: Inputs = {}): ToolRegistry {
    const initial = this.current(chatKey)
    const flow = initial?.flow ?? new Sop06()
    const used = new Set<string>()
    let searched = false
    const available = (name: string) => {
      const current = this.current(chatKey)
      return (current ? current.flow === flow : !initial && !used.size) && flow.allows(name, inputs)
    }
    const remote = registerTools(this.definitions.map(({ name, description, inputSchema, original }) => ({
      name, inputSchema,
      description: name === "query_transactions" && inputs.transactionChoice
        ? "用户已在面板确认一笔交易。仅传 mode=DETAIL，宿主绑定交易。按返回的扣账和冲正信息解答，需人工对账时不可承诺退款。" : description,
      available: () => available(name),
      authorize: name === "query_transactions" ? (args: ToolArgs) => flow.authorizeQuery(args, inputs) : undefined,
      modelSchema: name === "query_transactions" ? {
        ...inputSchema,
        properties: inputs.transactionChoice
          ? { mode: { const: "DETAIL" } }
          : { ...inputSchema.properties, mode: { enum: ["SEARCH", "CODE"] } },
      } : undefined,
      policy: queries.has(name)
        ? { kind: "read" as const, retry: true, deduplicate: true, timeoutMs: 45_000 }
        : { kind: "action" as const, timeoutMs: 45_000 },
      run: async (args: ToolArgs, signal?: AbortSignal) => {
        if (!chatKey || this.busy.has(chatKey)) throw new AgentError("CC06_SESSION", "请使用独立对话，等待上一条请求结束")
        if (used.has(name)) throw new AgentError("TOOL_DENIED", "本轮已使用此客服操作")
        const previous = this.current(chatKey)?.id
        if (!previous && name !== "identify_customer") throw new AgentError("CC06_IDENTIFY", "请在当前对话中先识别测试客户")
        if (!available(name)) throw new AgentError("TOOL_DENIED", "当前阶段不允许此操作")
        const params = flow.params(name, args, inputs)
        if (previous) params.session_id = previous
        if (!queries.has(name)) used.add(name)
        this.busy.add(chatKey)
        try {
          try {
            validateArgs({ inputSchema: original }, params)
          } catch (err) {
            // 公开参数已经通过校验，模型不可能修复仅宿主可见的凭证。
            if (err instanceof AgentError && err.code === "INVALID_TOOL_ARGS" &&
                (name === "identify_customer" || name === "verify_otp" || name === "backup_verification")) {
              throw new AgentError("CC06_INPUT", "请在工具面板检查本次模拟凭证的格式")
            }
            throw err
          }
          const result = await this.call(name, params, signal)
          if (signal?.aborted) throw new AgentError("CANCELLED", "已停止生成")
          const { status, data, error } = unpack(result)
          const received = data?.session_id
          if (received !== undefined && (typeof received !== "string" || !/^exp_[\w-]{1,124}$/.test(received) ||
              (previous && received !== previous))) {
            throw new AgentError("CC06_SESSION", "CC06 返回的会话与当前对话不匹配")
          }
          // NOT_FOUND 也可能分配会话，继续复用以保留上游的尝试次数。
          const id = previous ?? (name === "identify_customer" && typeof received === "string" ? received : undefined)
          if (id) {
            for (const [key, item] of this.sessions) if (item.expires <= Date.now()) this.sessions.delete(key)
            this.sessions.delete(chatKey)
            if (this.sessions.size >= 256) this.sessions.delete(this.sessions.keys().next().value!)
            this.sessions.set(chatKey, { id, flow, expires: Date.now() + 30 * 60_000 })
          }
          if (result.isError || status === "error") {
            const code = typeof error?.code === "string" && /^[A-Z_]{2,60}$/.test(error.code) ? error.code : "MCP_TOOL"
            if (code.startsWith("AUTH_") || code.startsWith("SESSION_")) flow.revoke()
            const hint = code.startsWith("AUTH_") ? "请先完成身份核验" : "客服工具请求未成功"
            throw new AgentError("MCP_TOOL", hint + "（" + code + "）", undefined, code)
          }
          if (!id || !data || typeof data !== "object") throw new AgentError("CC06_SESSION", "未获得 CC06 业务会话或结果")
          // 不把宿主的句柄、凭证和原始传输信息写入模型历史或前端事件。
          const secrets = [id, inputs.idNumber, inputs.otp, inputs.backupAnswer].filter((s): s is string => Boolean(s))
          if (name === "backup_verification") {
            const safe = backupResult(data, secrets)
            flow.accept(name, params, safe)
            return JSON.stringify({ status, data: safe })
          }
          flow.accept(name, params, data, searched)
          if (name === "query_transactions" && params.mode === "SEARCH") searched = true
          return JSON.stringify({ status, data }, (key, value) => {
            if (hidden.has(key) || ["conversation_id", "experiment_session_id", "receipt_token"].includes(key)) return undefined
            if (typeof value !== "string") return value
            for (const secret of secrets) value = value.split(secret).join("[已隐藏]")
            return value
          })
        } finally {
          this.busy.delete(chatKey)
        }
      },
    })))
    for (const name of remote.keys()) if (local.has(name)) throw new AgentError("MCP_CONFIG", "远程工具与本地工具重名")
    return new Map([...local, ...remote])
  }
}

export async function loadCc06(file = loadSetting("CC06_MCP_CONFIG")) {
  if (!file) return undefined
  let auth: string
  try {
    const settings = JSON.parse(readFileSync(resolve(__dirname, "..", file), "utf8"))
    const config = settings.mcpServers.cc06
    auth = config.headers.Authorization
    if (config.type !== "http" || config.url !== "http://127.0.0.1:12455/mcp/cc06" ||
        typeof auth !== "string" || !/^Bearer [!-~]+$/.test(auth)) throw new Error()
  } catch {
    throw new AgentError("MCP_CONFIG", "请检查 CC06_MCP_CONFIG 对应的本机 mcpServers 配置")
  }
  const client = createMcpClient("http://127.0.0.1:12455/mcp/cc06", auth)
  return new Cc06(await client.list(), client.call)
}
