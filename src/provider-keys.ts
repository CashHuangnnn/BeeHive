import { randomUUID } from "crypto"
import { chmodSync, constants, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from "fs"
import { join } from "path"
import { loadSetting } from "./config"
import { providers, providerIds, type ProviderId, type Region } from "./models"
import { RunError } from "./run"

export type Credential = { key: string; region: Region }
const unavailable = () => new RunError(503, "KEY_STORE", "无法访问本机密钥文件，请检查目录权限和文件格式")

function credential(provider: ProviderId, key: unknown, region: unknown): Credential {
  if (typeof key !== "string" || !/^[!-~]{8,4096}$/.test(key.trim())) {
    throw new RunError(400, "INVALID_KEY", "请输入完整的 API Key，不要包含 Bearer 前缀、空格或换行")
  }
  if ((region !== "global" && region !== "cn") || !(region in providers[provider].hosts)) {
    throw new RunError(400, "INVALID_REGION", "该服务商不支持所选站点")
  }
  return { key: key.trim(), region }
}

// 单机模式每家一个文件。站点与密钥一起替换，避免用旧 Key 访问另一个站点。
// 不改写用户的 .env.local。删除界面配置后恢复已有环境配置。
export class ProviderKeys {
  constructor(private readonly directory = join(__dirname, "..", ".beehive", "keys"),
    private readonly read: (name: string) => string | undefined = loadSetting) {}

  private file(provider: ProviderId) { return join(this.directory, provider + ".json") }

  private stored(provider: ProviderId): Credential | undefined {
    try {
      const path = this.file(provider)
      const info = lstatSync(path)
      if (!info.isFile() || info.size > 16_384 || (info.mode & 0o077) !== 0) throw unavailable()
      const value = JSON.parse(readFileSync(path, "utf8"))
      return credential(provider, value.key, value.region)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw unavailable()
    }
  }

  private resolve(provider: ProviderId) {
    const file = this.stored(provider)
    if (file) return { source: "settings", value: file }
    const key = this.read(providers[provider].env) || (provider === "kimi" && this.read("KIMI_API_KEY"))
    const region = "cn" in providers[provider].hosts ? this.read(provider.toUpperCase() + "_REGION") || "cn" : "global"
    return { source: key ? "environment" : "none", value: key ? credential(provider, key, region) : undefined }
  }

  get(provider: ProviderId) {
    try { return this.resolve(provider).value }
    catch { throw unavailable() }
  }

  // 公开结构仅由白名单元数据和状态组成。无论成功或失败，均不返回密钥片段。
  status() {
    return providerIds.map(id => {
      const { label, hosts } = providers[id]
      try {
        const { source, value } = this.resolve(id)
        return { id, label, hosts, source, configured: !!value, region: value?.region ?? Object.keys(hosts)[0] }
      } catch {
        return { id, label, hosts, source: "error", configured: false, region: Object.keys(hosts)[0] }
      }
    })
  }

  save(provider: ProviderId, key: unknown, region: unknown) {
    const entry = credential(provider, key, region)
    const temp = join(this.directory, "." + randomUUID() + ".tmp")
    let created = false
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 })
      if (!lstatSync(this.directory).isDirectory()) throw unavailable()
      chmodSync(this.directory, 0o700)
      const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
      created = true
      try {
        writeFileSync(fd, JSON.stringify(entry))
        fsyncSync(fd)
      } finally { closeSync(fd) }
      renameSync(temp, this.file(provider))
    } catch {
      if (created) try { unlinkSync(temp) } catch { /* 不暴露路径或内容 */ }
      throw unavailable()
    }
  }

  remove(provider: ProviderId) {
    try { unlinkSync(this.file(provider)) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw unavailable()
    }
  }
}
