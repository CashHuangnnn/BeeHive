# 第八课 · 会话与运行控制

## 为什么刷新后还能看到原来的结果

假设你提交了一次联网调研。服务端已经开始请求搜索，页面在第 4 个事件时被刷新。现在有两个不同的问题。

1. 这次调研还需要继续吗？由发起时选择的运行模式决定。
2. 新页面如何接着展示进度？由执行 ID、快照和事件序号决定。

再次发送原问题可能触发重复检索。遇到短信或转人工操作，重复执行还可能产生无法撤销的业务影响。工作台只在首次提交时携带工具选择和一次性输入。恢复时只读取状态和缺失事件。

```mermaid
sequenceDiagram
    participant UI as 工作台
    participant S as Session
    participant R as RunController
    participant A as runTurn
    UI->>S: 新消息 M，选择 background
    S->>S: 校验凭证、去重、占用会话写入权
    S->>R: 创建执行 R
    R->>A: 本轮输入、已提交历史、取消信号
    R-->>UI: run_start、模型事件、工具事件
    Note over UI,R: 页面刷新，原连接断开
    UI->>R: 按 R 读取快照
    R-->>UI: 已发生的事件，水位为 4
    UI->>R: 从 after=4 订阅
    A-->>R: 新进度与结果
    R->>S: 提交完整轮次、释放写入权
    R-->>UI: 后续事件及唯一终态
```

## 职责与状态

| 组件 | 负责的决策 |
| --- | --- |
| [SessionManager 与 Session](../src/session.ts) | 检查凭证、隔离模型模式、限制同时写入、记录已接收的消息 ID、裁剪历史与快照 |
| [RunController](../src/run.ts) | 为一次执行提供取消信号、事件序号、订阅、快照和唯一终态 |
| [prepareTurn](../src/turn.ts) | 验证工具和客服输入，绑定业务会话、选择预算、注入模型并调用现有循环。新旧接口共享这些检查 |
| [HTTP 入口](../src/server.ts) | 将请求关联到服务端对象，处理原连接与观察者的断开行为 |
| [浏览器客户端](../web/runs.js) | 保存会话凭证、读取流、恢复快照、按序补发、定向取消 |

一次执行从 `created` 进入 `running`。下面四种状态互斥，先到达的终态生效。

| 状态 | 最后一条事件 | 进入后续模型上下文 |
| --- | --- | --- |
| `completed` | `done`，`outcome=ok` | 是 |
| `degraded` | `done`，`outcome=degraded` | 是，保留明确标注的降级结果 |
| `failed` | `error` | 否 |
| `cancelled` | `cancelled` | 否 |

单进程内，同步完成查重、占用写入权和注册执行，中间没有异步等待。取消先封闭事件写入，再发出中止信号。旧模型即使稍后返回，也无法提交旧答案。每次执行都有独立的时间、调用次数、重试预算和取消信号。已送达外部业务系统的操作无法通过取消撤回，响应中断时须先核实实际状态。

## 协议

所有请求使用 POST，携带 `Content-Type: application/json` 和 `X-BeeHive: chat`。先向 `/api/sessions` 提交 `{"mock":true}`，得到 `sessionId` 和随机 `token`。后续请求在 JSON 里传 `sessionId`，在 `Authorization` 请求头中使用 `Bearer <token>`。每个会话独立签发凭证，知道 ID 不能读取或取消任务。

| 路径 | 除会话 ID 外的请求字段 | 服务端行为 |
| --- | --- | --- |
| `/api/runs` | `messageId`、`mode`、`question`、可选 `tools`、`thinking` 及单轮客服输入 | 接收小写 UUID 作为消息 ID。返回 NDJSON，第一条为 `run_start`，每条都有 `runId`、`seq` 和 `offset` |
| `/api/runs/snapshot` | `runId` 或原始 `messageId` | 返回状态、模式、原请求的 `traceId`、快照事件及最新序号 |
| `/api/runs/events` | 同上，另加整数 `after` | 补发严格大于该序号的事件，并在任务未结束时继续推送 |
| `/api/runs/cancel` | `runId` 或原始 `messageId` | 返回操作后的快照。重复取消已结束任务会得到其原终态 |
| `/api/cc06/state` | 无 | 查询当前授权状态和候选，不能从历史恢复身份核验 |
| `/api/sessions/context` | `action`、可选 `model` | 查看、压缩或清除会话摘要。写入和执行任务互斥 |
| `/api/sessions/delete` | 无 | 删除空闲会话和对应客服绑定 |

