import { performance } from "perf_hooks"
import { cancelled, withDeadline } from "./deadline"
import { AgentError, ModelRejection, type RejectionReason } from "./errors"
import { BudgetRejection, budgetNotice, checkWebBatch, skippedResults, type WebBudget, type WebEvidence } from "./web-recovery"
import type { ToolResult } from "./recovery"
import { TurnScheduler, turnLimits, type TurnLimits } from "./scheduler"
import { describeTools, type Tool, type ToolCall, type ToolEvent, type ToolInfo, type ToolRegistry } from "./tools"
export type { Tool } from "./tools"

// 一个 assistant 消息对应一个模型步骤。保留单调用格式，兼容既有客户端和对话。
export type ToolReply = { reasoning?: string; text?: string } & (
  | ({ type: "tool_call" } & ToolCall)
  | { type: "tool_calls"; calls: ToolCall[] }
)
export type Reply = { type: "answer"; text: string; reasoning?: string } | ToolReply
export type Message = { type: "user"; text: string } | Reply | ToolResult

export function callsOf(reply: ToolReply): ToolCall[] {
  if (reply.type === "tool_calls") return reply.calls
  const { name, callId, args, invalidArgs } = reply
  return [{ name, callId, ...(args !== undefined ? { args } : {}), ...(invalidArgs ? { invalidArgs } : {}) }]
}

export function toolReply(calls: ToolCall[], extra: { text?: string; reasoning?: string } = {}): ToolReply {
  return calls.length === 1
    ? { type: "tool_call", ...calls[0], ...extra }
    : { type: "tool_calls", calls, ...extra }
}

export type ModelContext = {
  phase: "normal" | "correct" | "final" | "repair"
  batchCapacity: number
  web?: WebBudget
  notice?: string
  materials?: ReturnType<WebEvidence["materials"]>
  report?: (finishReason: string, textLength: number, names: string[]) => void
}
type Diagnostics = Partial<WebBudget> & {
  phase?: ModelContext["phase"]; reason?: RejectionReason; finishReason?: string
  textLength?: number; hasToolCalls?: boolean; requestedCalls?: number; requestedSearches?: number; requestedFetches?: number
  batchCapacity?: number; remainingCalls?: number; remainingSteps?: number; remainingMs?: number
  corrections?: number; regenerations?: number
  nextAction?: "correct_request" | "finalize" | "regenerate" | "fallback" | "fail"
}
function counts(names: string[]) {
  return { requestedCalls: names.length, hasToolCalls: names.length > 0,
    requestedSearches: names.filter(n => n === "web_search").length, requestedFetches: names.filter(n => n === "web_fetch").length }
}
export type Model = (history: readonly Message[], tools: readonly ToolInfo[], signal?: AbortSignal, context?: ModelContext) => Promise<Reply>

// 只认可结构化 tool_calls。文本中的控制标记既不是答案，也绝不能转成工具调用。
export function containsToolMarkup(text: string) {
  return /<\s*\/?\s*(?:[|｜]{1,2}\s*DSML\s*[|｜]{1,2}|tool_calls?\b|function_calls\b)/i.test(text)
}

export function validateReply(reply: Reply) {
  const reason = containsToolMarkup(reply.text ?? "") ? "markup_in_text" :
    containsToolMarkup(reply.reasoning ?? "") ? "markup_in_reasoning" :
    reply.type === "answer" && !reply.text.trim() ? "empty_text" : undefined
  if (reason) throw new ModelRejection("INVALID_ANSWER", reason, "模型没有生成有效回答，已拦截空内容或工具标记")
}

export type LoopEvent =
  | { type: "model_start"; step: number; messages: number; tools: string[]; phase?: ModelContext["phase"]; plainTextRepair?: boolean }
  | (Diagnostics & { type: "model_end"; step: number; ms: number; action: Reply["type"] | "rejected"; count?: number; code?: AgentError["code"] })
  | { type: "turn_degraded"; code: AgentError["code"] }
  | ToolEvent

export type BatchCheckpoint = {
  step: number
  remainingCalls: number
  messages: Message[]
  materials?: ModelContext["materials"]
  stats?: ReturnType<WebEvidence["stats"]>
  web?: WebBudget
}

