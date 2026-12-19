import { turnLimits } from "./scheduler"

// HTTP 工作台按服务端已授权的工具选档，客户端不能自行提高上限。
export const profiles = {
  general: { maxSteps: 4, maxTokens: 4096, reserveMs: 0, limits: turnLimits() },
  web: { maxSteps: 8, maxTokens: 8192, reserveMs: 30_000,
    limits: turnLimits({ maxBatch: 5, maxCalls: 12, concurrency: 3, timeoutMs: 180_000 }) },
  cc06: { maxSteps: 4, maxTokens: 4096, reserveMs: 0,
    limits: turnLimits({ maxBatch: 2, maxCalls: 4, concurrency: 1 }) },
} as const

export const webLimits = {
  defaultResults: 5, perSearch: 10, sources: 10, snippetChars: 800, fetches: 3, pageChars: 12_000,
  repairPageChars: 4000, toolTimeoutMs: 30_000,
} as const
