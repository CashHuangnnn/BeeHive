import type { StreamStats } from "./stream"
import type { CompactStep } from "./compaction"
import { disclosedTools, hasHistorySource, isWebTool, planDisclosure, rejectScopeConflict, type Disclosure, type DisclosurePlan } from "./disclosure"
import { isHistoryTool } from "./history-tools"
import { project, type ContextPolicy, type ContextReport, type Reference } from "./context"
import { performance } from "perf_hooks"
import { backoff, cancelled, withDeadline } from "./deadline"
import { AgentError, ModelRejection, type RejectionReason } from "./errors"
import { BudgetRejection, budgetNotice, checkWebBatch, skippedResults, type WebBudget, type WebEvidence } from "./web-recovery"
import type { ToolResult } from "./recovery"
import { SEARCH, TurnToolSearch, type DiscoveryOptions } from "./tool-search"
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
  disclosure?: Disclosure
  recovering?: boolean
  reportStream?: (stats: StreamStats) => void
  repairLimit?: number
  reference?: Reference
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
  stream?: StreamStats; recoveryRequests?: number
  nextAction?: "retry" | "correct_request" | "finalize" | "regenerate" | "fallback" | "fail" | "compact"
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
  | { type: "model_start"; step: number; deferred?: number; disclosure?: Disclosure; messages: number; tools: string[]; phase?: ModelContext["phase"]; plainTextRepair?: boolean; context?: ContextReport }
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
  discovery?: DiscoveryOptions
  disclosure?: DisclosurePlan
  compact?: CompactStep
  usageInput?: () => number | undefined
  canRetryRequest?: () => boolean
  context?: ContextPolicy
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
  const { prior = [], onEvent, reserveMs = 0 } = options
  // HTTP 入口提前选档。直接运行带历史工具的循环也必须先收窄工具范围。
  const disclosure = options.disclosure ?? ([...tools.keys()].some(isHistoryTool) ? planDisclosure(question, tools) : undefined)
  const evidence = !disclosure || disclosure.scope === "public" ? options.evidence : undefined
  const limits = turnLimits(options.limits)
  if (!Number.isSafeInteger(reserveMs) || reserveMs < 0 || reserveMs >= limits.timeoutMs) throw new RangeError("无效的回答预留时间")
  const history: Message[] = [...prior, { type: "user", text: question }]
  let priorSize = prior.length
  if (options.discovery && tools.has(SEARCH)) throw new Error("工具名 tool_search 由宿主保留")
  const discovery = options.discovery && new TurnToolSearch(question, options.discovery)
  // 检索是本轮临时控制消息。保留同轮协议配对，不将短查询或加载状态带入归档及恢复。
  const committed = () => history.slice(priorSize).filter(m => !discovery ||
    !((m.type === "tool_call" || m.type === "tool_result") && m.name === SEARCH))
  let usedHistory = false, usedWeb = false
  let historySource = false
  const deadline = performance.now() + limits.timeoutMs
  const toolDeadline = reserveMs ? deadline - reserveMs : undefined
  return withDeadline(options.signal, limits.timeoutMs, new AgentError("TURN_TIMEOUT", "本轮执行超时"), async signal => {
    const scheduler = new TurnScheduler(tools, limits, signal, onEvent, toolDeadline)
    let regenerations = 0, recoveries = 0, retried = false
    let overflow = false
    let correction: "scope" | "budget" | undefined
    let next: ModelContext["phase"] = "normal"
    let notice: string | undefined
    for (let step = 1; step <= maxSteps; step++) {
      if (signal.aborted) throw cancelled()
      let start = performance.now()
      const web = evidence?.budget()
      const researchDone = usedWeb && web && !web.remainingSources && !web.remainingFetches
      const closing = researchDone || next === "repair" || next === "final" || step === maxSteps ||
        (toolDeadline !== undefined && start >= toolDeadline)
      const eligible = closing ? new Map<string, Tool>() : scheduler.available()
      const scoped = disclosedTools(eligible, disclosure, historySource)
      const correctingBudget = next === "correct" && correction === "budget"
      for (const name of scoped.keys()) {
        if ((usedHistory && isWebTool(name)) || (usedWeb && isHistoryTool(name)) ||
            (correctingBudget && !isWebTool(name))) scoped.delete(name)
      }
      // 先隔离能力范围，再为检索和真正调用各留一步及一次额度，最后一步只用于作答。
      const canSearch = !correctingBudget && step + 2 <= maxSteps && scheduler.remainingCalls >= 2
      const projectionTools = discovery?.project(scoped, canSearch, historySource)
      const enabled = projectionTools?.visible ?? scoped
      const available = describeTools(enabled)
      const phase: ModelContext["phase"] = next === "repair" ? "repair" : !enabled.size ? "final" : next
      const capacity = { batchCapacity: enabled.size ? scheduler.batchCapacity : 0, remainingCalls: scheduler.remainingCalls }
      const meta: Diagnostics = { phase, ...web, ...capacity, corrections: correction ? 1 : 0, regenerations, recoveryRequests: recoveries }
      const context: ModelContext = {
        phase, batchCapacity: capacity.batchCapacity, web, notice, disclosure: disclosure?.scope,
        reportStream(stats) { meta.stream = stats },
        repairLimit: phase === "repair" ? Math.min(4096, Math.max(1, Math.floor((deadline - start - 1000) * .06))) : undefined,
        materials: phase === "repair" && web?.sources ? evidence?.materials() : undefined,
        report(reason, length, names) {
          meta.finishReason = ["stop", "length", "tool_calls", "content_filter"].includes(reason) ? reason : "other"
          meta.textLength = length
          Object.assign(meta, counts(names))
        },
      }
      let projection: ReturnType<typeof project> | undefined
      try {
        const policy = context.materials && options.context
          ? { ...options.context, digest: undefined, memories: undefined,
            reserve: options.context.reserve ?? options.context.output,
            output: Math.min(options.context.output, context.repairLimit ?? 4096) } : options.context
        if (policy) {
          const envelope = [phase, web, notice, context.batchCapacity, context.disclosure]
          projection = project(history, priorSize, available, policy, overflow, context.materials, envelope)
          if (options.compact && !overflow && next === "normal" && !closing) {
            const attempt = await options.compact({ history, priorSize, preview: projection, signal,
              remaining: () => (toolDeadline ?? deadline) - performance.now(),
              remeasure: (messages, size, digest) =>
                project(messages, size, available, { ...policy, digest }, false, undefined, envelope) })
            if (attempt) {
              history.splice(0, attempt.removed)
              priorSize -= attempt.removed
              projection = attempt.preview
              projection.report.auto = attempt.report
              start = performance.now()
            }
          }
        }
      } catch (err) {
        // 本地预算失败时没有发起模型请求。保留已获得的来源，不虚构一次模型调用。
        if (!(err instanceof AgentError) || err.code !== "CONTEXT_LIMIT" || signal.aborted) throw err
        const text = evidence?.fallback()
        if (!text) throw err
        onEvent?.({ type: "turn_degraded", code: err.code })
        return [...committed(), { type: "answer", text }]
      }
      const input = projection?.input ?? history
      context.reference = projection?.reference
      onEvent?.({ type: "model_start", step, phase, messages: input.length, tools: available.map(t => t.name),
        ...(disclosure && { disclosure: disclosure.scope }),
        ...(projectionTools && { deferred: projectionTools.deferred }),
        ...(projection && { context: projection.report }),
        ...(context.materials ? { plainTextRepair: true } : {}) })
      if (signal.aborted) throw cancelled()
      let reply: Reply
      let calls: ToolCall[] = []
      try {
        const ask = (child: AbortSignal) => model(input, available, child, context)
        // 检索阶段连模型请求也有截止时间，避免一次慢推理耗尽留给总结的时间。
        reply = toolDeadline === undefined ? await ask(signal) :
          await withDeadline(signal, Math.max(1, Math.ceil((enabled.size ? toolDeadline : deadline - 250) - start)),
            enabled.size ? new AgentError("RESEARCH_TIMEOUT", "检索时间已用完") :
              new AgentError("MODEL_TIMEOUT", "回答超时"), ask)
        if (signal.aborted) throw cancelled()
        calls = reply.type === "answer" ? [] : callsOf(reply)
        if (meta.finishReason === undefined) Object.assign(meta, counts(calls.map(c => c.name)), { textLength: reply.text?.length ?? 0 })
        validateReply(reply)
        if ((disclosure || discovery) && !correctingBudget && !closing && calls.length) {
          const lookup = enabled.get(SEARCH)
          const mixed = !!lookup && calls.length > 1 && calls.some(c => c.name === SEARCH)
          rejectScopeConflict(calls, lookup ? new Map(eligible).set(SEARCH, lookup) : eligible, enabled, mixed)
        }
        const requestsHistory = calls.some(call => isHistoryTool(call.name))
        const requestsWeb = calls.some(call => isWebTool(call.name))
        if ((requestsHistory && (requestsWeb || usedWeb)) || (requestsWeb && usedHistory)) {
          throw new AgentError("TOOL_DENIED", "历史查询和联网搜索需要分轮执行")
        }
        if (reply.type !== "answer" && (phase === "repair" || evidence || discovery)) {
          if (!enabled.size) throw new ModelRejection("INVALID_ANSWER", "tool_call_in_answer_only", "仅回答阶段仍在请求工具")
          if (evidence && web) checkWebBatch(calls, { ...web, ...capacity }, evidence, tools, enabled)
        }
      } catch (err) {
        if (signal.aborted) throw cancelled()
        if (!(err instanceof AgentError)) throw err
        // 明确的输入溢出最多重试一次，需要实际缩小请求，并继续消耗原有步数与时间。
        if (err.code === "MODEL_CONTEXT_OVERFLOW" && phase !== "repair" && options.context && projection &&
            recoveries < 2 && !overflow && step < maxSteps && performance.now() < deadline) {
          options.context.meter?.record()
          const reduced = project(history, priorSize, available, options.context, true, context.materials)
          if (reduced.report.estimated < projection.report.estimated - (projection.report.adjustment ?? 0)) {
            recoveries++
            overflow = true
            onEvent?.({ type: "model_end", step, ms: performance.now() - start, action: "rejected",
              code: err.code, ...meta, nextAction: "compact" })
            continue
          }
        }
        // 已有证据时，流中断和输出耗尽共用一次无工具补答。格式、鉴权、参数和权限错误不重放。
        const transport = ["MODEL_STREAM_SIZE_LIMIT", "STREAM_INTERRUPTED", "MODEL_STREAM_IDLE", "MODEL_STREAM_STALLED"].includes(err.code)
        const transient = err.code === "MODEL_NETWORK" || err.code === "MODEL_HEADER_TIMEOUT" ||
          (err.code === "MODEL_HTTP" && [429, 500, 502, 503, 504].includes(err.upstreamStatus ?? 0))
        const invalid = err.code === "INVALID_ANSWER" || (evidence &&
          (err.code === "MODEL_LENGTH" || (!enabled.size && err.code === "TOOL_LIMIT") || (transport && !!web?.sources)))
        const limit = evidence && enabled.size > 0 && (err.code === "TOOL_LIMIT" || err.code === "RESEARCH_TIMEOUT")
        const now = performance.now()
        const remainingSteps = maxSteps - step
        const remainingMs = Math.max(0, Math.floor(deadline - now))
        const canContinue = recoveries < 2 && remainingSteps > 0 && remainingMs > (reserveMs ? 250 : 0)
        const delay = Math.max(err.retryAfterMs ?? 0, 200) + Math.floor(Math.random() * 150)
        const canRetry = canContinue && transient && !retried && phase !== "repair" &&
          options.canRetryRequest?.() && (enabled.size ? toolDeadline ?? deadline : deadline) - now > delay + 1000
        const recoverable = invalid || limit || transient || transport ||
          ["MODEL_INCOMPLETE", "MODEL_TIMEOUT", "MODEL_CONTEXT_OVERFLOW"].includes(err.code)
        const scopeConflict = err instanceof ModelRejection && err.reason === "tool_scope_conflict"
        const canCorrect = !correction && remainingSteps >= 2 && (toolDeadline === undefined || now < toolDeadline) &&
          (scopeConflict ? enabled.size > 0 : err instanceof BudgetRejection && (enabled.has("web_search") || enabled.has("web_fetch")))
        let nextAction: Diagnostics["nextAction"]
        if (canRetry) {
          retried = true
          nextAction = "retry"
        } else if (canContinue && (scopeConflict || limit)) {
          if (scopeConflict) {
            notice = "上批请求全部未执行。仅使用本步提供的工具，不复用上批参数。资料不足时说明限制。"
          } else if (err instanceof BudgetRejection) {
            notice = budgetNotice(err.limit)
            if (err.recordable) {
              const skipped = calls.map(call => ({ ...call, args: call.args ?? {} }))
              history.push(toolReply(skipped), ...skippedResults(skipped, err.limit))
            }
          } else notice = err instanceof ModelRejection && err.reason === "protocol_batch_cap"
            ? budgetNotice(err.reason) : "检索阶段已结束，请根据现有材料作答。"
          if (canCorrect) {
            correction = scopeConflict ? "scope" : "budget"
            next = "correct"
            nextAction = "correct_request"
          } else {
            next = "final"
            nextAction = "finalize"
          }
        } else if (canContinue && invalid && !regenerations && (!web?.sources || remainingMs > 2000 || !reserveMs)) {
          regenerations++
          next = "repair"
          notice = undefined
          nextAction = "regenerate"
        }
        const text = nextAction || !recoverable ? undefined : evidence?.fallback()
        onEvent?.({ type: "model_end", step, ms: now - start, action: "rejected", code: err.code,
          ...meta, reason: err instanceof ModelRejection ? err.reason : undefined,
          remainingSteps, remainingMs, nextAction: nextAction ?? (text ? "fallback" : "fail") })
        if (signal.aborted) throw cancelled()
        if (nextAction) {
          recoveries++
          if (nextAction === "retry") await backoff(delay, signal)
          continue
        }
        if (!text) throw err
        onEvent?.({ type: "turn_degraded", code: err.code })
        return [...committed(), { type: "answer", text }]
      }
      options.context?.meter?.record(projection?.sample, options.usageInput?.())
      onEvent?.({ type: "model_end", step, ms: performance.now() - start, action: reply.type, count: calls.length, ...meta })
      if (signal.aborted) throw cancelled()
      if (reply.type === "answer") return [...committed(), reply]
      if (step === maxSteps) break
      next = "normal"
      notice = undefined
      const batch = await scheduler.run(calls, step, enabled)
      historySource ||= batch.results.some(hasHistorySource)
      usedHistory ||= batch.calls.some(call => isHistoryTool(call.name))
      usedWeb ||= batch.calls.some(call => isWebTool(call.name))
      const extra = { ...(reply.text !== undefined ? { text: reply.text } : {}),
        ...(reply.reasoning !== undefined ? { reasoning: reply.reasoning } : {}) }
      history.push(toolReply(batch.calls, extra), ...(evidence ? evidence.collect(batch.results) : batch.results))
      // 只有整批调用和结果已配对、资料已筛选，才能从此处跳到只读的总结阶段。
      if (!signal.aborted && options.checkpoint && batch.results.some(r => !r.error && (!discovery || r.name !== SEARCH))) {
        options.checkpoint({ step, remainingCalls: scheduler.remainingCalls, messages: committed(),
          materials: evidence?.materials(), stats: evidence?.stats(), web: evidence?.budget() })
      }
    }
    throw new AgentError("STEP_LIMIT", `达到步数上限（${maxSteps}），仍未得到最终回答`)
  })
}
