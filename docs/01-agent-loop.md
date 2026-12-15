# 第一课：为什么查一次时间，要问两次模型？

在 BeeHive 里，模型负责提出下一步，程序负责决定能不能做、实际执行、记住结果和结束本轮。把这几项工作串起来的代码就是我们这节课要读的 **Agent Harness**。BeeHive 自己实现了这个最小循环，没有安装 DSH。我们用 [DeepSeek Harness 的架构](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.zh.md) 对照学习。

读完后，试着不看代码回答三个问题。时钟的值第一次在哪里出现？第二次模型调用能看到哪些内容？如果只允许调用一次模型，时钟还会执行吗？

## 1. 从两个离线实验开始

在 BeeHive 根目录执行。首次克隆先运行 `npm ci`。以下命令不需要密钥。

```sh
npm run mock -- "你好"
npm run mock -- "现在几点了？"
```

忽略命令和模式提示，第一条产生两条消息，第二条产生四条消息。先分清四个容易混淆的单位。

| 单位 | 怎么数 | 查时间这次 |
| --- | --- | --- |
| 轮次 Turn | 从提交一个问题到这次任务结束 | 1 轮 |
| 步骤 Step | 在 BeeHive 里，每调一次模型算一步，可能接着执行工具 | 2 步 |
| 消息 Message | 模型历史中的一条记录 | 4 条 |
| 事件 Event | 程序通知界面发生了一件事 | 网页模拟模式下 6 个循环事件，服务端另发 1 个 `done` |

把第一次实验和第二次实验放在一起看。问「你好」时，模型能直接给出 `answer`。查时间时，第一步模型只知道有个时钟，尚未拿到读数。程序调用本机时钟后，把读数写进历史，第二步模型才有依据回答。

### 先看入口，再跳到循环

1. [package.json](../package.json) 的 `mock` 脚本先用 `tsc` 编译，再运行 `dist/demo.js --mock`。改代码时看 `src/`，编译会重新生成 `dist/` 下的文件。
2. [demo.ts](../src/demo.ts) 里的 `main()` 解析参数，选择 `mockModel` 或 `createDeepSeekModel(...)`，再把模型和工具交给 `runTurn`。两种模型都遵守同一份接口。
3. [agent.ts](../src/agent.ts) 的 `mockModel` 用关键词和可用工具生成请求，看到结果后结合原调用里的参数回答。它不能做通用推理。真正的时间来自 [calendar.ts](../src/calendar.ts) 注入的时钟。如果将来把服务放到另一台机器，不指定时区时读到的是那台机器的本地时间。

## 2. 用 TypeScript 读懂模型和工具的分工

打开 [loop.ts](../src/loop.ts)，先读类型，再看 `runTurn()`。下面省略了可选字段。

```ts
type Reply =
  | { type: "answer"; text: string }
  | { type: "tool_call"; name: string; callId: string }

type Model = (history: readonly Message[], tools: readonly ToolInfo[]) => Promise<Reply>
type Tool = { description: string; run: (args: ToolArgs, signal?: AbortSignal) => Promise<string> }
```

- **`Reply` 限定模型的动作。** 下面讨论单调用的简化类型。读到 `if (reply.type === "answer") return ...` 后，TypeScript 知道后面的分支只能是 `tool_call`，所以可以读取 `reply.name`。[第五课](05-tool-execution.md) 加入了 `tool_calls` 分支，生产代码通过 `callsOf()` 统一读取单项和多项请求。真实接口返回的 JSON 仍要在运行时校验。
- **`Message` 记录各方说过什么。** 它包含这两种回复，还包含用户的 `user` 和程序写入的 `tool_result`。时钟结果有独立来源，后续请求能知道这条数据是工具返回的。
- **`Model` 是异步函数。** `await model(...)` 等待一个动作。调用方把实现作为参数传入，这叫依赖注入。测试时可以传固定回答的函数，循环无需知道有没有发 HTTP 请求。
- **`ToolInfo` 和 `Tool` 面向不同使用者。** 模型只收到名称、描述和参数声明，真实函数放在本机的 `Map` 里。[tools.ts](../src/tools.ts) 的 `executeTool()` 查找获准执行的实现。即使模型输出了一个名字，程序仍可以拒绝。

### 把 `history` 当成调试窗口

以下取自本地模拟运行，时间会随实际运行变化。可在 `const reply = await model(...)`、`const value = await executeTool(...)` 和 `return history.slice(...)` 处打断点。

