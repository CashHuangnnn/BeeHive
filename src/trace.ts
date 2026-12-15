import { performance } from "perf_hooks"
import type { LoopEvent } from "./loop"
import type { ProviderEvent } from "./stream"
import type { Log } from "./logger"

export function elapsed(start: number) {
  return Math.round((performance.now() - start) * 100) / 100
}

// 一轮独立的计数器。只提取观测字段，不能把原始事件直接传给日志。
export function startAgentTrace(log: Log, model: "mock" | "deepseek-flash", priorMessages: number) {
  const start = performance.now()
  let steps = 0
  let toolCalls = 0
  let active: { kind: "model" | "tool"; start: number; name?: string } | undefined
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
        active = { kind: "model", start: performance.now() }
        log("info", "model.start", { step: steps, messages: event.messages, tools: event.tools.length })
        return
      case "model_end":
        active = undefined
        log("info", "model.end", {
          step: event.step, outcome: "ok", action: event.action, ms: Math.round(event.ms * 100) / 100,
        })
        return
      case "tool_start":
        toolCalls++
        // name 此时已通过本机注册表校验。callId、参数和返回值不落盘。
        active = { kind: "tool", start: performance.now(), name: event.name }
        log("info", "tool.start", { step: event.step, name: event.name })
        return
      case "tool_end":
        log("info", "tool.end", {
          step: event.step, name: active?.name, outcome: "ok", ms: Math.round(event.ms * 100) / 100,
        })
        active = undefined
    }
  }

  function end(outcome: "ok" | "error" | "cancelled") {
    // 客户端断开和异步调用抛错可能先后发生，一轮只结算一次。
    if (ended) return
    ended = true
    const level = outcome === "ok" ? "info" : outcome === "cancelled" ? "warn" : "error"
    if (active) {
      log(level, active.kind + ".end", { step: steps, name: active.name, outcome, ms: elapsed(active.start) })
    }
    log(level, "agent.end", { model, steps, toolCalls, outcome, ms: elapsed(start) })
  }
  return { observe, end }
}
