import { createHash, randomUUID } from "crypto"
import type { SessionStore } from "./persistence"
import { RunError } from "./run"

export type Memory = { id: string; text: string; pinned: boolean; updatedAt: number }

// 浏览器为自己的记忆库持有独立随机凭证。它不授予读取任何会话、运行或工具的权限。
export function memoryOwner(token: unknown) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) {
    throw new RunError(403, "MEMORY_AUTH", "缺少本浏览器的记忆凭证")
  }
  return createHash("sha256").update("beehive/memory/v1/" + token).digest("hex")
}

export function validMemory(text: unknown): text is string {
  return typeof text === "string" && text.trim().length > 0 && text.length <= 280 &&
    !/[\x00-\x1f\x7f]|\d{13,}|(?:sk-|exp_)[\w-]{8,}|bearer\s+\S+|(?:otp|验证码|密码|密钥|password|api[_ -]?key)\s*[:=：是]\s*\S+/i.test(text)
}

export function manageMemory(store: SessionStore, owner: string, data: Record<string, unknown>) {
  const items = store.memories(owner)
  const { action, id, text, pinned } = data
  if (action === "list") return items
  if (action === "clear") {
    store.removeMemory(owner)
    return []
  }
  const existing = items.find(m => m.id === id)
  if (id !== undefined && !existing) throw new RunError(404, "MEMORY_NOT_FOUND", "记忆不存在，请刷新列表")
  if (action === "delete" && existing) {
    store.removeMemory(owner, existing.id)
  } else if (action === "save") {
    if (!validMemory(text) || typeof pinned !== "boolean") {
      throw new RunError(400, "INVALID_MEMORY", "请保存 1 到 280 字的单行内容，不要包含凭证或长号码")
    }
    const content = text.trim()
    if (!existing && items.length >= 64) throw new RunError(409, "MEMORY_FULL", "最多保存 64 条记忆")
    if (items.some(m => m.id !== id && m.text === content)) throw new RunError(409, "DUPLICATE_MEMORY", "已保存相同记忆")
    if (pinned && items.filter(m => m.id !== id && m.pinned).length >= 2) {
      throw new RunError(409, "PIN_LIMIT", "最多置顶两条偏好")
    }
    store.saveMemory(owner, { id: existing?.id ?? randomUUID(), text: content, pinned, updatedAt: Date.now() })
  } else throw new RunError(400, "MEMORY_ACTION", "无效的记忆操作")
  return store.memories(owner)
}

// 本地、确定性的召回。英文按完整单词，中文用连续双字，过滤常见无信息问句。
const stop = new Set("请问 帮我 我的 怎么 可以 什么 一个 一下 这个 我们 现在 如何 需要 使用 项目 介绍 关于 the and for what how you".split(" "))
function terms(text: string) {
  const result = new Set<string>()
  for (const word of text.normalize("NFKC").toLowerCase().match(/[a-z0-9_]+|\p{Script=Han}+/gu) ?? []) {
    if (/^[a-z0-9_]/.test(word)) {
      if (word.length > 1 && !stop.has(word)) result.add(word)
    } else {
      const chars = [...word]
      for (let i = 1; i < chars.length; i++) {
        const pair = chars[i - 1] + chars[i]
        if (!stop.has(pair)) result.add(pair)
      }
    }
  }
  return result
}

export function recall(items: Memory[], question: string) {
  const wanted = terms(question)
  return items.map(item => {
    let score = 0
    for (const term of terms(item.text)) if (wanted.has(term)) score += /^[a-z]/.test(term) ? 3 : 1
    return { item, score }
  }).filter(({ item, score }) => item.pinned || score > 0)
    .sort((a, b) => Number(b.item.pinned) - Number(a.item.pinned) || b.score - a.score ||
      b.item.updatedAt - a.item.updatedAt || a.item.id.localeCompare(b.item.id))
    .slice(0, 4).map(({ item }) => item.text)
}
