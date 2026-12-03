# dsh-min-agent 阶段 SPEC

版本：v0.2（契约待确认） · 基线：v0.1（274 行 / 15 用例） · 目标：补齐四项缺失能力并修复三项必修。

## 0 参考基线

本项目不是自己发明机制，而是把 DeepSeek Harness 已经在生产里跑通的机制，按最小代价搬进桥里。数值一律与上游一致，不做"看起来差不多"的自定义。

| 参数 | 取值 | 上游来源 |
| --- | --- | --- |
| 回合看门狗（Turn Watchdog） | `20 min = 1_200_000 ms` | `dsh-rea/src/host/agent.ts` `TURN_TIMEOUT_MS` |
| 最大重试次数（Max Retries） | `2` | `dsh-llm/src/retry-policy.ts` `DEFAULT_MAX_RETRIES` |
| 首次退避（Initial Delay） | `500 ms` | `DEFAULT_INITIAL_DELAY_MS` |
| 退避上限（Max Delay） | `10_000 ms` | `DEFAULT_MAX_DELAY_MS` |
| 抖动比例（Jitter Ratio） | `0.1`（对称抖动） | `DEFAULT_JITTER_RATIO` |
| 可重试失败码 | `EMPTY_RESPONSE / RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT` | `DEFAULT_RETRYABLE_CODES` |
| 单回合输出预算 | `4096` tokens | `MAX_TOKENS` |
| 上下文窗口兜底 | `128_000` | `CONTEXT_WINDOW_FALLBACK` |
| 提供方流空闲超时 | `300_000 ms`（不在本桥实现，仅记录） | `DEFAULT_STREAM_IDLE_TIMEOUT_MS` |

## 1 目标清单

必修三项（来自 v0.1 审核）：

1. **重开不释放旧句柄** → 重开前 `dispose`，失败只记日志，不阻断新会话。
2. **降级吞掉所有错误** → 只在"会话不存在"时降级 `create`，其余错误上抛。
3. **没有回合超时** → 看门狗 + `cancel` + `TIMEOUT`，超时后隔离句柄。

缺失四项：

4. **超时**：完成判定改为"回合边界"（`turn/end`）+ `agent/error` + 取消 + 看门狗四路竞速，`whenIdle` 退为兼容兜底。
5. **重试**：桥只重试**幂等边界**（打开会话），模型请求级重试仍归 Harness；桥把 `llm/retry` 事件投影成可观测的 `retries` 计数。
6. **token 统计**：从 `assistant/message.data.usage` 累加 `inputTokens / outputTokens / cacheReadTokens`，从 `request/context` 取 `contextWindow`，输出上下文占比与吐字速率。
7. **事件 schema 校验**：事件词汇表（Event Vocabulary）+ 逐类型解码器 + golden 样本；必需事件形状错误 → `PROTOCOL`，未知类型 → 可观测计数，不静默。

## 2 错误契约（闭集合）

| 错误码 | 触发条件 | 调用方处理 |
| --- | --- | --- |
| `UNAVAILABLE` | 未注入 `ctx.agents` | 503 / 提示宿主不支持 |
| `BUSY` | 同一 `conversationId` 已有回合在跑 | 拒绝并发，提示等待 |
| `EMPTY_REPLY` | 回合正常结束但没有 assistant 文本 | 视为失败，不落空消息 |
| `CANCELED` | 调用方 `AbortSignal` 中止 | 停止回合，不写半截回复 |
| `TIMEOUT` | 看门狗到期仍无回合边界 | 提示超时，可重试 |
| `PROVIDER_ERROR` | 宿主报错（`agent/error`）或回合原因为 error/blocked/interrupted | 提示上游故障 |
| `PROTOCOL` | 必需事件形状非法（如 `assistant/message` 无 content） | 提示协议不符，需升级版本 |
| `INTERNAL` | 桥自身未预期异常 | 兜底，带 `cause` |

所有错误都是 `MinAgentError` 实例，`cause` 保留原始异常；出口只有一处（`toMinAgentError`）。

## 3 阶段划分与验收

### S1 契约与投影骨架（TDD）

- 新增 `errors.ts` / `events.ts` / `projection.ts`，`agent.ts` 只保留编排。
- 验收：事件词汇表 11 个类型（必需 3 个）；golden 样本 9 条（含 `turn/end` 正常、`turn/end.reason=error`、`text-delta`、`usage`、`tool/call`、`tool/result`、`request/context`、`llm/retry`、未知类型）；单测覆盖每个解码分支。
- 回归：v0.1 的 15 条用例全部继续通过（改契约的用例在 S2 同步更新）。

