# 提问通道（ask-user / clarification）v0.3

> 目标：把「Agent 在岔路口先问人」做成一条和 DeepSeek Harness **同协议、同触发、同页面**的通道。
> 参照源码：`packages/interaction/user-questions`、`packages/interaction/tool-ask-user`、`packages/host/apiproxy`、`packages/client/ui-user-questions`。

## 一、为什么是三个模块，而不是一个

上游把「问」拆成三层，理由写在 `ui-user-questions/src/index.ts` 的注释里：**渲染问题属于宿主 UI 的能力，拥有这个工具属于 agent 的能力，由 preset 决定组合**。照搬三层，才能既在 min-agent 里跑通，又能原样移植到生产插件。

| 层 | min-agent 文件 | 上游对应 | 职责 |
| --- | --- | --- | --- |
| 服务（seam） | `src/questions.ts` | `user-questions/src/{index,types}.ts` | `QuestionService` 单 provider、`ask()` 六步校验、答案校验、推荐标签解析、答案渲染 |
| 工具（agent 能力） | `src/ask-user.ts` | `tool-ask-user/src/index.ts` | 工具名/描述/JSON Schema、入参解析、`execute`、`render` |
| 中转（宿主能力） | `src/question-broker.ts` | `apiproxy/src/api-proxy.ts` 的 `PendingQuestion` | 稳定 `rpcId` 表、`question/requested` 与 `question/resolved` 帧、认领即删表、中止与卸载 |
| 画面（可选 UI） | `ui/ask-question-card.html` | `ui-user-questions/src/client/QuestionComposer.tsx` | 零依赖卡片：编号选项、推荐徽标、自定义输入、分页、跳过/下一题/提交 |

## 二、协议（一字不改地对齐上游）

### 2.1 工具（tool）

- 名称：`ask_user_question`
- 描述（逐字取自上游）：

  > Ask the user a concise question when you need confirmation, a choice, or missing information before proceeding. Send one or more questions, each with a stable id that will be echoed in the answer.

- 入参：`{ questions: QuestionItem[] }`，`QuestionItem` 字段
  `id`（必填，回显用）、`question`（必填）、`header`（卡片小标题）、`detail`（卡片正文补充）、
  `options[{label, description}]`、`multi_select`（布尔）、`intent{kind:'plan-review', approve}`。
- **协议里没有 `value` / `recommended` / `preview` 字段**（上游测试专门断言这点）。推荐项的表达方式只有一个：**放第一位，并在标签末尾加 `(Recommended)`**。
- 出参：`{ answers: [{ id, selected: string[], custom?: string }] }`，渲染成紧凑 JSON（`JSON.stringify`），这是模型实际看到的内容。

### 2.2 答案语义

| 情形 | 结果 |
| --- | --- |
| 单选选了标签 | `selected: [label]` |
| 单选填了自定义 | `selected: []` + `custom`（custom 覆盖 selected） |
| 多选 | `selected: [label…]`，`custom` 作为补充 |
| 跳过 | `{ id, selected: [] }`（不带 `custom`） |

### 2.3 帧（frames）

```ts
{ type: 'question/requested', sessionId, rpcId, questions }
{ type: 'question/resolved',  sessionId, rpcId, outcome: 'answered' | 'cancelled' }
```

- `rpcId` 稳定且唯一（默认 `q-<rand>`，可注入），表按它索引。
- **`claim()` 先删表再结算**：第一个认领者获胜，后续同 id 一律 `not-pending`。
- 宿主卸载/回合中止 → 全部挂起请求以 `ASK_ABORTED` 拒绝，并发 `outcome:'cancelled'`。

### 2.4 错误码（闭集合，9 个）

| 码 | 何时抛 | 上游对应 |
| --- | --- | --- |
| `EMPTY_QUESTIONS` | 空批次（先于 provider 检查） | 同名 |
| `BAD_INTENT` | `intent.kind` 不是 `plan-review`、`approve` 不在本问题选项里、或 plan-review 缺 `detail` | 同名 |
| `NO_PROVIDER` | 没有注册 provider | 同名 |
| `DUPLICATE_PROVIDER` | 重复注册；`dispose()` 后可重注册 | 同名 |
| `CALLER_NOT_LIVE` | 注入的 `assertCaller` 判定调用方已死/不归属 | `CALLER_NOT_LIVE` + `DELEGATED_CALLER` 合并 |
| `ASK_ABORTED` | 传入的 signal 已中止，或宿主卸载 | 同名 |
| `ASK_CANCELLED` | 用户点关闭（apiproxy 的 `cancelled` 路径） | 本桥新增 |
| `INVALID_ARGUMENTS` | 工具入参形状不对（补 tools runtime 缺失的校验） | 本桥新增 |
| `INVALID_ANSWER` | 答案批次与问题帧不匹配（中转层返回 `bad-response`，不删表） | `matchesQuestions` |

