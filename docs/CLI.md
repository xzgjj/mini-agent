# CLI 参考（dsh-min）

> 本文件随仓库入库（`docs/CLI.md` 是 gitignore 的三条例外之一）。命令的唯一事实来源是 `src/cli/main.ts` 的 `HELP` 与 `src/cli/commands.ts`；接口有变动时先改代码，再同步本文。

## 1 入口模式

| 入口 | 触发方式 | 用途 |
| --- | --- | --- |
| 交互 TUI | `dsh-min`（无参数、stdin 是 TTY） | 默认会话界面，`/` 命令、`@` 补全、审批卡片 |
| 纯行交互 | `dsh-min --no-tui` | 无光标控制的终端，可管道输入 |
| 单回合打印 | `dsh-min -p "<文本>"` | 脚本化一次问答 |
| NDJSON 事件流 | `dsh-min -p "<文本>" --mode json` | 逐事件消费（`turn-start`/`text`/`tool-call`/`turn-end`…） |
| RPC | `dsh-min --mode rpc` | stdin/stdout NDJSON 协议，供宿主嵌入 |
| 桥命令 | `demo` / `ask` / `run` | 既有协议，行为不变 |

唯一入口是 `bin/dsh-min.mjs`，它只做一件事：`process.exitCode = await main(argv)`。所有模式、所有错误码都由 `src/cli/main.ts` 的同一个 `main` 分发与映射；0.5 起不再提供 `node src/cli.ts` 兼容壳（它绕过了这套映射），旧脚本请改成 `node bin/dsh-min.mjs …`。

### 1.1 回答渲染

| 入口 | 回答长相 | 说明 |
| --- | --- | --- |
| 交互 TUI | ANSI 行级渲染 | 标题加粗去井号、`- ` 换 `•`、`[x]` 换 `☑`、代码块加语言条与 `│` 正文、表格用 `│` 拼合、行内 `**粗**`/`` `码` `` 上色；折行按显示宽度（CJK 记 2 列） |
| `--no-tui` / `-p` / `--mode json` / `--mode rpc` | 原文，无 ANSI | 脚本与事件流拿到的仍是模型原文，绝不混入转义序列 |

桌面窗口另有完整 Markdown：DOM 渲染（表格横向滚动、代码卡带复制与语法着色），见 `desktop/README.md`。

## 2 命令表

| 命令 | 说明 |
| --- | --- |
| `dsh-min` | 交互模式 |
| `-p, --print <文本>` | 单回合输入 |
| `--mode json\|rpc\|interactive` | 输出协议 |
| `-m, --model <provider/model>` | 模型路由 |
| `--provider <名字>` | `deepseek` / `openai` / 自定义 |
| `--base-url <URL>` | OpenAI 兼容端点 |
| `--context-window <tokens>` | 上下文设置上限（默认 1M，按模型上限收窄） |
| `--max-tokens <tokens>` | 单次输出上限（默认 256K） |
| `--reasoning off\|high\|max` | 推理档位 |
| `--permission ask\|acceptEdits\|plan\|allow\|deny` | 工具审批模式（`deny` 已弃用，改用 `plan`） |
| `--yolo` | 等同 `--permission allow` |
| `-s, --session <id>` | 继续会话（前缀唯一匹配） |
| `--save` | 保存本次会话 |
| `--cwd <路径>` | 工作目录 |

管理命令：

| 命令 | 语法 | 说明 |
| --- | --- | --- |
| `sessions` | `sessions [list\|show <id>\|rm <id>\|new] [--json]` | 会话列表/轨迹/删除/新建 |
| `model` | `model [show\|list\|set <provider/model>\|modalities text,image\|provider <set\|rm>] [--json]` | 当前模型、目录与检测、切换、输入模态声明、自定义 provider |
| `settings` | `settings [show\|set <key> <value>] [--json]` | 六项界面/子代理设置（`ui.*` / `subagent.*`），桌面设置页共用 |
| `context` | `context [show\|set <tokens>\|reset] [--json]` | 手动上下文上限 |
| `tools` | `tools [--json]` | 工具源、健康状态、各权限可见工具 |
| `web` | `web [status\|search <query>\|fetch <url>\|set] [--json]` | 联网提供方、检索、抓取、改配置 |
| `login` / `logout` / `whoami` | `login --provider <名字>`（key 走 stdin） | 共享 DSH 凭据文件 |
| `doctor` | `doctor [--json]` | 环境诊断，永不打印密钥 |
| `balance` | `balance [--provider <名字>] [--json]` | 按已配置凭据查厂商余额（见 §12） |
| `update` | `update [--check]` | 升级指引 |
| `contract` | `contract [--json]` | 错误码/事件闭集合 |
| `help` / `version` | — | 帮助与版本 |

