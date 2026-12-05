# CLI 参考（dsh-min）

> 本文件只留档，不入库。命令的唯一事实来源是 `src/cli/main.ts` 的 `HELP` 与 `src/cli/commands.ts`。

## 1 入口模式

| 入口 | 触发方式 | 用途 |
| --- | --- | --- |
| 交互 TUI | `dsh-min`（无参数、stdin 是 TTY） | 默认会话界面，`/` 命令、`@` 补全、审批卡片 |
| 纯行交互 | `dsh-min --no-tui` | 无光标控制的终端，可管道输入 |
| 单回合打印 | `dsh-min -p "<文本>"` | 脚本化一次问答 |
| NDJSON 事件流 | `dsh-min -p "<文本>" --mode json` | 逐事件消费（`turn-start`/`text`/`tool-call`/`turn-end`…） |
| RPC | `dsh-min --mode rpc` | stdin/stdout NDJSON 协议，供宿主嵌入 |
| 桥命令 | `demo` / `ask` / `run` | 既有协议，行为不变 |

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
| `--permission ask\|acceptEdits\|plan\|allow\|deny` | 工具审批模式 |
| `--yolo` | 等同 `--permission allow` |
| `-s, --session <id>` | 继续会话（前缀唯一匹配） |
| `--save` | 保存本次会话 |
| `--cwd <路径>` | 工作目录 |
| `--timeout <毫秒>` | 回合看门狗（默认 1 200 000） |

管理命令：

| 命令 | 语法 | 说明 |
| --- | --- | --- |
| `sessions` | `sessions [list\|show <id>\|rm <id>\|new] [--json]` | 会话列表/轨迹/删除/新建 |
| `model` | `model [show\|list\|set <provider/model>\|provider <set\|rm>] [--json]` | 当前模型、目录与检测、切换、自定义 provider |
| `context` | `context [show\|set <tokens>\|reset] [--json]` | 手动上下文上限 |
| `tools` | `tools [--json]` | 工具源、健康状态、各权限可见工具 |
| `web` | `web [status\|search <query>\|fetch <url>\|set] [--json]` | 联网提供方、检索、抓取、改配置 |
| `login` / `logout` / `whoami` | `login --provider <名字>`（key 走 stdin） | 共享 DSH 凭据文件 |
| `doctor` | `doctor [--json]` | 环境诊断，永不打印密钥 |
| `update` | `update [--check]` | 升级指引 |
| `contract` | `contract [--json]` | 错误码/事件闭集合 |
| `help` / `version` | — | 帮助与版本 |

`model provider set` 参数：`--id <provider>`（`^[a-z][a-z0-9-]{1,30}$`，内置 id 拒绝重定义）、`--base-url <绝对 URL>`、`--model <id>[,<id>…]`，可选 `--label`、`--api-key-env`、`--api <openai-completions|anthropic-messages>`（默认 OpenAI 兼容）。写进 `config.json` 的 `providers.<id>`。

`model provider rm --id <provider>`：置顶的 `deepseek` 拒绝删除；其它内置厂商写 `providers.<id> = { disabled: true }`，从模型页与 `modelChoices` 消失，但仍长期留在「添加模型提供商」目录里；自定义厂商直接删条目；删的是当前选中时回落到 `deepseek`。`model provider enable --id <provider>` 恢复被移除的内置厂商（删除那条 `disabled` 记录），加回后再配 key 即可用。密钥不走 argv，仍用 `login`；provider 条目里出现 `apiKey`/`token`/`secret` 之类字段会被拒绝写入。

`model list --json` 输出检测状态（桌面设置页同源）：`current`（provider/model/modelLabel/baseUrl/contextWindow/contextWindowLimit/maxTokens/reasoning）+ `providers[]`（id/label/apiKeyEnv/api/baseURL/configured/source/writable/custom/current/disabled/models[]），凭据只报状态与来源，不出现明文。

`web set` 参数：`--search-provider <id>`、`--fetch-provider <id>`、`--search-max-results <n>`、`--count <n>`（API 结果数 1–50）、`--base-url <URL>`。写入 `config.json` 的 `web.*`，与 DSH 同名同义。

回合账本：每回合结束会向会话 JSONL 追加一行 `{"type":"turn-stats","stats":{...}}`（轮次、步、工具、四桶 usage、计时）。`sessions show` 保持纯文本；需要账本的程序走 RPC：`initialize` / `session.load` / `session.trace` 都返回 `turns`，流式期间还会收到 `turn-stats` 事件（步结束为部分快照 `final:false`，回合结束为终稿）。没有 usage 的回合如实留空，不估算。

