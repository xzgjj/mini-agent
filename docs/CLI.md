# 命令行界面（CLI）规范 v0.2

> 状态：**待与用户核对后冻结**（`docs/SPEC.md` 中「契约待确认」项）。冻结后本文档即为 CLI 的唯一事实来源。
>
> 可执行入口：`src/cli.ts`，通过 Node 22 的类型剥离（type stripping）直接运行，无需编译、无第三方依赖。

## 一、入口模式（entry modes）

| 模式 | 调用方式 | 适用场景 | 是否常驻 |
| --- | --- | --- | --- |
| 直接运行（direct） | `node --experimental-strip-types src/cli.ts <命令>` | 开发、CI、本机调试 | 否，进程即回合 |
| 脚本包装（npm script） | `npm run cli -- <命令>` / `npm run demo` / `npm run ci` | 团队统一入口，避免记参数 | 否 |
| 库调用（library） | `import { runTurn } from './src/index.ts'` | 嵌入 Host 插件（`dsh-rea` 之类） | 是，长驻 |
| 子进程调用（spawn） | 由上层服务 `spawn` CLI 并解析 `--json` | 跨语言、跨进程集成 | 否 |

三种模式共用同一套错误码与同一份 `RunOutput`，区别只在「谁持有进程」和「谁持有会话句柄」。

## 二、命令列表（command table）

| 命令 | 作用 | 需要 Host | 输出 | 退出码 |
| --- | --- | --- | --- | --- |
| `help`（别名 `--help`、`-h`、缺省） | 打印用法 | 否 | 文本 | 0 |
| `contract` | 打印本构建实现的契约（错误码、事件表、上限、重试参数） | 否 | 文本或 `--json` | 0 |
| `demo` | 用内置假 Host 跑一次完整回合 | 否 | 流式文本 + JSON | 0 / 9 |
| `ask` | 走一次「提问 → 回答 → 工具结果」的完整帧往返 | 否 | 答案 JSON（卡片走 stderr） | 0 / 2 / 10 |
| `run` | 通过调用方提供的 Host 模块执行一次回合 | 是 | 流式文本或 `--json` | 0 / 2 / 3–9 |
| `<未知>` | — | 否 | 用法提示到 stderr | 2 |

## 三、子命令语法与参数

### 3.1 `contract [--json]`

```
dsh-min-agent contract [--json]
```

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `--json` | 开关 | 否 | 输出机器可读 JSON；缺省为人类可读摘要 |

JSON 字段：`name`、`version`、`errorCodes`（8）、`events`（11）、`requiredEvents`（3）、`limits.maxTokens`、`limits.turnTimeoutMs`、`retry.{maxRetries,initialDelayMs,maxDelayMs,jitterRatio}`。

CI 用它做契约门禁：错误码不是 8 个、事件不是 11 个即失败。

### 3.2 `demo`

```
dsh-min-agent demo
```

无参数。跑一遍「`turn/start` → 2 个 `text-delta` → `assistant/message(usage)` → `request/context` → `turn/end`」，验证解码、投影、用量统计、边界结算四段链路。等价于 `npm run demo`。

### 3.3 `run`

```
dsh-min-agent run --message <文本> --host <模块路径> [选项]
```

| 参数 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `--message` | 字符串 | 是 | — | 本轮用户消息 |
| `--host` | 路径 | 是 | — | 导出 agent 工厂的模块（见「插件管理」） |
| `--conversation` | 字符串 | 否 | `cli` | 会话标识；同一标识在长驻进程内复用句柄 |
| `--cwd` | 绝对路径 | 否 | 无 | 仅新建会话时写入 `meta.cwd` |
| `--model` | `provider/model` | 否 | 无 | 形如 `deepseek/deepseek-v4`；格式错即用法错误 |
| `--timeout` | 整数 ms | 否 | `1200000` | 回合看门狗；只能收紧，不能超过 20 分钟 |
| `--max-retries` | 整数 ≥ 0 | 否 | `2` | 打开会话的重试次数；`0` 表示不重试 |
| `--json` | 开关 | 否 | 关 | 输出完整 `RunOutput`；关闭时流式打印增量文本 |

参数解析规则：`--key value` 成对；裸 `--flag` 视为布尔；值以 `--` 开头会被当作下一个开关（因此消息正文里不要以 `--` 开头）。

### 3.4 `ask`

```
dsh-min-agent ask --request <json|@文件> [选项]
```

