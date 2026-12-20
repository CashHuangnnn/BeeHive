import { strict as assert } from "assert"
import { calendarTools } from "./calendar"
import { tokens } from "./context"
import { SEARCH, TurnToolSearch } from "./tool-search"
import { describeTools, executeTool, registerTools, type ToolRegistry } from "./tools"

// 合成相似名称和参数的干扰项。只评估给定能力短语的本地检索，不调用模型或真实 MCP。
const domains = { order: "订单", invoice: "发票", ticket: "工单", refund: "退款", shipment: "物流",
  account: "账户", contract: "合同", project: "项目", release: "版本" }
const operations = { list: "清单", detail: "详情", status: "状态", history: "变更记录", count: "数量",
  owner: "负责人", note: "备注", attachment: "附件", alert: "告警" }
const fixtures = registerTools(Object.entries(domains).flatMap(([domain, subject]) =>
  Object.entries(operations).map(([operation, label]) => ({
    name: domain + "_" + operation, description: "按编号查询" + subject + "的" + label,
    deferred: { group: subject, keywords: [subject, label] }, policy: { kind: "read" as const },
    inputSchema: { type: "object" as const, additionalProperties: false as const, required: ["id"],
      properties: { id: { type: "string", description: subject + "编号" } } },
    run: async () => { throw new Error("检索不能执行业务工具") },
  }))))
const catalog: ToolRegistry = new Map([...fixtures, ...calendarTools()])
const queries = [
  ["看看发票的附件", "invoice_attachment"], ["发票变更记录", "invoice_history"],
  ["how many orders", "order_count"], ["查物流状态", "shipment_status"],
  ["工单交给谁了", "ticket_owner"], ["查看工单负责人", "ticket_owner"],
  ["最近版本告警", "release_alert"], ["check project status", "project_status"],
  ["refund history", "refund_history"], ["退款有多少笔", "refund_count"],
  ["合同备注", "contract_note"], ["account detail", "account_detail"],
  ["拿到所有合同清单", "contract_list"], ["找一下账户相关的变更记录", "account_history"],
  ["时区换算", "get_time"], ["那天是周几", "get_weekday"],
  ["what day of week", "get_weekday"], ["钟表读数", "get_time"],
]

async function evaluate() {
  const initial = new TurnToolSearch("", {}).project(catalog, true, false).visible
  assert.deepEqual([...initial.keys()], [SEARCH])
  const size = (tools: ToolRegistry) => tokens(describeTools(tools))
  const misses: string[] = []
  let top1 = 0, top3 = 0
  for (const [query, expected] of queries) {
    assert(catalog.has(expected))
    const state = new TurnToolSearch("", {})
    const { visible } = state.project(catalog, true, false)
    const result = await executeTool(visible, { name: SEARCH, callId: "lookup", args: { query } }, { step: 1 })
    const loaded: string[] = JSON.parse(result).loaded
    if (loaded[0] === expected) top1++
    if (loaded.includes(expected)) top3++
    else misses.push(query)
    assert(loaded.every(name => state.project(catalog, true, false).visible.has(name)))
  }
  console.log({ syntheticTools: catalog.size, fullSchemaTokens: size(catalog), initialSchemaTokens: size(initial),
    queries: queries.length, top1, top3, misses })
}
evaluate().catch(e => { console.error(e); process.exitCode = 1 })
