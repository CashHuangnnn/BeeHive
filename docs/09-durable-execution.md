# 第九课 · 重启后，Agent 从哪一步继续

打开[离线实验](labs/09-recovery.cjs)。请先猜一道题。一次调研做了两次搜索，已经生成答案，浏览器却没有收到。你会重新查一次、只重新总结，还是直接返回答案？

**先看服务端最后一次成功保存的内容。** 如果数据库里有答案，直接读。如果只有资料，可以再总结一次。如果只有调用意图，连搜索是否完成都无法确定。浏览器看到的现象完全相同，处理方式却有三种。

## 1. 在 BeeHive 里找到丢失状态的地方

按以下顺序读代码，每次只追踪一个对象。

1. [SessionManager 和 Session](../src/session.ts) 用 `Map` 保存会话和执行。`Session.start` 用 `messageId` 查重，等到 `done` 才把完整轮次放入历史。进程退出时，这些对象一起消失。
2. [RunController](../src/run.ts) 的 `timeline` 和 `recent` 让新连接按 `seq` 补看进度。快照适合重新绘制页面，其中缺少调度器的剩余额度和网页材料等执行状态。
3. [runTurn](../src/loop.ts) 调用 `scheduler.run`，再用 `evidence.collect` 处理整批工具结果。沿着这里走进 [web.materials()](../src/search.ts)，就能拿到本轮选中的来源、摘要和正文节选。对只剩总结的调研，这些内容已经足够构造下一次请求。

第八课处理的是观察者断开。第九课考虑执行进程和它的内存一起消失。

[DeepSeek Harness 的持久化接口](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/session/session-persistence/src/index.ts)把事件日志与存储后端分开。它通过 `flush` 划定持久化边界，恢复时会给未闭合的轮次补上中断记录。详见[官方会话持久化文档](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/persistence)。下面的“资料齐全就继续总结”是为 BeeHive 设计的任务策略，仅用于这个实验。

## 2. 先跑实验，再看代码

在 BeeHive 根目录使用 Node.js 24，沿用项目已有依赖。编译只需在首次运行或改动 TypeScript 源码后执行。无需启动 Web 服务。

```sh
node -v
node node_modules/typescript/bin/tsc
node docs/labs/09-recovery.cjs
```

父进程为每组实验建一个临时目录。子进程会在指定位置用 `SIGKILL` 结束自己，父进程再启动新进程。SQLite 组还会再恢复一次，检查相同结果能否重复读取。结束后删除实验目录。

实验使用真实的 `runTurn`、`TurnScheduler` 和 `createWebSession`。模型和外部搜索由本地函数代替。模拟模型一次请求两条路线，搜索各返回一段资料，最后生成“森林线 全长 3 公里，湖畔线 全长 5 公里”。没有真实联网、API 费用或个人数据。模拟服务独立记录调用次数供父进程核对，恢复代码只能看数据库。

| 进程停止的位置 | 新进程能读到什么 | 恢复新增搜索 | 恢复新增总结 | 最终状态 |
| --- | --- | ---: | ---: | --- |
| 内存对照组，保存证据后重做 | 空 | 2 | 1 | 完成 |
| `before_save`，搜索返回，资料尚未提交 | `search_started` | 0 | 0 | 待核对 |
| `after_save`，资料已提交 | `evidence_saved` | 0 | 1 | 完成 |
| `before_done`，总结已生成，答案尚未提交 | `evidence_saved` | 0 | 1 | 完成，累计总结两次 |
| `before_ack`，答案已提交，尚未回包 | `done` | 0 | 0 | 直接读答案 |

第一行模拟丢失内存后手动重做同一任务。当前 Web 服务不会在启动时主动重做所有请求。每组崩溃前都搜索了两次，因此对照组与 `after_save` 组的累计搜索次数分别为 4 次与 2 次。这个数字只适用于本实验。

## 3. 自己写出最小恢复逻辑

**第一步，确定需要保存的事实。** 在 `run` 中找到 `save`。实验只跑一个任务、一个批次、一个写入者，每次用一条 SQLite `INSERT` 同时写事件和内容。只存一个 `step = 2` 无法还原搜索资料。把“资料已保存”和资料内容拆成两次独立提交也有风险，第一条成功后进程可能马上退出。

