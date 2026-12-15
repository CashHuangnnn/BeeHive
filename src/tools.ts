import Ajv, { type SchemaObject } from "ajv"
import { performance } from "perf_hooks"
import { AgentError } from "./errors"

export type ToolArgs = Readonly<Record<string, unknown>>
export type InputSchema = {
  type: "object"
  properties: Record<string, SchemaObject>
  required?: string[]
  additionalProperties: false
}
export type ToolInfo = { name: string; description: string; inputSchema: InputSchema }
export type Tool = {
  description: string
  inputSchema?: InputSchema
  check?: (args: ToolArgs) => void
  run: (args: ToolArgs, signal?: AbortSignal) => Promise<string>
}
export type ToolRegistry = ReadonlyMap<string, Tool>
export type ToolCall = { name: string; callId: string; args?: ToolArgs }
export type ToolEvent =
  | { type: "tool_start"; step: number; name: string; callId: string; args: ToolArgs }
  | { type: "tool_end"; step: number; callId: string; value: string; ms: number }

// 旧的无参数工具也要校验，不能悄悄忽略多余字段。
const empty: InputSchema = { type: "object", properties: {}, additionalProperties: false }
const ajv = new Ajv({ strict: true, ownProperties: true })

export function registerTools(definitions: (Tool & { name: string })[]): ToolRegistry {
  const registry = new Map<string, Tool>()
  for (const { name, ...tool } of definitions) {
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
    name, description: tool.description, inputSchema: tool.inputSchema ?? empty,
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
  context: { step: number; signal?: AbortSignal; onEvent?: (event: ToolEvent) => void },
): Promise<string> {
  const { step, signal, onEvent } = context
  const { name, callId } = call
  const tool = tools.get(name)
  if (!tool) throw new AgentError("TOOL_DENIED", `未授权的工具：${name}`)
  const args = validateArgs(tool, call.args)
  if (signal?.aborted) throw new Error("已停止生成")
  const start = performance.now()
  onEvent?.({ type: "tool_start", step, name, callId, args })
  const value = await tool.run(args, signal)
  onEvent?.({ type: "tool_end", step, callId, value, ms: performance.now() - start })
  return value
}
