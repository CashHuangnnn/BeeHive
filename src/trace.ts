import { performance } from "perf_hooks"
import type { LoopEvent } from "./loop"
import type { ProviderEvent } from "./stream"
import type { Log } from "./logger"
import { loadSetting } from "./config"
import type { profiles } from "./budget"
import { defaultModel, minimalEffort, models, type Effort, type ModelId } from "./models"

export function elapsed(start: number) {
  return Math.round((performance.now() - start) * 100) / 100
}

// 单价为每百万 tokens 的人民币价格，实际价格由部署方提供。计费字段不完整时不展示金额。
export function loadPrices(read: (key: string) => string | undefined = loadSetting, model: ModelId = defaultModel) {
  if (models[model].provider !== "deepseek") return
  const prefix = model === "deepseek-v4-pro" ? "DEEPSEEK_PRO_" : "DEEPSEEK_"
  const rates = ["INPUT", "CACHED", "OUTPUT"].map(key => {
    const value = read(prefix + key + "_CNY_PER_M")
    return value && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN
  })
  if (rates.every(Number.isFinite)) return { input: rates[0], cached: rates[1], output: rates[2] }
}

type TraceOptions = {
  reasoningEffort?: Effort
  profile?: keyof typeof profiles
  prices?: ReturnType<typeof loadPrices>
  webStats?: () => Record<string, number>
}

