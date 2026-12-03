# mini-agent

从 `dsh-rea` 抽出的**最小多轮 Agent 桥**（minimal multi-turn agent bridge）。它不实现模型、工具、SSE 或 UI，只把「一次用户消息」安全地送进 DeepSeek Harness 的 agent 循环，并把结果投影成结构化数据。

本仓库同时承担 **DeepSeek Harness 学习与测试分层样板**：CI 规则、测试注册表、调研文档全部在库内，测试按 harness 的 tier 体系分四层。

- 版本：`0.2.0`（契约状态：**待确认**）
- 远端：`git@github.com:xzgjj/mini-agent.git`
- 运行时：Node 22.23+，`--experimental-strip-types`，**运行时零第三方依赖**
- 上游对照：`D:\dsh\plugins\dsh-rea\src\host\agent.ts`、`D:\dsh\deepseek-harness`

## 它解决什么问题

Harness 的 `whenIdle()` 只表示「整个 agent 静默」，并不结算某一条消息；一个永不返回的工具会让会话被钉死。所以本桥把完成判定绑到**持久边界** `turn/end`，并把「失败、超时、取消」三条路径都做成可观测的闭集合错误码：

```
turn/end 闩锁 ┐
agent/error 闩锁 ├─ 四路（+ 看门狗）竞速 → 成功 / TIME_OUT / CANCELED / PROVIDER_ERROR
取消信号      │
20 分钟看门狗 ┘
```

任一失败路径都会**隔离（quarantine）**当前句柄：dispose 后下一轮从干净 agent 重建，卡死的工具不会污染后续对话。

## 快速开始

```powershell
cd D:\ai_my_project\mini-agent
npm ci          # 安装 CI 依赖（vitest / eslint / knip / typescript）
npm run ci      # 总闸门：文档 → 类型 → lint → 未用代码 → 注册表 → 四层测试 → diff/guard → 契约与 demo
npm run demo    # 人眼可读的一回合：流式 2 段 + usage + turn/end
```

`npm run ci` 是唯一总闸门；单层命令见下方「测试分层」。任何一步红都不算通过，不允许注释掉检查。

## 模块

| 文件 | 作用 |
| --- | --- |
| `src/agent.ts` | 编排层：认领会话 → 打开/复用会话 → followup → 等待边界 → 校验 → 释放/隔离；另导出 `cancelTurn`、`disposeSessions` |
| `src/session.ts` | 会话注册表：`SessionState`、busy 互斥、`quarantine`、`disposeAll`、`isMissingSession` |
| `src/contract.ts` | 结构化契约（鸭子类型）：`ctx.agents` / handle / agent / setup；`MAX_TOKENS`、`TURN_TIMEOUT_MS`、`SYSTEM_PROMPT` |
| `src/events.ts` | 事件词汇表 11 类 + 逐类型解码器（`unknown` / `malformed` / `ignored` 三个出口） |
| `src/projection.ts` | `TurnAccumulator`：文本、步骤、工具、用量、重试、协议错误、`ended` 闩锁 |
| `src/retry.ts` | 有界指数退避 + 对称抖动 + 可打断等待；只用于幂等边界（打开会话） |
| `src/errors.ts` | 8 个错误码闭集合 + `toMinAgentError` 统一出口 |
| `src/questions.ts` | 提问 seam：`QuestionService`（单 provider）、9 码 `QuestionError`、答案校验、推荐标签解析、答案渲染 |
| `src/ask-user.ts` | `ask_user_question` 工具：描述与 JSON Schema 逐字对齐 Harness、入参解析、`execute`/`render` |
| `src/question-broker.ts` | 宿主侧中转：稳定 `rpcId` 表、`question/requested` / `question/resolved` 帧、认领即删表、中止与卸载 |
| `ui/ask-question-card.html` | 零依赖提问卡片：编号选项、推荐徽标、自定义输入、分页、跳过/提交（1:1 复刻截图） |
| `src/index.ts` | 唯一公开出口 |
| `src/cli.ts` | `help / contract / demo / run`，退出码与错误码一一对应 |
| `src/generic.ts` | 历史保留的通用无工具版本（provider-neutral）：模型路由、`4096` 输出预算与 20 分钟看门狗已与主桥对齐，仍不接工具 |

## 测试分层（harness 四层）

分层与 dsh 的 tier 测试体系对齐，注册表以 `docs/testing.md` 为唯一事实来源；新增测试必须先落进已登记目录，否则 `npm run test:registry` 直接红。

| 层 | 目录 | 命令 | 用例 | 抓什么 |
| --- | --- | --- | --- | --- |
| 单元 unit | `test/unit/` | `npm run test:unit` | 66 | 纯模块边界：事件解码、投影、退避、提问 seam/工具/中转 |
| 契约 contract | `test/contract/` | `npm run test:contract` | 9 | 对外行为锁定：提问卡片脚本的跳过/未作答/回填 |
| 集成 integration | `test/integration/` | `npm run test:integration` | 16 | 多模块协作：句柄生命周期、看门狗、隔离、取消、提问计数 |
| 端到端 e2e | `test/e2e/` | `npm run test:e2e` | 9 | 真实入口：CLI 契约、退出码、`run --json`、`ask` 四种路径 |

`npm test` 依次跑 node:test 注册表自测、四层 TS 用例与 vitest 层；`npm run ci` 在此之上再加文档预算/查重、`tsc`、eslint、knip、diff/guard 与契约闸门。

## 公开接口

