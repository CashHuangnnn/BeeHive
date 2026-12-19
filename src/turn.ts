import { runTurn, type Model } from "./loop"
import type { StreamOptions } from "./stream"
import type { Log } from "./logger"
import { profiles } from "./budget"
import { loadPrices, startAgentTrace } from "./trace"
import { mockModel, tools } from "./agent"
import { createWebSession } from "./search"
import type { McpCall } from "./mcp"
import { parseHistory } from "./history"
import { selectTools } from "./tools"
import type { Cc06 } from "./cc06"
import type { Inputs } from "./sop06"
import type { Progress, Work } from "./run"
import type { Session } from "./session"
import { modelSettings } from "./models"

export type OnlineModel = (options: StreamOptions) => Model
export type Integrations = { cc06?: Cc06; unavailable?: boolean; search?: McpCall }
export const source = (name: string) => tools.has(name) ? "native" : name === "web_search" || name === "web_fetch" ? "exa" : "cc06"

// 公开的工具范围和本轮的用户确认分开检查。模型历史不会被用作授权依据。
function privateInputs(data: Record<string, unknown>): Inputs {
  const { idNumber, otp, backupAnswer, smsUnavailable, transactionChoice, approvedAction } = data
  if ((idNumber !== undefined && (typeof idNumber !== "string" || !/^\d{16}$/.test(idNumber))) ||
      (otp !== undefined && (typeof otp !== "string" || !/^\d{6}$/.test(otp))) ||
      (backupAnswer !== undefined && (typeof backupAnswer !== "string" || !backupAnswer.trim() || backupAnswer.length > 500)) ||
      (transactionChoice !== undefined && (typeof transactionChoice !== "string" || !/^[a-f0-9-]{36}$/.test(transactionChoice))) ||
      (smsUnavailable !== undefined && typeof smsUnavailable !== "boolean") ||
      (approvedAction !== undefined && approvedAction !== "send_otp" && approvedAction !== "request_human_handoff")) {
    throw new Error("请检查客服面板输入的格式")
  }
  if ([idNumber, otp, backupAnswer, smsUnavailable, transactionChoice, approvedAction].filter(Boolean).length > 1) {
    throw new Error("每轮只能提交一项客服操作")
  }
  return { idNumber, otp, backupAnswer, smsUnavailable, transactionChoice, approvedAction }
}

// 新旧 API 使用同一套输入验证、业务授权、执行预算和模型调用逻辑。
export function prepareTurn(data: Record<string, unknown>, chatKey: string, log: Log, onlineModel: OnlineModel,
  { cc06, search }: Integrations, managed?: Session) {
  const mock = managed?.mock ?? (data.mock === true)
  if (mock && (data.model !== undefined || data.reasoningEffort !== undefined)) {
    throw new Error("模拟模型不能指定在线模型或思考强度")
  }
  const settings = mock ? undefined : modelSettings(data)
  if (typeof data?.question !== "string" || !data.question.trim() || data.question.length > 16000) {
    throw new Error("请输入 1 到 16000 个字符")
  }
  const inputs = privateInputs(data)
  const session = createWebSession(tools, search)
  const catalog = session.registry
  const registry = cc06?.bind(catalog, chatKey, inputs) ?? catalog
  const prior = managed?.history(data.question) ?? parseHistory(data.prior ?? [], registry)
  // 旧客户端传 true 或不传 tools 时仍只开启本地工具，MCP 必须逐个点名。
  const enabled = selectTools(Array.isArray(data.tools) ? registry : tools, data.tools)
  const remote = [...enabled.keys()].filter(name => source(name) === "cc06")
  if (!chatKey && remote.length) throw new Error("使用 CC06 需要有效的对话 ID")
  const phase = cc06?.view(chatKey)
  // 防止模型把客服结果拼进对外查询。只允许在没有客服工具和业务上下文时搜索。
  const web = enabled.has("web_search")
  if (!web && enabled.has("web_fetch")) throw new Error("读取网页需要同时启用联网检索")
  if (web && (managed?.hasBusiness || remote.length || (phase && phase.phase !== "identify") ||
      prior.some(m => m.type === "tool_result" && source(m.name) === "cc06"))) {
    throw new Error("请在不含 CC06 客服数据的新对话中使用联网搜索")
  }
  const intent = inputs.transactionChoice ? "query_transactions" : inputs.backupAnswer || inputs.smsUnavailable
    ? "backup_verification" : inputs.otp ? "verify_otp" : inputs.idNumber ? "identify_customer" : inputs.approvedAction
  if (intent && !enabled.get(intent)?.available?.()) throw new Error("当前阶段或确认信息无效，请检查已启用的工具及本次选择")
  if (phase?.phase === "backup" && !inputs.backupAnswer) {
    throw new Error("请在工具面板的专用输入框提交备用核验答案")
  }
  const question = inputs.idNumber ? "识别测试客户" :
    inputs.approvedAction === "send_otp" ? "发送模拟验证码" :
    inputs.smsUnavailable ? "开始备用核验" :
    inputs.backupAnswer ? "已通过工具面板提交本题的备用核验答案，请执行核验。" :
    inputs.otp ? "已通过工具面板提交模拟验证码，请执行核验。" :
    inputs.transactionChoice ? "已在面板确认交易，请查询该笔交易的详情并解释失败原因及扣账情况。" : data.question.trim()
  const profile = web ? "web" : remote.length ? "cc06" : "general"
  const budget = profiles[profile]
  const prices = settings && loadPrices(undefined, settings.model)
  const work: Work = async (signal, send, save) => {
    const deadline = Date.now() + budget.limits.timeoutMs
    const release = remote.length ? cc06?.reserve(chatKey) : undefined
    const trace = startAgentTrace(log, settings?.model ?? "mock", prior.length, {
      profile, prices, reasoningEffort: settings?.reasoningEffort, webStats: web ? session.stats : undefined,
    })
    const cancel = () => trace.end("cancelled")
    signal.addEventListener("abort", cancel, { once: true })
    function emit(event: Progress) {
      if (signal.aborted) return
      trace.observe(event)
      send(event)
    }
    try {
      const blocked = phase && remote.length === enabled.size && remote.length &&
        remote.every(name => !enabled.get(name)?.available?.())
      const model: Model = blocked && phase ? async () => ({ type: "answer", text: phase.hint })
        : settings ? onlineModel({ emit, signal, maxTokens: budget.maxTokens, ...settings }) : mockModel
      const messages = await runTurn(question, model, intent ? selectTools(enabled, [intent]) : enabled, budget.maxSteps, {
        prior,
        signal,
        onEvent: emit,
        limits: budget.limits, reserveMs: budget.reserveMs,
        evidence: web ? session : undefined,
        checkpoint: save && profile !== "cc06" ? point =>
          save({ ...point, version: 1, deadline, profile, settings }) : undefined,
      })
      trace.end("ok")
      return { type: "done", messages, outcome: trace.degraded ? "degraded" : "ok", metrics: trace.summary(),
        sop06: remote.length ? cc06?.view(chatKey) : undefined }
    } catch (err) {
      trace.end(signal.aborted ? "cancelled" : "error")
      throw err
    } finally {
      signal.removeEventListener("abort", cancel)
      release?.()
    }
  }
  return { work, business: remote.length > 0 }
}