| 时点 | 刚追加的消息 | `history.length` | 下一件事 |
| --- | --- | ---: | --- |
| 接到提问 | `user("现在几点了？")` | 1 | 第 1 次调用模型 |
| 模型提出请求 | `tool_call("get_time", "mock_1")` | 2 | 检查步数，查表，校验参数，执行时钟 |
| 时钟返回 | `tool_result("get_time", "mock_1", "22:52:23")` | 3 | 第 2 次调用模型 |
| 模型给出答案 | `answer("本机时间是 22:52:23。")` | 4 | 返回本轮消息 |

这里的括号是简写。两条工具消息在程序中是这样的对象。

```json
[
  { "type": "tool_call", "name": "get_time", "callId": "mock_1", "args": {} },
  { "type": "tool_result", "name": "get_time", "callId": "mock_1", "value": "22:52:23" }
]
```

`name` 决定调用哪种工具，`callId` 标识这一次调用。同一轮连续查两次时间，名称相同，两个结果要分别对应各自的请求。模拟模型用 `"mock_" + history.length` 生成演示用 ID，它在不同会话中可能重复，不能直接充当业务幂等键。

### 第二轮为什么出现 5、7、4？

在网页切到「模拟模型」，连续发送两次「现在几点了？」。展开第二轮的两次模型调用，看「输入消息」。

```ts
const history: Message[] = [...prior, { type: "user", text: question }]
// 中间会追加本轮的动作和结果
if (reply.type === "answer") return history.slice(prior.length)
```

- 第一轮成功后，浏览器有 4 条消息。第二轮先复制这 4 条，加上新问题，第一个请求看到 **5** 条。
- 追加调用和结果，第二个请求看到 **7** 条。追加答案后，本地数组长度变成 8。
- `slice(4)` 跳过旧消息，只返回新增的 **4** 条。浏览器已经保存上一轮，如果把完整 8 条都存为第二轮，下次拼接就会重复第一轮。

这里的复制是浅拷贝。数组可以追加，旧消息对象仍共享引用。`readonly` 约束 TypeScript 调用方式，不会在运行时自动冻结对象。

## 3. 换成 DeepSeek 后，哪些代码发生变化？

循环里的 `await model(history, available)` 保持原样。变化集中在 [deepseek.ts](../src/deepseek.ts) 的适配器里。可以先读 [deepseek.test.ts](../src/deepseek.test.ts) 的 `requests[0]` 和 `requests[1]`，那里固定了时间和调用 ID，无需付费请求。

### 发出去的请求

`createDeepSeekModel` 接收密钥和发送函数，返回一个符合 `Model` 的函数。这个函数能记住创建它时的变量，这就是闭包。测试传入假的 `send` 记录请求体，真实调用使用 `postCompletion`。密钥由 [config.ts](../src/config.ts) 优先从环境变量读取，再尝试项目的 `.env.local`，由发送函数放进 HTTPS 的授权请求头。

`toMessage()` 负责把 BeeHive 的四种消息映射到 API。读第二次请求时，先按下面前三行找，第四行要等模型回答后才有。

| BeeHive 消息 | API 角色和关键字段 | 用途 |
| --- | --- | --- |
| `user` | `role: "user"`, `content` | 原问题 |
| `tool_call` | `role: "assistant"`, `tool_calls[0].id`, `function.name` | 模型要求做什么 |
| `tool_result` | `role: "tool"`, `tool_call_id`, `content` | 对应操作返回了什么 |
| `answer` | `role: "assistant"`, `content` | 后续轮次看到的旧回答 |

还有一个同名概念容易混淆。请求顶层的 `tools` 声明本次能用的能力，历史里的 `tool_calls` 记录模型曾经提出的请求。本例省略可选时区，调用中的 `arguments` 是装着 JSON 的字符串 `"{}"`。

网页开启思考时，适配器还会把已有的 `reasoning` 映射回 `reasoning_content`。带工具的请求对历史字段有额外要求，见 [DeepSeek 思考模式文档](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/)。网页默认启用思考并接收流，命令行默认关闭思考并等待完整响应。两条路径最后都走 `toReply()`。

### 收到响应后才能决定下一步

- `finish_reason === "stop"`、没有工具调用且正文非空，适配器返回 `answer`。
- `finish_reason === "tool_calls"` 时，适配器检查调用数量、类型、名称、ID 并解析参数。每步可以有 1 到 8 个调用。工具系统随后查表并校验参数。
- 遇到 `length` 等截断原因会报错。已经收到文字不能证明答案完整，同样，收到半段工具参数也不能据此执行。

