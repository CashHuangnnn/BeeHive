import { createChatModel, type Completion } from "./chat-completions"
import { AgentError } from "./errors"
import { models, modelSettings } from "./models"
import type { StreamOptions } from "./stream"

export { contextOverflow, type Completion } from "./chat-completions"

// 兼容既有的 DeepSeek 客户端与离线协议测试，禁止将旧接口的密钥用于其他服务商。
export function createDeepSeekModel(
  key: string | undefined,
  send?: (key: string, body: object, options?: StreamOptions, signal?: AbortSignal) => Promise<Completion>,
  options?: StreamOptions,
) {
  if (!key?.trim()) throw new AgentError("MODEL_CONFIG", "请在设置、.env.local 或环境变量中配置 DEEPSEEK_API_KEY")
  if (models[modelSettings(options ?? {}).model].provider !== "deepseek") {
    throw new AgentError("MODEL_CONFIG", "此接口只接受 DeepSeek 模型")
  }
  return createChatModel({ key: key.trim(), region: "global" }, options,
    send && ((_url, ...args) => send(...args)))
}