`dispose()`、`cancelAll()` 只清理、不抛错（TS 版的异常安全惯例：`finally` 里不做会抛的事）。

### 2.5 答案校验（等价上游 `matchesQuestions`）

1. 数量与问题数一致；
2. `id` 按顺序一致；
3. 单题内标签不重复；
4. `custom` trim 后非空（空串视为没填）；
5. 单选不得同时给 `selected` 与 `custom`，且 `selected` 最多一个标签；
6. 每个标签必须在该题的 `options` 里。

不通过 → `respond()` 返回 `{accepted:false, reason:'bad-response'}` 且**不删表**（在图形界面里就表现为「可以重答」）；CLI 没有重答循环，所以直接按取消收尾，避免工具调用永久挂起。

## 三、触发机制（该触发时触发）

`src/contract.ts` 的 `SYSTEM_PROMPT` 追加三条规则，等价于上游 preset 的触发纪律：

1. 遇到**字面要求没覆盖、且会影响结果**的岔路，先 `ask_user_question`，不自行猜测也不直接动手；
2. 一次说清在决定什么；能给选项就给 2–4 个，**推荐项放第一位并在标签末尾加 `(Recommended)`**；
3. 用户跳过的问题按空答案处理，**不要重复追问**。

对应到本项目的实际场景（也就是截图里演示的那一类）：
- 交付物规格不清（页数/受众/格式三处必确认）；
- 目标位置未定（改哪个文件、放哪）；
- 技术选型分叉（快但糙 / 慢但稳）；
- 计划评审（`intent.kind='plan-review'`，`approve` 指向某个选项标签）。

不需要触发的情形：可从仓库/文档/代码直接读出来的事实、候选差异可用搜索低成本覆盖、纯风格偏好（这些按默认值走）。

## 四、页面规格（1:1 复刻截图）

`ui/ask-question-card.html`，零依赖、单文件、双击即看。结构自上而下：

| 区域 | 规格 | 交互 |
| --- | --- | --- |
| eyebrow | `提问 · 等待回答`（有 `header` 时用 `header`），13px 灰字 | 右侧 `✕`，悬停变深；点击 = 放弃整组（`cancelled`） |
| detail | `detail` 原文，13px 次级色，保留换行 | 只读（零依赖，不做 Markdown 渲染；非目标见下） |
| title | 20px/600，1.5 行高 | 只读 |
| options | 每项一行圆角浅灰底（`#f6f7f9`），左侧 26px 编号块，标签 14px/600，描述 13px 灰色 | 单选点选后**自动前进**（140ms）；多选切换勾选；选中态浅蓝底 + 蓝边 |
| 推荐徽标 | `(Recommended)` / `（推荐）` 后缀被摘掉，渲染成蓝色 `推荐` 角标；**回填值仍是原始标签** | — |
| custom 行 | 有选项时渲染带铅笔图标的 inline 输入，占位 `输入你的答案` | 单选下输入即清空选中（互斥）；无选项时渲染 3 行 textarea 并自动聚焦 |
| error 行 | 红色 12px，占位高度稳定，避免跳版 | 提交校验不通过时显示 |
| footer | 左：`‹ 1 / 2 ›`（首尾禁用）；右：`跳过`（浅色）+ `下一题` / 末题 `提交`（深色） | Enter 继续（`shiftKey` 或 IME 合成中不触发，`keyCode===229` 兜底） |
| 帧日志 | 页面底部等宽字体面板 | 打开即打 `question/requested`，结束时打 `question/resolved`，用于对照协议 |

对外只有一个入口：

```js
const { answers } = await window.askUserQuestions(questions, { onFrame })
// 用户关闭时 resolve(null)
```

文案逐字对齐上游中文 locale：`error.incomplete`=请先完成这道问题。`error.unanswered`=请选择一个选项或填写自定义答案。`action.skip`=跳过本题（按钮上取 `跳过`）。`nav.cancel`=放弃整组问题。`option.recommended`=推荐。`custom.placeholder`=输入你的答案。

**跳过是终态**：跳过把该题草稿记为 `{ selected: [], skipped: true }`，与「还没作答」严格区分——整组提交只要求每道题「有答案或已跳过」（`isSettled`），所以末题跳过直接按 `selected: []` 结算，不会弹回原题；非末题跳过前进到下一题。反过来，在跳过的题上重新点选项或输入文本会撤销 `skipped`，按正常作答回填。`下一题` 仍只认「有答案」（`isAnswered`），未作答留在本题并提示 `error.unanswered`。

