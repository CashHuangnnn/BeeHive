import { mockModel, tools } from "./agent"
import { runTurn } from "./loop"
import { onlineForTurn } from "./chat-completions"
import { ProviderKeys } from "./provider-keys"
import { defaultModel, efforts, minimalEffort, models, modelSettings } from "./models"

async function main() {
  const args = process.argv.slice(2)
  const offline = args[0] === "--mock"
  if (offline || args[0] === "--deepseek") args.shift()
  const flags: Record<string, string> = {}
  while (args[0]?.startsWith("--")) {
    const flag = args.shift()
    if (flag === "--") break
    if (offline || (flag !== "--model" && flag !== "--effort") || !args[0] || args[0].startsWith("--")) {
      throw new Error("在线模式可用 --model 指定模型，--effort 指定思考强度")
    }
    flags[flag] = args.shift()!
  }
  // CLI 保留默认关闭思考的行为。指定模型或强度后复用工作台的流式适配器。
  const id = flags["--model"] ?? defaultModel
  const settings = modelSettings({ model: id, reasoningEffort: flags["--effort"] ?? minimalEffort(id) })
  const model = offline ? mockModel : onlineForTurn(new ProviderKeys())({ ...settings, emit() {} })
  const question = args.join(" ") || "现在几点了？"
  console.log(offline ? "模拟模型 · 离线" : models[settings.model].version + " · 思考强度 " + efforts[settings.reasoningEffort])
  const messages = await runTurn(question, model, tools)
  for (const m of messages) {
    if (m.type === "user" || m.type === "answer") console.log(m.type, m.text)
    else if (m.type === "tool_result") console.log("  ↳", m.callId, m.error?.message ?? m.value)
    else for (const c of m.type === "tool_calls" ? m.calls : [m]) {
      console.log("→", c.callId, c.name, c.invalidArgs ? "[参数未通过校验]" : JSON.stringify(c.args ?? {}))
    }
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
