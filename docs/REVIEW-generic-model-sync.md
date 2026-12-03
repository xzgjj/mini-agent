# 通用版模型对齐评审（2026-12-03）

对象：`src/generic.ts`、`test/generic.test.ts`、README 与 `docs/ARCHITECTURE.md`、`docs/SPEC.md`、`docs/testing.md`。
来源：主桥 `src/agent.ts` + `src/contract.ts` 的模型调用参数。

## 第一轮：契约一致性

| 检查项 | 结论 |
| --- | --- |
| 输出预算 | 通用版 `MAX_OUTPUT_TOKENS=4096` 与 `contract.MAX_TOKENS` 同值 |
| 模型路由 | `AgentSettings.model` / `ModelRequest.model` 与 `RunInput.model` 同形（`provider` + `model`），构造时去空格并校验非空 |
| 看门狗 | `timeoutMs` 默认 `20 min`，与 `TURN_TIMEOUT_MS` 同值；`0` 可关闭 |
| 错误码 | 通用版独立五码（新增 `TIMEOUT`），不复用主桥八码；README 已写清边界 |
| 提示词 | 只同步无工具也成立的四条，去掉 `ask_user_question` 与工具要求，不把工具语义塞进通用版 |

发现：`ModelRequest.signal` 从可选变为必传（内部 AbortController 始终提供）。这是端口形状的收紧，现有 `ModelPort` 实现只读 signal，不受影响；已在源码注释说明。

## 第二轮：边界与异常

| 场景 | 行为 |
| --- | --- |
| 端口永久挂起 | 看门狗到期 → `TIMEOUT`，端口 signal 被 abort，历史不写半截 |
| 端口忽略 signal | 调用方 signal 直接参与 `Promise.race`，无需等看门狗 → `ABORTED` |
| 端口同步抛错 | 定时器在 `finally` 清理，错误统一映射 `MODEL_ERROR` |
| 超时与取消同时到 | `timedOut` 优先判定为 `TIMEOUT`，避免错误码抖动 |
| 失败/中止 | 历史保持原子性，只保留此前成功的消息 |

发现并修复：初版只把 signal 转发给端口，端口若忽略 signal，调用方中止会一直挂到 20 分钟看门狗。补了取消竞速与对应单测。

## 第三轮：测试与文档

| 检查项 | 结论 |
| --- | --- |
| 新增用例 | 默认值、路由透传、非法设置、超时、运行中中止，共 5 条 |
| 旧用例 | 多轮、预算裁剪、`maxTurns`、溢出、错误映射、流式中止、`reset` 全部保留且通过 |
| 文档计数 | README `100 个单测`、SPEC `100/100`、testing `100` 三处一致 |
| 文档口径 | README、ARCHITECTURE、SPEC 均写明“同步模型参数、不同步工具循环/请求级重试” |

## 核验证据

```text
npm run check  → check ok: 24 file(s)
npm test       → # tests 100 / # pass 100 / # fail 0
npm run ci     → CI passed（语法 → 单测 → 契约 → ask 冒烟 → demo 冒烟）
```

未做：模型请求级重试、工具循环、历史落盘；通用版仍是纯内存、provider-neutral。
