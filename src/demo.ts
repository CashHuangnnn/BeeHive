import { mockModel, tools } from "./agent"
import { runTurn } from "./loop"
import { createDeepSeekModel } from "./deepseek"
import { loadDeepSeekKey } from "./config"

async function main() {
  const args = process.argv.slice(2)
  const offline = args[0] === "--mock"
  if (offline || args[0] === "--deepseek") args.shift()
  const model = offline ? mockModel : createDeepSeekModel(loadDeepSeekKey())
  const question = args.join(" ") || "现在几点了？"
  console.log(offline ? "模拟模型 · 离线" : "DeepSeek Flash · 在线")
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