`model provider set` 参数：`--id <provider>`（`^[a-z][a-z0-9-]{1,30}$`，内置 id 拒绝重定义）、`--base-url <绝对 URL>`、`--model <id>[,<id>…]`，可选 `--label`、`--api-key-env`、`--api <openai-completions|anthropic-messages>`（默认 OpenAI 兼容）。写进 `config.json` 的 `providers.<id>`。

`model provider rm --id <provider>`：置顶的 `deepseek` 拒绝删除；其它内置厂商写 `providers.<id> = { disabled: true }`，从模型页与 `modelChoices` 消失，但仍长期留在「添加模型提供商」目录里；自定义厂商直接删条目；删的是当前选中时回落到 `deepseek`。`model provider enable --id <provider>` 恢复被移除的内置厂商（删除那条 `disabled` 记录），加回后再配 key 即可用。密钥不走 argv，仍用 `login`；provider 条目里出现 `apiKey`/`token`/`secret` 之类字段会被拒绝写入。

`model list --json` 输出检测状态（桌面设置页同源）：`current`（provider/model/modelLabel/baseUrl/contextWindow/contextWindowLimit/maxTokens/reasoning）+ `providers[]`（id/label/apiKeyEnv/api/baseURL/configured/source/writable/custom/current/disabled/models[]），凭据只报状态与来源，不出现明文。

`web set` 参数：`--search-provider <id>`、`--fetch-provider <id>`、`--search-max-results <n>`、`--count <n>`（API 结果数 1–50）、`--base-url <URL>`。写入 `config.json` 的 `web.*`，与 DSH 同名同义。

回合账本：每回合结束会向会话 JSONL 追加一行 `{"type":"turn-stats","stats":{...}}`（轮次、步、工具、四桶 usage、计时）。`sessions show` 保持纯文本；需要账本的程序走 RPC：`initialize` / `session.load` / `session.trace` 都返回 `turns`，流式期间还会收到 `turn-stats` 事件（步结束为部分快照 `final:false`，回合结束为终稿）。没有 usage 的回合如实留空，不估算。

### 2.1 工具输出、压缩与任务表

| 机制 | 行为 | 限制/入口 |
| --- | --- | --- |
| `read` | 流式逐行读取，带行号与续读提示 | 单次最多 51,200 字节、2,000 行、每行 2,000 字符；前 8 KiB 含 NUL 视为二进制 |
| `read_image` | magic bytes 认 PNG/JPEG/WebP/GIF，入库后回 image block | 只读、受能力门与三档预算约束；不认格式报 `IMAGE_UNSUPPORTED_FORMAT` |
| `memory_write` | 写项目层或私有层长期记忆 | 项目层 `acceptEdits` 直写；私有层永远要确认；`plan`/`deny` 拒绝 |
| `reference_session` | 读取另一个会话的只读快照 | 按 id 或唯一前缀；快照上限 8,000 字符，不复制统计/待办 |
| `subagent` | 一次性子代理，同步返回最终报告 | `subagent.enabled` 为真才出现；深度/并发受设置约束（**无步数上限**）；子权限取父快照与 `ui.subagent.permission` 中更严的一侧；没有后台模式 |
| `bash` | 捕获 stdout/stderr，末尾标记退出码 | 默认超时 120 s、最大 600 s；捕获上限 4 MiB；超时/取消保留已产生的部分输出，标记 `[timed out after N ms]` / `[canceled]`；成功或失败都以 `[exit code: N]` 结尾 |
| spill | 工具结果超过 12,500 估算 token 时落盘，只把首尾预览写回转录 | 存在 `$DSH_MIN_HOME/spill/session-<hash>/`；`read` 与错误结果豁免；通知含完整路径，可用 `read`/`bash grep` 取回；保存失败保留原文 |
| 压缩 | 上下文达到 80% 先修剪超大工具结果；仍不够才让模型生成结构化摘要 | 摘要保留最近 16% 窗口的逐字尾部；摘要不缩小则拒绝；溢出只压缩重试一次；手动 `compact` 允许极小历史 |
| `todo_write` | 整表替换会话任务列表，最多 50 条、内容去重、最多一个 `in_progress` | 持久化到会话 JSONL 的 `todo` 行；成功后发 `todo-updated`；不弹审批（只改会话状态） |
| 重复调用 | 同签名同参数第 3/5 次注入建议提醒 | 第 8 次：只读且结果相同 → 回填 `ERROR LOOP` 并中止；副作用工具 → 第 8 次不执行并中止 |

