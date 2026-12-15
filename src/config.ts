import { readFileSync } from "fs"
import { join } from "path"

// 从项目目录定位文件，不受启动时工作目录的影响。只读一个字段，不修改全局环境。
export function loadSetting(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  file = join(__dirname, "..", ".env.local"),
): string | undefined {
  const override = env[name]?.trim()
  if (override) return override

  let contents: string
  try {
    contents = readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  // 仅支持模板中的单行 KEY=value 格式，避免执行配置文件里的任何命令。
  const prefix = name + "="
  const line = contents.split(/\r?\n/).find(row => row.startsWith(prefix))
  return line?.slice(prefix.length).trim() || undefined
}

export function loadDeepSeekKey(env?: NodeJS.ProcessEnv, file?: string) {
  return loadSetting("DEEPSEEK_API_KEY", env, file)
}
