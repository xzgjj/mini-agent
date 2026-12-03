# Review 记录（v0.2 / v0.3）

> 范围：`src/*.ts`（10 个）、`test/*.test.ts`（6 个）、`scripts/*.mjs`（3 个）。三轮 review 各自有明确检查重点（契约一致性 / 边界与异常 / 测试有效性），核验轮逐条比对文档与代码。

## 轮次 1：契约一致性（contract consistency）

检查重点：错误码闭集合、事件词汇表、`RunInput`/`RunOutput` 字段、CLI 行为是否与 SPEC 完全一致。

| # | 发现 | 严重度 | 修复 |
| --- | --- | --- | --- |
| R1-1 | `tool/result` 解码返回空文本：工具结果块类型是 `tool-result`，而通用 `textOf` 只收集 `text` 类型块，导致 golden 用例红（`result: ''`） | 高 | 新增 `blockText()`：依次读 `text` → `value` → 嵌套 `content`；`test/events.test.ts` 转绿 |
| R1-2 | SPEC 写「事件词汇表 12 个类型」，代码与测试是 11 个 | 中 | 修 `docs/SPEC.md` 为 11（必需 3），与 `KNOWN_EVENT_TYPES` 对齐 |
| R1-3 | `--model` 格式非法时被静默忽略（`parseModel` 返回 null），用户以为生效 | 中 | 改为抛 `UsageError` → 退出码 2 |
| R1-4 | `--timeout abc` 被 `numberFlag` 静默丢弃并回退默认值 | 中 | 非整数/越界一律 `UsageError` → 2，绝不静默回退 |
| R1-5 | 参数校验发生在 `--host` 模块加载之后，用法错误会先触发导入副作用 | 低 | `run()` 内把校验前置到 `loadHost` 之前 |

## 轮次 2：边界与异常（boundary & exceptions）

检查重点：每条失败路径是否抛对码、句柄是否都被释放、时间与取消的竞速是否有歧义、退出码是否可被脚本依赖。

| # | 发现 | 严重度 | 修复 |
| --- | --- | --- | --- |
| R2-1 | `--host` 模块不存在时 `import()` 抛 `ERR_MODULE_NOT_FOUND`，漏成未捕获异常（进程退出 1） | 高 | `loadHost` 内 `try/catch` → 返回 null → 退出 3（`UNAVAILABLE` 语义） |
| R2-2 | `--max-retries 0` 无法表达（`numberFlag` 要求 > 0），而 0 是合法策略 | 中 | `numberFlag(..., min)`：超时 min=1，重试 min=0 |
| R2-3 | 取消与 `agent/error` 同时到达时，错误码可能取决于 Promise 竞速顺序 | 高 | `executeTurn` 先判 `controller.signal.aborted` 再判 reason，取消恒为 `CANCELED`；`agent.test.ts` 运行中取消用例覆盖 |
| R2-4 | `node --test test/`（目录形式）在 Node 22.23 直接报 `Cannot find module ...\test` | 中 | `package.json` 与 `scripts/ci.mjs` 统一改为 glob `test/**/*.test.ts` |
| R2-5 | `src/demo.ts` 既是可执行脚本又被考虑作 `--host`，导入时会顺带打印整段 demo | 低 | 导出 `factory`；仅当 `argv[1]` 指向自身时才自跑 |
| R2-6 | `package.json` 的 `bin` 指向 `.ts`，真实 `npm install` 后无 `--experimental-strip-types` 无法执行 | 低 | 删除 `bin`，CLI 统一以 `node --experimental-strip-types src/cli.ts` 调用（`docs/CLI.md` 记录） |

## 轮次 3：测试有效性（test effectiveness）

检查重点：用例是否真能失败、是否覆盖每个错误码、是否有「测试通过但行为没测到」的空壳。

