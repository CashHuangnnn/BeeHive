import { withDeadline } from "./deadline"
import { AgentError } from "./errors"
import { isModel, isProvider, minimalEffort, models, modelSettings } from "./models"
import type { ProviderKeys } from "./provider-keys"
import { RunError } from "./run"
import type { OnlineModel } from "./turn"

export async function providerAction(data: Record<string, unknown>, keys: ProviderKeys, online: OnlineModel, signal: AbortSignal) {
  const { provider, action, model } = data
  if (!isProvider(provider)) throw new RunError(400, "INVALID_PROVIDER", "不支持该模型服务商")
  if (action === "save") keys.save(provider, data.apiKey, data.region)
  else if (action === "delete") keys.remove(provider)
  else if (action === "test") {
    if (!isModel(model) || models[model].provider !== provider) {
      throw new RunError(400, "INVALID_MODEL", "请选择该服务商的模型")
    }
    if (!keys.get(provider)) throw new RunError(409, "MISSING_KEY", "请先配置 API Key")
    // 只有用户主动点击才调用。请求不携带会话、工具、长期记忆，不保留上游输出。
    try {
      await withDeadline(signal, 30_000, new AgentError("MODEL_TIMEOUT", "测试连接超时"), async child => {
        const settings = modelSettings({ model, reasoningEffort: minimalEffort(model) })
        const invoke = online({ ...settings, maxTokens: 512, signal: child, emit() {} })
        const reply = await invoke([{ type: "user", text: "Reply with only OK." }], [], child)
        if (reply.type !== "answer" || !reply.text.trim()) throw new Error()
      })
    } catch (err) {
      const status = err instanceof AgentError ? err.upstreamStatus : undefined
      const message = status === 401 || status === 403 ? "请检查密钥、站点及模型权限" :
        status === 429 ? "请检查额度和请求频率" : status === 404 ? "该模型在当前站点不可用" :
        err instanceof AgentError && err.code === "MODEL_TIMEOUT" ? "请求超时，请检查网络" :
        "请检查网络、模型权限及站点"
      throw new RunError(502, "PROBE_FAILED", "连接测试失败" + (status ? "（HTTP " + status + "）" : "，") + message)
    }
  } else throw new RunError(400, "INVALID_ACTION", "不支持该配置操作")
  return { providers: keys.status() }
}
