import { createHash } from "crypto"
import type { Message } from "./loop"

const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
type Sample = { envelope: string; prefix: string; length: number; raw: number }

// 只保留这个会话最近一次成功请求的指纹和数值，不保留正文。缓存命中仍占窗口，不能扣除。
export class TokenMeter {
  private baseline?: Sample & { input: number }

  measure(messages: readonly Message[], envelope: unknown, raw: number) {
    const sample = { envelope: fingerprint(envelope), prefix: fingerprint(messages), length: messages.length, raw }
    const old = this.baseline
    if (!old || old.input < old.raw || old.envelope !== sample.envelope || old.length > sample.length ||
        old.prefix !== (old.length === sample.length ? sample.prefix : fingerprint(messages.slice(0, old.length)))) {
      return { sample, source: "estimate" as const, extra: 0 }
    }
    // 新增回答、工具回执和新问题已计入 raw，不能再加旧 completion_tokens。
    const anchored = old.input + (raw - old.raw)
    return { sample, source: "usage" as const, extra: Math.max(0, anchored - raw) }
  }

  record(sample?: Sample, input?: number) {
    this.baseline = sample && input && Number.isSafeInteger(input) && input > 0 ? { ...sample, input } : undefined
  }
}
