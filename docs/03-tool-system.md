# 第三课　模型提出调用请求，谁来执行工具？

**Tool System 是 Agent 内部管理和执行工具的代码。MCP Server 是通过标准协议向客户端提供能力的程序。** 本课先读本地工具。[第四课](04-cc06.md)会将 CC06 接入同一张表。

## 1. 做四次实验

在 BeeHive 目录运行 `npm run web`，切换到「模拟模型」，按顺序发送下面的问题，点开右边的「执行轨迹」。命令行也可以运行 `npm run mock -- "上海现在几点？"`。

| 提问 | 工具开关 | 预期看到什么 |
| --- | --- | --- |
| 上海现在几点？ | 全开 | `get_time` 收到 `{"timeZone":"Asia/Shanghai"}`，执行一次 |
| 2026-01-15 是星期几？ | 关闭时钟，保留星期查询 | `get_weekday` 收到 `{"date":"2026-01-15"}`，回答星期四 |
| 上海现在几点？ | 仍关闭时钟 | 模拟模型提示开启时钟，成功结束，执行零次 |
| 2026-02-30 是星期几？ | 星期查询开启 | 提示日期不存在，请用户确认，执行零次 |

最后两轮都是零次执行，原因不同。第三轮模型知道时钟不可用，直接给出提示。第四轮模型提出了请求，工具系统在执行前拒绝。按[第二课](02-logging.md)的方法查第四轮的日志 ID，能看到 `tool.rejected` 和 `INVALID_DATE`，找不到 `tool.start`。

模拟模型能匹配北京、上海、洛杉矶、纽约、伦敦、东京和显式时区名，也能识别带 `YYYY-MM-DD` 的星期问题。它可以在同一步请求多个时区，遇到未收录的城市可能使用默认本机时间。观察参数时建议直接写 `America/New_York` 这样的名字。

## 2. 从一张 Map 到一套工具系统

以前 `Map` 里每个工具只有说明和无参数函数。现在从 [calendar.ts](../src/calendar.ts) 找到 `get_weekday`，逐一看它的六个部分。

| 字段 | 谁使用 | 作用 |
| --- | --- | --- |
| `name` | 模型和注册表 | 用一个稳定名称找到实现 |
| `description` | 模型和网页 | 解释何时应该用这个工具 |
| `inputSchema` | 模型适配器和 Ajv | 描述对象的字段、类型、格式和必填项 |
| `policy` | 服务端 | 控制只读、并发、重试和超时策略 |
| `check` | 服务端 | 额外检查日历日期或时区能否被识别 |
| `run` | 服务端 | 真正运行工具，返回一个字符串 |

模型和网页只拿到前三个字段。下面是 [tools.ts](../src/tools.ts) 的阅读顺序。

