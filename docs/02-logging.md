# 第二课　用一条日志 ID 查清一轮对话

[上一课](01-agent-loop.md) 跟着模型做了一次决策。这次从排障的角度倒过来看。假设有人说「这一轮回答很慢」，只给你一个 ID，你怎样判断时间花在模型调用还是工具上？

## 1. 先查一次真实请求

在 BeeHive 目录运行 `npm run web`。打开网页，切到「模拟模型」，发送「现在几点了？」。在「执行轨迹」内点击「日志 ID」，按钮会复制完整值。另开一个终端，在 BeeHive 目录运行下面的命令，把引号里的占位文字换成刚才的值。

```sh
grep -hF -- '粘贴完整日志ID' logs/beehive.jsonl*
```

每行是一条独立的 JSON 记录。先找 `request.end`，再向前看。在一次本机实测中，同一个 ID 对应下面 10 条记录。这里摘出几个关键字段，时间单位是毫秒。

```text
request.start   POST /api/chat
  agent.start   model=mock  priorMessages=0
    model.start step=1  messages=1
    model.end   step=1  action=tool_call  ms=0.61
    tool.start  step=1  name=get_time
    tool.end    step=1  name=get_time     ms=19.87
    model.start step=2  messages=3
    model.end   step=2  action=answer     ms=0.09
  agent.end     steps=2  toolCalls=1  outcome=ok  ms=22.39
request.end     status=200            outcome=ok  ms=29.54
```

这次最慢的是时钟调用。两次模型调用合计 0.70 ms，因为它们都在本机按规则回答。这组数值不能用来估算在线模型速度。

**为什么不能把所有 `ms` 相加？** 请求耗时已经包含 Agent，Agent 耗时又包含两次模型和一次时钟。网页计时从服务端接收并校验完输入后开始，HTTP 计时更早开始，到响应交给底层发送时结束。两者差值不能直接当作网络延迟。时间戳 `time` 用 UTC 标记发生时间，耗时用 `performance.now()` 的差值计算。

## 2. 谁产生事件，谁决定保存什么？

```mermaid
flowchart LR
  L["runTurn · 模型与工具事件"] --> E["server.ts · emit"]
  S["readStream · 文本增量与用量"] --> E
  E --> W["NDJSON → 网页执行轨迹"]
  E --> T["trace.ts · 选字段、计数"]
  H["HTTP 请求开始、失败、结束"] --> R["带 traceId 的 log"]
  T --> R
  R --> J["logger.ts · 级别与 JSON 编码"]
  J --> C["终端"]
  J --> F["串行队列 → 日志文件"]
```

先打开 [tools.ts](../src/tools.ts) 搜索 `tool_end`。这个事件包括工具结果 `value`，网页展示它需要这个值。再打开 [trace.ts](../src/trace.ts) 搜索同一个事件，看看哪些字段真的传给了日志。

- **应用日志**由 [server.ts](../src/server.ts) 记录。它回答请求访问了哪条路由、状态码是什么、是否断开、服务器在哪里报错。
- **Agent 轨迹**由 `startAgentTrace()` 记录。它回答模型做了几步、何时请求工具、哪一个阶段耗时最长。只有上游报告有效用量时才有 `model.usage`。模拟模式缺少这条事件很正常。
- **会话历史**包含用户、模型和工具的原始内容，当前仍由浏览器保留。后端的运行日志无法恢复一轮完整对话。

在 [DSH 架构文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.zh.md) 里对照「事件」和「会话日志」两节。注意区分观察正在进行的工作与持久化模型历史。BeeHive 先用回调表达这种分工，后续可以在不改循环的情况下增加其他观察者。

## 3. 两个用户同时提问，日志会串吗？

在 [server.ts](../src/server.ts) 找 `traceRequest()`。每次收到请求，服务器生成一个新的 UUID，用响应头 `X-Trace-Id` 交给浏览器，同时把 ID 绑定到这次请求自己的日志函数上。

```ts
const traceId = randomUUID()
const log: Log = (level, event, fields) => write(level, event, { ...fields, traceId })
```

