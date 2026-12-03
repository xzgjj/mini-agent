# 最小 Agent 桥架构（v0.2）

> 定位：从 `dsh-rea` 抽出的**单回合编排层**（turn orchestration layer）。它不实现模型、工具、SSE、工作台，只负责把「一次用户消息」安全地送进 DeepSeek Harness 的 agent 循环，并把结果投影成结构化数据。
>
> 版本：`0.2.0` · 运行时：Node 22（`--experimental-strip-types`）· 第三方依赖：0

## 一、四层结构（four layers）

```
┌─────────────────────────────────────────────────────────────┐
│ L1 编排层  orchestration        src/agent.ts                │
│    前提校验 → 认领会话 → 打开/复用会话 → followup →          │
│    等待持久边界 → 校验投影 → 释放 or 隔离（quarantine）      │
├─────────────────────────────────────────────────────────────┤
│ L2 会话注册表  session registry  src/session.ts             │
│    每个 conversationId 一份 SessionState；busy 互斥；        │
│    失败即隔离，下次从干净 agent 开始；进程级 disposeAll      │
├─────────────────────────────────────────────────────────────┤
│ L3 结构化契约  structural contract  src/contract.ts         │
│    鸭子类型描述 ctx.agents / handle / agent / setup，        │
│    不 import Harness，可在假 Host 与真 Host 间通用           │
├─────────────────────────────────────────────────────────────┤
│ L4 事件投影  event projection   src/events.ts + projection.ts│
│    事件词汇表（11 类）→ 逐类型解码 → TurnAccumulator          │
│    产出 reply / steps / toolCalls / usage / retries / 协议错误│
└─────────────────────────────────────────────────────────────┘
```

横向支撑件：

| 模块 | 职责 | 关键不变量（invariant） |
| --- | --- | --- |
| `errors.ts` | 8 个错误码的闭集合（closed set）+ `toMinAgentError` 统一出口 | 任何出口都是 `MinAgentError`，`cause` 必须保留 |
| `retry.ts` | 有界指数退避（bounded exponential backoff）+ 对称抖动（symmetric jitter）+ 可打断等待 | 只包裹**幂等边界**（打开会话），绝不重放已执行工具的回合 |
| `index.ts` | 唯一公开出口 | 外部只从 `index.ts` 导入，不直接摸 `src/*` 内部模块 |
| `cli.ts` | 命令行（contract / demo / run） | 退出码与错误码一一对应，不吞异常 |

## 二、一次回合的状态机（turn state machine）

```
[idle]
   │ runTurn()
   ├─ factory 缺失 ────────────────────────► UNAVAILABLE（不占会话）
   ├─ signal 已 abort ─────────────────────► CANCELED
   ├─ registry.begin() 返回 null ──────────► BUSY（同一 conversationId 已有回合）
   ▼
[claimed] busy = true
   │ ensureHandle()
   ├─ resume 命中「会话不存在」 ─► create(sessionId, cwd, maxTokens, setup)
   ├─ resume 其他错误 ──────────► PROVIDER_ERROR（auth / 参数错不得降级）
   ├─ 可重试失败（429/5xx/超时/传输）─► 退避重试，最多 2 次
   ├─ 旧 handle 已 disposed ─► 先 dispose 再新建（句柄必须释放）
   ▼
[streaming] followup() 已投递
   │ waitForTurn() 五路竞速：
   │   ① turn/end 闩锁（持久边界，首选）
   │   ② agent/error 闩锁
   │   ③ 取消（AbortSignal → agent.cancel({kind:'user'})）
   │   ④ 看门狗 timeout（默认 20 min）
   │   ⑤ whenIdle()（仅在边界缺失时兜底，结果标注 completion='idle'）
   ├─ ① completed ─────────────────────────► 校验投影
   ├─ ② error / blocked / interrupted ─────► quarantine + PROVIDER_ERROR
   ├─ ③ aborted ───────────────────────────► quarantine + CANCELED
   ├─ ④ timeout ──── cancel() 后抛 ────────► quarantine + TIMEOUT
   ▼
[validate]
   ├─ 必需事件畸形（turn/end、assistant/message、assistant/chunk）─► PROTOCOL
   ├─ reply 为空 ──────────────────────────────────────────────► EMPTY_REPLY
   ▼
[settled] 返回 RunOutput；finally 释放 busy（未隔离时）
```

