import { performance } from "perf_hooks"
import { isDeepStrictEqual } from "util"
import { cancelled } from "./deadline"
import { AgentError } from "./errors"
import { classify, failedResult, type ToolResult } from "./recovery"
import { checkBatch, executeTool, type ToolCall, type ToolEvent, type ToolRegistry } from "./tools"

export type TurnLimits = { maxCalls: number; concurrency: number; maxRetries: number; timeoutMs: number }
export const defaults: Readonly<TurnLimits> = Object.freeze({
  maxCalls: 12, concurrency: 3, maxRetries: 2, timeoutMs: 120_000,
})

export function turnLimits(options?: Partial<TurnLimits>): TurnLimits {
  const limits = { ...defaults, ...options }
  for (const [key, n] of Object.entries(limits)) {
    if (!Number.isSafeInteger(n) || n < (key === "maxRetries" ? 0 : 1) || n > 2_147_483_647) {
      throw new RangeError("无效的执行限制 " + key)
    }
  }
  return limits
}

// 每个 runTurn 独占一个调度器。工具声明、并发和重试额度都由宿主控制。
export class TurnScheduler {
  private calls = 0
  private retries = 0
  private failed: ToolCall[] = []
  private answerOnly = false
  private actionTaken = false

  constructor(
    private readonly tools: ToolRegistry,
    private readonly limits: TurnLimits,
    private readonly signal: AbortSignal,
    private readonly emit?: (event: ToolEvent) => void,
  ) {}

  available(): ToolRegistry {
    if (this.answerOnly || this.calls >= this.limits.maxCalls) return new Map()
    if (!this.failed.length && !this.actionTaken) return this.tools
    // 一旦进入纠错阶段，模型只能补查已授权的只读工具。每轮最多一次有副作用的操作。
    return new Map([...this.tools].filter(([, tool]) => tool.policy?.kind === "read"))
  }

  async run(calls: readonly ToolCall[], step: number, enabled: ToolRegistry) {
    checkBatch(calls)
    if (this.calls + calls.length > this.limits.maxCalls) throw new AgentError("TOOL_LIMIT", "本轮工具调用额度不足")
    // 先审查整批再执行，防止先执行前半批，随后才发现越权、重复失败或副作用冲突。
    const parallel = calls.map(call => {
      const tool = enabled.get(call.name)
      if (!tool) throw new AgentError("TOOL_DENIED", "未授权的工具或当前阶段禁止调用")
      // 未声明策略的旧工具按有副作用处理，避免新接入时默认放开重复执行。
      if (tool.policy?.kind !== "read") {
        if (calls.length !== 1) throw new AgentError("TOOL_DENIED", "会改变业务状态的操作必须单独请求")
        this.actionTaken = true
      }
      if (this.failed.some(prev => prev.name === call.name && prev.invalidArgs === call.invalidArgs &&
          isDeepStrictEqual(prev.args ?? {}, call.args ?? {}))) {
        throw new AgentError("TOOL_REPEAT", "重复提交相同的失败请求，已停止本轮")
      }
      return tool.policy?.kind === "read" && tool.policy.parallel === true
    })
    this.calls += calls.length
    const results: ToolResult[] = new Array(calls.length)
    const publicCalls = calls.slice()
    const batch = new AbortController()
    const abort = () => batch.abort()
    if (this.signal.aborted) throw cancelled()
    this.signal.addEventListener("abort", abort, { once: true })

    const runOne = async (index: number) => {
      if (batch.signal.aborted) throw cancelled()
      const call = calls[index]
      const { name, callId } = call
      const start = performance.now()
      let started = false
      try {
        const value = await executeTool(enabled, call, {
          step, signal: batch.signal,
          onEvent: e => {
            if (e.type === "tool_start") started = true
            this.emit?.(e)
          },
          takeRetry: () => {
            if (this.retries >= this.limits.maxRetries) return false
            this.retries++
            return true
          },
        })
        results[index] = { type: "tool_result", name, callId, value }
      } catch (err) {
        if (batch.signal.aborted) throw cancelled()
        const error = classify(err, enabled.get(name)?.policy?.kind === "read")
        if (!error) {
          if (err instanceof AgentError) throw err
          throw new AgentError("TOOL_FAILED", "工具执行异常，本轮已停止")
        }
        this.failed.push(call)
        if (error.action !== "correct") this.answerOnly = true
        // 不回显未通过校验的原始字段，包含语法损坏的 JSON 和可能伪造的宿主参数。
        if (!started) publicCalls[index] = { name, callId, args: {}, invalidArgs: true }
        results[index] = failedResult(call, error)
        this.emit?.({ type: "tool_error", step, name, callId, error, ms: performance.now() - start, started })
      }
    }

    try {
      // 连续的独立读可共享有限数量的 worker。每个串行工具都是屏障，不跨越它调度。
      let next = 0
      while (next < calls.length) {
        if (!parallel[next]) {
          await runOne(next++)
        } else {
          let end = next + 1
          while (end < calls.length && parallel[end]) end++
          const worker = async () => {
            while (next < end && !batch.signal.aborted) await runOne(next++)
          }
          const workers = Array.from({ length: Math.min(end - next, this.limits.concurrency) }, worker)
          try {
            await Promise.all(workers)
          } catch (fatal) {
            abort()
            await Promise.allSettled(workers)
            throw fatal
          }
        }
      }
      return { calls: publicCalls, results }
    } finally {
      this.signal.removeEventListener("abort", abort)
    }
  }
}