这里用到了闭包。假设 A 正在等待在线模型，B 先完成，A 的回调仍会读到创建它时的 ID。用全局变量保存「当前请求的 ID」就可能把 A 的后半段写到 B 名下。每轮的 `steps`、`toolCalls` 和 `active` 也遵守这个原则。

| 标识 | 代表什么 | 去哪里看 |
| --- | --- | --- |
| `traceId` | 一次 HTTP 请求。网页重新发送会产生新 ID | 响应头、网页「日志 ID」、服务端日志 |
| `requestId` | 模型提供方返回的请求标识，可能缺失 | 网页的模型详情 |
| `callId` | 一次工具请求与对应结果的关联标识 | 网页的工具详情和模型历史 |

从[第五课](05-tool-execution.md)起，同一步可以多次调用同一工具。网页按 `step + callId` 关联，日志按 `traceId + seq` 关联。`tool.retry` 沿用原序号。`tool.rejected` 表示执行前被拒绝。遇到可处理的错误时，`agent.end` 可同时出现 `outcome=ok` 和 `toolErrors=1`。

## 4. HTTP 200 为什么也会失败？

服务端开始把第一个 `model_start` 发给浏览器时，响应头已经发出去。此时上游可能才返回 429。服务端会在流里发出 `error`，日志中的结果如下。

```text
model.end      outcome=error
agent.end      outcome=error
request.error  code=MODEL_HTTP  upstreamStatus=429
request.end    status=200       outcome=error
```

**判断这一轮是否成功，先看 `outcome`。** `status` 对应浏览器与 BeeHive 之间的 HTTP 响应，`upstreamStatus` 对应 BeeHive 调用模型服务的响应。无效输入可能在进入循环前被拒绝，只有请求日志而没有 `agent.start`。

如果用户按停止，连接关闭和模型请求报错可能先后触发。`trace.end()` 用 `ended` 记录是否已结算，避免一轮既记作取消又记作失败。`cancelled` 说明观察到提前断开，也可能是网络问题。它无法证明已经启动的工具撤销了操作。

## 5. 写入日志也有成本

读 [logger.ts](../src/logger.ts) 和 [errors.ts](../src/errors.ts) 时，留意四个取舍。

1. **按需记录。** `LOG_LEVEL=debug` 增加静态资源请求。所有级别都跳过文本增量、工具输入输出和原始请求头。错误只保留稳定的错误码和精简后的项目栈帧，避免把整行异常信息里的用户内容复制到文件。
2. **按序写入。** `queue.then(...)` 让同一进程的文件操作按顺序执行，避免一边重命名文件一边写入。网页响应无需等待每次写盘。最多排队 1024 条，超出部分只发到终端，队列排空后报告 `logger.file_dropped`。
3. **限制磁盘占用。** 当前文件约 5 MiB，旧文件依次为 `.1`、`.2`、`.3`，其中 `.1` 最新。新建目录和文件分别使用 `0700`、`0600`。文件写入出错时，终端显示 `logger.file_disabled`，本进程继续使用终端，修复后重启服务再写文件。
4. **明确边界。** 这套轮转逻辑按单进程设计。进程突然退出时，排队中的记录可能丢失。多实例部署可以用 `LOG_FILE=off`，由部署环境收集标准输出。需要审计或恢复会话时，还要另外设计可靠存储、访问控制和保留期限。

## 6. 用测试验证你的理解

```sh
npm test
npm run test:http
```

第一条跑 [日志单元测试](../src/logger.test.ts) 等离线用例。它把轮转阈值降到 1 字节，写 5 条记录，检查重启后仍只保留最近 4 条。第二条运行 [HTTP 集成测试](../src/server.test.ts)，在本机临时端口注入可控的模型，模拟并发、429 和中途断开，不向 DeepSeek 发送请求。

**练习**　关闭时钟，继续用模拟模型问「现在几点了？」。在看日志前，先预测会出现几条 `model.start` 和 `tool.start`。再读 [agent.ts](../src/agent.ts) 验证答案。模型可以直接提醒用户开启工具，因此有一次模型调用、零次工具执行，整轮仍可成功。
