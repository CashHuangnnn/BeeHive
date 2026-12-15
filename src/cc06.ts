import { readFileSync } from "fs"
import { resolve } from "path"
import { loadSetting } from "./config"
import { AgentError } from "./errors"
import { createMcpClient, type McpCall, type McpResult } from "./mcp"
import { registerTools, validateArgs, type ToolArgs, type ToolInfo, type ToolRegistry } from "./tools"

// 本地准入清单同时覆盖上游面向其他宿主的说明。字段、枚举、必填项取自 tools/list。
const descriptions = new Map([
  ["identify_customer", "识别模拟客户。证件号由工具面板单独提供，禁止在聊天中索要。识别成功后仍需核验。"],
  ["send_otp", "向模拟客户发送短信验证码。仅在用户明确要求时发送一次。"],
  ["verify_otp", "核验本轮工具面板中的验证码，禁止在聊天中索要或生成验证码。"],
  ["backup_verification", "短信核验不可用时使用备用核验。先取题，等用户回答后原文提交，禁止猜测。"],
  ["get_card_info", "核验后列出信用卡，或根据用户确认的卡尾号查看详情。"],
  ["compare_transaction_amount", "核验后按交易 ID 或完整的金额、货币和类型核对额度。"],
  ["query_transactions", "核验后按 SEARCH、DETAIL 或 CODE 查询交易。"],
  ["request_human_handoff", "用户明确要求后生成转人工请求。不可声称人工坐席已接通。"],
])
const hidden = new Set(["session_id", "id_number", "otp"])
// 必须同时满足业务只读和同一会话可重试。即便是查询也不并发访问同一 CRM 会话。
const queries = new Set(["get_card_info", "compare_transaction_amount", "query_transactions"])
type Inputs = { idNumber?: string; otp?: string }
type Payload = { status: string; data?: Record<string, unknown>; error?: { code?: unknown } }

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
  const properties = Object.fromEntries(Object.entries(schema.properties).filter(([k]) => !hidden.has(k)))
  const required = schema.required?.filter(k => !hidden.has(k))
  const inputSchema = { ...schema, properties, required }
  return { name, description: descriptions.get(name)!, inputSchema, original: schema }
}

export class Cc06 {
  private readonly sessions = new Map<string, { id: string; expires: number }>()
  private readonly busy = new Set<string>()
  private readonly definitions: ReturnType<typeof adapt>[]

  constructor(discovered: ToolInfo[], private readonly call: McpCall) {
    this.definitions = discovered.filter(t => descriptions.has(t.name)).map(adapt)
    if (!this.definitions.some(t => t.name === "identify_customer")) {
      throw new AgentError("MCP_PROTOCOL", "CC06 未提供客户识别工具")
    }
  }

  // 仅共享工具定义。每轮重新绑定对话和一次性输入，不修改全局注册表。
  bind(local: ToolRegistry, chatKey = "", inputs: Inputs = {}): ToolRegistry {
    const used = new Set<string>()
    const remote = registerTools(this.definitions.map(({ name, description, inputSchema, original }) => ({
      name, description, inputSchema,
      policy: queries.has(name)
        ? { kind: "read" as const, retry: true, timeoutMs: 45_000 }
        : { kind: "action" as const, timeoutMs: 45_000 },
      run: async (args: ToolArgs, signal?: AbortSignal) => {
        if (!chatKey || this.busy.has(chatKey)) throw new AgentError("CC06_SESSION", "请使用独立对话，等待上一条请求结束")
        // 同一轮不要重复发码、提交凭证或重复转接。
        if (used.has(name)) throw new AgentError("TOOL_DENIED", "本轮已使用此客服操作")
        if (["identify_customer", "send_otp", "verify_otp", "request_human_handoff"].includes(name)) used.add(name)
        this.busy.add(chatKey)
        try {
          const now = Date.now()
          for (const [key, item] of this.sessions) if (item.expires <= now) this.sessions.delete(key)
          const previous = this.sessions.get(chatKey)?.id
          const params: Record<string, unknown> = { ...args }
          if (previous) params.session_id = previous
          else if (name !== "identify_customer") throw new AgentError("CC06_IDENTIFY", "请在当前对话中先识别测试客户")
          if (name === "identify_customer") {
            if (!inputs.idNumber) throw new AgentError("CC06_INPUT", "请在工具面板填写测试证件号")
            params.id_number = inputs.idNumber
          }
          if (name === "verify_otp") {
            if (!inputs.otp) throw new AgentError("CC06_INPUT", "请在工具面板填写本次模拟验证码")
            params.otp = inputs.otp
          }
          try {
            validateArgs({ inputSchema: original }, params)
          } catch (err) {
            // 公开参数已经通过校验，模型不可能修复仅宿主可见的凭证。
            if (err instanceof AgentError && err.code === "INVALID_TOOL_ARGS" &&
                (name === "identify_customer" || name === "verify_otp")) {
              throw new AgentError("CC06_INPUT", "请在工具面板检查本次模拟凭证的格式")
            }
            throw err
          }
          const result = await this.call(name, params, signal)
          const { status, data, error } = unpack(result)
          const received = data?.session_id
          if (received !== undefined && (typeof received !== "string" || !/^exp_[\w-]{1,124}$/.test(received) ||
              (previous && received !== previous))) {
            throw new AgentError("CC06_SESSION", "CC06 返回的会话与当前对话不匹配")
          }
          // NOT_FOUND 也可能分配会话，继续复用以保留上游的尝试次数。
          const id = previous ?? (name === "identify_customer" && typeof received === "string" ? received : undefined)
          if (id) {
            this.sessions.delete(chatKey)
            if (this.sessions.size >= 256) this.sessions.delete(this.sessions.keys().next().value!)
            this.sessions.set(chatKey, { id, expires: Date.now() + 30 * 60_000 })
          }
          if (result.isError || status === "error") {
            const code = typeof error?.code === "string" && /^[A-Z_]{2,60}$/.test(error.code) ? error.code : "MCP_TOOL"
            const hint = code.startsWith("AUTH_") ? "请先完成身份核验" : "客服工具请求未成功"
            throw new AgentError("MCP_TOOL", hint + "（" + code + "）", undefined, code)
          }
          if (!id || !data || typeof data !== "object") throw new AgentError("CC06_SESSION", "未获得 CC06 业务会话或结果")
          // 不把宿主的句柄、凭证和原始传输信息写入模型历史或前端事件。
          const secrets = [id, inputs.idNumber, inputs.otp].filter((s): s is string => Boolean(s))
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
