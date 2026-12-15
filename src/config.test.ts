import { strict as assert } from "assert"
import { mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { loadDeepSeekKey } from "./config"

// 隔离配置测试，既不读取开发者的文件，也不依赖终端里的密钥。
const dir = mkdtempSync(join(tmpdir(), "beehive-config-"))
const file = join(dir, ".env.local")
try {
  assert.equal(loadDeepSeekKey({}, file), undefined)
  writeFileSync(file, "# DEEPSEEK_API_KEY=ignored\r\nDEEPSEEK_API_KEY=local-test\r\n")
  assert.equal(loadDeepSeekKey({}, file), "local-test")
  assert.equal(loadDeepSeekKey({ DEEPSEEK_API_KEY: "override-test" }, file), "override-test")
  assert.equal(loadDeepSeekKey({ DEEPSEEK_API_KEY: " " }, file), "local-test")
  writeFileSync(file, "DEEPSEEK_API_KEY=  \n")
  assert.equal(loadDeepSeekKey({}, file), undefined)
  console.log("本地配置测试通过，覆盖文件缺失、读取、环境变量优先和空值")
} finally {
  rmSync(dir, { recursive: true })
}