### S2 生命周期修复（必修 1、2）

- `SessionRegistry` 接管 Map；`quarantine()` 统一"废弃句柄"路径。
- 重开前 `await dispose()`；`resume` 仅在 `isMissingSession(error)` 时降级 `create`。
- 验收：重开用例断言旧句柄 `dispose` 被调用 1 次；非"不存在"错误用例断言抛出 `PROVIDER_ERROR` 且不产生 `create`。

### S3 回合边界与看门狗（必修 3 + 缺失 4）

- `waitForTurn` 四路竞速：`turn/end`、`agent/error`、`AbortSignal`、`timeout`；`whenIdle` 仅在未观测到回合边界时兜底。
- 看门狗 `20 min`，可通过 `turnTimeoutMs` 覆盖（测试用 10–50 ms）。
- 验收：超时用例断言 `TIMEOUT` + `cancel` 被调用 + 句柄被隔离；`whenIdle` 兜底用例断言 `completion='idle'`。

### S4 重试策略（缺失 5）

- `retry.ts`：指数退避 + 对称抖动，`maxRetries=2 / 500ms / 10s / 0.1`。
- 仅包裹 `openSession`；失败码分类沿用 Harness 词汇；退避可被 `AbortSignal` 打断（打断即 `CANCELED`）。
- 验收：`backoffDelay` 数值用例（retry=1,2,3 与抖动边界）；两次失败后成功用例断言 3 次调用；耗尽用例断言最后一次原始错误被包装；中止用例断言不再发起下一次。

### S5 token 统计（缺失 6）

- `assistant/message.usage` 累加；`request/context.contextWindow` 覆盖兜底 `128_000`。
- 输出 `usage: { inputTokens, outputTokens, cacheReadTokens, totalTokens, contextWindow, contextPercent }`、`durationMs`、`tokensPerSecond`。
- 验收：单条 usage 用例、跨回合累加用例、无 usage 时全零用例、窗口占比 0–100 钳制用例。

### S6 CLI 与 CI（S7 一并）

- `src/cli.ts`：`help / contract / demo / run`，退出码固定映射（0/2/3/4/5/6/7/8/9）。
- `scripts/ci.mjs`：`check → test → contract 冒烟 → demo 冒烟`，任一步失败即非零退出。
- 验收：`npm run ci` 在干净环境一次通过；`dsh-min-agent contract --json` 输出可被机器读取。

### S7 文档与核验

- 更新 `docs/ARCHITECTURE.md`、`docs/CLI.md`、`docs/testing.md`、`README.md`。
- 三轮 review（契约一致性 / 边界与异常 / 测试有效性），一轮核验（文档与代码逐条对齐）。
- 交付前删除临时文件；`npm run ci`、`npm run demo` 均通过。

### S8 提问通道（ask-user，v0.3）

目标：给桥加一条「Agent 在岔路口先问人」的通道，**协议、触发机制、页面一比一照搬 DeepSeek Harness**。

- **实现面（min-agent）**：`questions.ts`（seam + 9 码）、`ask-user.ts`（工具：名称/描述/JSON Schema 逐字对齐）、`question-broker.ts`（`question/requested` / `question/resolved` 帧 + 先删表再结算）、`contract.ts` 三条触发规则、`projection.ts`/`agent.ts` 的 `questionsAsked`、`index.ts` 导出。
- **画面**：`ui/ask-question-card.html`，零依赖静态卡片，按截图 1:1（编号选项、推荐徽标、自定义输入行、`1 / 2` 分页、跳过/下一题/提交、IME 保护的 Enter），并附帧日志面板对照协议。
- **CLI**：`ask --request <json|@file> [--session] [--mock-answer] [--json]`，新增退出码 **10（提问失败）**；答案不匹配时按取消收尾，不挂起。
- **闸门**：`scripts/questions-gate.mjs`（9 码闭集合 + schema 字段集 + 推荐标签正反例）+ `cli ask` 冒烟，接进 `scripts/ci.mjs`。
- **移植面（生产）**：同一份 schema/文案/9 码注册进 `dsh-rea` 的 `registerWebTools` 形态，注册失败静默跳过；帧走既有 SSE，UI 卡片作为静态资源分发。
- 验收：全部用例绿、CI 六步全绿、卡片可操作、`docs/ASK-USER.md` 与实现逐条对齐。