## 4. 网页为什么能一边生成，一边更新轨迹？

先看一张数据流图。上下游用了两种编码，分界点在 Node 服务。

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant S as server.ts
    participant L as runTurn
    participant M as 模型适配器
    participant T as 本机时钟
    B->>S: POST /api/chat，问题和 prior
    S->>L: 注入模型、工具、事件回调和取消信号
    L->>M: 第一次请求，1 条消息
    M-->>L: tool_call
    L->>T: 查表并检查步数后执行
    T-->>L: 返回时间
    L->>M: 第二次请求，3 条消息
    M-->>S: 在线模式逐段发出 delta
    S-->>B: 每行一个 JSON 事件
    M-->>L: answer
    L-->>S: 4 条本轮消息
    S-->>B: done
```

**浏览器发起请求。** [web/app.js](../web/app.js) 的 `submit()` 先过滤当前会话里同为在线或同为模拟、且状态为 `done` 的轮次，从最近 12 轮里按完整轮次选取不超过 120 条消息。失败和停止的轮次可以展示，但不进入下一次请求。切换思考模式不会开启新会话。关闭时钟也不会抹掉先前查到的时间。

**服务端接收输入。** [server.ts](../src/server.ts) 只监听本机，检查请求来源、路径、请求头和输入大小。[history.ts](../src/history.ts) 的 `parseHistory()` 用 `expectingUser` 和 `pending` 队列记录当前状态。多调用时需依次收齐结果，再继续处理模型回复。下图里只有回到「等用户」时，历史才完整。

```text
等用户 ── user ──▶ 等模型 ── answer ──▶ 等用户
                    │  ▲
          tool_call │  │ tool_result（callId 须匹配）
                    ▼  │
                   等结果
```

如果 `tool_call` 后面直接出现 `answer`，服务端会拒绝这段历史。校验能识别顺序和字段问题，但历史由浏览器提供，不能据此证明操作真实发生过。[第三课](03-tool-system.md) 增加了工具参数校验，并要求结果和调用的名称、ID 都一致。

**DeepSeek 到 Node。** [stream.ts](../src/stream.ts) 的 `readStream()` 消费 SSE。一次网络读取可能只有半行，也可能包含多行。`pending` 保留末尾的半行，等下一块拼齐后再解析。正文和思考片段可以发给界面，工具名和参数则需要拼完整。结束时检查 `finish_reason` 和 `[DONE]`。看 [web.test.ts](../src/web.test.ts) 的 `fragmented()`，测试故意每 7 个字符切一次，连 `get_` 和 `time` 都分开发送。

**Node 到浏览器。** `emit()` 用 NDJSON 发送事件，每行是独立 JSON。`receive()` 把事件合并成模型或工具记录，`renderTurn()` 画聊天内容，`renderTrace()` 用同一份记录显示耗时、工具输入输出和用量。模拟模型不发文本增量，浏览器收到 `done` 时从最后一条消息补上答案。

```text
第 1 步   model_start → model_end(tool_call) → tool_start → tool_end
第 2 步   model_start → model_end(answer)
本轮结束  done
```

这里有两份用途不同的数据。浏览器的 `t.events` 回答「执行过程发生了什么」，`t.messages` 回答「下次模型应该知道什么」。原始增量、耗时和折叠状态无需发给模型。网页通过 `sessionStorage` 保存当前标签页里的聊天，导出的轨迹可能包含输入、模型输出和工具数据。

**用户按停止。** 浏览器用 `AbortController` 中止请求，服务端收到连接关闭后取消对应信号，在线请求使用这个信号，循环也在问模型前后检查它。第三课将取消信号传到 `tool.run(args, signal)`。具体工具仍需主动响应它，已发生的操作不会自动撤销。

## 5. 第一次工程改进：还剩一步，能启动工具吗？

假设 `maxSteps = 1`，模型返回了 `tool_call`。即使工具执行成功，也没有第二次模型调用读取结果。旧逻辑仍然会执行工具，然后抛出步数上限错误。如果未来的工具会写入数据，用户看到失败后重试，可能重复写入。

BeeHive 约定，**只有还剩一次模型调用可读取结果时，才允许启动工具。** 这是本项目的设计取舍。第五课起，最后一步传给模型的工具集合为空。如果它坚持要调用工具，循环明确报错。

在 [loop.ts](../src/loop.ts) 中，先判断 `answer`，再检查剩余步数。[tools.ts](../src/tools.ts) 查表并校验参数，随后才发 `tool_start` 和执行 `run()`。被拒绝的工具请求不会被界面计为已启动的工具。

### 动手验证

在 BeeHive 目录执行下面的离线实验。第一行运行测试并生成 `dist/`，后面的代码只在这次 Node 进程里替换时钟，方便重复观察。

```sh
npm test
node <<'NODE'
const { runTurn } = require("./dist/loop")
const { mockModel } = require("./dist/agent")