| 事件 | 需要保存的内容 | 谁负责写 |
| --- | --- | --- |
| `search_started` | 问题、计划发起的两个调用 | 实验里调用已知，运行前写入。通用运行时应在校验通过后、发给下游前记录 |
| `evidence_saved` | 问题、整批收集后的来源和摘要 | 包装后的 `collect` |
| `done` | 最终答案 | 返回给调用方以前 |

**第二步，读最后一条事件再决定动作。** 在 `run` 中找到 `last`，遮住后面四行，按表格重写。只收到意图时，原请求可能尚未发出、部分成功或全部成功。实验统一进入 `needs_review`，方便观察不确定性。实际只读搜索可结合费用、时效和剩余预算重试。发送邮件这类动作要先按稳定操作 ID 查回执，或使用下游明确支持的幂等机制。都没有时先请用户核对。

**第三步，缩小恢复后允许做的事。** 找到下面两行。`restored.sources` 通过闭包提供给模拟模型。空工具表和一步预算确保恢复路径只能回答。接入真实模型时，需要把存储的资料显式放入受控的总结输入，模型看不到 JavaScript 闭包。

```js
const messages = restored
  ? await runTurn(restored.question, model, new Map(), 1)
  : await runTurn(question, model, web.registry, 2, { evidence })
```

**第四步，用故障检验你的推理。** 先看 `before_done` 和 `before_ack` 之间的那一行，再跑实验。前者丢掉已经付出计算成本的回答，后者能直接复用。SQLite 无法把远端模型生成和本地写入合并成同一次提交。要分别统计外部调用次数、已提交结果数和页面收到的答案数。

## 4. 练习 · 一批中只有一个搜索请求到达

在实验的假搜索函数里，找到 `observe("search")`，紧跟着加一行 `crash("first_request")`。再给末尾的实验列表加一组。

```js
experiment("收到首个请求后中断", "task.db", "first_request", "needs_review", 1, 0)
```

同时把 `assert.equal(beforeSearch, 2)` 改成 `assert.equal(beforeSearch, stopAt === "first_request" ? 1 : 2)`。先猜恢复进程看见的事件，再运行。这个注入点模拟第一个请求刚到达假服务，调用方还没拿到回执。它和两次搜索都已返回的 `before_save` 留下同一条 `search_started`。要精确复用批内某一个结果，需要按操作保存回执，再逐条匹配 `callId`，最后组装完整批次。

## 5. 怎样接入正式运行时

建议第一个改动只支持“已提交调研材料，重启后继续总结”。验收时沿用这里的故障点，换成独立测试服务和模拟上游。按下面的顺序实现。

1. 在 [Session.start](../src/session.ts) 前后处理持久化的任务身份。用 `(sessionId, messageId)` 唯一定位一次提交，复用原 `runId`。相同 ID 携带不同请求时拒绝。恢复前校验会话归属，定义保留期限和删除流程，避免把凭证或完整调试轨迹写入恢复数据。
2. 在 [runTurn](../src/loop.ts) 已确定进入最终总结、尚未发出模型请求时，等待检查点提交成功。存问题、已筛选材料、模型配置、剩余预算、绝对截止时间和格式版本。通用循环还要恢复配对消息、纠错次数、调度状态和授权范围。直接把半轮消息塞进 `prior` 会重复追加用户问题，并重新初始化预算。
3. 在 [RunController](../src/run.ts) 发布成功事件之前，原子提交终态、答案和会话历史。取消和完成需要按版本竞争同一条记录。只有提交成功的一方可通知订阅者。重启后先读终态，再考虑领取未完成任务，已取消的任务不得自动恢复。
4. 用两个恢复请求同时抢一个任务，断言只有一个执行者调用模型。再测恢复前已过期、权限变化、取消与完成竞态、数据库写入失败。实验的 `UNIQUE(kind)` 只适合单任务单批次，正式表可以对 `(runId, seq)` 建唯一约束，并为每次有外部影响的操作保存独立 ID 与回执。

这一步通过的标准是能解释每次恢复为什么执行或跳过某个动作，并用独立计数证明。当前实验没有给 Web 服务增加持久化能力。
