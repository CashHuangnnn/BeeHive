import { randomUUID } from "crypto"
import { AgentError } from "./errors"
import type { ToolArgs } from "./tools"

// 只有宿主可以提供这些一次性输入。绝不从用户文本、模型参数或 prior 推断同意。
export type Inputs = {
  idNumber?: string
  otp?: string
  backupAnswer?: string
  smsUnavailable?: boolean
  approvedAction?: "send_otp" | "request_human_handoff"
  transactionChoice?: string
}

const hints = {
  identify: "请在工具面板填写模拟证件号并识别客户。",
  identified: "已识别客户。请在工具面板确认发送模拟验证码。",
  otp: "在工具面板填写验证码。无法接收短信时可选择备用核验。",
  fallback: "短信核验不可用，请开始备用核验。",
  backup: "请在工具面板的专用输入框提交本题答案，勿发到聊天中。",
  verified: "身份核验已通过，可以按日期查询交易。",
  choose: "请从本次搜索结果中确认一笔交易后再查详情。",
  empty: "没有匹配记录，可以调整条件重新查询。",
  detail: "已查询确认的交易。请按记录区分失败、扣账和冲正。",
  blocked: "当前无法继续核验，可确认请求转人工。",
  handoff: "转人工请求已生成，尚未接通人工坐席。",
}
type Phase = keyof typeof hints
type Candidate = { choice: string; event: string; tail: string; label: string }
type Data = Record<string, unknown>

function denied(): never {
  throw new AgentError("TOOL_DENIED", "当前阶段不允许此操作，请检查工具面板和交易确认状态")
}
function invalid(): never {
  throw new AgentError("MCP_PROTOCOL", "客服服务返回的流程状态或交易信息无效")
}
// 本机 BCA 模拟数据以整印尼盾记账。其余币种保留原始单位，避免推测小数位。
export function displayAmount(value: unknown, currency: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 ||
      typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return undefined
  return value.toLocaleString("en-US") + " " + currency + (currency === "IDR" ? "" : "（最小单位）")
}
function candidates(data: Data): Candidate[] {
  if (!Array.isArray(data.matches) || data.matches.length > 50) return invalid()
  const ids = new Set<string>()
  return data.matches.map(row => {
    const { event_id: event, card_last4: tail, occurred_at: at, merchant_name, amount_minor, currency } = row ?? {}
    const amount = displayAmount(amount_minor, currency)
    if (typeof event !== "string" || !event || event.length > 128 || ids.has(event) ||
        typeof tail !== "string" || !/^\d{4}$/.test(tail) || typeof at !== "string" ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(at) || !amount) return invalid()
    ids.add(event)
    const merchant = typeof merchant_name === "string" ? merchant_name.slice(0, 100) : "未注明商户"
    const label = [at.slice(0, 19).replace("T", " "), merchant, amount, "尾号 " + tail].join(" · ")
    return { choice: randomUUID(), event, tail, label }
  })
}

// 一个实例只属于一个业务会话。状态仅由成功的 MCP 回包推进。
export class Sop06 {
  private phase: Phase = "identify"
  private choices: Candidate[] = []
  private confirmed?: Candidate
  private question?: string
  private backupEligible = false
  private sendsLeft = true

  // 面板展示当前阶段可供用户选择的操作。实际暴露给模型还要满足本轮授权。
  private tools(): string[] {
    const read = ["get_card_info", "query_transactions"]
    switch (this.phase) {
      case "identify": return ["identify_customer"]
      case "identified": return ["send_otp"]
      case "otp": return ["verify_otp", "backup_verification", ...(this.sendsLeft ? ["send_otp"] : [])]
      case "fallback":
      case "backup": return ["backup_verification"]
      case "verified":
      case "choose": return read
      case "empty": return [...read, "request_human_handoff"]
      case "detail": return [...read, "compare_transaction_amount", "request_human_handoff"]
      case "blocked": return ["request_human_handoff"]
      case "handoff": return []
    }
  }

  view() {
    const hint = this.phase === "backup" && this.question ? this.question + " " + hints.backup : hints[this.phase]
    return { phase: this.phase, hint, allowed: this.tools(),
      choices: this.choices.map(({ choice, label }) => ({ choice, label })) }
  }

  private picked(input: Inputs) {
    return this.choices.find(c => c.choice === input.transactionChoice)
  }