| 参数 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `--request` | JSON 或 `@路径` | 是 | — | 与工具入参同形：`{"questions":[{id,question,header?,detail?,options?,multi_select?}]}` |
| `--session` | 字符串 | 否 | `cli` | 随 `question/requested` 下发的会话标识 |
| `--mock-answer` | JSON 或 `@路径` | 否 | 无 | 非交互回填 `{"answers":[...]}`；给了就不读 stdin |
| `--json` | 开关 | 否 | 关 | stdout 只留结果 JSON，卡片全部走 stderr |

行为：`--request` 先按工具 schema 校验（失败 → `INVALID_ARGUMENTS`，退出 10）；然后经 `QuestionBroker` 下帧、等答案、广播 `question/resolved`，最后打出工具看到的答案批次。交互模式下逐题渲染纯文本卡片（eyebrow、选项编号与描述、`[推荐]` 标记），一行一答：空行=跳过、`1`/`1,3`=选项序号、其他文本=自定义答案。

不匹配答案的处置：`respond()` 返回 `bad-response`（不删表），CLI 随即按取消收尾，工具结果 `ASK_CANCELLED`，退出 10——终端没有重答循环，不能让工具调用永远挂着。

退出码补充：**10 = 提问失败**（码与说明打到 stderr，如 `INVALID_ARGUMENTS: …`、`NO_PROVIDER: …`）。

## 四、Profile / 配置加载机制（configuration）

**设计决策：不引入 profile 文件。** 本项目是被 Host 调用的桥，配置来源必须可审计、可复现，因此只有三层，优先级从高到低：

```
命令行参数  >  环境变量  >  代码内置默认（contract.ts / retry.ts）
```

| 配置项 | 内置默认 | 环境变量 | 参数 |
| --- | --- | --- | --- |
| 回合看门狗 | `TURN_TIMEOUT_MS = 1_200_000` | `DSH_MIN_AGENT_TIMEOUT_MS` | `--timeout` |
| 重试次数 | `DEFAULT_RETRY_POLICY.maxRetries = 2` | `DSH_MIN_AGENT_MAX_RETRIES` | `--max-retries` |
| 会话标识 | `cli` | `DSH_MIN_AGENT_CONVERSATION` | `--conversation` |

数值校验（非法即退出码 2，绝不静默回退）：超时必须为 ≥ 1 的整数；重试次数必须为 ≥ 0 的整数；`--model` 必须含一个非空 `provider/` 与 `model`。

**如果要加 profile 层**（例如给 `dsh-rea` 提供 `min-agent.config.json`），正确做法是新增 `src/config.ts`，只做「文件 → 已校验对象」，由调用方显式传入 `RunInput`，不得在 `runTurn` 内部读文件——否则库调用会隐式依赖工作目录。

## 五、插件管理方式（plugin management）

桥不管理插件，只管理「Host 模块」：`--host` 指向一个导出 agent 工厂的模块，加载顺序为：

1. `export factory`
2. `export agents`
3. `export default`

命中后校验必须有 `create` 与 `resume` 两个函数，否则视为不可用（退出码 3）。模块缺失、导入抛错同样退出 3，不会把 `ERR_MODULE_NOT_FOUND` 漏成未捕获异常。

内置实例：`./src/demo.ts` 导出 `factory`，可直接作为 `--host`，用于冒烟与示例（它是假 Host，不连真模型）。

生命周期：`run` 是单回合进程，进程退出即释放；长驻集成用库调用，并务必在插件卸载时调用 `disposeSessions()`，否则句柄泄漏。

## 六、环境变量与权限控制（env & permissions）

| 变量 | 作用 | 安全约束 |
| --- | --- | --- |
| `DSH_MIN_AGENT_TIMEOUT_MS` | 覆盖看门狗 | 只能收紧到 ≤ 20 min；非法值 → 退出 2 |
| `DSH_MIN_AGENT_MAX_RETRIES` | 覆盖重试次数 | ≥ 0；越高越容易放大提供方压力 |
| `DSH_MIN_AGENT_CONVERSATION` | 覆盖会话标识 | 不得跨用户共用同一标识，否则上下文串台 |

权限：CLI 不读凭据、不读 `~/.ssh`、不写项目外文件；模型凭据由 Host（Harness 侧）持有。`--cwd` 会把该目录写进新会话的 `meta`，属唯一会触碰文件系统路径的参数，调用方应传绝对路径并自行校验。

## 七、退出码（exit codes）

| 码 | 含义 | 对应错误码 |
| --- | --- | --- |
| 0 | 成功 | — |
| 2 | 用法错误（缺参、非法数字、非法 `--model`、未知命令） | — |
| 3 | Host 未注入或 Host 模块不可用 | `UNAVAILABLE` |
| 4 | 同会话已有回合 | `BUSY` |
| 5 | 无文本回复 | `EMPTY_REPLY` |
| 6 | 被取消 | `CANCELED` |
| 7 | 看门狗超时 | `TIMEOUT` |
| 8 | 必需事件形状不符 | `PROTOCOL` |
| 9 | 提供方失败 / 桥内部错误 | `PROVIDER_ERROR`、`INTERNAL` |
| 10 | 提问失败（问题卡片未完成或被取消） | `QuestionError` 的 9 码之一 |