- `foreground` 运行在发起连接断开时取消。重连订阅者断开仅取消自己的订阅。
- `background` 运行在发起连接断开后继续，直到完成、失败、超时或被主动取消。
- 一个会话同时只有一个写入者。并发新消息收到 HTTP 409 和 `SESSION_BUSY`。同一消息 ID 重复提交收到 `DUPLICATE_MESSAGE`，可以按原消息 ID 查询快照。相同 ID 对应的问题、模式、模型或工具配置发生变化时返回 `MESSAGE_CONFLICT`。只有用户明确要求再次执行时才分配新的消息 ID。
- `seq` 在会话内递增，跨轮次延续。快照会合并相邻的同类文本分片，允许序号跳跃。恢复时先替换本地事件列表，再从快照顶层的 `seq` 订阅。一次执行只保留最近 256 个原始增量事件，超出范围返回 HTTP 409 和 `SNAPSHOT_REQUIRED`。
- `traceId` 对应一次 HTTP 请求。重连请求有自己的日志 ID，执行快照保留的是最初提交时的 ID。后台任务原始连接的 `request.end` 可以显示取消，而 `run.end` 仍然显示完成。
- 旧版 `/api/chat`、CLI 和原有 NDJSON 事件保持兼容。新版工作台不回传 `prior` 或 `chatId`。原有本地聊天可以查看，不自动导入服务端上下文。

## 本地验证

用 Node.js 24 在运行中的 BeeHive 上执行以下脚本。它只调用模拟模型和本地日历工具，不需要外部服务。脚本会关闭自己创建的测试会话。

```js
const base = "http://127.0.0.1:4319/api/"
async function post(path, data, auth) {
  const response = await fetch(base + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-BeeHive": "chat",
      ...(auth && { Authorization: "Bearer " + auth.token }),
    },
    body: JSON.stringify({ sessionId: auth?.sessionId, ...data }),
  })
  if (!response.ok) throw new Error(await response.text())
  return response
}
const auth = await (await post("sessions", { mock: true })).json()
const messageId = crypto.randomUUID()
const stream = await post("runs", {
  messageId, mode: "background", question: "2026-01-15 是星期几？", tools: ["get_weekday"],
}, auth)
await stream.text()
const result = await (await post("runs/snapshot", { messageId }, auth)).json()
console.log(result.status, result.seq, result.events.at(-1).messages.at(-1).text)
await post("sessions/delete", {}, auth)
```

要验证进行中的断线，从工作台选择模拟模型，在侧栏「设置」确认「联网搜索」和「后台运行」已开启（默认均开启），发送「搜索 TypeScript 泛型官方文档」。看到工具开始执行时刷新，核对执行 ID、递增序号和实际工具调用次数。联网工具会实际访问 Exa。无需联网的故障注入测试见 [session.test.ts](../src/session.test.ts) 和 [run-http.test.ts](../src/run-http.test.ts)。

## 适用边界

当前为本机单进程实现。工作台在当前标签页的 `sessionStorage` 保存显示记录和访问凭证。访问凭证不包含在导出的执行轨迹中。服务端最多容纳 64 个受管会话。普通持久化会话闲置 7 天、内存会话闲置 30 分钟后，在下次访问、创建或启动时清理。普通在线会话的工作历史最多保留 128 个完整轮次、512 条历史消息和约 120 万字符，模拟及客服会话最多保留 12 轮、120 条消息和约 40 万字符。普通会话将更早的问答压入[会话摘要](10-context-memory.md)。持久化模式为已提交问答和工具记录分配独立的会话事件序号，可用历史工具检索。归档随会话清理，个人记忆独立管理。完成后保留最近最多 4 次执行快照，按容量提前淘汰旧快照。消息去重记录独立保留，达到 2048 条时需要新建会话。

普通会话默认使用 SQLite。重启后，客户端先用原凭证读取快照。后台任务的完整只读检查点可以用于一次总结，`run_recovered` 标记这次恢复。详见[重启恢复](09-durable-execution.md)。客服绑定只存在于内存中，重启后需重新核验。当前能力不提供多用户账户认证、跨设备同步或外部写操作的恰好一次保证。