### 2.2 RPC 协议（桌面端契约）

一行一个 JSON，请求与响应按 `id` 配对，事件不带 `id`。

请求：`{"id":1,"method":"prompt","params":{"message":"..."}}`
响应：`{"id":1,"result":{...}}` 或 `{"id":1,"error":{"code":"BUSY","message":"..."}}`
事件：`{"method":"event","params":{...}}`

| 方法 | 参数 | 返回 | 说明 |
| --- | --- | --- | --- |
| `initialize` | `permission?`、`session?`、`newSession?` | 版本/模型/权限/会话/消息/工具名/`todos`/`goal` | 必须先调用，否则其余方法回 `CONFIG` |
| `ping` | — | `{pong:true}` | 存活探测 |
| `prompt` | `message`、`images?`（绝对路径数组） | 回合结束后 `{text,steps,toolCalls,usage}` | 立即受理，过程走事件；在飞时回 `BUSY`；图片经六步管线变成 content blocks |
| `cancel` | — | `{canceled:boolean}` | 取消在飞回合并清空挂起审批 |
| `permission` | `requestId`、`allow`、`feedback?` | `{ok:true}` | 回答 `permission-request` / `plan-request` |
| `permission.set` | `mode` | `{permission}` | 写回 `config.json` |
| `model.set` | `value` | 模型三元组与上下文上限 | 切换并持久化 |
| `context.set` | `value`、`reset?` | 上下文上限 | 仅空闲时允许 |
| `session.new` / `session.load` / `session.delete` / `session.rename` | `session`、`title` | 会话状态 | 全部要求空闲 |
| `session.list` / `session.trace` | `session?` | 会话列表 / 完整轨迹 | `trace` 可读在跑会话 |
| `subagent.list` / `subagent.interrupt` | `id`（interrupt） | 快照列表 / `{accepted}` | 会话级数据：桌面必须路由到拥有该会话的子进程；未知 id 的 interrupt 是 no-op |
| `config.get` | — | 当前配置 | 与桌面状态栏同源 |
| `goal` | `input`（`/goal` 后的文本）、`session?` | `{goal,text}` | 与 TUI/REPL 共用同一解析器；无 goal 的 `input` 为空时显示用法；控制词必须占满整行 |
| `compact` | `focus?` | `{ok,summary,tokens}` | 手动压缩，要求空闲 |
| `shutdown` | — | `{bye:true}` | 先等回合结束（30 s 后强制取消） |

事件（闭集，`contract --json` 可导出）：

| 事件 | 载荷要点 |
| --- | --- |
| `turn-start` | `turnId`、`session`、`model` |
| `text-delta` / `reasoning-delta` | `text`（已脱敏） |
| `step` / `step-end` | 步号、时刻、首 token 时刻、本步 usage |
| `tool-start` / `tool-end` | 调用名与参数（已脱敏）/ 结果、`isError` |
| `usage` / `done` | 回合累计 usage / 终态 provider 结果 |
| `turn-stats` | 部分快照 `final:false` 与终稿 |
| `turn-end` / `turn-error` | 文本、步数、工具数 / 错误码与消息 |
| `permission-request` / `plan-request` | `requestId`，用 `permission` 方法回答 |
| `permission-canceled` | 回合结束/取消时关闭仍打开的审批卡，带 `requestId` |
| `loop-reminder` | 3/5 次精确重复调用的建议提醒，带 `level`/`tool`/`count`/`text` |
| `todo-updated` | `todo_write` 成功后的整张任务表，带 `todos[]` |
| `subagent.started` / `subagent.finished` | 子任务快照（id/label/status/depth/steps/usage）；finished 带最后文本 |
| `compaction-error` | 自动压缩失败但回合继续，带错误码与消息 |
| `goal-start` / `goal-state` / `goal-round` / `goal-warning` / `goal-end` | 目标快照、轮次开始、软令牌/停滞提醒、终态；`goal-state.goal=null` 表示已清除 |
| `stall-warning` | 回合 60 分钟没有任何 LoopEvent；只提醒，120 分钟后 `TIMEOUT` 中止 |
| `permission-changed` / `session` / `config` / `compacting` | 状态广播 |

