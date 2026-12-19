<p align="center">
  <img src="web/bee.svg" width="80" alt="">
</p>

<h1 align="center">BeeHive</h1>

<p align="center">
  面向 DeepSeek 的 TypeScript Agent 运行时<br>
  <a href="#快速开始">快速开始</a> ·
  <a href="docs/operations.md">运行手册</a> ·
  <a href="docs/operations.md#http-接口">HTTP API</a> ·
  <a href="docs/roadmap.md">工程路线图</a>
</p>

BeeHive 统一调度本地函数与 MCP 工具，支持联网调研、后台执行和故障恢复。Web 工作台和流式 HTTP API 支持多轮对话，CLI 用于运行单轮任务。

**部署范围**　当前支持本机单用户、单进程运行。Web 服务仅监听 `127.0.0.1`，请勿直接暴露到公网。

## 已实现的核心能力

| 能力 | 运行时行为 |
| --- | --- |
| [多工具调度](docs/05-tool-execution.md) | 单轮最多 3 路并发，按调用顺序回传结果。重复查询可复用成功结果，写操作单独执行且不自动重试。 |
| [联网调研](docs/07-web-research.md) | 搜索结果按 URL 去重，按需读取正文。回答无效时可关闭工具补答一次，仍无法总结时保留可核对的来源。 |
| [会话与任务](src/session.ts) | 按完整轮次裁剪上下文，按消息 ID 防止重复提交。后台任务在断线后继续执行，重连可读快照并补收事件。 |
| [重启恢复](docs/operations.md#服务重启后的处理) | 普通会话默认写入 SQLite。后台任务可从有效的只读检查点继续生成回答。工具回执不明时提示核对，不自动重发。 |
| [工具授权](docs/06-sop06.md) | 本地工具与 MCP 工具统一校验参数和权限。CC06 客服流程按核验阶段开放操作，并与联网检索隔离。 |
| [执行追踪](docs/02-logging.md) | 工作台展示模型和工具调用轨迹，可按请求 ID 关联结构化日志，定位重试、耗时、Token 用量和降级原因。 |

## 快速开始

使用 **Node.js 24** 和 npm。以下示例无需 API 密钥或外部服务。

```sh
git clone https://github.com/CashHuangnnn/BeeHive.git
cd BeeHive
npm ci
npm run web
```

打开 [工作台](http://127.0.0.1:4319)，选择「模拟模型」，输入「2026-01-15 是星期几？」。展开「执行轨迹」可看到 `get_weekday` 返回「星期四」。

使用 DeepSeek Flash 或 Pro 时，将 [`.env.example`](.env.example) 复制为 `.env.local`，填写 `DEEPSEEK_API_KEY` 后重启服务。联网搜索会向 Exa 发送检索词，模拟模型也会实际调用已启用的工具。

```sh
npm test           # 类型检查与离线测试
npm run test:http  # HTTP、MCP 与跨进程恢复测试
```

## 生产化待办

| 优先级 | 工作项 | 验收目标 |
| --- | --- | --- |
| P0 | 身份与数据隔离 | 接入用户认证，阻止跨租户访问会话和工具，验证敏感数据的脱敏、保留与删除策略。 |
| P0 | 写操作幂等与对账 | 将审批绑定到操作 ID 和参数。重复提交不重复生效，超时后可查询下游回执。 |
| P0 | 全局负载控制 | 跨会话限制总并发和单个下游的请求量，过载时限流，取消后释放配额。 |
| P1 | 上下文与工具检索 | 按 Token 预算保留关键事实和完整调用记录，按需加载工具定义，评测工具选择准确率与输入成本。 |
| P1 | 发布与运维 | 在 CI 中运行协议、故障恢复和回答质量回归测试。监控成功率、P95 延迟和成本，演练备份恢复与版本回滚。 |
