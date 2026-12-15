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
  console.table(await runTurn(question, model, tools))
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