横切：所有帧在离开进程前过一遍 `runtime/event-pipe.ts` 的阶段链，RPC 默认装 `redactSecrets()`（`sk-*`、`Bearer` 在文本、工具参数、工具输出与 `done` 结果里替换为 `[REDACTED]`）。脱敏只作用于展示帧，转录与返回值仍是原文。

### 2.3 `/goal` 目标命令

目标只由显式 `/goal` 创建；计划批准**不会**创建或启动 goal。TUI、REPL、desktop 与 RPC 共用 `src/runtime/goal-command.ts` 的解析和状态文本。

| 输入 | 行为 | 示例 |
| --- | --- | --- |
| `/goal` | 显示目标、phase、轮次/上限、token 软限、活跃时长、blocker、下一步 | `/goal` |
| `/goal <objective>` | 创建 active goal；`autoContinue=true` 时立即续行 | `/goal 完成 P30 并跑通 CI` |
| `/goal edit <objective>` | 只改目标，不改 phase/续行 | `/goal edit 先修 CI 再打包` |
| `/goal pause` | 暂停、停用续行，并中止当前目标轮 | `/goal pause` |
| `/goal resume` | 恢复 paused / 会话恢复后的 active-disarmed；轮次耗尽拒绝 | `/goal resume` |
| `/goal clear` | 写 null 墓碑，历史保留 | `/goal clear` |

控制词只有 `clear/pause/resume/edit`，且必须占满整行；`/goal pause after verification` 会被当作字面目标创建。目标轮次上限默认 200，令牌 1B 只提醒，不设总耗时；60/120 分钟只用于“完全无事件”的停滞保护。

## 3 配置加载

优先级（低 → 高）：内置默认 → `$DSH_MIN_HOME/config.json` → 环境变量 → 命令行 flag。

`$DSH_MIN_HOME` 默认 `~/.dsh-min`；`config.json` 由 `writeAtomic` 写入（temp + rename，0600），首次写入自动建目录。每次覆盖前把上一版留在同目录的 `config.json.bak`（内容未变时跳过），所以一次写坏或误删可以用它覆盖恢复；损坏的 `config.json` 会让命令以 `CONFIG` 退出并指出该文件。工具结果 spill 固定在 `$DSH_MIN_HOME/spill`，会话删除时同步删除对应 `session-<hash>` 目录，启动时清理 30 天前的文件；它不受 `config.json` 控制，也不进入模型可写工作区。

模型配置、`providers.*`、界面偏好只存在本机 `$DSH_MIN_HOME` 与 `$DSH_HOME/.credentials.yaml`，不进仓库、不进 CI、不上传远端；换版本或重装不会搬到别处，只要 `$DSH_MIN_HOME` 不变就原样沿用。

```json
{
  "model": { "provider": "deepseek", "model": "deepseek-flash", "baseUrl": "https://api.deepseek.com", "inputModalities": ["text", "image"] },
  "permission": "ask",
  "contextWindow": 1000000,
  "maxTokens": 256000,
  "reasoningEffort": "max",
  "ui": { "fontSize": 14, "locale": "zh-CN", "density": "normal" },
  "subagent": { "enabled": false, "permission": "ask", "maxDepth": 3, "maxConcurrent": 1 },
  "goal": {
    "enabled": true,
    "maxRounds": 200,
    "maxTokens": 1000000000,
    "autoContinue": true,
    "stallWarnMinutes": 60,
    "stallAbortMinutes": 120,
    "stalledRounds": 3
  },
  "web": {
    "searchProvider": "deepseek-official",
    "fetchProvider": "http",
    "searchMaxResults": 8,
    "searchMaxQueries": 4,
    "deepseekApi": { "apiKeyEnv": "DEEPSEEK_API_KEY", "baseURL": "https://api.deepseek.com/v1/tools", "count": 10 }
  },
  "providers": {
    "moonshot": { "baseURL": "https://api.moonshot.cn/v1", "models": [{ "id": "kimi-k2" }] }
  },
  "mcpServers": {},
  "cliTools": {}
}
```

图片输入按三态判定，不再把「没声明」当成「不支持」：

