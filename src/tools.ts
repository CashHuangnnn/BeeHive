import Ajv, { type SchemaObject } from "ajv"
import { performance } from "perf_hooks"
import { AgentError, ModelRejection } from "./errors"
import { backoff, cancelled, withDeadline } from "./deadline"
import { isTransient, type ToolIssue } from "./recovery"
import type { DiscoveryReport } from "./tool-search"

export type ToolArgs = Readonly<Record<string, unknown>>
export type InputSchema = {
  type: "object"
  properties: Record<string, SchemaObject>
  required?: string[]
  additionalProperties: false
}
export type ToolInfo = { name: string; description: string; inputSchema: InputSchema }
export type ToolPolicy = { timeoutMs?: number } & (
  | { kind: "read"; parallel?: boolean; retry?: boolean; deduplicate?: boolean }
  | { kind: "action" }
)
export type Tool = {
  description: string
  policy?: ToolPolicy
  // 宿主元数据，不随完整 Schema 发送。仅显式标注的只读工具参与按需加载。
  deferred?: { group: string; keywords: string[]; preload?: string[] }
  discoveryReport?: () => DiscoveryReport | undefined
  available?: () => boolean
  // 检查本次操作权限，不参与历史回放或参数纠错。
  authorize?: (args: ToolArgs) => void
  modelSchema?: InputSchema
  inputSchema?: InputSchema
  check?: (args: ToolArgs) => void
  run: (args: ToolArgs, signal?: AbortSignal) => Promise<string>
}
export type ToolRegistry = ReadonlyMap<string, Tool>
export const MAX_BATCH = 8
export const TOOL_SEARCH = "tool_search"
export type ToolCall = { name: string; callId: string; args?: ToolArgs; invalidArgs?: true }
export type ToolEvent =
  | { type: "tool_reused"; step: number; name: string; callId: string; args: ToolArgs; value: string }
  | { type: "tool_start"; step: number; name: string; callId: string; args: ToolArgs }
  | { type: "tool_retry"; step: number; callId: string; delayMs: number }
  | { type: "tool_error"; step: number; name: string; callId: string; error: ToolIssue; ms: number; started: boolean }
  | { type: "tool_end"; discovery?: DiscoveryReport; step: number; callId: string; value: string; ms: number }

export function checkBatch(calls: readonly ToolCall[]) {
  if (!calls.length || calls.length > MAX_BATCH) throw new ModelRejection("TOOL_LIMIT", "protocol_batch_cap", "单步工具数量超出范围")
  const ids = new Set<string>()
  for (const call of calls) {
    if (typeof call?.callId !== "string" || !/^[!-~]{1,256}$/.test(call.callId) || ids.has(call.callId) ||
        typeof call.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(call.name)) {
      throw new AgentError("MODEL_PROTOCOL", "工具请求缺少有效名称或唯一调用 ID")
    }
    ids.add(call.callId)
  }
}

// 旧的无参数工具也要校验，不能悄悄忽略多余字段。
const empty: InputSchema = { type: "object", properties: {}, additionalProperties: false }
const ajv = new Ajv({ strict: true, ownProperties: true })

export function registerTools(definitions: (Tool & { name: string })[]): ToolRegistry {
  const registry = new Map<string, Tool>()
  for (const { name, ...tool } of definitions) {
    if (name === TOOL_SEARCH || tool.discoveryReport) throw new Error("工具检索入口由宿主保留")
    if (tool.deferred && tool.policy?.kind !== "read") throw new Error("按需加载仅支持只读工具")
    const ms = tool.policy?.timeoutMs
    if (ms !== undefined && (!Number.isSafeInteger(ms) || ms <= 0 || ms > 2_147_483_647)) throw new RangeError("工具超时配置无效")
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || registry.has(name)) {
      throw new Error(`工具名称无效或重复：${name}`)
    }
    // 启动时编译，错误的定义立即暴露。Ajv 按 schema 对象缓存校验器。
    ajv.compile(tool.inputSchema ?? empty)
    registry.set(name, tool)
  }
  return registry
}

export function describeTools(tools: ToolRegistry): ToolInfo[] {
  return Array.from(tools, ([name, tool]) => ({
    name, description: tool.description, inputSchema: tool.modelSchema ?? tool.inputSchema ?? empty,
  }))
}

// 页面只能从服务端已有的工具中缩小范围。兼容旧版的布尔开关。
export function selectTools(tools: ToolRegistry, names: unknown): ToolRegistry {
  if (names === undefined || names === true) return tools
  const selected = new Map<string, Tool>()
  if (names === false) return selected
  if (!Array.isArray(names)) throw new Error("工具列表格式错误")
  for (const name of names) {
    const tool = tools.get(name)
    if (!tool || selected.has(name)) throw new Error("工具未注册或重复")
    selected.set(name, tool)
  }
  return selected
}

export function validateArgs(tool: Pick<Tool, "inputSchema" | "check">, raw: unknown = {}): ToolArgs {
  const validate = ajv.compile<ToolArgs>(tool.inputSchema ?? empty)
  if (!validate(raw)) {
    throw new AgentError("INVALID_TOOL_ARGS", "工具参数不符合声明，请检查必填字段、类型和格式")
  }
  // 结构合法后再检查时区或日历日期等业务约束。校验不得执行工具。
  tool.check?.(raw)
  return raw
}

// 所有模型共用同一个执行入口。查表、检查参数都成功以后才能发送 tool_start。
export async function executeTool(
  tools: ToolRegistry,
  call: ToolCall,
  context: { step: number; signal?: AbortSignal; remaining?: number; onEvent?: (event: ToolEvent) => void; takeRetry?: () => boolean },
): Promise<string> {
  const { step, signal, onEvent } = context
  const { name, callId } = call
  const tool = tools.get(name)
  if (!tool) throw new AgentError("TOOL_DENIED", "未授权的工具")
  if (call.invalidArgs) throw new AgentError("INVALID_TOOL_ARGS", "工具参数必须是有效 JSON 对象")
  const args = validateArgs(tool, call.args)
  tool.authorize?.(args)
  if (signal?.aborted) throw cancelled()
  const start = performance.now()
  onEvent?.({ type: "tool_start", step, name, callId, args: tool.discoveryReport ? {} : args })
  const policy = tool.policy
  const timeout = Math.min(policy?.timeoutMs ?? 15_000, context.remaining ?? Infinity)
  const value = await withDeadline(signal, timeout, new AgentError("TOOL_TIMEOUT", "工具执行超时"), async child => {
    try {
      return await tool.run(args, child)
    } catch (err) {
      if (child.aborted) throw cancelled()
      if (policy?.kind !== "read" || !policy.retry || !isTransient(err) || !context.takeRetry?.()) throw err
      const delayMs = 150 + Math.floor(Math.random() * 151)
      onEvent?.({ type: "tool_retry", step, callId, delayMs })
      await backoff(delayMs, child)
      if (child.aborted) throw cancelled()
      return tool.run(args, child)
    }
  })
  if (signal?.aborted) throw cancelled()
  if (typeof value !== "string") throw new AgentError("TOOL_FAILED", "工具返回了不支持的结果类型")
  const discovery = tool.discoveryReport?.()
  onEvent?.({ type: "tool_end", step, callId, value, ms: performance.now() - start, ...(discovery && { discovery }) })
  return value
}
