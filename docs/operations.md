# BeeHive 运行手册

[项目首页](../README.md) · [运行架构](#运行架构) · [配置](#配置) · [HTTP 接口](#http-接口) · [日志与排障](#日志与排障) · [部署与数据边界](#部署与数据边界)

## 快速开始

使用 Node.js 24 和 npm 即可运行。首次启动无需 API 密钥或 MCP 服务。

```sh
git clone https://github.com/CashHuangnnn/BeeHive.git
cd BeeHive
npm ci
npm run web
```

打开 [BeeHive 工作台](http://127.0.0.1:4319)，选择「模拟模型」，发送「2026-01-15 是星期几？」。预期回答为「2026-01-15 是星期四」。展开「执行轨迹」可看到两次模型调用和一次 `get_weekday` 调用。

也可以直接从命令行运行单轮任务。CLI 只加载本地工具，执行结束后退出。

```sh
npm run mock -- "查一下现在洛杉矶和纽约时间吧"
npm run mock -- "2026/01/15 是星期几？"
npm start -- "查询纽约当前时间"  # 需要 DEEPSEEK_API_KEY
npm run deepseek -- --model deepseek-v4-pro --effort high "比较两地的时间"
```

## 模型与思考强度

打开「设置 → 模型服务」，展开服务商，选择和密钥匹配的站点并粘贴 API Key。保存立即生效，不需要重启。聊天左上角的模型菜单按服务商分组，未配置的服务商可直接跳转设置。模型和思考强度保存在当前标签页。

「已配置」只表明本机能读取凭证。可以在设置中选择具体模型并点击「测试连接」。测试会额外发出一次上限 512 tokens 的短请求，可能产生费用，不发送会话、工具或记忆。账户权限、地区和余额可能限制可用模型。

| 服务商 | 预置模型 ID | 支持的思考强度 |
| --- | --- | --- |
| [DeepSeek](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/) | `deepseek-flash`、`deepseek-v4-pro` | none、low、high、max |
| OpenAI [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini)、[5.4](https://developers.openai.com/api/docs/models/gpt-5.4)、[5.5](https://developers.openai.com/api/docs/models/gpt-5.5) | `gpt-5.4-mini`、`gpt-5.4`、`gpt-5.5` | none、low、medium、high、xhigh |
| OpenAI [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) | `gpt-6.3-astra` | low、medium、high、xhigh、max |
| [Kimi](https://platform.kimi.com/docs/api/chat) | `kimi-k3`、`kimi-k3.1-pro`、`kimi-k3.1-pro-highspeed` | low、high、max |
| [MiniMax](https://platform.minimax.cn/docs/api-reference/text-openai-api) | `MiniMax-M3.1-Flash`、`MiniMax-M4`、`MiniMax-M4-Highspeed` | low、medium、high、xhigh、max |

服务端从 [models.ts](../src/models.ts) 读取允许的模型、站点和强度。`GET /api/status` 返回配置状态和目录。网站保存的密钥和站点按服务商成对写入 `.beehive/keys/` 下的明文文件，目录权限 0700，文件权限 0600，已被 Git 忽略。服务端不回传密钥。优先使用页面配置，其次使用环境变量和 `.env.local`。删除本地配置会恢复同一服务商的环境配置。关闭会话持久化不会删除或停用密钥配置。请只在个人设备上运行，勿在多人共享环境直接开放此接口。

网页首次进入优先选择已配置的 DeepSeek Flash，没有在线配置则使用模拟模型。`POST /api/runs` 和 `POST /api/chat` 接受 `model` 与 `reasoningEffort`。默认强度为 `low`，CLI 默认使用模型支持的最低档。兼容字段 `thinking: false` 只适用于支持 `none` 的模型。纯文本补答和摘要使用最低可用强度。其他服务商不会使用 DeepSeek 单价估算费用。

同一在线会话允许切换服务商。下一次提问会把本轮问题、选中的历史、工具信息及召回的记忆发送到所选站点。隔离上下文时请新建会话，在工具菜单关闭三个历史查询工具，并暂停个人记忆。模拟模型拥有独立历史。当前执行使用固定的服务商和密钥，重启恢复按原模型重新读取配置，不会自动改用另一家服务商。

[Chat Completions 适配器](../src/chat-completions.ts) 统一处理流式输出和工具协议。Kimi 和 MiniMax 在同一轮工具调用中保留上游返回的推理字段。为兼容历史去推理和故障恢复，早期已完成轮次作为引用资料附到新请求，恢复时只提供已取得的材料，不伪造推理或重新发起工具调用。

```sh
npm start -- --model gpt-5.4-mini --effort low "纽约现在几点？"
npm start -- --model kimi-k3 --effort high "解释一下 Agent Loop"
```

## 运行架构

```mermaid
flowchart TD
    Web["Web 工作台"] <-->|"HTTP / NDJSON"| API["BeeHive API"]
    API <--> Sessions["会话与运行控制"]
    Sessions <-->|"普通会话、事件与检查点"| Store[("SQLite")]
    Sessions <--> Loop["Agent Loop"]
    API <-->|"兼容 /api/chat"| Loop
    CLI["CLI"] <--> Loop
    Loop <--> Model["在线模型适配器<br/>或本地规则模型"]
    Loop <-->|"工具请求与结果"| Scheduler["调度与失败恢复"]
    Scheduler <--> Executor["工具执行器"]
    Executor <--> Native["本地工具"]
    Executor <-->|"web_search / web_fetch · HTTPS"| Exa["Exa MCP"]
    Executor <--> Adapter["CC06 适配器"]
    Adapter <-->|"Streamable HTTP"| Hub["BumbleBee MCP Hub"]
```

[Agent Loop](../src/loop.ts) 将本轮可用工具的描述和参数声明交给模型。模型可以直接回答，也可以在同一步提出一组调用。[调度器](../src/scheduler.ts) 先检查整批请求的权限、数量和执行策略，再由[执行器](../src/tools.ts) 逐项校验参数并运行。网页实时接收各项的完成事件，模型按请求顺序收到与调用 ID 配对的结果。

- **执行预算**　HTTP 工作台按已授权工具选择常规、联网或 CC06 预算。最后一步只生成回答。允许复用的相同读请求仍占工具额度，每轮最多额外重试 2 次。详见[预算与回答恢复](07-web-research.md)。
- **失败恢复**　可修正的参数错误与其他成功结果一起回传。需要补充信息或无法确认结果时，后续步骤关闭工具。CC06 查询串行执行，仅明确支持重试的读操作可自动重试。状态变更必须单独请求，每轮最多一次，禁止自动重试。详见[调度策略与失败分类](05-tool-execution.md)。
- **上下文**　普通在线会话的工作历史最多保留 128 轮、512 条消息、约 120 万字符。模拟及客服会话最多保留 12 轮、120 条消息、约 40 万字符。每次模型请求按预算生成输入副本，失败或中止的轮次不写回历史。工作台 `/compact` 管理当前对话摘要，`/memory` 管理个人记忆。详见[上下文与记忆](10-context-memory.md)。
- **运行方式**　网页默认开启「后台运行」，切换对话或刷新页面后任务会继续。可在侧栏「设置」关闭，之后的前台回复随发起连接断开而取消。点击停止会取消指定任务。已完成的外部操作不会自动回滚。

## 配置

首次配置时，在项目根目录复制[配置模板](../.env.example)。已有 `.env.local` 时直接编辑该文件。

```sh
cp -n .env.example .env.local
chmod 600 .env.local
```

| 变量 | 来源 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `DEEPSEEK_API_KEY` | 环境变量或 `.env.local` | 未配置 | 启用 DeepSeek Flash 和 Pro，按实际 API 调用计费 |
| `OPENAI_API_KEY` | 环境变量或 `.env.local` | 未配置 | OpenAI 平台密钥 |
| `MOONSHOT_API_KEY`、`KIMI_REGION` | 环境变量或 `.env.local` | 未配置，cn | 也接受 `KIMI_API_KEY`。cn 使用 api.moonshot.cn，global 使用 api.moonshot.ai |
| `MINIMAX_API_KEY`、`MINIMAX_REGION` | 环境变量或 `.env.local` | 未配置，cn | cn 使用 api.minimax.cn，global 使用 api.minimax.io |
| `DEEPSEEK_INPUT_CNY_PER_M`、`DEEPSEEK_CACHED_CNY_PER_M`、`DEEPSEEK_OUTPUT_CNY_PER_M` | 环境变量或 `.env.local` | 未配置 | Flash 每百万 tokens 的缓存未命中、缓存命中与输出单价（元）。缺少价格或用量时省略费用估算 |
| `DEEPSEEK_PRO_INPUT_CNY_PER_M`、`DEEPSEEK_PRO_CACHED_CNY_PER_M`、`DEEPSEEK_PRO_OUTPUT_CNY_PER_M` | 环境变量或 `.env.local` | 未配置 | Pro 独立单价（元），缺少配置时省略估算 |
| `CC06_MCP_CONFIG` | 环境变量或 `.env.local` | 未配置 | 指向包含 `mcpServers.cc06` 的本地 JSON 文件 |
| `BEEHIVE_PERSISTENCE` | 启动环境变量 | 开启 | 设为 `off` 时只使用内存，不读取或删除已有数据库 |
| `BEEHIVE_TOOL_SEARCH_FLASH` | 环境变量或 `.env.local` | `none` | 工具检索的 Flash 思考档。可选 `none` 关闭思考、`low` 低思考、`off` 仅本地。无效值按 `off` 处理。服务端关闭后客户端不能开启 |
| `BEEHIVE_CONTEXT_TOKENS` | 环境变量或 `.env.local` | DeepSeek 524288，其他 32768 | 全局工作窗口覆盖，含输出预留。最小 16384，DeepSeek 普通和联网对话最大 524288，其他模型、模拟及 CC06 最大 262144。无效值按 32768 处理 |
| `PORT` | 启动环境变量 | `4319` | Web 服务监听端口，端口占用时不会自动换号 |
| `LOG_LEVEL` | 启动环境变量 | `info` | 支持 `debug`、`info`、`warn`、`error` |
| `LOG_FILE` | 启动环境变量 | 写入文件 | 设为 `off` 时仅输出到终端 |

非空环境变量优先。`.env.local` 使用单行 `KEY=value`，值无需引号。修改端口、存储、日志选项或 MCP 配置后重启服务，例如 `LOG_LEVEL=debug npm run web`。

### 联网搜索

`GET /api/status` 中的 `transport` 展示 SSE 限额和下游订阅队列上限。生成额度仍沿用当前普通和联网档，扩容计划见[生产化方案](production-agent-budgets.md)。

网页默认开启「联网搜索」。在侧栏「设置」中可以分别调整联网搜索和后台运行，偏好自动保存在当前浏览器，从下一条消息起生效。在线模型按问题需要检索，点击「查看搜索来源」可核对原始链接。模拟模型可用「搜索」或「调研」开头，例如「搜索 TypeScript 泛型官方文档」，这会实际访问 Exa 并列出来源和摘要。

后端通过 [Exa 托管 MCP](https://exa.ai/docs/get-started/exa-mcp) 搜索公开网页。检索词最长 240 个字符，每次默认请求 5 条，最多 10 条。独立查询最多 3 路并发，整轮按 URL 去重后保留 10 条来源，每条摘要上限 800 个字符。模型可以通过 Exa 按需读取本轮来源的正文，最多 3 页，每页上限 12,000 个字符。每个请求限时 30 秒。免密钥服务可能限流。

| 场景 | 模型步数 | 工具请求 / 单步上限 | 并发 | 单步输出上限 | 总时限 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 常规 | 4 | 12 / 8 | 3 | 4,096 tokens | 120 秒 |
| 联网 | 8 | 12 / 5 | 3 | 8,192 tokens | 180 秒，含回答预留 30 秒 |
| CC06 | 4 | 4 / 2 | 1 | 4,096 tokens | 120 秒 |

普通在线会话的 `POST /api/runs` 可用 `toolSearchFlash` 覆盖默认思考档，取值同上。省略则跟随服务端。`tools` 只传实际授权的工具名，运行时根据可用目录决定是否提供 `tool_search`。每次查找占一次工具额度，Flash 辅助选择每轮最多请求一次，单独计费。通过 `GET /api/status` 的 `toolSearch` 查看限制，详见[工具检索](10-context-memory.md#按需加载工具声明)。

网页开关同时授权检索和按需读正文。HTTP 客户端用 `tools: ["web_search"]` 只取摘要，或用 `tools: ["web_search", "web_fetch"]` 允许向 Exa 提交本轮来源 URL 读取正文。请使用公开检索词，避免在聊天中填写隐私信息。已有 CC06 业务状态或上下文时请新建对话，客服工具和联网检索不能在同一轮启用。

合法只读请求超出检索额度时，整批不执行。剩余时间和步数允许时，模型可调整一次检索请求。回答为空或混入工具标记时，另有一次关闭工具的补答机会。输入超窗重试、模型连接重试、纠错和补答共享最多两次额外模型请求。执行轨迹展示拒绝原因和下一步动作，详见[回答恢复流程](07-web-research.md#回答失败后的控制流)。

### BumbleBee CC06

Web 服务支持本机 CC06 客服工具集。启动 BumbleBee Hub、业务 MCP 服务和模拟 CRM 后，在 `.env.local` 中指定已有配置文件的路径。

```dotenv
CC06_MCP_CONFIG=../BumbleBee/mcp/hub/data/cc06-mcp.local.json
```

[CC06 适配器](../src/cc06.ts) 仅接受 `http://127.0.0.1:12455/mcp/cc06`，由后端读取 Bearer Token。启动时通过 `tools/list` 发现工具，按准入清单注册最多 8 个工具。连接失败时，本地工具仍可使用。

在「工具」菜单中勾选 CC06 操作时，工作台会暂停联网搜索。当前模型在该对话中有客服记录后，联网搜索将保持暂停，新对话仍按浏览器偏好运行。模拟模型也会调用真实的本机服务。**仅使用合成客户数据**，证件号、验证码和备用核验答案都应通过工具面板的专用输入框提交。

1. 勾选 `identify_customer` 并提交测试证件号。识别后勾选 `send_otp`，显式确认一次模拟发码。
2. 使用 `verify_otp` 或符合条件的 `backup_verification` 完成核验。只有后端收到 `VERIFIED` 才开放交易查询。
3. 勾选 `query_transactions`，发送「查询 2026-11-05 的交易」，按样例数据调整日期。点击一笔候选才能查询详情。

详见 [CC06 接入](04-cc06.md)与 [SOP06 执行流程](06-sop06.md)。

## HTTP 接口

| 方法 | 路径 | 响应 |
| --- | --- | --- |
| `GET` | `/api/status` | 模型密钥配置状态、已注册工具及来源。`online` 仅表示检测到密钥 |
| `POST` | `/api/sessions` | 用 `mock` 指定模型模式，创建受管会话并取得独立访问凭证 |
| `POST` | `/api/runs` | 以 `messageId` 防止重复提交，按 `mode` 发起前台或后台执行，流式返回带 `runId` 和 `seq` 的事件 |
| `POST` | `/api/runs/snapshot`、`/api/runs/events` | 读取快照或接收指定序号之后的事件 |
| `POST` | `/api/runs/cancel`、`/api/sessions/delete` | 取消指定执行、删除闲置会话 |
| `POST` | `/api/cc06/state` | 通过受管会话凭证查询当前阶段。兼容接口仍支持 `chatId` 和 `mock`，两种会话相互隔离 |
| `POST` | `/api/chat` | `application/x-ndjson` 事件流，每行一个 JSON 对象 |

工作台使用[会话与运行控制协议](08-session-runs.md)。受管会话的后续请求必须同时提供 `sessionId` 和对应的 Bearer 凭证。每个会话同时只接受一次执行，重连只订阅原任务。下方为兼容已有客户端的 `/api/chat` 示例，只使用本地星期查询工具，无需 DeepSeek 密钥。

```sh
curl -sS -N -i http://127.0.0.1:4319/api/chat \
  -H 'Content-Type: application/json' \
  -H 'X-BeeHive: chat' \
  -d '{"question":"2026-01-15 是星期几？","mock":true,"tools":["get_weekday"]}'
```

该请求会依次返回以下事件。在线模式还可能收到 `delta` 和 `usage`。

```text
model_start → model_end → tool_start → tool_end → model_start → model_end → done
```

同一步可有多条 `tool_start`。按 `step` 和 `callId` 匹配 `tool_retry`、`tool_end` 和 `tool_error`。`tool_error.started=false` 表示执行前已拒绝。`tool_reused` 表示直接复用结果，没有新的 `tool_start`。单项失败后仍可能收到有效回答。

**HTTP 200 只表示流已开始。** `done.outcome` 为 `ok` 表示已交付回答，`degraded` 表示仅返回可核对的检索来源。`done.metrics` 汇总本轮模型用量、拒收次数和检索指标。具体操作是否成功需检查各项结果。`done.messages` 包含本轮新增消息。启用 CC06 的轮次另有 `done.sop06`，仅用于界面恢复。收到 `error` 或流提前结束时，请保留响应头中的 `X-Trace-Id` 排查。

<details>
<summary>兼容接口 /api/chat 的请求字段与多轮会话</summary>

| 字段 | 说明 |
| --- | --- |
| `question` | 必填，非空字符串，最长 16,000 个字符 |
| `mock` | 设为 `true` 使用本地规则模型。省略时请求所选在线模型 |
| `model` | 在线模型名，默认 `deepseek-flash`，可选值见 `GET /api/status` 的 `models` |
| `reasoningEffort` | 在线模型的思考强度，可用值取自对应模型的 `efforts` |
| `thinking` | 在线模式默认开启，支持 `none` 的模型可设为 `false` 关闭深度思考 |
| `tools` | 本轮允许使用的工具名称数组。省略时仅启用本地工具，传 `[]` 禁用全部工具 |
| `prior` | 此前成功轮次的消息数组，按顺序追加每轮的 `done.messages`，最多 120 条消息 |
| `chatId` | 使用 CC06 时必填。每个新对话生成一个小写 UUID，后续请求复用 |
| `idNumber`、`otp`、`backupAnswer` | CC06 单轮凭证，只能提交一项，勿写入 `question` 或 `prior` |
| `approvedAction` | 本次明确确认 `send_otp` 或 `request_human_handoff`。模拟模型不提交转人工请求 |
| `smsUnavailable` | 已尝试发码，明确无法接收短信时传 `true`，发起备用核验 |
| `transactionChoice` | 用户从本对话当前候选选择的 `choice`，仅用于确认详情。请勿拼入聊天或历史 |

一次请求只提交一项凭证或操作，且 `tools` 需要明确包含对应工具。

</details>

## 日志与排障

Web 服务默认将结构化日志写入终端和 `logs/beehive.jsonl`。日志使用 UTC 时间，单文件约 5 MiB 时轮转，保留 3 份旧文件。在网页「执行轨迹」中复制日志 ID，或使用响应头中的 `X-Trace-Id` 查询同一请求。

```sh
grep -hF -- '<请求 ID>' logs/beehive.jsonl*
```

| 现象 | 排查路径 |
| --- | --- |
| 请求返回 200，界面仍显示失败 | 查看 `request.end` 事件的 `outcome` 字段，再按同一 `traceId` 查找 `request.error` 和出错步骤 |
| 刷新后查找原执行 | 用执行轨迹中的原始日志 ID 查 `run.start` 和 `run.end`。连接退出时后台任务仍可能运行，按 `runId` 核对最终状态 |
| 回答缓慢 | 比较 `model.end` 和 `tool.end` 的 `ms` 字段，用 `agent.end` 核对步数和总耗时 |
| 工具列表缺少 CC06 | 检查启动日志 `mcp.ready` 或 `mcp.unavailable`，确认配置路径和 Hub 状态后重启 |
| 查卡或查交易不可用 | 查看面板中的核验进度。识别客户后需继续核验。会话过期后重新识别 |
| 某项没查到，整轮仍有回答 | 查 `tool.rejected` 或 `tool.end` 的 `code`，按 `traceId` 和 `seq` 关联重试，再核对 `agent.end.toolErrors` |
| 有搜索结果但没有综合回答 | 查看 `model.end` 的 `rejected` 和错误码，以及 `agent.end.outcome` 是否为 `degraded`。`MODEL_LENGTH` 表示输出达到上限，`INVALID_ANSWER` 表示回答格式无效 |
| 返回 `STEP_LIMIT` | 检查本轮工具调用序列，确认模型是否重复调用工具并耗尽步数 |

## 部署与数据边界

- **访问范围**　Web 服务仅监听 `127.0.0.1`，适用于本机单用户环境。当前没有多用户鉴权与租户隔离，请勿直接暴露到公网。
- **会话存储**　浏览器在当前标签页的 `sessionStorage` 保存显示记录与会话凭证。Web 服务默认用 [SQLite](../src/persistence.ts) 保存普通受管会话的工作历史、事件归档、全文索引、运行事件和检查点，文件位于 `.beehive/sessions.sqlite`。数据库可能包含问题、回答及工具结果，请限制目录访问。最多保留 64 个受管会话。普通持久化会话闲置 7 天后过期，内存会话闲置 30 分钟后过期。
- **客服数据**　受管会话启用 CC06 后，服务端删除该会话的持久化记录，此后只在内存中保留。服务重启后需重新识别与核验客户。
- **历史查询**　会话库 v3 使用 SQLite FTS5 trigram，首次启动会回填仍可用的原文。归档不随工作历史或执行快照裁剪，随会话清理。建议监控数据库体积。工具默认开启，普通在线会话可按请求检索本标签页授权的历史，仅限本机单用户使用。反向代理和调试日志必须隐藏 `Authorization`、`X-BeeHive-Memory` 和 `X-BeeHive-History`。
- **个人记忆**　用户主动保存的条目独立于会话过期策略，以明文保存在本机 SQLite，直到主动删除。访问凭证保存在同源浏览器的 `localStorage`。清理浏览器数据前请先清空不需要的条目，丢失凭证后无法通过界面管理此前的记忆。在线回答会向模型提交匹配的条目和会话摘要。
- **数据传输**　在线模式会将问题、历史上下文、所选工具声明和工具结果发送至所选模型服务商。API 密钥与 MCP Token 由后端读取。
- **日志与导出**　后端运行日志不记录聊天正文、原始请求头或工具输入输出。网页导出的轨迹和 CLI 输出包含实际内容，分享前请检查敏感信息。

### 服务重启后的处理

页面断线时，后台任务继续运行。服务进程退出时，只有已写入数据库的状态可用于[恢复](../src/resume.ts)。客户端使用原会话凭证和执行 ID 重新读取快照。

| 重启时的记录 | 服务端处理 |
| --- | --- |
| 已保存终态且快照仍在 | 返回原结果，不重新执行 |
| 执行尚未结束且工具回执不完整 | 标记 `NEEDS_REVIEW`，提示核对，不自动重发 |
| 仍在运行的前台任务，回执完整 | 取消任务 |
| 后台任务有可用的只读检查点，仍在原定时间和步数内 | 关闭所有工具，用已保存的材料尝试生成一次回答 |
| 检查点过期、无法安全恢复或恢复途中再次中断 | 标记 `EXPIRED` 或 `INTERRUPTED`，不自动重发 |

关闭持久化可用 `BEEHIVE_PERSISTENCE=off npm run web`。同一个数据库只允许一个服务进程打开。

## 验证与维护

| 命令 | 覆盖范围 | 依赖 |
| --- | --- | --- |
| `npm test` | 模型适配、乱序分片、并发与取消、参数纠错、重试预算、会话隔离与日志 | 无需外部服务 |
| `npm run test:http` | HTTP 接口、并发、中断、MCP 握手、分页、超时与跨进程恢复 | 本机临时端口，使用替身服务 |
| `npm run mcp:smoke` | 客户识别、未核验查询拦截和跨对话隔离 | 本机 CC06 服务及相邻 BumbleBee 仓库的合成样例，会创建模拟业务会话 |

**技术文档**　[执行循环](01-agent-loop.md) · [日志与追踪](02-logging.md) · [工具系统](03-tool-system.md) · [CC06 会话管理](04-cc06.md) · [多工具调度与失败恢复](05-tool-execution.md) · [SOP06 流程与权限](06-sop06.md) · [联网检索与回答恢复](07-web-research.md) · [会话与运行控制](08-session-runs.md) · [持久化执行与故障恢复](09-durable-execution.md) · [上下文与个人记忆](10-context-memory.md)