| 状态 | 来源 | 行为 |
| --- | --- | --- |
| `yes` | `model.inputModalities` 或模型目录声明含 `image` | 装配 `image_url` / `image` 块 |
| `no` | 任一来源声明为纯文本（如 `deepseek-v4-pro`） | **视觉代看**：若另有已配置凭据的视觉路由，先让那条路由看图，把描述作为文本并入主请求；没有可用视觉路由时才退为占位文本（写明原因、sha256 与可读副本路径 `$DSH_MIN_HOME/images/<sha>.<ext>`） |
| `unknown` | 两侧都没说（多为自定义 provider） | 按支持图片发送一次真实的图请求，不静默降级 |

显式声明仍用 `dsh-min model modalities text,image` 写入，优先于目录；`imageCapability` 与 `inputModalities` 都会出现在 RPC 的 `initialize` 结果与 `config` 事件里，桌面据此在拖入图片时提示。

**视觉代看（vision bridge）** 只在主路由为 `no` 且用户确实附图时触发一次：候选顺序是「同厂商的其它视觉模型 → 别的厂商」，同一条厂商的多款视觉模型按目录顺序依次尝试（某款模型下线就换下一款，最多试 3 条）。凭据要求**该厂商自己的** key（`providers.<id>.apiKeyEnv`，不受 `DSH_MIN_API_KEY` 泛用 key 影响），当前模型本身永远跳过；在模型页被移除（`disabled`）但仍有 key 的厂商排在所有可见路由之后，描述里会注明「该路由在模型页已隐藏」。若本次请求一张像素都没能装上（单图编码后超过 6 MiB，或格式不认识），桥不会发请求，直接退回占位文本。调用上限 45 秒，失败、超时或空回答都静默退回占位，绝不阻断主回合；`DSH_MIN_VISION_BRIDGE=0` 可整体关闭。自定义 provider 也可在自己的 `models[]` 里声明 `inputModalities: ["text","image"]`，从而成为代看候选。

`ui.*` 三项即时生效（字号/语言/密度）；`subagent.*` 三项在 RPC 会话初始化时冻结，改完需重开会话（桌面重连或重启 `dsh-min rpc`）才生效。六项都可用 `settings set` 或桌面「设置 → 通用 / 子 Agent」修改，非法值在落盘前以 `CONFIG` 失败。

`ui.subagent` 是内部调参（不是第八项设置页开关），同样写进 `config.json`，语义如下：

| 键 | 默认 | 生效方式 |
| --- | --- | --- |
| `concurrency` | 2 | 与 `subagent.maxConcurrent` 取小值作为存活并发上限 |
| `model` | 空 | 空串继承父会话模型，否则子代理单独走该模型 |
| `permission` | `ask` | 与父快照取更严的一侧，子代理永远不会比父更宽 |
| `toolFilter` | 空 | 空数组继承父工具集；非空即子代理白名单 |
| `maxBackground` | 4 | 已结算子任务记录的保留条数（父会话列表口径），超出即淘汰最旧 |
| `retentionDays` | 7 | 已结算子任务记录的保留天数，过期在下次 `subagent.list` 时清理 |

`goal.*` 是 P30 的预算面（替代已删除的 64 步硬闸）：

| 键 | 默认 | 范围/语义 |
| --- | --- | --- |
| `enabled` | true | 关闭后 `/goal create/resume` 以 `CONFIG` 拒绝 |
| `maxRounds` | 200 | 1–10,000；耗尽记 `blocked: round-limit` |
| `maxTokens` | 1,000,000,000 | 1,000,000–2,000,000,000；**只提醒**，80%/100% 各一次 |
| `autoContinue` | true | 显式创建后是否立即武装；计划批准从不创建 goal |
| `stallWarnMinutes` | 60 | 回合完全无 LoopEvent 的提醒阈值 |
| `stallAbortMinutes` | 120 | 仍无事件则中止本回合；必须大于 warn |
| `stalledRounds` | 3 | 连续无工具调用且待办不变的轮次上限，记 `blocked: stalled` |

时间只用于停滞保护，不是目标总时长；任何文本/思考/工具/step/usage 事件都会重置计时。

模型目录：内置 23 家厂商（`src/settings/providers.ts`，对齐 DSH 的 pi-ai 目录）：DeepSeek、OpenAI、Anthropic、Google Gemini、Moonshot AI（国际/国内）、Z.AI（含 Coding CN）、MiniMax（国际/国内）、xAI、Groq、Mistral、Together、OpenRouter、NVIDIA、Cerebras、Hugging Face Router、Ant Ling、Fireworks、小米 MiMo、Qwen Token Plan（国际/国内）。每条带自己的 `apiKeyEnv`、`baseURL`、模型上限与协议（`openai-completions` 或 `anthropic-messages`）；`providers.<id>` 合并成同一个 resolved 目录；未知模型保留配置上限，`min(配置, 模型上限)` 生效。需要云端 IAM / 部署 id / OAuth 应用的厂商（Bedrock、Vertex、Azure OpenAI、Codex、Copilot、Cloudflare 账号路由）未列入——没有对应鉴权流程就不在设置页里假装可用。provider 行与凭据状态由 `model list --json` 统一产出，CLI、TUI、桌面设置页读同一份。