**为什么完成判定绑 `turn/end` 而不是 `whenIdle()`**：Harness 明确说明 `whenIdle()` 只观测整个 agent 静默，不结算某一条消息；一个永不返回的工具会让 `whenIdle()` 永远不触发，从而把会话钉死。`whenIdle()` 只作为「永不发边界的老 Host」兼容兜底，并在 `RunOutput.completion` 里如实标注 `'idle'`。

## 三、事件投影（event projection）

| 事件类型 | 解读 | 投影到 |
| --- | --- | --- |
| `turn/start` | 回合开始 | `started` 标记 |
| `turn/end` | **持久边界** | `ended` 闩锁 + `reason.kind` |
| `step/start` | 模型步开始 | `steps += 1` |
| `step/end` | 步结束 | 忽略（步数已在 start 计数） |
| `assistant/chunk` (`text-delta`) | 增量文本 | `text` 拼接 + `onDelta` 回调 |
| `assistant/chunk` (`reasoning-delta`) | 推理增量 | 丢弃（不外泄内部草稿） |
| `assistant/message` | 完整消息 + `usage` | `lastReply`（优先于增量）+ 用量累加 |
| `tool/call` | 工具调用 | `toolCalls += 1` |
| `tool/result` | 工具结果 | 解码成功即计数，内容不进 reply |
| `request/context` | `contextWindow` | 上下文窗口（缺省 `128_000`） |
| `llm/retry` / `llm/retry-started` | 提供方重试 | `retries += 1`（只观测，不重放） |

三个出口，互不混淆：

- `unknown`：类型不在词汇表 → `unknownEvents += 1`，**不致命**（Harness 会持续加事件）。
- `malformed`：类型认识但形状坏 → 计数；**仅当它是必需事件时**升级为 `PROTOCOL`。
- `ignored`：已知但本桥不消费（如 `image-delta`）→ 静默。

## 四、错误分类（closed taxonomy）

| 错误码 | 触发条件 | 调用方应做什么 |
| --- | --- | --- |
| `UNAVAILABLE` | Host 未注入 `ctx.agents` | 提示部署缺件，不要重试 |
| `BUSY` | 同会话已有回合在跑 | 排队或拒绝并发，不要杀进程 |
| `EMPTY_REPLY` | 边界到达但无文本 | 换提示或查模型输出策略 |
| `CANCELED` | 调用方 abort（回合前/中/退避等待中） | 正常路径，无需告警 |
| `TIMEOUT` | 看门狗到期仍无边界 | 视为该回合失败，句柄已隔离 |
| `PROVIDER_ERROR` | `agent/error`、reason 为 error/blocked/interrupted、打开会话失败 | 读 `cause` 定位，可对整回合重试 |
| `PROTOCOL` | 必需事件形状不符 | 说明 Harness 版本漂移，需更新解码器 |
| `INTERNAL` | 桥内部的参数/编程错误 | 修代码，不要重试 |

## 五、与生产实现（`dsh-rea/src/host/agent.ts`）的对齐

| 维度 | 生产 `dsh-rea` | 本项目 v0.2 | 说明 |
| --- | --- | --- | --- |
| 回合看门狗 | `TURN_TIMEOUT_MS = 20 min` | 同值，可被 `turnTimeoutMs` 收紧（不放大） | 数值唯一来源：`dsh-rea` |
| 重试 | 提供方层 `retry-policy.ts` | 同 4 个常量，仅用于打开会话 | 桥不重放工具回合 |
| 用量 | `RunAccumulator` 累加 usage | `TurnAccumulator` 同字段累加 | 字段名一致 |
| 上下文兜底 | `CONTEXT_WINDOW_FALLBACK = 128_000` | 同值 |  |
| 输出预算 | `MAX_TOKENS = 4096` | 同值 |  |
| 事件白名单 | `KNOWN_SESSION_EVENT_TYPES` | `KNOWN_EVENT_TYPES`（11 类） | 桥只认识自己消费的 |
| 取消 | `cancelAgentTurn` | `cancelTurn(conversationId)` | 语义一致 |
| 释放 | `disposeAgents` | `disposeSessions` | 语义一致 |

## 六、扩展点与边界（extension points）

