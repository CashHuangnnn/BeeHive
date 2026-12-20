import type { TokenMeter } from "./token-meter"
import type { Message, ModelContext } from "./loop"
import type { ToolInfo } from "./tools"
import { AgentError } from "./errors"
import { loadSetting } from "./config"
import { models, type ModelId } from "./models"
import { profiles } from "./budget"

export type Digest = { turns: number; excerpts: string[]; summary?: string }
export type ContextPolicy = {
  window: number; output: number; reserve?: number; headroom?: number
  digest?: Digest; memories?: string[]; meter?: TokenMeter; route?: string
}
export type SummaryUsage = { input: number; output: number; cached?: number }
export type AutoReport = { outcome: "model" | "local"; turns: number; ms: number; usage?: SummaryUsage
  attempts: number; trigger: "budget" | "storage"; incomplete?: boolean; stopped?: "timeout" | "error" | "no_savings" }
export type ContextReport = {
  auto?: AutoReport
  meter?: "usage" | "estimate"; adjustment?: number
  window: number; budget: number; before: number; estimated: number; output: number
  reserve: number; headroom: number; keep: number
  pruned: number; condensed: number; archived: number; recalled: number; overflow: boolean
}
export type Reference = { earlier?: Digest; notes?: string[] }

// DeepSeek 工作台按 DSH 的一半规划输入。预留空间与实际生成上限分开，避免放大流式响应与超时风险。
const halfDsh = { window: 524_288, reserve: 128_000, headroom: 32_768 } as const

export function contextWindow(raw?: string, deepseek = false) {
  if (!raw?.trim()) return deepseek ? halfDsh.window : 32_768
  const n = Number(raw)
  // 写错限额时回落到小窗口，避免一次拼写错误意外提高费用。
  return Number.isSafeInteger(n) && n >= 16_384 && n <= (deepseek ? halfDsh.window : 262_144) ? n : 32_768
}

export function contextPolicy(profile: keyof typeof profiles, model?: ModelId,
  raw = loadSetting("BEEHIVE_CONTEXT_TOKENS")): ContextPolicy {
  const deepseek = profile !== "cc06" && model !== undefined && models[model].provider === "deepseek"
  const window = contextWindow(raw, deepseek)
  const output = profiles[profile].maxTokens
  if (!deepseek || window <= 32_768) return { window, output }
  const scale = window / halfDsh.window
  return { window, output, reserve: Math.max(output, Math.floor(halfDsh.reserve * scale)),
    headroom: Math.floor(halfDsh.headroom * scale) }
}

export function contextLimits({ window, output, reserve = output, headroom = 2048 }: ContextPolicy) {
  const hard = window - reserve - headroom
  const budget = Math.min(Math.floor(window * .8), hard)
  const keep = Math.floor((window - reserve) * .16)
  return { window, output, reserve, headroom, hard, budget, keep }
}

export function tokens(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  let ascii = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++
  return Math.ceil(ascii / 3 + text.length - ascii)
}

function excerpt(text: string, length: number) {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean.length <= length) return clean
  const head = Math.floor(length * .72)
  return clean.slice(0, head).replace(/[\ud800-\udbff]$/, "") + "…" +
    clean.slice(head - length + 1).replace(/^[\udc00-\udfff]/, "")
}

// 只摘录问题与答案，不把工具输出、推理或指令标记提升为长期记忆。
export function fold(digest: Digest | undefined, turns: readonly Message[][]): Digest {
  const rows = digest?.excerpts.slice() ?? []
  let count = digest?.turns ?? 0
  for (const turn of turns) {
    const first = turn[0], last = turn[turn.length - 1]
    if (first?.type !== "user" || last?.type !== "answer") continue
    count++
    rows.push("#" + count + " 问 " + excerpt(first.text, 150) + " / 答 " + excerpt(last.text, 220))
  }
  // 保留任务起点及最近若干轮，摘要本身也有界。
  let size = rows.reduce((sum, row) => sum + tokens(row), 0)
  while (rows.length > 2 && (size > 1800 || rows.length > 12)) size -= tokens(rows.splice(1, 1)[0])
  return { turns: count, excerpts: rows, summary: digest?.summary }
}

export function formatReference(ref?: Reference) {
  return ref ? JSON.stringify(ref).replace(/</g, "\\u003c").replace(/>/g, "\\u003e") : ""
}

function shorten(value: string, limit: number) {
  if (value.length <= limit) return value
  // 保持剪枝后的网页结果可解析，保留来源链接。避免从 JSON 中间截断。
  try {
    const parsed = JSON.parse(value)
    if (Array.isArray(parsed?.results)) {
      const results = []
      for (const item of parsed.results) {
        if (typeof item?.url !== "string") continue
        const source = { url: item.url, title: excerpt(String(item.title ?? ""), 80),
          snippet: excerpt(String(item.snippet ?? ""), 100), truncated: true }
        if (JSON.stringify([...results, source]).length > limit - 70) break
        results.push(source)
      }
      return JSON.stringify({ results, truncated: true,
        omitted: (Number(parsed.omitted) || 0) + parsed.results.length - results.length })
    }
    if (typeof parsed?.text === "string" && typeof parsed.url === "string" && parsed.url.length < limit / 2) {
      return JSON.stringify({ url: parsed.url, text: excerpt(parsed.text, limit - parsed.url.length - 80), truncated: true })
    }
  } catch { /* 普通文本 */ }
  return "【工具输出节选】" + excerpt(value, limit - 12)
}