```ts
import { runTurn } from './src/index.ts'

const output = await runTurn(ctx.agents, {
  conversationId: 'conv-1',
  message: '分析这个目录',
  cwd: 'D:\\samples',              // 仅新建会话时生效，必须绝对路径
  model: { provider: 'deepseek', model: 'deepseek-v4' },
  onDelta: text => process.stdout.write(text),
  signal: controller.signal,
  turnTimeoutMs: 60_000,           // 只能收紧，上限 20 分钟
  retryPolicy: { maxRetries: 2 },  // 覆盖默认重试策略
})
// → { reply, steps, toolCalls, usage, durationMs, tokensPerSecond, retries, unknownEvents, questionsAsked, completion }
```

`conversationId` 同时作为 Harness 的 `sessionId`：第一次 `resume`，会话不存在才 `create`；后续回合复用 live 句柄。`completion` 为 `'turn-end'` 表示由持久边界结算，`'idle'` 表示只拿到了 `whenIdle()` 兜底（老 Host 兼容路径）。

## 异常契约（可能抛出的类型与条件）

| 错误码 | 条件 | 处理 |
| --- | --- | --- |
| `UNAVAILABLE` | 未传 `factory`（Host 没有 `ctx.agents`） | 上层返回 503 / 提示部署缺件 |
| `BUSY` | 同一 `conversationId` 已有回合 | 排队或拒绝并发 |
| `EMPTY_REPLY` | 边界到达但没有 assistant 文本 | 视为失败，不返回空消息 |
| `CANCELED` | signal 已中止（回合前 / 回合中 / 退避等待中） | 正常路径 |
| `TIMEOUT` | 看门狗到期仍无 `turn/end` | 该回合失败，句柄已隔离 |
| `PROVIDER_ERROR` | `agent/error`、reason 为 error/blocked/interrupted、打开会话失败 | 读 `cause` 定位 |
| `PROTOCOL` | 必需事件（`turn/end`、`assistant/message`、`assistant/chunk`）形状不符 | Harness 版本漂移，更新解码器 |
| `INTERNAL` | 桥内部参数/编程错误（如 `turnTimeoutMs <= 0`） | 修代码，不要重试 |

全部为 `MinAgentError` 实例，`code` 是闭集合，`cause` 保留原始异常。异常安全：`finally` 只做清理不抛错；`quarantine` 的 dispose 为 fire-and-forget；`disposeAll` 用 `Promise.allSettled`。

## 与生产实现的关系

| 维度 | `dsh-rea` | 本项目 |
| --- | --- | --- |
| 回合看门狗 | `20 min` | 同值（可收紧） |
| 重试常量 | `2 / 500ms / 10s / 0.1` | 同值，仅包打开会话 |
| 上下文兜底 | `128_000` | 同值 |
| 输出预算 | `4096` | 同值（通用版 `MAX_OUTPUT_TOKENS` 也是 `4096`） |
| 用量字段 | `input/output/cacheRead` | 同名字段累加 |

通用版（`src/generic.ts`）同步了主桥的模型调用参数：`model: { provider, model }` 原样透传、输出预算 `4096`、单次模型调用 20 分钟看门狗（超时映射 `TIMEOUT`，历史不落半截）；调用方 `AbortSignal` 与模型调用直接竞速，端口忽略信号也能立即结束。系统提示只保留无工具也成立的四条，去掉 `ask_user_question` 与工具调用要求；模型请求级重试仍不在通用版实现。通用版错误码是独立闭集合：`INVALID_REQUEST / CONTEXT_OVERFLOW / ABORTED / TIMEOUT / MODEL_ERROR`。

桥**不**重放已执行工具的回合——那是 Harness 模型请求级重试（`llm/retry`）的职责，桥只把它投影成 `retries` 计数，让重试可观测。

## 文档

| 文档 | 内容 |
| --- | --- |
| `docs/SPEC.md` | v0.2 阶段规格、数值对照、错误码、验收项、非目标 |
| `docs/ARCHITECTURE.md` | 四层结构、回合状态机、事件投影表、错误分类、扩展点 |
| `docs/CLI.md` | 入口模式、命令/参数表、配置加载、Host 加载、环境变量、退出码、可复制示例 |
| `docs/testing.md` | 测试策略注册表（唯一事实来源）：Scope/Level/Runner/Metadata 受控词表 |
| `docs/01…05-*.md` | dsh 架构、交互布局、九视角、CI 测试体系与 pi 上下文管理调研 |
| `docs/ARCHITECTURE-REVIEW.md` | v0.1 审核报告（问题分级与最小补丁清单） |
| `docs/ASK-USER.md` | 提问通道：三层结构、帧与 9 码、触发规则、页面规格、CLI、移植说明 |
| `docs/REVIEW.md` | v0.2/v0.3 三轮 review 记录与核验证据 |
| `docs/REVIEW-generic-model-sync.md` | 通用版模型对齐的三轮 review 与核验证据 |

## 版本与回溯

本目录已是 Git 仓库，`main` 跟踪 `origin`（`git@github.com:xzgjj/mini-agent.git`）；历史即回溯，一个意图一个 commit，提交前 `npm run ci` 必须全绿。

`.snapshots/` 是建仓前的栈式快照，已归档到库外并在 `.gitignore` 中忽略；`npm run snapshot` / `restore` 仅作离线兜底，不再参与 CI。

```powershell
git log --oneline
git status --short
```

## 接入真实 Host

```ts
const agents = ctx.get('agents')
if (agents === undefined) throw new MinAgentError('UNAVAILABLE', 'no agents service')
const result = await runTurn(agents, { conversationId, message })
```

`meta.cwd` 必须是绝对路径；`conversationId` 不要复用其他对话的 ID；插件卸载时调用 `disposeSessions()` 释放所有 live handle。