type TurnOptions = {
  prior?: readonly Message[]
  onEvent?: (event: LoopEvent) => void
  signal?: AbortSignal
  limits?: Partial<TurnLimits>
  reserveMs?: number
  evidence?: WebEvidence
  checkpoint?: (batch: BatchCheckpoint) => void
}

export async function runTurn(
  question: string,
  model: Model,
  tools: ToolRegistry,
  maxSteps = 4,
  options: TurnOptions = {},
): Promise<Message[]> {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw new RangeError("maxSteps 必须是正安全整数")
  const { prior = [], onEvent, evidence, reserveMs = 0 } = options
  const limits = turnLimits(options.limits)
  if (!Number.isSafeInteger(reserveMs) || reserveMs < 0 || reserveMs >= limits.timeoutMs) throw new RangeError("无效的回答预留时间")
  const history: Message[] = [...prior, { type: "user", text: question }]
  const deadline = performance.now() + limits.timeoutMs
  const toolDeadline = reserveMs ? deadline - reserveMs : undefined
  return withDeadline(options.signal, limits.timeoutMs, new AgentError("TURN_TIMEOUT", "本轮执行超时"), async signal => {
    const scheduler = new TurnScheduler(tools, limits, signal, onEvent, toolDeadline)
    let corrections = 0, regenerations = 0
    let next: ModelContext["phase"] = "normal"
    let notice: string | undefined
    for (let step = 1; step <= maxSteps; step++) {
      if (signal.aborted) throw cancelled()
      const start = performance.now()
      const closing = next === "repair" || next === "final" || step === maxSteps ||
        (toolDeadline !== undefined && start >= toolDeadline)
      const enabled = closing ? new Map<string, Tool>() : new Map(scheduler.available())
      if (next === "correct") {
        for (const name of enabled.keys()) if (name !== "web_search" && name !== "web_fetch") enabled.delete(name)
      }
      const available = describeTools(enabled)
      const phase: ModelContext["phase"] = next === "repair" ? "repair" : !enabled.size ? "final" : next
      const capacity = { batchCapacity: enabled.size ? scheduler.batchCapacity : 0, remainingCalls: scheduler.remainingCalls }
      const web = evidence?.budget()
      const meta: Diagnostics = { phase, ...web, ...capacity, corrections, regenerations }
      const context: ModelContext = {
        phase, batchCapacity: capacity.batchCapacity, web, notice,
        materials: phase === "repair" && web?.sources ? evidence?.materials() : undefined,
        report(reason, length, names) {
          meta.finishReason = ["stop", "length", "tool_calls", "content_filter"].includes(reason) ? reason : "other"
          meta.textLength = length
          Object.assign(meta, counts(names))
        },
      }
      onEvent?.({ type: "model_start", step, phase, messages: history.length, tools: available.map(t => t.name),
        ...(context.materials ? { plainTextRepair: true } : {}) })
      if (signal.aborted) throw cancelled()
      let reply: Reply
      let calls: ToolCall[] = []
      try {
        const ask = (child: AbortSignal) => model(history, available, child, context)
        // 检索阶段连模型请求也有截止时间，避免一次慢推理耗尽留给总结的时间。
        reply = toolDeadline === undefined ? await ask(signal) :
          await withDeadline(signal, Math.max(1, Math.ceil((enabled.size ? toolDeadline : deadline - 250) - start)),
            enabled.size ? new AgentError("RESEARCH_TIMEOUT", "检索时间已用完") :
              new AgentError("MODEL_TIMEOUT", "回答超时"), ask)
        if (signal.aborted) throw cancelled()
        calls = reply.type === "answer" ? [] : callsOf(reply)
        if (meta.finishReason === undefined) Object.assign(meta, counts(calls.map(c => c.name)), { textLength: reply.text?.length ?? 0 })
        validateReply(reply)
        if (reply.type !== "answer" && (phase === "repair" || evidence)) {
          if (!enabled.size) throw new ModelRejection("INVALID_ANSWER", "tool_call_in_answer_only", "仅回答阶段仍在请求工具")
          if (evidence && web) checkWebBatch(calls, { ...web, ...capacity }, evidence, tools, enabled)
        }
      } catch (err) {
        if (signal.aborted) throw cancelled()
        if (!(err instanceof AgentError)) throw err
        // 仅回答阶段的超大工具批次也属于无效回答，不能让 final / repair 互相跳转。
        const invalid = err.code === "INVALID_ANSWER" || (evidence &&
          (err.code === "MODEL_LENGTH" || (!enabled.size && err.code === "TOOL_LIMIT")))
        const limit = evidence && enabled.size > 0 && (err.code === "TOOL_LIMIT" || err.code === "RESEARCH_TIMEOUT")
        if (!invalid && !limit && !(evidence && ["MODEL_INCOMPLETE", "MODEL_TIMEOUT", "STREAM_INTERRUPTED", "MODEL_HTTP"].includes(err.code))) {
          throw err
        }
        const now = performance.now()
        const remainingSteps = maxSteps - step
        const remainingMs = Math.max(0, Math.floor(deadline - now))
        const canContinue = remainingSteps > 0 && remainingMs > (reserveMs ? 250 : 0)
        const canCorrect = err instanceof BudgetRejection && !corrections && remainingSteps >= 2 &&
          (toolDeadline === undefined || now < toolDeadline) && (enabled.has("web_search") || enabled.has("web_fetch"))
        let nextAction: Diagnostics["nextAction"]
        if (canContinue && limit) {
          if (err instanceof BudgetRejection) {
            notice = budgetNotice(err.limit)
            if (err.recordable) {
              const skipped = calls.map(call => ({ ...call, args: call.args ?? {} }))
              history.push(toolReply(skipped), ...skippedResults(skipped, err.limit))
            }
          } else notice = err instanceof ModelRejection && err.reason === "protocol_batch_cap"
            ? budgetNotice(err.reason) : "检索阶段已结束，请根据现有材料作答。"
          if (canCorrect) {
            corrections++
            next = "correct"
            nextAction = "correct_request"
          } else {
            next = "final"
            nextAction = "finalize"
          }
        } else if (canContinue && invalid && !regenerations) {
          regenerations++
          next = "repair"
          notice = undefined
          nextAction = "regenerate"
        }
        const text = nextAction ? undefined : evidence?.fallback()
        onEvent?.({ type: "model_end", step, ms: now - start, action: "rejected", code: err.code,
          ...meta, reason: err instanceof ModelRejection ? err.reason : undefined,
          remainingSteps, remainingMs, nextAction: nextAction ?? (text ? "fallback" : "fail") })
        if (signal.aborted) throw cancelled()
        if (nextAction) continue
        if (!text) throw err
        onEvent?.({ type: "turn_degraded", code: err.code })
        return [...history.slice(prior.length), { type: "answer", text }]
      }
      onEvent?.({ type: "model_end", step, ms: performance.now() - start, action: reply.type, count: calls.length, ...meta })
      if (signal.aborted) throw cancelled()
      if (reply.type === "answer") return [...history.slice(prior.length), reply]
      if (step === maxSteps) break
      next = "normal"
      notice = undefined
      const batch = await scheduler.run(calls, step, enabled)
      const extra = { ...(reply.text !== undefined ? { text: reply.text } : {}),
        ...(reply.reasoning !== undefined ? { reasoning: reply.reasoning } : {}) }
      history.push(toolReply(batch.calls, extra), ...(evidence ? evidence.collect(batch.results) : batch.results))
      // 只有整批调用和结果已配对、资料已筛选，才能从此处跳到只读的总结阶段。
      if (!signal.aborted && options.checkpoint && batch.results.some(r => !r.error)) {
        options.checkpoint({ step, remainingCalls: scheduler.remainingCalls, messages: history.slice(prior.length),
          materials: evidence?.materials(), stats: evidence?.stats(), web: evidence?.budget() })
      }
    }
    throw new AgentError("STEP_LIMIT", `达到步数上限（${maxSteps}），仍未得到最终回答`)
  })
}