| # | 发现 | 处理 |
| --- | --- | --- |
| R3-1 | 三项必修只有实现、没有把「旧句柄释放」「auth 不降级」写成可失败断言 | 已在 `agent.test.ts` 用 `host.disposed` / `host.creates` 计数器钉住：重开用例断言 `disposed === 1`，auth 用例断言 `creates === 0` |
| R3-2 | CLI 退出码没有任何回归用例，脚本契约随时可能漂移 | 新增 `test/cli.test.ts` 5 例：契约 JSON（8 码/11 事件/数值）、未知命令→2、非法数字→2、Host 缺失→3、`run --json` 成功回合 |
| R3-3 | 超时用例若 mock 时钟，会测不到「真实定时器 + cancel + 隔离」的联动 | 全部用真实 `setTimeout` + `turnTimeoutMs: 30`，断言同时检查 `cancelled` 与 `disposed` |
| R3-4 | 重试退避只测了「会重试」，没测数值 | `retry.test.ts` 固定 `random` 后断言 `500 / 1000 / 8000 / 10000` 上界与 `450 / 550` 抖动区间 |
| R3-5 | 基线用例数从 48 涨到 53，文档仍写 15 | `docs/testing.md`、`README.md`、`docs/SPEC.md` 全部更新为 53 |

## 核验轮：文档 ↔ 代码逐条对齐

| 条目 | 文档声明 | 代码事实 | 结论 |
| --- | --- | --- | --- |
| 错误码 | 8 个闭集合（SPEC/README/CLI.md 同表） | `MIN_AGENT_ERROR_CODES` 8 项 | 一致 |
| 事件 | 11 类、必需 3 类 | `KNOWN_EVENT_TYPES` 11 项、`REQUIRED_EVENT_TYPES` 3 项 | 一致 |
| `RunOutput` | 11 个字段（reply/steps/toolCalls/usage/durationMs/tokensPerSecond/retries/unknownEvents/completion） | `contract.ts` 同名同型 | 一致 |
| `RunUsage` | 6 个字段 | `projection.ts TokenUsage` 同名 | 一致 |
| 看门狗 | 默认 1_200_000 ms，可收紧不可放大 | `TURN_TIMEOUT_MS` + `Math.min(value, TURN_TIMEOUT_MS)` | 一致 |
| 重试 | 2 / 500 / 10 000 / 0.1 | `DEFAULT_RETRY_POLICY` 同值 | 一致 |
| 上下文兜底 | 128 000 | `CONTEXT_WINDOW_FALLBACK = 128_000` | 一致 |
| CLI 命令 | help/contract/demo/run | `main()` 四分支 + 缺省 help | 一致 |
| 退出码 | 0/2/3/4/5/6/7/8/9 | `EXIT_CODES` 全表映射 | 一致 |
| 环境变量 | 3 个，低于同名参数 | `numberFlag`/`textFlag` 先参数后 env | 一致 |

实测证据（2026-12-03）：

```
check ok: 17 file(s)
# tests 53 / # pass 53 / # fail 0
contract: 8 error codes / 11 event types
demo: completion='turn-end', usage.totalTokens=138
CI passed
```

## 遗留与待确认

1. **是否为 `dsh-min-agent` 初始化 git**：当前无 `.git`，只有 `.snapshots/` 栈式回溯（3 份）。未建仓前无法按 `stage-01…stage-07` 分支提交。
2. **契约冻结**：8 错误码、11 事件、`RunOutput` 字段、CLI 命令/退出码/环境变量需你确认后才标注「已冻结」。
3. **可能追加的 CLI 子命令**：`sessions`（列出活动会话）、`dispose`（显式释放）——当前未实现，属冻结时的可选项。

---

# v0.3 提问通道：三轮 review + 一轮核验

> 范围：`src/questions.ts`、`src/ask-user.ts`、`src/question-broker.ts`、`src/cli.ts`（新增 `ask`）、`src/contract.ts`/`projection.ts`/`agent.ts` 的计数、`ui/ask-question-card.html`、`scripts/questions-gate.mjs`、`test/{questions,ask-user,question-broker,cli,question-card}.test.ts`。

## 轮次 1：契约一致性（与上游源码逐字对比）

检查重点：工具名/描述/schema、答案形状、帧名与字段、错误码语义、页面文案，是否与 `deepseek-harness` 一致。

