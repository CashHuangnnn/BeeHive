// API 使用稳定的模型名。版本号是官方公布的当前映射，不能用作请求 ID。
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
export const models = {
  "deepseek-flash": { label: "DeepSeek Flash", version: "DeepSeek-V4.1-Flash-1214" },
  "deepseek-v4-pro": { label: "DeepSeek Pro", version: "DeepSeek-V4-Pro-0813" },
} as const
export type ModelId = keyof typeof models
export const defaultModel: ModelId = "deepseek-flash"
export const efforts = { none: "关闭", low: "低", high: "高", max: "最高" } as const
export type Effort = keyof typeof efforts
export const defaultEffort: Effort = "low"

// 旧客户端只传 thinking。选择在每轮开始前校验，工具调用和重连不会重新读取偏好。
export function modelSettings(data: Record<string, unknown>) {
  const { model = defaultModel, thinking, reasoningEffort = thinking === false ? "none" : defaultEffort } = data
  if (typeof model !== "string" || !Object.prototype.hasOwnProperty.call(models, model)) {
    throw new Error("不支持的 DeepSeek 模型")
  }
  if (typeof reasoningEffort !== "string" || !Object.prototype.hasOwnProperty.call(efforts, reasoningEffort)) {
    throw new Error("思考强度仅支持 none、low、high、max")
  }
  const enabled = reasoningEffort !== "none"
  if (thinking !== undefined && thinking !== enabled) throw new Error("thinking 必须为布尔值且与思考强度一致")
  return { model: model as ModelId, reasoningEffort: reasoningEffort as Effort, thinking: enabled }
}
