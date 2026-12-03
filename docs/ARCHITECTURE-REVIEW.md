# dsh-min-agent 架构审核

审核时间：2026-12-03 · 对象：`D:\ai_my_project\dsh-min-agent`（274 行源码 / 15 个用例）
方法：读全部源码与测试 + 本地跑 `npm test`（15/15 通过）+ 与生产实现 `dsh-rea/src/host/agent.ts`（907 行）对照。

## 0 结论

骨架方向是对的：**不自己造模型/工具循环，把 DeepSeek Harness 当内核，桥只负责契约、生命周期和事件投影**。分层干净，错误码是闭集合，测试不依赖真实模型，没有第三方依赖。

但"最小"目前只做到了**最小文件数**，没做到**最小职责**：`agent.ts` 一个文件同时承担契约、会话注册表、降级策略、事件投影四件事。另有三处 P1 缺陷会让它从"最小可用"退化为"偶发卡死或静默丢历史"。

| 维度 | 评分 | 说明 |
| --- | --- | --- |
| 分层与边界 | 4 / 5 | 桥与内核分离彻底，依赖方向单向 |
| 错误契约 | 3 / 5 | 4 个码覆盖主路径，但非预期异常裸奔 |
| 会话生命周期 | 2.5 / 5 | 重开不释放、无超时、降级吞错 |
| 可测试性 | 4 / 5 | 假工厂注入，同步可控；但缺故障路径用例 |
| 与生产版同构 | 2 / 5 | 命名、返回体、导出函数均漂移 |

## 1 代码地图（实测）

| 文件 | 行数 | 实际承担的职责 |
| --- | --- | --- |
| `src/agent.ts` | 274 | 类型契约 + `MinAgentError` + 会话注册表 + 降级策略 + 事件投影 + 编排 |
| `src/generic.ts` | 221 | 提供方端口（`ModelPort`）+ 上下文预算裁剪 + 多轮历史 + 错误出口 |
| `src/demo.ts` | 57 | 假 Harness 工厂，验证 create/followup/投影链路 |
| `test/agent.test.ts` | 6 例 | create、resume 复用、并发 BUSY、空回复、预先取消、缺服务 |
| `test/generic.test.ts` | 9 例 | 多轮、预算裁剪、maxTurns、溢出、错误映射、流式中止、reset |

`src/agent.ts` 里其实有四个可独立演进的单元，只是被写在一个文件里：`MinAgentError`（错误出口）、`sessions`（注册表）、`openSession`（开启/降级）、`observe`（投影）。

## 2 分层架构

```
调用方（Host 插件 / CLI / UI）
        │  runTurn(factory, input)
        ▼
┌───────────────────────────────────────────────┐
│ 编排层（Turn Orchestration）                    │
│ · 前置校验：factory 缺失 / signal 已中止         │
│ · 并发门闩（Busy Latch）：同对话第二个 turn 拒 BUSY│
│ · 绑定取消（Abort → agent.cancel）              │
│ · 成功后裁剪最终回复，失败原样抛出               │
└───────────────┬───────────────────────────────┘
                │ 取/建会话
                ▼
┌───────────────────────────────────────────────┐
│ 会话注册表（Session Registry）                  │
│ Map<conversationId, {handle, active, busy}>    │
│ · 首次：resume 失败 → create（cwd 只在 create）  │
│ · 之后：复用 live handle，上下文与工具状态保温    │
│ · 卸载：disposeSessions 全量释放                 │
└───────────────┬───────────────────────────────┘
                │ 结构化契约（Structural Contract）
                ▼
┌───────────────────────────────────────────────┐
│ 内核：Host ctx.agents（DeepSeek Harness）       │
│ create / resume / followup / whenIdle / cancel │
│ 持久化 session，发 session/event 事件流          │
└───────────────┬───────────────────────────────┘
                │ session/event（untyped unknown）
                ▼
┌───────────────────────────────────────────────┐
│ 投影层（Event Projection）                      │
│ observe(state, raw) → TurnSink                 │
│ assistant/chunk(text-delta) → 增量文本 + onDelta│
│ assistant/message           → 最终回复（覆盖）   │
│ step/start → steps++   tool/call → toolCalls++ │
└───────────────────────────────────────────────┘
```

一次回合的时序：

```
runTurn → 校验 → 查 Busy → resume(失败则 create) → setup(注入系统提示 + 订阅事件)
       → active=sink, busy=true → followup(msg) → whenIdle()
       → [事件持续写入 sink，delta 实时回调]
       → finally 清 active/busy → 取 reply（无则退回流式拼接）→ 空则 EMPTY_REPLY
```