**非目标**：`detail` 的 Markdown 渲染、多题并行小圆点、附件上传——上游有，但本桥零依赖且不做富文本，文档里明说不支持，避免「看起来支持其实不支持」。

## 五、命令行（`ask` 子命令）

```powershell
# 非交互（脚本/CI）：直接回填答案，仍走完整帧往返
node --experimental-strip-types src/cli.ts ask --json `
  --request '{"questions":[{"id":"pkg","question":"Which package manager?","options":[{"label":"pnpm (Recommended)"},{"label":"npm"}]}]}' `
  --mock-answer '{"answers":[{"id":"pkg","selected":["pnpm (Recommended)"]}]}'
# {"answers":[{"id":"pkg","selected":["pnpm (Recommended)"]}]}

# 交互：卡片打到 stderr，逐题输入（空行=跳过；序号或自由文本）
node --experimental-strip-types src/cli.ts ask --request '@.\questions.json' --session demo

# 问题批次放在文件里（注意 `@` 前缀，缺了会被当成字面 JSON 解析失败）
node --experimental-strip-types src/cli.ts ask --request '@.\questions.json' --json
```

- 退出码：成功 `0`；问题失败 `10`（码打在 stderr，如 `INVALID_ARGUMENTS: …`）；用法错 `2`。
- `--json` 时 stdout 只有结果 JSON，卡片全部走 stderr，保证脚本可直接解析。
- 不匹配的答案：`bad-response` 打 stderr，随即按取消收尾，工具结果 `ASK_CANCELLED`，退出码 10。

## 六、异常契约（可能抛出的类型与条件）

| 抛出点 | 类型 | 条件 |
| --- | --- | --- |
| `QuestionService.ask()` | `QuestionError` | 上述 9 码之一，`message` 可直接进工具结果 |
| `parseAskUserArgs()` | `QuestionError('INVALID_ARGUMENTS')` | 入参非对象、`questions` 非数组、`id`/`question` 空、选项标签空、`multi_select` 非布尔、`intent.kind` 非法 |
| `executeAskUser()` | **不抛** | 业务失败折成 `{ok:false,error:{name:'QuestionError',code},content:[{type:'text',text:'Error: …'}]}` |
| `createAskUserTool().execute()` | `QuestionError` | Harness `defineTool` 同形：失败即抛，由 runtime 转成工具错误 |
| `QuestionBroker.respond()` | **不抛** | 一律返回 `{accepted, reason?}` |
| `QuestionBroker.ask()` | `QuestionError` | 中止/卸载/校验失败，Promise 拒绝 |

`finally` 里只做 `broker.cancelAll()` 与 `release()`，两者都不抛。

## 七、移植到 `dsh-rea`（生产插件）

注册形态照 `D:\dsh\plugins\dsh-rea\src\host\web-tools.ts`：

```ts
agentCtx.tools.register({
  name: ASK_USER_TOOL_NAME,
  description: ASK_USER_DESCRIPTION,
  parameters: ASK_USER_PARAMETERS,      // 同一份 JSON Schema
  output: { schema: ASK_USER_OUTPUT_SCHEMA, render: (args, value) => [{ type: 'text', text: renderAnswer(value) }] },
  execute: async (args, { signal }) => {
    const result = await executeAskUser(args, { service: questions, signal })
    if (!result.ok) throw new QuestionError(result.error.message, result.error.code)
    return renderAnswer(result.value)   // dsh-rea 的 execute 返回字符串
  },
})
```

三条约束：

1. **注册失败静默跳过**（沿用 `registerWebTools` 的约定：可选能力不得让 agent 创建失败）；
2. 帧通过 dsh-rea 既有的 SSE/事件通道下发，不改 `cordis.patch.yml` 的 `insert` 行；
3. UI 卡片作为静态资源随插件分发，宿主只经 DTO/SSE 交互，页面可独立替换（对齐 `des-design` 的解耦要求）。

## 八、验收口径

- 单测：`questions.test.ts`（12）+ `ask-user.test.ts`（10）+ `question-broker.test.ts`（6），覆盖 9 个错误码路径与全部答案语义分支。
- 契约闸门：`scripts/questions-gate.mjs` 钉死 9 码与 schema 字段集（禁止长出 `value`/`recommended`/`preview`）。
- CLI 冒烟：`cli ask (smoke)` 断言输出与协议同形，且不匹配答案不挂起。
- 页面：`ui/ask-question-card.html` 打开即可操作，帧日志与协议逐字对齐。