## 4 凭据

顺序：`$DSH_MIN_API_KEY` / provider 自己的环境变量（`DEEPSEEK_API_KEY`、`ANTHROPIC_API_KEY`、`HF_TOKEN`…）→ `$DSH_HOME/.credentials.yaml`（默认 `~/.dsh`）→ 项目 `.env` → `$DSH_HOME/.env`。

- `login` 只经 stdin 收 key，永不进 argv/日志；`doctor` 只报告 `configured|missing` 与来源。
- 联网 Search API 用 `web.deepseekApi.apiKeyEnv`（默认 `DEEPSEEK_API_KEY`）解析，与聊天 key 解耦。
- `config.json` 不含密钥（写入时拒绝 `apiKey`/`token`/`secret` 字段），文件 0600、目录 0700；密钥只落 `$DSH_HOME/.credentials.yaml`（0600，与 DSH 共用）。

## 5 扩展（插件位）

当前没有通用插件框架（manifest / 热插拔）——这是有意为之：唯一的扩展诉求是工具源与模型提供方，两者都已是注册表形态，改配置即可增删，不需要为不存在的外部生态付费。

| 机制 | 配置 | 说明 |
| --- | --- | --- |
| MCP stdio 服务 | `mcpServers.<name> = {command,args,env,cwd,toolCallTimeoutMs}` | 启动时握手发现工具；坏服务器降级不拖垮会话 |
| 命名 CLI 工具 | `cliTools.<name> = {command,args,description,readOnly,cwd}` | 不经 shell；`readOnly` 决定 plan 模式可见性 |
| 模型提供方 | `providers.<id> = {baseURL, api, models[], apiKeyEnv}` | 内置 23 家 + 自定义，`model provider set/rm/enable` 管理 |
| 联网提供方 | `web.searchProvider` / `web.fetchProvider` | `web/runtime.ts` 注册表，按配置选择 |

装配点：`src/cli/tool-wiring.ts` 负责把 web / MCP / CLI 三类源建成 `ToolSource`，再交给 `runtime/tool-runtime.ts`；内核不认识 `config.json`，只认端口（`runtime` 层的 import 由 `npm run check:imports` 强制）。

## 6 环境变量

| 变量 | 作用 |
| --- | --- |
| `DSH_MIN_HOME` | 配置目录（默认 `~/.dsh-min`） |
| `DSH_HOME` | 共享凭据目录（默认 `~/.dsh`） |
| `DSH_MIN_API_KEY` | 通用 key 覆盖 |
| `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` | 对应 provider 的 key |
| `DSH_MIN_PROVIDER` / `DSH_MIN_MODEL` / `DSH_MIN_BASE_URL` | 模型路由默认值 |
| `DSH_MIN_CONTEXT_WINDOW` / `DSH_MIN_MAX_TOKENS` / `DSH_MIN_REASONING` | 生成参数默认值 |
| `DSH_MIN_PERMISSION` | 本次启动的审批模式覆盖（不写回配置） |
| `DSH_MIN_SHELL` | 覆盖 `bash` 工具解释器（Windows 追加 `-Command`，其他平台 `-c`） |
| `DSH_MIN_GOAL_ROUNDS` / `DSH_MIN_GOAL_TOKENS` | 目标轮次 / 软令牌上限 |
| `DSH_MIN_GOAL_STALL_WARN_MIN` / `DSH_MIN_GOAL_STALL_ABORT_MIN` | 停滞提醒 / 中止分钟数；abort 必须大于 warn |
| `DSH_MIN_GOAL_STALLED_ROUNDS` | 连续无进展轮次上限 |

## 7 退出码

`0` 成功 · `2` 用法/配置 · `3` UNAVAILABLE · `4` BUSY · `5` 空回复 · `6` 取消 · `7` 超时 · `8` 协议 · `9` PROVIDER/AUTH/CONTEXT/TOOL/BUDGET/内部 · `10` 提问失败。