关键设计判断（都成立）：

1. **`conversationId` 直接当 `sessionId`** —— 会话身份只有一个来源，不需要额外映射表，重启后 `resume` 就能接上。
2. **手动构造消息而不是等 SDK 造** —— `followup` 接收完整 `{id, role, content[], source}`，桥因此可以控制消息来源标记（`user` / `plugin`）。
3. **订阅放在 `setup` 回调里** —— 事件监听与系统提示注入同一生命周期，句柄释放即失效。
4. **最终回复优先取 `assistant/message`，流式文本只作兜底** —— 因为流式 delta 可能包含被后续修正的内容。

## 3 已实现的功能

| 能力 | 实现位置 | 状态 |
| --- | --- | --- |
| 单轮对话（create） | `openSession` / `create` | 通过 |
| 多轮复用（同一 live handle） | `sessions` 缓存 | 通过（有单测） |
| 进程重启后续接（resume） | `factory.resume` 优先 | 通过 |
| 持久化工作目录 | `meta.cwd`（仅 create） | 实现，无单测断言 cwd |
| 流式输出（`onDelta`） | `assistant/chunk` → `text-delta` | 通过 |
| 步骤数统计 | `step/start` 计数 | 通过 |
| 工具调用数统计 | `tool/call` 计数 | 通过（仅计数，不含工具卡片） |
| 并发保护（BUSY） | `busy` 门闩 | 通过 |
| 取消（CANCELED） | `AbortSignal` → `agent.cancel` | 仅测了"预先取消"，运行中取消无单测 |
| 空回复拒绝（EMPTY_REPLY） | 回合末尾校验 | 通过 |
| 服务缺失（UNAVAILABLE） | 入口校验 | 通过 |
| 卸载清理 | `disposeSessions` + `allSettled` | 通过 |
| 系统提示注入 | `systemPrompt.section(order 90)` | 实现，不可覆盖 |
| 通用版：多轮 + 预算裁剪 | `trimHistory`（最新优先） | 通过 |
| 通用版：`maxTurns` 上限 | `.slice(-maxTurns)` | 通过 |
| 通用版：失败原子性 | 成功后写历史 | 通过 |
| 通用版：统一错误出口 | `AgentError` 四码 | 通过 |

明确没有的：超时/预算上限、重试与退避、token 用量统计、事件 schema 校验、按 conversationId 取消（生产版有 `cancelAgentTurn`）、通用版历史持久化（纯内存）。

## 4 模块落地方案

目标不是拆得更碎，而是**让每类职责只有一个改动入口**。建议的落点（总行数基本不变）：

```
src/
  contract.ts      ~40   AgentSetupContext / AgentLike / AgentFactoryLike / RunInput / RunOutput
                         MinAgentError + 错误码闭集合 + MAX_TOKENS / SYSTEM_PROMPT 常量
  projection.ts    ~60   reduceEvent(sink, rawEvent): 纯函数，无 IO、无状态读写
                         + normalizeEvent(raw): 把 unknown 收窄成判别联合
  registry.ts      ~60   SessionState、getState、openSession（含降级策略）、disposeSessions
  turn.ts          ~70   runTurn：前置校验、Busy 门闩、Abort 绑定、结果裁剪
  index.ts         ~10   统一对外出口，内部模块不互相 import 具体实现
```

依赖方向严格单向，禁止回指：

```
index → turn → registry → contract
        turn → projection → contract
```

`projection.ts` 是纯函数是关键收益：事件语义（`assistant/chunk`、`step/start`、`tool/call`）从"散落在闭包里的 if"变成"一个可表驱动、可用固定事件样本回放的 reducer"，Harness 改事件名时只需要改一处并补一条 golden 样本测试。

新增能力的落点约定：

| 将来要加的东西 | 落在哪 | 为什么 |
| --- | --- | --- |
| 回合超时 / 最大步数 | `turn.ts` | 属于回合预算，不属于会话 |
| token 用量与成本 | `projection.ts` | 只是把 `usage` 事件映射进 sink |
| 按 id 取消、强制重开 | `registry.ts` | 只动句柄，不动编排 |
| 工具白名单 / 权限 | `turn.ts`（setup 处） | 注入点在这里 |
| 事件 schema 版本兼容 | `projection.ts` 的 `normalizeEvent` | 单一入口收窄 |

## 5 审核发现

### P1（会导致卡死或静默丢数据）