  allows(name: string, input: Inputs): boolean {
    if (!this.tools().includes(name)) return false
    if (input.transactionChoice) return name === "query_transactions" && !!this.picked(input)
    if (input.approvedAction) return input.approvedAction === name
    if (input.backupAnswer !== undefined) return name === "backup_verification" && this.phase === "backup"
    if (input.otp) return name === "verify_otp"
    if (input.smsUnavailable) return name === "backup_verification" && this.phase !== "backup"
    switch (name) {
      case "send_otp":
      case "verify_otp":
      case "request_human_handoff": return false
      case "backup_verification": return this.phase === "fallback" || (this.phase === "otp" && this.backupEligible)
      default: return true
    }
  }

  authorizeQuery(args: ToolArgs, input: Inputs) {
    if (input.transactionChoice) {
      if (!this.picked(input) || args.mode !== "DETAIL" || Object.keys(args).length !== 1) return denied()
    } else if (args.mode === "DETAIL" || "event_id" in args) return denied()
  }

  // 即使模型伪造 ID，或者前一步改变了状态，执行时也只能使用当前会话的可信绑定。
  params(name: string, args: ToolArgs, input: Inputs): Record<string, unknown> {
    if (!this.allows(name, input)) return denied()
    const params = { ...args }
    if (name === "identify_customer") {
      if (!input.idNumber) throw new AgentError("CC06_INPUT", "请在工具面板填写测试证件号")
      params.id_number = input.idNumber
    }
    if (name === "verify_otp") params.otp = input.otp
    if (name === "backup_verification") {
      if (this.phase === "backup") params.answer = input.backupAnswer
      else if (this.phase === "otp" && input.smsUnavailable) params.fallback_reason = "SMS_UNAVAILABLE"
    }
    if (name === "query_transactions") {
      this.authorizeQuery(args, input)
      if (input.transactionChoice) {
        const chosen = this.picked(input)!
        params.event_id = chosen.event
        params.card_last4 = chosen.tail
      } else if (args.mode !== "SEARCH" && args.mode !== "CODE") return denied()
    }
    if ((name === "compare_transaction_amount" || name === "request_human_handoff") && this.confirmed) {
      params.event_id = this.confirmed.event
      params.card_last4 = this.confirmed.tail
    }
    return params
  }

  revoke() {
    this.phase = "blocked"
    this.question = undefined
    this.choices = []
    this.confirmed = undefined
  }

  accept(name: string, params: ToolArgs, data: Data, appendSearch = false) {
    const s = data.status
    if (name === "query_transactions") {
      if (data.mode !== params.mode) return invalid()
      if (data.mode === "SEARCH") {
        // 同一轮多页查询取并集。下一轮首次成功搜索会整体替换旧选择。
        const page = candidates(data)
        const known = new Set(this.choices.map(c => c.event))
        this.choices = appendSearch ? [...this.choices, ...page.filter(c => !known.has(c.event))] : page
        this.confirmed = undefined
        this.phase = this.choices.length ? "choose" : "empty"
      } else if (data.mode === "DETAIL") {
        const selected = this.choices.find(c => c.event === params.event_id && c.tail === params.card_last4)
        if (!selected || data.event_id !== selected.event || data.card_last4 !== selected.tail) return invalid()
        this.confirmed = selected
        this.choices = []
        this.phase = "detail"
      }
      return
    }
    if (name === "get_card_info" || name === "compare_transaction_amount") return
    if (name === "request_human_handoff") {
      if (data.next_action !== "TRANSFER_TO_HUMAN" || data.transferred === true) return invalid()
      this.revoke()
      this.phase = "handoff"
      return
    }
    if (name === "identify_customer") {
      if (s === "IDENTIFIED") this.phase = "identified"
      else if (s === "LIMIT_REACHED") this.phase = "blocked"
      else if (s !== "NOT_FOUND") return invalid()
      return
    }
    if (s === "FAILED" || s === "NOT_AVAILABLE" || s === "EXPIRED") return this.revoke()
    if (s === "VERIFIED" && (name === "verify_otp" || name === "backup_verification")) {
      this.question = undefined
      this.phase = "verified"
      return
    }
    if (name === "send_otp" && s === "SENT") {
      this.phase = "otp"
      this.sendsLeft = data.sends_left !== 0
      this.backupEligible ||= !this.sendsLeft
    } else if (name === "verify_otp" && s === "WRONG") this.backupEligible = true
    else if (["LOCKED", "SEND_LIMIT_REACHED", "NO_MOBILE_ON_FILE"].includes(String(s))) this.phase = "fallback"
    else if (name === "backup_verification" && (s === "QUESTION" || s === "CLARIFY")) {
      const text = (data.question as { text?: unknown } | undefined)?.text
      if (typeof text !== "string" || !text.trim()) return invalid()
      this.question = text
      this.phase = "backup"
    }
    else return invalid()
  }
}