`BUDGET` 表示回合令牌预算在请求前耗尽（子代理的 `maxTokens`），映射 `9`；属于「可重试但应先缩小任务」的错误。回合本身没有步数上限，也不再因总耗时被 `--timeout` 中止。

`TOOL_OUTCOME_UNKNOWN`（已派发但结果未知）与 `TOOL_NOT_STARTED`（未派发）都映射 `9`；它们的区别只在错误码与回填文案，不会改变进程退出码。RPC 客户端应把两者当作可重试性不同的错误：前者仅在只读/幂等时才可安全重试。

## 8 可复制示例

```bash
# 安装与自检
npm install -g mini-agent
dsh-min doctor --json
dsh-min contract --json

# 日常
dsh-min -p "解释这个仓库的构建流程"
dsh-min -m deepseek/deepseek-v4-pro --permission acceptEdits
dsh-min -s 1a2b --save

# 大输出与任务表（模型可在回合内自动调用）
dsh-min -p "跑完整测试并把超过 1 万行的输出摘要给我" --permission allow
# spill 文件落在 $DSH_MIN_HOME/spill/session-<hash>/，通知里会给出完整路径
dsh-min -p "读取刚才那个 spill 文件的前 40 行，然后用 todo_write 列出剩余步骤"

# 模型与上下文
dsh-min model list
dsh-min model list --json | jq '.providers[] | {id, configured, source}'
dsh-min model set deepseek/deepseek-v4-pro
dsh-min context set 200000
dsh-min context reset

# 自定义 provider（第三方 / 自建 OpenAI 兼容端点）
dsh-min model provider set --id moonshot --base-url https://api.moonshot.cn/v1 --model kimi-k2,kimi-k2-turbo
echo "sk-..." | dsh-min login --provider moonshot
dsh-min model set moonshot/kimi-k2
dsh-min model provider rm --id moonshot      # 非置顶厂商可移除，仍在添加目录里
dsh-min model provider enable --id moonshot  # 恢复移除的内置厂商

# 账号：只是一个账号，不绑定模型，不登录也能用
echo "任意账号凭据" | dsh-min login --provider account

# 联网（默认服务端搜索 + 本地抓取）
dsh-min web status
dsh-min web search "DeepSeek Search API 文档"
dsh-min web fetch https://api-docs.deepseek.com/zh-cn/guides/search/
dsh-min web set --search-provider deepseek-search-api --count 5
dsh-min web search "今天的汇率" --json

# 余额（只按已配置的 API 凭据查厂商账单接口）
dsh-min balance
dsh-min balance --json
dsh-min balance --provider deepseek --json

# 图片输入与六项设置
dsh-min model modalities text,image      # 声明当前路由能看图（重开会话生效）
dsh-min settings show --json
dsh-min settings set fontSize 16
dsh-min settings set enabled true        # 子 Agent 工具总开关；重开会话生效
dsh-min settings set maxConcurrent 2

# 长期目标（只在显式 /goal 后创建；默认 200 轮，令牌 1B 只提醒）
dsh-min                              # 进入 TUI 后：/goal 完成 P30 并跑通 CI
# 同一命令也可经 RPC：{"id":1,"method":"goal","params":{"input":"完成 P30 并跑通 CI"}}
# 查看 / 暂停 / 恢复 / 清除：/goal、/goal pause、/goal resume、/goal clear
# 跑满 200 轮或连续 3 轮无进展会 blocked；不会自动重试，需 /goal resume 或 clear

# 子 Agent / 记忆 / 跨会话（模型在回合内按需调用）
dsh-min -p "把这个仓库的 CI 失败原因拆成两个子任务并行调查" --permission acceptEdits
# 子 Agent 的预算与保留量在 config.json 的 ui.subagent 里（见 §3），改完重开会话：
#   concurrency=2  permission=ask  maxBackground=4  retentionDays=7
dsh-min -p "记住：这个项目只用 pnpm，构建前先跑 npm run check"
dsh-min -p "把上一个会话里关于 CI 的结论引用过来"
# 凭据
echo "sk-..." | dsh-min login --provider deepseek
dsh-min whoami --json

# 脚本化
dsh-min -p "总结 docs/SPEC-P6.md" --mode json | jq -r 'select(.type=="text") | .text'
```

## 9 权限模式

