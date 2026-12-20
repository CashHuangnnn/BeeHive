import { contextPolicy, project } from "./context"
import { performance } from "perf_hooks"
import { mockModel, tools } from "./agent"
import { profiles } from "./budget"
import { withDeadline } from "./deadline"
import { AgentError } from "./errors"
import { parseHistory } from "./history"
import { withHistoryTools } from "./history-tools"
import { validateReply, type Message } from "./loop"
import { modelSettings } from "./models"
import { formatSearchResults, withWebSearch } from "./search"
import type { Resume } from "./session"
import type { Progress, Work } from "./run"
import { loadPrices, startAgentTrace } from "./trace"
import type { OnlineModel } from "./turn"

// 只恢复已完成的一整批只读结果。永远不向恢复模型暴露工具或重新提交用户请求。
export function resumeTurn(online: OnlineModel): Resume {
  return (session, saved, log) => {
    const point = saved.checkpoint
    if (!point || point.version !== 1 || !Number.isSafeInteger(point.deadline) ||
        (point.profile !== "general" && point.profile !== "web") || !!point.settings === session.mock) return
    const budget = profiles[point.profile]
    const step = 1 + saved.events.reduce((max, e) => e.type === "model_start" ? Math.max(max, e.step) : max, 0)
    if (step > budget.maxSteps || point.step >= step || point.step < 1 ||
        point.remainingCalls < 0 || point.remainingCalls > budget.limits.maxCalls) return
    let messages: Message[], settings: ReturnType<typeof modelSettings> | undefined
    try {
      settings = point.settings && modelSettings(point.settings)
      const local = withHistoryTools(tools)
      const registry = point.profile === "web" ? withWebSearch(local) : local
      // 复用配对与参数校验，临时闭合当前轮，空答案不送入模型。
      messages = parseHistory([...point.messages, { type: "answer", text: "" }], registry).slice(0, -1)
      if (messages.some(m => m.type === "answer" ||
        (m.type === "tool_result" && registry.get(m.name)?.policy?.kind !== "read"))) return
    } catch { return }
    const question = messages[0]
    if (question?.type !== "user" || !messages.some(m => m.type === "tool_result" && !m.error)) return
    const prior = session.history(question.text)
    const history = [...prior, ...messages]
    const work: Work = async (signal, send) => {
      const timeout = new AgentError("TURN_TIMEOUT", "任务已超过原定截止时间")
      const ms = Math.min(point.deadline - Date.now(), budget.limits.timeoutMs)
      if (ms <= 0) throw timeout
      let replaying = true
      const trace = startAgentTrace((...args) => { if (!replaying) log(...args) }, settings?.model ?? "mock", prior.length, {
        profile: point.profile, flashPrices: loadPrices(undefined, "deepseek-flash"), prices: settings && loadPrices(undefined, settings.model),
        reasoningEffort: settings?.reasoningEffort, webStats: () => point.stats ?? {},
      })
      for (const e of saved.events) {
        if (e.type === "model_start" || e.type === "model_end" || e.type === "usage" || e.type.startsWith("tool_")) {
          trace.observe(e as Progress)
        }
      }
      replaying = false
      const emit = (event: Progress) => {
        if (signal.aborted) return
        trace.observe(event)
        send(event)
      }
      const start = performance.now()
      // 重启只带回当前会话摘要。个人记忆凭证不落盘，恢复时不重新读取其他会话的资料。
      let requested = false
      try {
        const view = project(history, prior.length, [], {
          ...contextPolicy(point.profile, settings?.model), digest: session.summary })
        emit({ type: "model_start", step, phase: "final", messages: view.input.length, tools: [], context: view.report })
        requested = true
        const answer = await withDeadline(signal, ms, timeout, async child => {
          const model = settings ? online({ ...settings, maxTokens: budget.maxTokens, signal: child, emit }) : mockModel
          const reply = await model(view.input, [], child, { phase: "final", recovering: true, batchCapacity: 0, web: point.web, reference: view.reference,
            notice: "服务中断后根据已经取得的材料完成回答，不足之处请明确说明。" })
          validateReply(reply)
          if (reply.type !== "answer") throw new AgentError("INVALID_ANSWER", "恢复阶段只能生成答案")
          return reply
        })
        emit({ type: "model_end", step, action: "answer", phase: "final", ms: performance.now() - start, count: 0 })
        trace.end("ok")
        return { type: "done", outcome: "ok", messages: [...messages, answer], metrics: trace.summary() }
      } catch (error) {
        if (!signal.aborted && error instanceof AgentError && point.materials?.length) {
          if (requested) emit({ type: "model_end", step, action: "rejected", code: error.code, ms: performance.now() - start, count: 0 })
          emit({ type: "turn_degraded", code: error.code })
          trace.end("degraded")
          const text = "恢复后未能生成综合回答，以下为已保存的检索资料。\n\n" +
            formatSearchResults(JSON.stringify({ results: point.materials }))
          return { type: "done", outcome: "degraded", messages: [...messages, { type: "answer", text }], metrics: trace.summary() }
        }
        trace.end(signal.aborted ? "cancelled" : "error")
        throw error
      }
    }
    return { work, step }
  }
}
