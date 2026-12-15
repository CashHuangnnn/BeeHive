import { performance } from "perf_hooks"
import type { LoopEvent } from "./loop"
import type { ProviderEvent } from "./stream"
import type { Log } from "./logger"

export function elapsed(start: number) {
  return Math.round((performance.now() - start) * 100) / 100
}

// 调用 ID 只在内存中配对。日志使用本轮递增的序号，避免原始参数、结果和供应商 ID 落盘。
export function startAgentTrace(log: Log, model: "mock" | "deepseek-flash", priorMessages: number) {
  const start = performance.now()
  let steps = 0, toolCalls = 0, toolErrors = 0, retries = 0, sequence = 0
  let modelStart: number | undefined
  const active = new Map<string, { step: number; name: string; seq: number; start: number }>()
  let ended = false
  log("info", "agent.start", { model, priorMessages })

  function observe(event: LoopEvent | ProviderEvent) {
    if (ended) return
    switch (event.type) {
      case "delta":
        return
      case "usage": {
        const { input, output, reasoning } = event
        if ([input, output, reasoning].every(n => Number.isSafeInteger(n) && n >= 0)) {
          log("info", "model.usage", { step: steps, input, output, reasoningTokens: reasoning })
        }
        return
      }
      case "model_start":
        steps = event.step
        modelStart = performance.now()
        log("info", "model.start", { step: steps, messages: event.messages, tools: event.tools.length })
        return
      case "model_end":
        modelStart = undefined
        log("info", "model.end", {
          step: event.step, outcome: "ok", action: event.action, count: event.count, ms: Math.round(event.ms * 100) / 100,
        })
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

  function end(outcome: "ok" | "error" | "cancelled") {
    if (ended) return
    ended = true
    const level = outcome === "ok" ? "info" : outcome === "cancelled" ? "warn" : "error"
    if (modelStart !== undefined) log(level, "model.end", { step: steps, outcome, ms: elapsed(modelStart) })
    for (const { step, name, seq, start } of active.values()) {
      if (outcome === "error") toolErrors++
      log(level, "tool.end", { step, name, seq, outcome, ms: elapsed(start) })
    }
    log(level, "agent.end", { model, steps, toolCalls, toolErrors, retries, outcome, ms: elapsed(start) })
  }
  return { observe, end }
}
