# BeeHive

BeeHive 是一个 TypeScript Agent 示例，有多轮聊天网页和单轮命令行入口。它能直接回答问题，也能请本机执行工具，看到结果后再回答。两个入口共用同一个 `runTurn()`。

边写边学 DeepSeek Harness（DSH），按顺序读[第一课《Agent 循环》](docs/01-agent-loop.md)、[第二课《后端日志》](docs/02-logging.md)、[第三课《工具系统与 MCP Server》](docs/03-tool-system.md)和[第四课《接入 BumbleBee CC06》](docs/04-cc06.md)。

## 先试试聊天和执行轨迹

首次克隆后，在 BeeHive 目录执行 `npm ci`，按下方说明配置密钥。之后运行 `npm run web`，打开 [本地聊天页](http://127.0.0.1:4317/)。服务仅监听本机，按 Ctrl+C 可停止自己启动的服务。端口占用时可以运行 `PORT=4318 npm run web`。

1. 选中 DeepSeek Flash，开启「深度思考」，发送「现在几点了？」。回答区按步骤显示 DeepSeek 返回的思考内容（如果有）和最终回答。点击标题可收起或重新展开。
2. 点击「执行轨迹」或回答下方的步数，依次查看模型请求、`get_time` 和最终回复。工具步骤包含调用 ID、输入、结果和耗时。查本机时间可以传 `{}`，查上海时间则传 `{"timeZone":"Asia/Shanghai"}`。展开模型步骤可核对输入消息数、可用工具、请求 ID 和用量。用量来自接口，未返回时显示横线。
3. 继续问「刚才的时间再过 15 分钟是几点？」。用轨迹面板顶部的左右箭头切换轮次。下载按钮导出当前轮次的 JSON，包含提问、回复、思考内容和工具数据，分享前请检查隐私。
4. 或切换到「模拟模型」，试试「上海现在几点？」和「2026-01-15 是星期几？」。模拟模型按关键词选择工具，不生成思考内容。「工具」菜单可以单独启用或禁用每个工具。

对话保存在当前浏览器标签页的 `sessionStorage` 里，刷新后可恢复。关闭标签页通常会清除记录。在线请求会带上本对话中同一模型最近 12 轮成功记录，失败或中止的轮次不进入后续上下文。服务端记录运行信息，不保存聊天正文。不要输入真实客户信息或密钥。

### 可选的本机 BumbleBee CC06

在 `.env.local` 里设置 `CC06_MCP_CONFIG=../BumbleBee/mcp/hub/data/cc06-mcp.local.json`，引用已有的 `mcpServers.cc06` 文件。启动 Hub、业务服务和模拟 CRM 后，运行 `npm run mcp:smoke`。它会读取相邻 BumbleBee 项目 `mcp/server/SOP06.md` 中的合成样例，在模拟 CRM 创建业务会话，验证识别、查卡前置核验和新对话隔离。不会发短信、转人工或调用在线模型。

启动或重启 `npm run web` 后，选「模拟模型」，打开「工具」，勾选 `identify_customer`，在工具面板填入合成证件号，然后发送「识别测试客户」。模拟模型仍会调用真实本机服务。请只使用模拟数据。详见[网页实验与数据流](docs/04-cc06.md)。

### 用日志 ID 查一次 Web 请求

启动 `npm run web` 后，选「模拟模型」发送「现在几点了？」。在「执行轨迹」中点击问题下方的「日志 ID」复制完整 ID。在 BeeHive 目录的另一个终端里查看日志，按需把第二条命令中的占位文字替换为复制的 ID。

```sh
tail -F logs/beehive.jsonl
grep -hF -- '粘贴完整日志ID' logs/beehive.jsonl*
```

第一条命令持续显示新记录，按 Ctrl+C 退出后可执行第二条。先看 `request.end` 的 `outcome`，再看 `agent.end` 的步数、工具次数和耗时。流式请求在 HTTP 200 发出后仍可能失败。

- 默认向终端和 `logs/beehive.jsonl` 输出 JSON，每行一条，使用 UTC 时间。单文件约 5 MiB 时轮转，保留三份旧文件。`logs/` 已加入 Git 忽略列表。
- `LOG_LEVEL=debug npm run web` 会额外显示静态资源请求。支持 `debug`、`info`（默认）、`warn`、`error`。`LOG_FILE=off npm run web` 只输出到终端。两个选项均为启动环境变量。
- 后端日志不包含原始请求头、提示词、模型文本、思考内容、工具参数及结果。网页导出的 JSON 和命令行演示仍包含实际内容。命令行演示不写 Web 日志。

### 一条消息怎样变成界面上的轨迹

- [app.js](web/app.js) 的 `submit()` 发送问题和历史。浏览器只访问本机服务，密钥由 [server.ts](src/server.ts) 在服务端读取。
- [loop.ts](src/loop.ts) 发出 `model_start`、`model_end`。[tools.ts](src/tools.ts) 按本轮注册表查找工具、校验参数，发出 `tool_start`、`tool_end`。耗时由服务端计时。
- [stream.ts](src/stream.ts) 解析 DeepSeek 的 SSE 数据流，分开处理思考内容、回答和用量。工具参数分片拼接完成后，由 [deepseek.ts](src/deepseek.ts) 校验并转换成循环所需的动作。开启思考模式时，适配器按[官方工具调用协议](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/)回传历史思考字段。
- 本机服务用一行一个 JSON 事件的方式把进度传给网页。`receive()` 按顺序合并事件，`renderTurn()` 和 `renderTrace()` 展示同一轮数据的不同视图。

## 运行

以下命令在 BeeHive 根目录执行。第一次克隆后先运行 `npm ci` 安装依赖。

| 命令 | 行为 |
| --- | --- |
| `npm start -- "现在几点了？"` | 使用 DeepSeek Flash。不传问题时默认询问本机时间。 |
| `npm run deepseek -- "你好"` | 保留的在线入口，使用相同的模型和密钥。 |
| `npm run mock -- "现在几点了？"` | 使用规则模拟模型，仍然执行本机时钟工具。 |
| `npm run mock -- "纽约现在几点？"` | 调用 `get_time`，传入 `America/New_York`。 |
| `npm run mock -- "2026-01-15 是星期几？"` | 调用 `get_weekday`，按公历日期得到星期四。 |
| `npm test` | 离线测试配置、循环、协议转换、流式拼接、历史、取消及日志。 |
| `npm run test:http` | 在本机随机端口验证 Web 请求、并发、失败、中断和 MCP 协议，使用替身服务。 |
| `npm run mcp:smoke` | 使用 CC06 的本地配置和合成样例，通过真实 Hub 做集成检查。 |

在线模式会把上下文、问题、工具说明和执行结果发给 DeepSeek 官方 API，按调用产生费用。`npm test` 和 `npm run test:http` 不依赖运行中的 Hub 或有效密钥。

### 本地配置

[config.ts](src/config.ts) 优先读取非空的 `DEEPSEEK_API_KEY` 环境变量，否则读取项目根目录下的 `.env.local`。两者都没有时，在线命令会报错。

在新电脑上，先复制模板并限制文件权限，再用编辑器把密钥写到 `.env.local` 的等号右侧。格式为单行 `DEEPSEEK_API_KEY=值`，无需引号。已有配置时直接修改该文件即可。

```sh
cp -n .env.example .env.local
chmod 600 .env.local
```

`.env.local` 在 Git 忽略列表中，里面是明文密钥。提交时只包含空模板 `.env.example`。密钥仅用于请求头，不加入对话历史。

## 跟着一次真实运行读代码

用户问“现在几点了？请按时分秒回答。”，一轮任务（Turn）里发生了两步（Step）。这里把工具调用的 ID 简写成 `c1`。

```mermaid
sequenceDiagram
    participant U as 用户
    participant L as runTurn
    participant M as DeepSeek Flash
    participant T as 本机时钟
    U->>L: 现在几点了？
    L->>M: 第一步，发送问题和工具说明
    M-->>L: tool_call(get_time, c1)
    L->>T: 在注册表查到 get_time，执行 run()
    T-->>L: 22:22:51
    L->>M: 第二步，发送问题、调用记录、工具结果和工具说明
    M-->>L: 现在是 22:22:51。
    L-->>U: 展示本轮历史
```

### 第一步，模型选择动作

[demo.ts](src/demo.ts) 负责把模型和工具传给 [loop.ts](src/loop.ts) 中的 `runTurn(question, model, tools)`。模型是一个异步函数，实际可以来自在线接口，也可以来自本地规则。这样就能在不联网的情况下测试相同的控制流程。

本轮开始时，`history` 只有用户的问题。循环从工具注册表中提取名称、描述和参数声明，执行函数留在本机。模型看到的动作只有两种。

```ts
type Reply =
  | { type: "answer"; text: string }
  | { type: "tool_call"; name: string; callId: string; args?: Record<string, unknown> }
```

在这次运行中，模型返回了 `tool_call`。循环检查剩余步数，调用 `executeTool()` 查表和校验参数，再由 `tool.run(args, signal)` 执行。循环把结果追加到历史中。本轮未启用的工具或不合规的参数都会在执行前被拒绝。

### 第二步，模型根据新增信息回答

第二次调用前，`history` 已有三条消息。[deepseek.ts](src/deepseek.ts) 中的 `toMessage()` 把它们转换成 API 接收的格式。

| 顺序 | BeeHive 消息 | API 中的关键信息 |
| --- | --- | --- |
| 1 | `user` | 用户原始问题 |
| 2 | `tool_call` | `assistant` 请求调用 `get_time`，调用 ID 为 `c1` |
| 3 | `tool_result` | `tool` 带回 `22:22:51`，`tool_call_id` 为 `c1` |

名称说明要执行哪个工具，ID 说明结果属于哪一次请求。即使同一个工具被调用两次，也可以根据各自的 ID 区分结果。

模型现在可以用刚查到的时间回答。`toReply()` 把正常结束的文本转成 `answer`，循环把它追加为第 4 条消息，随后返回整个数组。若第一次调用就得到 `answer`，只会留下用户和回答两条消息。

### 为什么要限制步数

模型可能重复请求同一个工具。每次模型调用消耗一步，默认最多 4 步。工具结果需要下一步的模型读取，所以最后一步仍可直接回答，但请求已注册的工具会触发步数上限，工具不会启动。当前每步只支持一个动作，因此默认最多执行 3 次工具。此前已执行的操作不会因报错自动撤销。

每次请求都会重新把本轮历史转换为消息并发送。假设每一步新增内容的长度大致固定，运行 n 步后，本地保留的消息量随 n 线性增长，累计发送的历史量约随 n 的平方增长。这是以后需要管理上下文长度的原因。

### 自己做两个实验

1. 先运行 `npm run mock -- "你好"`，再运行 `npm run mock -- "现在几点了？"`。对比两次输出，找到令第二次运行多出两条消息的分支。离线模型用关键词判断，在线模型根据工具说明选择动作。
2. 打开 [deepseek.test.ts](src/deepseek.test.ts)，对比 `requests[0]` 与 `requests[1]`。测试固定了工具结果，验证第二次请求确实带上原始调用 ID 和对应结果。

[calendar.ts](src/calendar.ts) 注册了两个只读工具。时钟的 `timeZone` 可省略，星期查询的 `date` 必填。普通命令行演示只加载本地工具。网页可选接入 CC06，支持多轮对话，每一步最多执行一个工具。