| # | 发现 | 严重度 | 修复 |
| --- | --- | --- | --- |
| Q1-1 | 工具描述、schema 字段集需逐字核对，不能凭记忆写 | — | 比对 `tool-ask-user/src/index.ts:16-17`：两段字符串完全一致；`questions` 的 `description`、`id`/`question`/`header` 文案同源 |
| Q1-2 | `executeAskUser` 把所有非 `QuestionError` 的异常都标成 `name:'QuestionError'`，宿主 provider 崩溃（`TypeError`）会被模型误读成「问题写错了」 | 高 | `error.name` 改为保留原始错误名（`caught.name`），码仍归 `INVALID_ARGUMENTS`；新增回归用例断言 `name==='TypeError'` |
| Q1-3 | 协议里没有 `recommended` 字段，但文档与 schema 都可能被后来者「补一个字段」 | 中 | 单测 + `scripts/questions-gate.mjs` 双重断言 schema 不含 `value`/`recommended`/`preview` |
| Q1-4 | 问题错误码若并入 8 码主契约，会让 v0.2 的契约闸门失效 | 中 | 独立 9 码 `QUESTION_ERROR_CODES` + 独立闸门，`ci.mjs` 的 `errorCodes.length === 8` 保持不变 |

## 轮次 2：边界与异常（boundary & exceptions）

检查重点：每条失败路径是否结算、Promise 是否会悬挂、宿主回调失败是否污染状态、id 与表是否可能被覆盖。

| # | 发现 | 严重度 | 修复 |
| --- | --- | --- | --- |
| Q2-1 | `QuestionBroker.ask()` 传入**已中止**的 `signal` 时，`addEventListener('abort')` 不会再触发，Promise 永久挂起 | 高 | 进表前先判 `signal.aborted`，直接以 `ASK_ABORTED` 拒绝且不发帧；新增用例（断言 `pendingCount=0`、`frames.length=0`） |
| Q2-2 | 宿主 `emit` 回调抛错（SSE 管道断开）会让 `question/requested` 之后的挂起项「看似存在但再也发不出 resolved」 | 高 | `safeEmit` 吞掉传输层异常：一帧发不出去不等于提问失败，表与 Promise 必须自洽；新增用例（emit 首帧抛错后仍能正常结算） |
| Q2-3 | 注入的 `newId` 若撞号，`Map.set` 会覆盖已有挂起项，前一个 Promise 永久挂起 | 中 | `claimId()` 撞号追加 `-2`/`-3`，绝不覆盖；新增用例 |
| Q2-4 | CLI 的 `--mock-answer` 不匹配帧时，`respond()` 返回 `bad-response` 且不删表，终端没有重答循环 → 工具调用永久挂起 | 高 | CLI 在 `bad-response` 后立即按取消收尾（`ASK_CANCELLED`），退出码 10；新增 CLI 用例断言「不挂起」 |
| Q2-5 | `parseRecommendedLabel('(Recommended)')` 会把标签剥成空串，渲染出空标签 | 低 | 剥离后为空则保留原文；单测补一条 |
| Q2-6 | `--request` 的 JSON 语法错误与 schema 错误混为一谈 | 低 | 语法错误 → 用法错误（退出 2）；schema 错误 → `INVALID_ARGUMENTS`（退出 10），两处文案分开 |

## 轮次 3：测试有效性（test effectiveness）

检查重点：用例是否真能失败、错误码是否逐一覆盖、夹具本身是否掩盖了被测规则。

| # | 发现 | 处理 |
| --- | --- | --- |
| Q3-1 | 「单选选了两个标签」用例原来用 `['x','x']`，会先命中「标签重复」规则，压根测不到「单选最多一个」 | 改成 `a` 题给 `x`/`y` 两个合法选项后选两项，规则才被真正覆盖 |
| Q3-2 | 答案渲染只断言「包含 id」等于没测 | 改为逐字断言紧凑 JSON（`{"answers":[{"id":"pkg","selected":["pnpm"]}]}` 等） |
| Q3-3 | 9 个错误码里 `CALLER_NOT_LIVE` 只靠注入回调，容易写成空壳 | 用注入 `assertCaller` 抛 `QuestionError` 的用例钉住，并断言码 |
| Q3-4 | CLI `ask` 有四条路径（成功 / 缺参 / 不匹配 / 非法 id），缺一条就测不到「不挂起」 | 四条全部落地，`cli.test.ts` 从 5 例涨到 9 例 |
| Q3-5 | 文档基线（用例数/门禁文件数/CI 步数）容易滞后 | 全部改为实测值（95 例 / 24 文件 / 6 步），并在 `SPEC`、`testing`、`README` 同步 |
| Q3-6 | HTML 卡片只做了 `vm.Script` 语法校验，行为没有自动化测试 | 改为 **DOM 桩自动化**：`test/question-card.test.ts` 用最小 DOM + `node:vm` 直接跑 HTML 里的真实脚本，钉住跳过是终态、未作答不许前进；视觉版式仍靠 `docs/ASK-USER.md` 第四节的手工清单 |