async function experiment(limit) {
  let calls = 0
  const clock = {
    description: "固定时钟",
    run: async () => {
      calls++
      return "12:34:56"
    }
  }
  const tools = new Map([["get_time", clock]])
  const events = []
  try {
    const messages = await runTurn("现在几点了？", mockModel, tools, limit, {
      onEvent: event => events.push(event.type)
    })
    console.log(messages)
  } catch (error) {
    console.log(error.message)
  }
  console.log({ limit, calls, events })
}
experiment(1).then(() => experiment(2))
NODE
```

先预测，再运行。上限为 1 时，`calls` 为 0，只留下模型开始、结束两个事件。上限为 2 时，`calls` 为 1，最后一条消息是「本机时间是 12:34:56。」。把问题改成「你好」，即使上限为 1 也能正常结束。

[loop.test.ts](../src/loop.test.ts) 还做了更严格的实验，让模型永远请求工具。检查上限 1、2、4，工具分别执行 0、1、3 次。新旧代码都会报错，所以只测 `assert.rejects` 区分不了两者。**把副作用次数和事件顺序一起写进断言，才能测到我们真正关心的行为。**

## 6. 读 DSH 源码时，先找这四个位置

先在 BeeHive 找到左边的实现，再到右边按符号搜索。DSH 链接跟随官方 `master`，文件行号可能变化。两套代码的抽象层次不同，下面对比的是职责。

| 要解决的问题 | BeeHive | DSH 阅读入口 |
| --- | --- | --- |
| 谁决定继续还是结束？ | `runTurn` 在 `answer` 分支返回 | [agent-loop/src/agent.ts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/core/agent-loop/src/agent.ts) 找 `private async step` 和 `toolCalls.length` |
| 谁实际执行工具？ | `executeTool()` | 同一文件找 `this.loopCtx.tools.execute`，再看[工具执行流水线](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/tool-execution-pipeline.zh.md)如何分开策略检查、执行和结果处理 |
| 模型下一步能看到什么？ | `prior` 加这轮不断增长的 `history` | [架构文档的会话日志部分](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.zh.md)解释如何通过 `deriveMessages()` 从记录中生成模型历史 |
| 流中断、操作失败以后怎么办？ | 单项错误可以反馈给模型，致命错误和流中断会结束本轮 | [agent-loop 失败与取消](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/core/agent-loop/README.zh.md)对比 `TOOL_NOT_STARTED` 和 `TOOL_OUTCOME_UNKNOWN`，思考哪一种能直接重试 |

DSH 利用 Cordis 把模型、工具、会话和循环组织成可替换的插件。BeeHive 已经通过函数参数实现了最小的可替换性。先尝试换掉模型和时钟而保持循环不变，等多个工具开始需要共享校验、权限和生命周期时，再决定哪些逻辑值得独立出来。

## 7. 接下来的学习路线

| 阶段 | 下一次写什么 | 如何知道做对了 |
| --- | --- | --- |
| [工具系统](03-tool-system.md) | 已加入时区和星期查询，统一声明、拼接、校验、执行与历史回放 | 固定同一时刻，两个时区得到预期读数。非法参数不能触发执行 |
| [多工具调度](05-tool-execution.md) | 已加入并发控制、结构化错误反馈、超时和重试 | 结果乱序时正确配对，可修复参数时只补查失败项，状态变更不重试 |
| 会话与成本 | 让服务端保存可回放的会话记录，按上下文预算裁剪完整轮次 | 重启后能恢复，调用与结果总是成对，长对话不会无限增加输入 |
| 工程交付 | 固定 Node 版本、持续集成、真实 HTTP 回归测试和离线评测样例 | 干净环境能复现，提交后能自动发现事件或协议变化 |
| 生产准入 | 根据部署场景做身份和数据隔离、工具授权、写操作幂等、限流、日志脱敏、监控与回滚演练 | 用例覆盖跨用户访问、重复提交、上游超时和服务重启。能确认一次有副作用的操作是否已发生，能定位故障并恢复 |

当前适合在本机学习和验证。即使离线测试全绿，也不能证明真实模型每次都会正确选工具、远端服务可用或系统达到生产要求。