| 模式 | 可见工具 | 写操作 |
| --- | --- | --- |
| `plan` | `read`、`web_search`、`web_fetch`、`exit_plan_mode` | 禁止，先出计划等批准 |
| `ask` | 全部（除 `exit_plan_mode`） | 每次审批 |
| `acceptEdits` | 全部 | 写/改预批准，shell 仍审批 |
| `allow` | 全部 | 全部放行（等同 `--yolo`） |
| `deny` | `read`、`web_search`、`web_fetch`（**无** `exit_plan_mode`） | 全部拒绝 |

`deny` 已弃用，0.6 移除：它不是 `plan` 的别名——`plan` 多给 `exit_plan_mode`，可以在只读状态下提交计划申请批准；`deny` 连这个入口也没有。现在的兼容行为是「照常生效 + 一条 stderr 提示」：`deny` 模式已弃用，将在 0.6 移除；请改用 plan。提示只写 stderr，`--json` / RPC 的 stdout 不受污染。

### 9.1 权限是设置，不是会话标志

`/permission <mode>`、Shift+Tab 循环、桌面的权限分段控件最终都调用同一条路径，并**写回 `config.json`**：

```json
{ "permission": "allow" }
```

因此选一次 `allow`（完全允许，对齐 DSH 的完全访问）之后，重启 CLI、桌面、新会话都保持该模式；`--permission` / `DSH_MIN_PERMISSION` / `--yolo` 只作为本次启动的覆盖值，不会改动配置文件。

**回合内即时生效**：权限不是回合开始时的快照。每次工具调用前都会重新读一次当前模式——
`plan` 下 `exit_plan_mode` 获批后，同一回合的下一步就能写文件；回合中途把 `allow` 降回 `plan`，
下一次调用立即被 `PERMISSION` 拒绝，不需要等回合结束或重开会话。`TurnContext.permission` 只记录
回合开始时的值，用于归因，不参与执行判定。

## 10 Shell 方言（bash 工具）

`bash` 工具不再交给 `cmd.exe`，平台决定解释器：

| 平台 | 解释器 | 说明 |
| --- | --- | --- |
| Windows | PowerShell 7（`pwsh.exe`，存在时）→ `powershell.exe` | 以 `-NoLogo -NoProfile -NonInteractive -Command <cmd>` 执行；模型提示词会说明用 `Get-ChildItem`/`Get-Content` 等 cmdlet |
| Linux / macOS | `/bin/sh -c` | 保持 POSIX 语义 |
| 任意 | `$DSH_MIN_SHELL` | 显式覆盖解释器；Windows 追加 `-Command`，其他平台追加 `-c` |

Windows 上 `ls -la`、`rm -rf` 这类 POSIX 写法本来就不成立；换成 PowerShell 方言后 `dir`、`ls`、`Get-ChildItem` 都可用，模型也不会再因为 `cmd.exe` 报 `'ls' is not recognized` 而反复重试。

## 11 失败回合的留痕

回合中途失败（上游 5xx、超时、取消、工具事件异常）时：

1. `runLoop` 先把每个没有结果的 `tool_call` 补成 `ERROR <code>: <message>` 的 tool 消息，保证历史永远满足 provider 契约；
2. `runTurn`（`src/runtime/turn.ts`）把本轮已产生的消息追加到 `~/.dsh-min/sessions/<id>.jsonl`，并追加一行 `{"type":"turn-error","turnId","code","message","at"}`；TUI、print、RPC 走的是同一个回合内核，不再各写一份；
3. 下一轮 `prompt` 直接在修复后的历史上继续，不再出现 `An assistant message with 'tool_calls' must be followed by tool messages` 的 400。

定位历史故障：`grep '"type":"turn-error"' ~/.dsh-min/sessions/*.jsonl`。

## 12 余额查询（balance）

`balance` 只读厂商账单接口，凭据走与模型相同的解析链（env → `$DSH_HOME/.credentials.yaml` → `.env`），请求头 `Authorization: Bearer`，输出里不出现 key。

| 厂商 | 端点 | 说明 |
| --- | --- | --- |
| DeepSeek | `GET /user/balance` | 充值余额 + 赠金余额 |
| OpenRouter | `GET /api/v1/credits` | 需要 Management key；剩余 = total_credits − total_usage |
| Kimi | `GET /v1/users/me/balance` | available / voucher / cash |
| SiliconFlow | `GET /v1/user/info` | totalBalance / chargeBalance |

其它厂商或套餐没有公开接口时返回 `unsupported`，不伪造 0 余额。桌面「设置 → 余额」读同一份 `balance --json`；DSH 的账号余额走 Platform 登录（`x-dsh-auth-token`），与 API key 不是同一条链路，不能复用。