- **新增事件消费**：只在 `events.ts` 加解码分支 + `projection.ts` 加计数，`KNOWN_EVENT_TYPES` 同步 + 单测 golden 样本；否则会被记为 `unknown`。
- **新增错误码**：属于契约变更，必须同时改 `MIN_AGENT_ERROR_CODES`、CLI `EXIT_CODES`、`docs/CLI.md`、`scripts/ci.mjs` 的 8 码校验。
- **不做什么（non-goals）**：不实现 SSE 传输、不做工具注册、不做多 agent、不做会话持久化（由 Harness 存储负责）、不实现提供方流空闲超时（`300_000 ms` 仅记录在 SPEC，属于 adapter 层）。

## 七、异常安全（exception safety，针对 TS/Node）

- 所有 `finally` 只做无副作用的清理（清定时器、移除监听、释放 busy），不在 `finally` 里抛新错误覆盖原错误。
- `quarantine()` 的 `dispose()` 是 fire-and-forget，`catch` 后静默：卡死的工具不能阻塞调用方，也不能让清理路径二次失败。
- `disposeAll()` 用 `Promise.allSettled`，单个句柄失败不影响其余释放。
- 可能抛出的异常类型与条件见 `docs/SPEC.md` 的错误表；公开出口只有 `runTurn` / `cancelTurn` / `disposeSessions`。

## 八、提问通道（ask-user channel，v0.3）

「Agent 先问人」不是一条新链路，而是**在已有回合里插入一次阻塞等待**：工具调用发起 → 宿主下发帧 → 人回答 → 工具调用返回。因此它必须复用回合的按时、取消与隔离语义，不能自己另起定时器。

```
模型 ──tool/call(ask_user_question)──▶ executeAskUser
                                          │  QuestionService.ask()（6 步校验）
                                          ▼
                                   QuestionBroker.ask()
                                     │  emit question/requested{rpcId, questions}
                                     ▼
                                  宿主 UI（HTML 卡片 / CLI 提示 / SSE）
                                     │  ui.respond(rpcId, {ok, sessionId, answer})
                                     ▼
                                   claim(): 先删表 → 校验 → 广播 question/resolved
                                     │
                                     ▼
                              工具返回 {answers:[…]} → 回合继续
```

设计要点（全部对齐上游，不自由发挥）：

1. **三层解耦**：服务（校验/语义）、工具（模型可见形状）、中转（帧与待答表）互不依赖具体 UI；换页面只替换 `ui/`，不动前面三层。
2. **表以 `rpcId` 索引，认领即删**：避免「两个客户端同时回答」造成一次提问结算两次。第二个认领者拿到 `not-pending`。
3. **拒收不删表**：答案形状不合法时保留挂起项，让图形界面可以重答；CLI 没有重答循环，改为立即按取消收尾，防止工具调用永久悬挂。
4. **中止与卸载统一出口**：回合 `signal` 中止 → `ASK_ABORTED`；用户关卡片 → `ASK_CANCELLED`；宿主 `cancelAll()` → 全部 `ASK_ABORTED`。三者都广播 `question/resolved{outcome:'cancelled'}`。
5. **计数可观测**：`projection.ts` 在 `tool/call` 分支按工具名单独累加 `questionsAsked`，`RunOutput` 暴露；它同时仍计入 `toolCalls`，不改变原语义。
6. **契约隔离**：问题能力有自己的 9 码闭集合（`QUESTION_ERROR_CODES`）与独立闸门（`scripts/questions-gate.mjs`），不进 v0.2 的 8 码 / 11 事件，避免「加个功能就动主契约」。

## 九、通用版模型对齐（generic model alignment）

`src/generic.ts` 是独立于 Harness 的 provider-neutral 端口实现，不参与工具循环；它的模型侧参数与主桥保持一致：

| 参数 | 通用版 | 主桥来源 |
| --- | --- | --- |
| 输出预算 | `MAX_OUTPUT_TOKENS = 4096` | `contract.MAX_TOKENS` |
| 模型路由 | `AgentSettings.model?: { provider, model }` | `RunInput.model` |
| 调用看门狗 | `timeoutMs = 20 min` | `contract.TURN_TIMEOUT_MS` |
| 超时错误 | `AgentError('TIMEOUT')`，历史不写半截 | `MinAgentError('TIMEOUT')` |
| 调用取消 | 调用方 signal 直接参与竞速，端口忽略 signal 也能结束 | `agent.cancel` + AbortSignal |

差异是刻意的：通用版不实现模型请求级重试（没有 Harness 的 `llm/retry` 事件）、不做事件 schema 校验、历史只在内存；系统提示去掉 `ask_user_question` 与工具要求，只留无工具也成立的四条。