## 3 配置加载

优先级（低 → 高）：内置默认 → `$DSH_MIN_HOME/config.json` → 环境变量 → 命令行 flag。

`$DSH_MIN_HOME` 默认 `~/.dsh-min`；`config.json` 由 `writeAtomic` 写入（temp + rename，0600），首次写入自动建目录。

```json
{
  "model": { "provider": "deepseek", "model": "deepseek-flash", "baseUrl": "https://api.deepseek.com" },
  "permission": "ask",
  "contextWindow": 1000000,
  "maxTokens": 256000,
  "reasoningEffort": "max",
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

模型目录：内置 23 家厂商（`src/settings/providers.ts`，对齐 DSH 的 pi-ai 目录）：DeepSeek、OpenAI、Anthropic、Google Gemini、Moonshot AI（国际/国内）、Z.AI（含 Coding CN）、MiniMax（国际/国内）、xAI、Groq、Mistral、Together、OpenRouter、NVIDIA、Cerebras、Hugging Face Router、Ant Ling、Fireworks、小米 MiMo、Qwen Token Plan（国际/国内）。每条带自己的 `apiKeyEnv`、`baseURL`、模型上限与协议（`openai-completions` 或 `anthropic-messages`）；`providers.<id>` 合并成同一个 resolved 目录；未知模型保留配置上限，`min(配置, 模型上限)` 生效。需要云端 IAM / 部署 id / OAuth 应用的厂商（Bedrock、Vertex、Azure OpenAI、Codex、Copilot、Cloudflare 账号路由）未列入——没有对应鉴权流程就不在设置页里假装可用。provider 行与凭据状态由 `model list --json` 统一产出，CLI、TUI、桌面设置页读同一份。

## 4 凭据

顺序：`$DSH_MIN_API_KEY` / provider 自己的环境变量（`DEEPSEEK_API_KEY`、`ANTHROPIC_API_KEY`、`HF_TOKEN`…）→ `$DSH_HOME/.credentials.yaml`（默认 `~/.dsh`）→ 项目 `.env` → `$DSH_HOME/.env`。

- `login` 只经 stdin 收 key，永不进 argv/日志；`doctor` 只报告 `configured|missing` 与来源。
- 联网 Search API 用 `web.deepseekApi.apiKeyEnv`（默认 `DEEPSEEK_API_KEY`）解析，与聊天 key 解耦。
- `config.json` 不含密钥（写入时拒绝 `apiKey`/`token`/`secret` 字段），文件 0600、目录 0700；密钥只落 `$DSH_HOME/.credentials.yaml`（0600，与 DSH 共用）。

## 5 扩展（插件位）

| 机制 | 配置 | 说明 |
| --- | --- | --- |
| MCP stdio 服务 | `mcpServers.<name> = {command,args,env,cwd,toolCallTimeoutMs}` | 启动时握手发现工具；坏服务器降级不拖垮会话 |
| 命名 CLI 工具 | `cliTools.<name> = {command,args,description,readOnly,cwd}` | 不经 shell；`readOnly` 决定 plan 模式可见性 |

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

## 7 退出码

`0` 成功 · `2` 用法/配置 · `3` UNAVAILABLE · `4` BUSY · `5` 空回复 · `6` 取消 · `7` 超时 · `8` 协议 · `9` PROVIDER/AUTH/内部 · `10` 提问失败。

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
| `deny` | 只读 | 全部拒绝 |
| `deny` | 只读 | 全部拒绝 |

### 9.1 权限是设置，不是会话标志

`/permission <mode>`、Shift+Tab 循环、桌面的权限分段控件最终都调用同一条路径，并**写回 `config.json`**：

```json
{ "permission": "allow" }
```

因此选一次 `allow`（完全允许，对齐 DSH 的完全访问）之后，重启 CLI、桌面、新会话都保持该模式；`--permission` / `DSH_MIN_PERMISSION` / `--yolo` 只作为本次启动的覆盖值，不会改动配置文件。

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
2. RPC 把本轮已产生的消息追加到 `~/.dsh-min/sessions/<id>.jsonl`，并追加一行 `{"type":"turn-error","turnId","code","message","at"}`；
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