// 调用 ID 只在内存中配对。日志使用本轮递增的序号，避免原始参数、结果和供应商 ID 落盘。
export function startAgentTrace(log: Log, model: "mock" | ModelId, priorMessages: number, options: TraceOptions = {}) {
  const start = performance.now()
  let steps = 0, toolCalls = 0, toolErrors = 0, retries = 0, reused = 0, sequence = 0
  let modelStart: number | undefined
  const active = new Map<string, { step: number; name: string; seq: number; start: number }>()
  let ended = false
  const { profile, prices } = options
  const usage = new Map<number, { input: number; output: number; cached?: number }>()
  let compacted = false, incomplete = false
  let degraded = false, rejected = 0, corrections = 0, regenerations = 0
  const selection = { model, modelVersion: model === "mock" ? undefined : models[model].version,
    reasoningEffort: options.reasoningEffort }
  log("info", "agent.start", { ...selection, priorMessages, profile })

  function summary() {
    let inputTokens = 0, outputTokens = 0, cachedTokens = 0
    let cachedKnown = true
    for (const { input, output, cached } of usage.values()) {
      inputTokens += input
      outputTokens += output
      if (cached === undefined) cachedKnown = false
      else cachedTokens += cached
    }
    const usageComplete = !incomplete && steps > 0 && usage.size === steps + Number(compacted)
    const costCny = prices && usageComplete && cachedKnown ?
      ((inputTokens - cachedTokens) * prices.input + cachedTokens * prices.cached + outputTokens * prices.output) / 1_000_000 : undefined
    return { ...selection, profile, rejected, corrections, regenerations, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, usageComplete,
      cachedTokens: cachedKnown && usage.size ? cachedTokens : undefined, costCny, ...options.webStats?.() }
  }

  function observe(event: LoopEvent | ProviderEvent) {
    if (ended) return
    switch (event.type) {
      case "delta":
        return
      case "usage": {
        const { input, output, reasoning } = event
        if ([input, output, reasoning].every(n => Number.isSafeInteger(n) && n >= 0)) {
          const cached = event.cached !== undefined && Number.isSafeInteger(event.cached) &&
            event.cached >= 0 && event.cached <= input ? event.cached : undefined
          usage.set(steps, { input, output, cached })
          log("info", "model.usage", { step: steps, input, output, cached, reasoningTokens: reasoning })
        }
        return
      }
      case "model_start":
        if (event.context?.auto) {
          const { outcome, turns, ms, usage: cost, attempts, stopped, trigger } = event.context.auto
          compacted = true
          incomplete = !!event.context.auto.incomplete
          if (cost) usage.set(0, cost)
          log("info", "context.compact", { outcome, turns, ms, attempts, stopped, trigger, input: cost?.input, output: cost?.output })
        }
        steps = event.step
        if (event.phase === "correct") corrections++
        if (event.phase === "repair") regenerations++
        modelStart = performance.now()
        log("info", "model.start", { step: steps, phase: event.phase, disclosure: event.disclosure, messages: event.messages, tools: event.tools.length,
          model, reasoningEffort: event.plainTextRepair && model !== "mock" ? minimalEffort(model) : options.reasoningEffort, inputEstimate: event.context?.estimated,
          meter: event.context?.meter, adjustment: event.context?.adjustment, inputBudget: event.context?.budget, keepTokens: event.context?.keep,
          condensed: event.context?.condensed, pruned: event.context?.pruned, recalled: event.context?.recalled })
        return
      case "turn_degraded":
        degraded = true
        return
      case "model_end":
        modelStart = undefined
        if (event.action === "rejected") rejected++
        log(event.code ? "warn" : "info", "model.end", {
          step: event.step, outcome: event.nextAction === "fail" ? "error" : event.code ? "rejected" : "ok", code: event.code, action: event.action, count: event.count, ms: Math.round(event.ms * 100) / 100,
          phase: event.phase, reason: event.reason, nextAction: event.nextAction, finishReason: event.finishReason,
          textLength: event.textLength, hasToolCalls: event.hasToolCalls, requestedCalls: event.requestedCalls,
          requestedSearches: event.requestedSearches, requestedFetches: event.requestedFetches,
          sources: event.sources, pagesRead: event.pagesRead, remainingSources: event.remainingSources,
          remainingFetches: event.remainingFetches, batchCapacity: event.batchCapacity, remainingCalls: event.remainingCalls,
          remainingSteps: event.remainingSteps, remainingMs: event.remainingMs,
          corrections: event.corrections, regenerations: event.regenerations,
          recoveryRequests: event.recoveryRequests, usageMissing: !usage.has(event.step),
          streamBytes: event.stream?.bytes, frames: event.stream?.frames, firstDeltaMs: event.stream?.firstDeltaMs,
          maxGapMs: event.stream?.maxGapMs, textBytes: event.stream?.textBytes,
          reasoningBytes: event.stream?.reasoningBytes, toolBytes: event.stream?.toolBytes,
        })
        return
      case "tool_reused":
        reused++
        log("info", "tool.reused", { step: event.step, name: event.name, seq: ++sequence })
        return
      case "tool_start": {
        toolCalls++
        const fields = { step: event.step, name: event.name, seq: ++sequence }
        active.set(event.callId, { ...fields, start: performance.now() })
        log("info", "tool.start", fields)
        return
      }
      case "tool_retry": {
        retries++
        const item = active.get(event.callId)
        log("warn", "tool.retry", { step: event.step, name: item?.name, seq: item?.seq, delayMs: event.delayMs })
        return
      }
      case "tool_error":
      case "tool_end": {
        const item = active.get(event.callId)
        active.delete(event.callId)
        const fields = { step: event.step, ms: Math.round(event.ms * 100) / 100 }
        if (event.type === "tool_error") {
          toolErrors++
          log("warn", event.started ? "tool.end" : "tool.rejected", {
            ...fields, name: event.name, seq: item?.seq ?? ++sequence, outcome: "error", code: event.error.code,
          })
        } else {
          log("info", "tool.end", { ...fields, name: item?.name, seq: item?.seq, outcome: "ok" })
        }
      }
    }
  }

  function end(outcome: "ok" | "error" | "cancelled" | "degraded") {
    if (ended) return
    ended = true
    if (outcome === "ok" && degraded) outcome = "degraded"
    const level = outcome === "ok" ? "info" : outcome === "error" ? "error" : "warn"
    if (modelStart !== undefined) log(level, "model.end", { step: steps, outcome, ms: elapsed(modelStart) })
    for (const { step, name, seq, start } of active.values()) {
      if (outcome === "error") toolErrors++
      log(level, "tool.end", { step, name, seq, outcome, ms: elapsed(start) })
    }
    log(level, "agent.end", { steps, toolCalls, toolErrors, retries, reused, outcome, ms: elapsed(start), ...summary() })
  }
  return { observe, end, summary, get degraded() { return degraded } }
}