## 核验轮：文档 ↔ 代码逐条对齐（v0.3 部分）

| 条目 | 文档声明 | 代码事实 | 结论 |
| --- | --- | --- | --- |
| 工具名 | `ask_user_question` | `ASK_USER_TOOL_NAME` | 一致 |
| 工具描述 | 「与上游逐字一致」 | 与 `tool-ask-user/src/index.ts:16-17` 两段字符串逐字相同 | 一致 |
| schema 字段 | `id/question/header/detail/options/multi_select/intent` | `ASK_USER_PARAMETERS` 同名同型；`required=['id','question']` | 一致 |
| 答案形状 | `{answers:[{id,selected,custom?}]}` | `ASK_USER_OUTPUT_SCHEMA` + `renderAnswer` | 一致 |
| 错误码 | 9 个闭集合 | `QUESTION_ERROR_CODES` 9 项，闸门钉死 | 一致 |
| 帧 | `question/requested` / `question/resolved`，字段 `sessionId/rpcId/questions/outcome` | `question-broker.ts` 的 `QuestionFrame` | 一致 |
| 结算顺序 | 先删表再结算 | `claim()` 先 `delete` 再 `removeEventListener` 再广播 | 一致 |
| 触发规则 | 三条（该问就问 / 2–4 选项 + 推荐后缀 / 跳过不追问） | `contract.ts` 的 `SYSTEM_PROMPT` | 一致 |
| 计数 | `RunOutput.questionsAsked` | `projection.ts` 按工具名累加，`agent.ts` 透出 | 一致 |
| CLI | `ask` + 退出码 10 | `cli.ts` 的 `ask()` 五路径 | 一致 |
| 卡片文案 | 与上游中文 locale 一致 | HTML 内 `请选择一个选项或填写自定义答案。` / `请先完成这道问题。` / `推荐` / `输入你的答案` | 一致 |
| 基线 | 95 例 / 24 文件 / CI 6 步 | `npm run ci` 实测 | 一致 |

## 实测轮：浏览器里的真机复验（用户报障）

用户在浏览器直接打开 `docs/ask-question-card.html` 实测，报「点跳过没反应」。查下来不是按钮没绑事件，而是状态机把「跳过」当成了「还没答」：

| # | 发现 | 根因 | 处理 |
| --- | --- | --- | --- |
| S1-1 | 末题点`跳过`，画面停在原题，没有任何反馈 | `skipCurrent()` 只把草稿清成 `{selected:[],custom:''}`，与「未作答」不可区分；随后 `submit()` 用 `isAnswered()` 找漏答题，刚跳过的题命中，`state.index` 被设回该题并渲染 `请先完成这道问题。`——题号没变，看起来就是没反应 | 草稿加 `skipped` 标记，引入 `isSettled = 有答案或已跳过`；`submit()` 只校验 `isSettled`，`跳过` 因此按 `selected: []` 正常结算 |
| S1-2 | 前面跳过一题、后面正常作答，提交时被弹回被跳过的那题 | 同上，`submit()` 只看 `isAnswered` | 同上；`choose()` 与两处 `oninput` 在作答时撤销 `skipped`，避免「答过又被当跳过」 |
| S1-3 | 该行为此前只有手工清单，报障后无自动化可复现 | 卡片是单文件 HTML，没有测试入口 | 新增 `test/question-card.test.ts`：最小 DOM 桩 + `node:vm` 加载 HTML 内联脚本，先复现再转绿 |

实测证据（2026-12-03，`node scripts/ci.mjs`）：

```
check ok: 24 file(s)
# tests 95 / # pass 95 / # fail 0
contract: 8 error codes / 11 event types
question contract: 9 error codes / ask_user_question schema pinned
cli ask (smoke) ✓
demo (smoke) ✓
CI passed
```