### S9 通用版模型对齐（2026-12-03）

目标：把主桥（`src/agent.ts` + `src/contract.ts`）的模型调用参数同步到通用版（`src/generic.ts`），不引入工具语义。

- `maxOutputTokens` 由 `1024` 提到 `4096`，与 `MAX_TOKENS` 同值；导出 `MAX_OUTPUT_TOKENS`。
- 新增 `model?: { provider, model }`：构造时校验去空格后非空，`ModelRequest` 原样透传。
- 新增 `timeoutMs`（默认 `20 min`，与 `TURN_TIMEOUT_MS` 同值）：超时中止端口信号并抛 `TIMEOUT`，历史保持失败原子性；`0` 表示关闭看门狗。
- 系统提示改为无工具也成立的四条：简体中文、简洁准确、不复述草稿、不声称未调用工具；去掉 `ask_user_question` 与工具要求。
- 非目标不变：不做模型请求级重试、不做工具循环、历史不落盘。
- 验收：`npm test` 100/100；新增默认值、路由透传、非法路由、超时、运行中中止五条用例。

## 4 非目标

- 不实现工具注册、工具卡片、SSE、MCP：这些属于工作台（`dsh-rea`）。**唯一例外**是 S8 的提问卡片：它是静态 HTML + 零依赖，用来验证协议与页面，不承担工作台的渲染职责。
- 提问卡片不做 `detail` 的 Markdown 渲染、不做多题小圆点、不做附件上传（上游有，本桥零依赖不支持，已在 `docs/ASK-USER.md` 明确写成非目标）。
- 不做模型请求级重试：模型调用在 Harness 内部，桥重试会造成工具副作用重复执行。
- 不做历史持久化（`generic.ts` 保持内存语义）。
- 不引入第三方依赖，仍是 Node 22 类型剥离 + `node:test`。

## 5 回溯机制

项目已建 Git 仓库（`main` → `git@github.com:xzgjj/mini-agent.git`）：一个意图一个 commit，历史即回溯；`.snapshots/` 已归档到库外并忽略。建仓前的栈式快照脚本保留作离线兜底，不再参与 CI。

## 6 实测基线（2026-12-03）

| 验收项 | 结果 | 证据 |
| --- | --- | --- |
| 单测 | 100/100 通过 | `npm test` 输出 `# tests 100 / # pass 100 / # fail 0` |
| 语法门禁 | 24 个文件 | `scripts/check.mjs` 输出 `check ok: 24 file(s)` |
| 契约门禁 | 8 错误码 / 11 事件 / 问题 9 码 | `cli contract --json` 与 `scripts/questions-gate.mjs` 均由 CI 校验 |
| 端到端冒烟 | 通过 | `demo` 输出 `completion='turn-end'`、`totalTokens=138`；`ask` 回填输出与协议同形 |
| CI 总闸门 | `CI passed` | `node scripts/ci.mjs`（6 步） |
| 三项必修 | 已修 | 见 `docs/REVIEW.md` 的 P0-1/P0-2/P0-3 验证用例 |
| 四项缺失 | 已补 | 超时/看门狗、重试、token 统计、事件 schema 校验各自有直接单测 |
| 提问通道 | 已落地 | 9 码 / 帧 / 工具 schema / 卡片 / CLI 均由单测与闸门覆盖，见 `docs/ASK-USER.md` |

阶段与代码的对应关系（实际按一次性实现 + 分轮 review 推进，未拆 7 次提交）：

| 阶段 | 落地文件 | 状态 |
| --- | --- | --- |
| S1 契约与投影 | `errors.ts`、`events.ts`、`projection.ts` | 完成 |
| S2 生命周期 | `session.ts`、`agent.ts` 的 `ensureHandle` | 完成 |
| S3 边界与看门狗 | `agent.ts` 的 `waitForTurn` | 完成 |
| S4 重试 | `retry.ts` | 完成 |
| S5 token 统计 | `projection.ts` 的 `usage()` | 完成 |
| S6 CLI 与 CI | `cli.ts`、`scripts/check.mjs`、`scripts/ci.mjs` | 完成 |
| S7 文档与核验 | `docs/*`、`README.md` | 完成（契约冻结待你确认） |
| S8 提问通道 | `questions.ts`、`ask-user.ts`、`question-broker.ts`、`ui/ask-question-card.html`、`scripts/questions-gate.mjs`、`docs/ASK-USER.md` | 完成（min-agent 侧；dsh-rea 移植另行提交） |