export function withoutReasoning(m: Message): Message {
  if (!("reasoning" in m)) return m
  const { reasoning: _, ...message } = m
  return message
}

export function turnsOf(history: readonly Message[]) {
  const groups: Message[][] = []
  let turn: Message[] = []
  for (const m of history) {
    turn.push(withoutReasoning(m))
    if (m.type === "answer") {
      groups.push(turn)
      turn = []
    }
  }
  if (turn.length) throw new AgentError("MODEL_PROTOCOL", "历史轮次未完整闭合")
  return groups
}

// 每步由原始历史重新生成独立的模型输入。裁剪绝不修改历史、回执和恢复检查点。
export function project(history: readonly Message[], priorSize: number, tools: readonly ToolInfo[],
  policy: ContextPolicy, forced = false, materials?: ModelContext["materials"], envelope?: unknown) {
  const { window, output, reserve, headroom, hard, budget, keep } = contextLimits(policy)
  const target = forced ? Math.floor(budget * .55) : budget
  const groups = turnsOf(history.slice(0, priorSize))
  const current = history.slice(priorSize)
  const notes = policy.memories?.slice() ?? []
  let earlier = policy.digest
  const pruned = new Set<Message>()
  let condensed = 0
  const size = (m: Message) => {
    if (!materials) return tokens(m) + 8
    if (m.type !== "user" && m.type !== "answer") return 0
    return tokens(m === current[0] ? m.text : m.text.slice(0, 1600)) + 8
  }
  const reference = (): Reference | undefined => earlier || notes.length
    ? { earlier, notes: notes.length ? notes : undefined } : undefined
  // 纯文本补答实际只发送近期问答与证据，按该路径计量，避免将工具历史计两次。
  let extra = tokens(tools) + 64
  if (materials) {
    extra += tokens(JSON.stringify(materials).replace(/</g, "\\u003c"))
    groups.splice(0, Math.max(0, groups.length - 2))
  }
  let total = [...groups.flat(), ...current].reduce((n, m) => n + size(m), extra)
  const raw = () => total + tokens(formatReference(reference()))
  const measure = (input: Message[]) => !materials && !forced
    ? policy.meter?.measure(input, [policy.route, envelope, tools, reference()], raw()) : undefined
  const measurement = measure([...groups.flat(), ...current])
  // 一旦改写了前缀便不能继续把旧用量当作实测值。初次投影仍保守留出差额。
  const adjustment = measurement?.extra ?? 0
  const cost = () => raw() + adjustment
  const before = cost()
  function prune(batch: Message[], limit: number) {
    if (materials) return
    for (let i = 0; i < batch.length; i++) {
      const m = batch[i]
      if (m.type !== "tool_result" || m.error || m.value.length <= limit) continue
      const next = { ...m, value: shorten(m.value, limit) }
      if (size(next) >= size(m)) continue
      batch[i] = next
      total -= size(m) - size(next)
      pruned.delete(m)
      pruned.add(next)
      if (cost() <= target && (!forced || cost() < before)) break
    }
  }
  if (before > target || forced) {
    for (const group of groups) {
      prune(group, forced ? 400 : 1000)
      if (cost() <= target && (!forced || cost() < before)) break
    }
    if (cost() > target || (forced && cost() >= before)) {
      // 从最新轮向前凑够保留量，跨过边界的完整轮次也保留。强制恢复先尝试只留最新一轮。
      const sizes = groups.map(group => group.reduce((sum, m) => sum + size(m), 0))
      let split = groups.length, kept = 0
      if (forced) split = groups.length > 1 ? groups.length - 1 : groups.length
      else while (split > 0 && kept < keep) kept += sizes[--split]
      if (split) {
        earlier = fold(earlier, groups.splice(0, split))
        for (; condensed < split; condensed++) total -= sizes[condensed]
      }
      // 最新轮次本身过大时仍须遵守输入预算。
      while (groups.length && cost() > target) {
        earlier = fold(earlier, [groups.shift()!])
        total -= sizes[condensed++]
      }
    }
    if (cost() > target || (forced && cost() >= before)) prune(current, forced ? 700 : 1800)
    if (cost() > hard) prune(current, 320)
    while (notes.length && cost() > hard) notes.pop()
    if (earlier && cost() > hard) earlier = undefined
  }
  if (cost() > hard) throw new AgentError("CONTEXT_LIMIT", "当前问题或工具结果超过输入预算，请缩短问题或拆分任务")
  const input = [...groups.flat(), ...current]
  const changed = condensed || pruned.size || earlier !== policy.digest || notes.length !== (policy.memories?.length ?? 0)
  const measured = changed ? measure(input) : measurement
  const report: ContextReport = { meter: measurement?.source ?? "estimate", adjustment, window, budget, output, reserve, headroom, keep, before, estimated: cost(), condensed,
    pruned: input.filter(m => pruned.has(m)).length,
    archived: policy.digest?.turns ?? 0, recalled: notes.length, overflow: forced }
  return { input, reference: reference(), report, sample: measured?.sample }
}
