// 模型 ID 同时是请求白名单。服务地址只能由后端提供，浏览器无法指定任意转发地址。
export const providers = {
  deepseek: { label: "DeepSeek", env: "DEEPSEEK_API_KEY", hosts: { global: "api.deepseek.com" } },
  openai: { label: "OpenAI", env: "OPENAI_API_KEY", hosts: { global: "api.openai.com" } },
  kimi: { label: "Kimi", env: "MOONSHOT_API_KEY", hosts: { cn: "api.moonshot.cn", global: "api.moonshot.ai" } },
  minimax: { label: "MiniMax", env: "MINIMAX_API_KEY", hosts: { cn: "api.minimax.cn", global: "api.minimax.io" } },
} as const
export type ProviderId = keyof typeof providers
export type Region = "cn" | "global"
export const providerIds = Object.keys(providers) as ProviderId[]
export function isProvider(value: unknown): value is ProviderId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(providers, value)
}

export const efforts = { none: "关闭", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高" } as const
export type Effort = keyof typeof efforts
export const defaultEffort: Effort = "low"
const deepseek = ["none", "low", "high", "max"] as const
const gpt5 = ["none", "low", "medium", "high", "xhigh"] as const
const adaptive = ["low", "medium", "high", "xhigh", "max"] as const
const kimi = ["low", "high", "max"] as const

// version 是显示标签，实际请求使用键名。能力按模型校验，避免向其他厂商照搬 DeepSeek 参数。
export const models = {
  "deepseek-flash": { provider: "deepseek", label: "DeepSeek Flash", version: "DeepSeek-V4.1-Flash-1214", efforts: deepseek },
  "deepseek-v4-pro": { provider: "deepseek", label: "DeepSeek Pro", version: "DeepSeek-V4-Pro-0813", efforts: deepseek },
  "gpt-5.4-mini": { provider: "openai", label: "GPT-5.4 mini", version: "gpt-5.4-mini-2026-03-17", efforts: gpt5 },
  "gpt-5.4": { provider: "openai", label: "GPT-5.4", version: "gpt-5.4-2026-03-05", efforts: gpt5 },
  "gpt-5.5": { provider: "openai", label: "GPT-5.5", version: "gpt-5.5-2026-04-23", efforts: gpt5 },
  "gpt-6.3-astra": { provider: "openai", label: "GPT-6.3 Astra", version: "gpt-6.3-astra", efforts: adaptive },
  "kimi-k3": { provider: "kimi", label: "Kimi K3", version: "kimi-k3", efforts: kimi },
  "kimi-k3.1-pro": { provider: "kimi", label: "Kimi K3.1 Pro", version: "kimi-k3.1-pro", efforts: kimi },
  "kimi-k3.1-pro-highspeed": { provider: "kimi", label: "Kimi K3.1 Pro 高速版", version: "kimi-k3.1-pro-highspeed", efforts: kimi },
  "MiniMax-M3.1-Flash": { provider: "minimax", label: "MiniMax M3.1 Flash", version: "MiniMax-M3.1-Flash", efforts: adaptive },
  "MiniMax-M4": { provider: "minimax", label: "MiniMax M4", version: "MiniMax-M4", efforts: adaptive },
  "MiniMax-M4-Highspeed": { provider: "minimax", label: "MiniMax M4 Highspeed", version: "MiniMax-M4-Highspeed", efforts: adaptive },
} as const satisfies Record<string, { provider: ProviderId; label: string; version: string; efforts: readonly Effort[] }>
export type ModelId = keyof typeof models
export const defaultModel: ModelId = "deepseek-flash"
export function isModel(value: unknown): value is ModelId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(models, value)
}

// 补答、提炼等短任务优先关闭思考。要求始终思考的模型使用最低档。
export function minimalEffort(model: unknown): Effort {
  if (!isModel(model)) throw new Error("不支持的模型")
  return models[model].efforts[0]
}

// 旧客户端只传 thinking。执行、工具回传和后台恢复沿用相同的模型选择。
export function modelSettings(data: Record<string, unknown>) {
  const { model = defaultModel, thinking, reasoningEffort = thinking === false ? "none" : defaultEffort } = data
  if (!isModel(model)) throw new Error("不支持的模型")
  const supported: readonly string[] = models[model].efforts
  if (typeof reasoningEffort !== "string" || !supported.includes(reasoningEffort)) {
    throw new Error("该模型支持的思考强度为 " + supported.join("、"))
  }
  const enabled = reasoningEffort !== "none"
  if (thinking !== undefined && thinking !== enabled) throw new Error("thinking 必须为布尔值且与思考强度一致")
  return { model, reasoningEffort: reasoningEffort as Effort, thinking: enabled }
}
