import { AgentError } from "./errors"
import { registerTools } from "./tools"

function clock(timeZone: unknown) {
  if (timeZone !== undefined && (typeof timeZone !== "string" || !/^(UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(timeZone))) {
    throw new AgentError("INVALID_TOOL_ARGS", "请使用 UTC 或 Asia/Shanghai 这样的时区名")
  }
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit",
    })
  } catch {
    throw new AgentError("INVALID_TOOL_ARGS", "当前运行环境无法识别这个时区")
  }
}

function calendarDate(date: unknown) {
  // Date 会把 2 月 30 日自动进位到 3 月，回读并比较才能识别这种输入。
  const value = new Date(`${date}T00:00:00Z`)
  if (!Number.isFinite(value.getTime()) || value.toISOString().slice(0, 10) !== date) {
    throw new AgentError("INVALID_TOOL_ARGS", "日历中没有这个日期，请检查年月日", undefined, "INVALID_DATE")
  }
  return value
}

// 注入时钟，测试可以在同一瞬间比较各时区，实际执行时才取当前时间。
export function calendarTools(now = () => new Date()) {
  return registerTools([
    {
      name: "get_time",
      deferred: { group: "时钟与日历", keywords: ["当地时间", "几点", "现在", "时钟", "时差", "时区", "clock", "timezone"],
        preload: ["几点", "当前时间", "现在时间", "现在的时间", "当地时间", "时区", "时差", "what time", "current time"] },
      policy: { kind: "read", parallel: true, deduplicate: true },
      description: "查询本机或指定时区的当前时间，返回 HH:mm:ss。",
      inputSchema: {
        type: "object",
        properties: {
          timeZone: {
            type: "string", minLength: 1, maxLength: 64,
            description: "可选。使用 UTC 或 IANA 时区名，例如 Asia/Shanghai、America/New_York。查本机时间时省略。",
          },
        },
        additionalProperties: false,
      },
      check: args => clock(args.timeZone),
      run: async args => clock(args.timeZone).format(now()),
    },
    {
      name: "get_weekday",
      deferred: { group: "时钟与日历", keywords: ["星期", "周几", "礼拜", "日历", "day of week", "calendar"],
        preload: ["星期", "周几", "礼拜", "day of the week", "day of week", "weekday"] },
      policy: { kind: "read", parallel: true, deduplicate: true },
      description: "查询指定公历日期是星期几。",
      inputSchema: {
        type: "object",
        properties: { date: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$", description: "YYYY-MM-DD" } },
        required: ["date"],
        additionalProperties: false,
      },
      check: args => calendarDate(args.date),
      run: async args => "星期" + "日一二三四五六"[calendarDate(args.date).getUTCDay()],
    },
  ])
}