1. **注册**　`registerTools()` 按名称建表，拒绝重复名称和无效定义。启动时编译本地 JSON Schema，后续复用同一对象的校验器。[Ajv 的编译与缓存](https://ajv.js.org/guide/getting-started.html)
2. **选择**　网页从 `GET /api/status` 得到公开声明，生成工具菜单。每次提交带上勾选的名称数组。`selectTools()` 只从服务端注册表中取子集。空数组表示全部关闭，旧版的 `true`、`false` 仍能使用。
3. **描述**　`describeTools()` 从本轮集合中提取名称、说明和 Schema，供 [loop.ts](../src/loop.ts) 交给模型。选中的工具集合同时决定执行时能查到哪些函数。
4. **调用**　`runTurn()` 检查完步数，由调度器检查整批并逐项调用 `executeTool()`。执行器查表、校验参数、检查取消信号、发出 `tool_start`、调用 `run`，成功后发出 `tool_end`。循环拿回结果，添加 `tool_result`，再发起下一次模型请求。

```mermaid
flowchart TD
  A["模型返回 tool_call"] --> B{"还有下一步吗？"}
  B -->|没有| C["STEP_LIMIT"]
  B -->|有| D{"本轮工具表中存在吗？"}
  D -->|没有| E["TOOL_DENIED"]
  D -->|有| F{"Schema 和业务检查通过吗？"}
  F -->|没有| G["tool_error · 未执行"]
  G --> J
  F -->|通过| H["检查取消信号"]
  H -->|继续| I["tool_start → run → tool_end"]
  I --> J["tool_result → 下一次模型请求"]
```

**工具开关的边界**　从提示中隐藏工具可以减少误选，查表才能挡住模型仍然发出的请求。当前网页用户可以重新选择所有已注册的工具。将来服务多用户时，服务端还要先根据身份得到允许的集合，再与用户勾选的名称取交集。

## 3. 一个时区参数如何走完一轮

假设用户问「上海现在几点？」。下面相同的数据有几种表示。

**发给 DeepSeek 的说明**　[deepseek.ts](../src/deepseek.ts) 把内部 `inputSchema` 映射到 `function.parameters`。下例省略部分描述和长度限制。

```json
{
  "type": "function",
  "function": {
    "name": "get_time",
    "description": "查询本机或指定时区的当前时间，返回 HH:mm:ss。",
    "parameters": {
      "type": "object",
      "properties": { "timeZone": { "type": "string" } },
      "additionalProperties": false
    }
  }
}
```

这里没有 `required`，所以 `{}` 合法。`additionalProperties: false` 会拒绝拼错的 `timezone`，避免悄悄退回本机时间。对比星期工具的 `required: ["date"]`，它收到 `{}` 就必须拒绝。

**模型给出的动作**　DeepSeek 的 `function.arguments` 是装着 JSON 的字符串。流式传输时，字段名、值和右括号可能分属不同片段。[stream.ts](../src/stream.ts) 先拼完整，[deepseek.ts](../src/deepseek.ts) 的 `parseCall()` 再做一次 `JSON.parse`。此时只能确定它是一个对象。具体字段是否合法，由工具系统决定。[DeepSeek 工具调用文档](https://api-docs.deepseek.com/zh-cn/guides/tool_calls/)

```ts
// DeepSeek 中的字段
const argumentsText = '{"timeZone":"Asia/Shanghai"}'

// BeeHive 里的一条消息
const call = {
  type: "tool_call",
  name: "get_time",
  callId: "c1",
  args: { timeZone: "Asia/Shanghai" }
}
```

**结果与回放**　同一个 ID 把请求和结果连起来。第二次请求里，`toMessage()` 要把原调用的 `args` 用 `JSON.stringify()` 转回字符串。假如这里还写死 `"{}"`，即便时钟读数正确，模型也会以为上一条查询用了默认时区。

```json
{ "type": "tool_result", "name": "get_time", "callId": "c1", "value": "08:12:34" }
```

下一轮浏览器带回历史时，[history.ts](../src/history.ts) 的 `parseHistory()` 重新校验旧参数，并要求调用和结果的名称、ID 都匹配。旧版无参数时钟记录缺少 `args`，按 `{}` 读取。历史只用于重建上下文，不能证实客户端声称的操作一定发生过，也不会让工具重新执行。

## 4. 为什么写了 TypeScript 还要校验？

TypeScript 能检查我们编写的调用代码，无法保证网络送来的 JSON 符合类型。看下面四个输入分别停在哪一步。

| 输入 | 检查位置 | 原因 |
| --- | --- | --- |
| `{"date":` | 协议解析 | JSON 不完整 |
| `{"date":42}` | Ajv | 类型错误 |
| `{"date":"2026-02-30"}` | 工具的 `check()` | 形状正确，日期不存在 |
| `{"date":"2024-02-29"}` | 通过 | 闰年日期，执行后得到星期四 |

日期的实现有个容易忽略的细节。JavaScript 会把一些越界日期自动进位，代码把解析结果转回年月日并比较，再用 UTC 计算星期，避免本机时区把日期移到前一天。时钟通过 [Intl.DateTimeFormat](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/DateTimeFormat/DateTimeFormat) 按指定时区格式化同一瞬间，无需自己计算固定时差。

## 5. 与 MCP Server 的关系

把同一个时钟提供给多个 Agent 应用时，可以把它封装成 MCP Server。应用作为 Host，管理连接各个服务的 MCP Client。Server 可以是本机通过标准输入输出通信的程序，也可以是通过 Streamable HTTP 访问的服务。除了工具，MCP 还定义了资源和提示模板。[MCP 官方架构](https://modelcontextprotocol.io/docs/learn/architecture)

```mermaid
flowchart LR
  M["DeepSeek"] <--> A["BeeHive Agent Loop"]
  A --> T["Tool System"]
  T --> L["本机 get_time.run"]
  T -.-> C["MCP Client"]
  C -.-> S["MCP Server"]
```

实线表示本地调用路径，虚线表示可选的 MCP 接入位置。假设把时钟迁到 MCP Server，主要有三步。

1. **发现**　Client 通过 `tools/list` 获取工具定义。BeeHive 决定允许暴露哪些工具，处理重名、Schema 兼容性和服务身份，再注册成内部工具。
2. **调用**　模型依旧返回 `tool_call`，BeeHive 依旧通过 `executeTool()` 检查。区别在工具的 `run` 内部，改由 Client 发起 `tools/call`。传给客户端的工具参数是对象，例如 `{ name: "get_time", arguments: { timeZone: "Asia/Shanghai" } }`。这里只展示调用参数，协议封装由客户端处理。
3. **返回**　Server 也要校验输入和权限。Client 需要区分协议错误与工具结果中的 `isError`，再处理文本、结构化结果或其他内容。BeeHive 当前只接受字符串结果，接入时需要明确转换策略。[MCP 工具规范](https://modelcontextprotocol.io/specification/latest/server/tools)

这里还有三个不同的 ID。BeeHive 的 `traceId` 跟踪整个 HTTP 请求，模型的 `callId` 配对工具请求和结果，MCP 的 JSON-RPC `id` 配对协议请求和响应。一次用户提问可能触发多次模型请求和多次工具调用，三者分别管理自己的范围。

## 6. 对照 DSH，再自己做一个实验

在 [DSH 的工具执行流水线](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/tool-execution-pipeline.zh.md) 找 `ctx.tools.execute()`。对照 BeeHive 的 `executeTool()`，思考「调用前允许做什么检查」「真正的执行函数在哪里」「结果返回后哪些信息可以进入日志」。[第五课](05-tool-execution.md) 将批量调度与单次执行分开，解释哪些拒绝需要终止本轮、哪些可以交给模型处理。

在 BeeHive 目录运行下面的离线实验。它绕过自然语言和模型，直接验证执行器。

```sh
npm test
node <<'NODE'
const { tools } = require("./dist/agent")
const { executeTool } = require("./dist/tools")
async function probe(date) {
  const events = []
  try {
    const value = await executeTool(tools,
      { name: "get_weekday", callId: "demo", args: { date } },
      { step: 1, onEvent: e => events.push(e.type) })
    console.log(date, value, events)
  } catch (error) {
    console.log(date, error.code, events)
  }
}
probe("2024-02-29").then(() => probe("2026-02-30"))
NODE
```

第一行结果有 `tool_start` 和 `tool_end`，第二行的事件数组为空。再读 [tools.test.ts](../src/tools.test.ts) 看固定时钟和执行次数，[web.test.ts](../src/web.test.ts) 看参数分片和第二次请求，[server.test.ts](../src/server.test.ts) 看跨轮校验和工具开关。