1. **会话重开不释放旧句柄**（`agent.ts:136`）。条件是 `handle.agent.status === 'disposed'`，此时直接覆盖 `state` 与 Map 项，旧 `handle` 从未 `dispose()`。Harness 侧可能仍持有工具进程、文件监听或子代理。修法：重开前 `await old.dispose()`，失败也只记日志。
2. **降级策略吞掉所有错误**（`agent.ts:204`）。`catch {}` 只区分"已中止"，其余一律当"会话不存在"去 `create`。后果：鉴权失败、网络中断、磁盘损坏都会被解释成新会话——用户看到"历史突然没了"，服务端还可能多出一个孤儿 session。修法：只对明确的"session not found / gone"降级，其余包成错误上抛。
3. **没有回合超时**（全文件无 `setTimeout`）。`whenIdle()` 若因内核挂住永不 resolve，`busy` 会一直为 `true`，该对话此后**永久**返回 BUSY，只能重启进程。修法：每个 turn 一个 deadline（建议默认 120s），到点 `cancel` 并抛 `TIMEOUT`。

### P2（契约不完整，会诱发漂移）

4. **错误出口不是真闭集合**。README 承诺"上层可一对一映射"，但 Harness 抛出的原始 `Error` 在 `followup/whenIdle` 处直接上浮（`agent.ts:162-164` 只转 CANCELED）。建议补 `INTERNAL` 并在出口统一包一层，保留 `cause`。
5. **事件名是隐式契约**。`'assistant/chunk'`、`'step/start'`、`'tool/call'` 硬编码且 `raw: unknown` 不校验，内核改字段就静默降级为"没统计到/没回答"。建议配 3 条固定事件样本做 golden 测试，改内核时必须先过这 3 条。
6. **`reply` 语义未定义**。多个 `assistant/message` 只留最后一条非空文本，前序叙述被丢弃且无痕迹；若内核按"每步一条消息"发，用户会只看到最后一步。
7. **消息 id 用毫秒时间戳**（`Date.now().toString(36)`），同毫秒两轮会撞 id。用 `crypto.randomUUID()`。
8. **与生产版不同构**。最小版 `runTurn` / `disposeSessions` / `RunOutput`，生产版 `runAgentTurn` / `disposeAgents` / `ChatResponse`，且生产独有 `cancelAgentTurn` 与 `AgentErrorPayload`。README 写"两边接口保持同构"，目前不成立——这本身就是一次已发生的漂移。

### P3（可维护性）

9. `sessions` 是模块级单例，无法注入/多实例，测试只能靠 `disposeSessions` 兜底清理。
10. `MAX_TOKENS`、系统提示文案硬编码，调用方无法按场景调整。
11. 通用版：`maxTurns` 实为"保留消息条数"而注释写"user + assistant pairs"；`droppedMessages` 只统计预算裁剪、不含 `maxTurns` 丢弃；`trimHistory` 遇到放不下的大消息即 `break`，会连带丢更早的小消息（可接受，但应在文档写明）。

## 6 与生产版的关系

`dsh-min-agent`（274 行）是 `dsh-rea/src/host/agent.ts`（907 行）的骨架抽取。生产版多出来的部分是：`rea_web_search` / `rea_web_fetch` 工具装配、token 统计、SSE 事件映射、`cancelAgentTurn`。

抽取这件事的价值是**证明桥可以独立存在**——去掉工具和 UI 之后，剩下的确实只有"会话 + 投影 + 错误"三件事。代价是 Harness 的全部事件语义变成了这个项目的隐式契约，而项目里没有任何一处把它写成显式规格，这是 5.5 与 5.6 两个问题的根。

## 7 下一步（最小补丁，不改结构）

按投入产出排序，六个改动即可把评分拉到 4+：

1. 重开前 `dispose`（P1-1）
2. 降级只认"会话不存在"（P1-2）
3. 加 turn deadline + `TIMEOUT` 码（P1-3）
4. 补 `INTERNAL` 统一包裹（P2-4）
5. 抽 `projection.ts` 纯函数 + 3 条 golden 事件样本（P2-5，同时解决 P3-9 的一半）
6. 命名对齐生产版或明确写"接口对齐中"，删掉 README 的"同构"表述（P2-8）

预计测试从 15 增至 21（新增：运行中取消、重开释放、降级只认特定错误、超时、golden 事件、原始异常包裹），仍保持零第三方依赖。

## 8 验收口径

- `npm test` 全绿且新增 6 条故障路径用例。
- `npm run demo` 与改动前输出一致（`{reply, steps, toolCalls}`）。
- 事件字段改名时，golden 测试必须失败——证明隐式契约已变成显式契约。
- README 中不再出现与实际导出不符的能力描述。