## 八、可直接复制执行的示例

以下命令均在项目根 `D:\ai_my_project\dsh-min-agent` 下执行，PowerShell 可直接粘贴。

### 8.1 安装与自检（install & bootstrap）

```powershell
# 零依赖：只需 Node 22+
node --version

# 语法门禁 + 单测 + 契约校验 + 冒烟，一次跑完
npm run ci

# 看一遍本构建实现了什么契约
node --experimental-strip-types src/cli.ts contract
node --experimental-strip-types src/cli.ts contract --json | ConvertFrom-Json | Select-Object -ExpandProperty errorCodes
```

### 8.2 日常操作（daily use）

```powershell
# 内置假 Host 跑一回合（不花钱、不联网）
node --experimental-strip-types src/cli.ts demo

# 走同一个假 Host，但要结构化结果
node --experimental-strip-types src/cli.ts run --message "确认链路" --host ./src/demo.ts --json

# 收紧看门狗到 30 秒，重试关掉
node --experimental-strip-types src/cli.ts run --message "快问快答" --host ./src/demo.ts --timeout 30000 --max-retries 0

# 指定模型路由
node --experimental-strip-types src/cli.ts run --message "hi" --host ./src/demo.ts --model deepseek/deepseek-v4

# 走一次提问：非交互回填（打印答案批次）
node --experimental-strip-types src/cli.ts ask --json `
  --request '{"questions":[{"id":"pkg","question":"Which package manager?","options":[{"label":"pnpm (Recommended)"},{"label":"npm"}]}]}' `
  --mock-answer '{"answers":[{"id":"pkg","selected":["pnpm (Recommended)"]}]}'

# 交互提问：卡片打到终端，逐题输入（空行=跳过）
node --experimental-strip-types src/cli.ts ask --request '@.\questions.json' --session demo
```

### 8.3 脚本化调用（scripting）

```powershell
# 退出码即结论：0 成功，7 超时，3 Host 未就绪
node --experimental-strip-types src/cli.ts run --message "巡检" --host ./src/demo.ts --json > out.json
if ($LASTEXITCODE -ne 0) { Write-Error "turn failed with $LASTEXITCODE" }

# 用环境变量注入会话与预算（CI 里比拼参数稳）
$env:DSH_MIN_AGENT_CONVERSATION = "ci-run-$env:BUILD_ID"
$env:DSH_MIN_AGENT_TIMEOUT_MS = "60000"
node --experimental-strip-types src/cli.ts run --message "跑回归" --host ./src/demo.ts --json
```

### 8.4 接入自己的 Host

```ts
// my-host.ts — 只需导出 create/resume 两个方法
import { runTurn, type AgentFactoryLike } from './src/index.ts'

export const factory: AgentFactoryLike = {
  async create(options) {
    const handle = await ctx.agents.create(options)   // ctx 由插件运行时提供
    return handle
  },
  async resume(options) {
    return ctx.agents.resume(options)
  },
}

const output = await runTurn(factory, { conversationId: 'my-plugin', message: '你好' })
console.log(output.reply, output.usage.totalTokens, output.completion)
```

## 九、待核对项（freeze checklist）

- [ ] 命令集合：`help / contract / demo / ask / run` 是否够用，是否需要 `sessions`（列出活动会话）与 `dispose`（显式释放）子命令。
- [ ] `--host` 的加载顺序（`factory` → `agents` → `default`）是否与 `dsh-rea` 实际导出名一致。
- [ ] 退出码 3–9 的映射是否与上层调用方（`dsh-rea`、桌面端）现有的错误处理约定冲突。
- [ ] **新增退出码 10（提问失败）是否可接受**，还是把问题错误折叠进 9 / `PROVIDER_ERROR`。
- [ ] 三个环境变量名是否加 `DSH_MIN_AGENT_` 前缀即可冻结，还是要跟 Harness 的 `DSH_` 前缀统一。
- [ ] `--json` 输出的字段名（`reply / steps / toolCalls / usage / retries / questionsAsked / completion`）是否与 SSE 侧的 DTO 保持一致。
- [ ] `ask` 子命令的形态（`--request` + `--mock-answer`）是否与将来 dsh-rea 的宿主入口一致，或改为直接消费 `question/requested` 帧。
