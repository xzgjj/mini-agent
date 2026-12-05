# mini-agent



## 项目说明



- 一个最小mini的终端 Agent：多参考pi和deepseek harness 功能和架构设计 以及进过多轮试验；

目前对于多轮使用大项目推进的管理和能力尚且不足但日常使用大致没有问题；



##  功能一览

- **一个循环，四种入口**：交互 TUI（terminal UI）、单回合 `-p`、NDJSON 事件流（json）、RPC 协议共用同一套 Agent 循环（agent loop）与会话存储，只是输出形态不同。
- **开箱即用的工具面（tool surface）**：内置 `read` / `write` / `edit` / `bash`，外加 `web_search` / `web_fetch`；所有路径锁在工作目录内，越界 `..` 直接拒绝，文件读写有行数与字节上限。
- **联网默认开启**：搜索走 DeepSeek 原生 Anthropic Messages（多查询并行、按 URL 去重合并），抓取走本地 HTTP（拒绝私网/回环、逐跳校验重定向）；外部内容一律标注为不可信并要求引用来源。
- **工具源可扩展（tool source）**：MCP stdio 服务与命名 CLI 工具在 `config.json` 注册，模型侧名字为 `mcp__<server>__<tool>` 与 `cli__<name>`；CLI 参数按 argv 传递、不经 shell，坏掉的 MCP 服务降级而不拖垮会话。
- **五档权限（permission）**：`ask` / `acceptEdits` / `plan` / `allow` / `deny`，Shift+Tab 循环与 `/permission` 都写回配置；`plan` 模式只暴露只读工具，用 `exit_plan_mode` 完成计划批准后才放开写操作。
- **回合可靠**：1 200 000 ms 看门狗、工具失败以 tool 结果回填、同名同参连续第 5 次熔断、单回合 64 步上限；中途中断会补齐孤儿 tool_call 并落一行 `turn-error`，下一轮不会撞 provider 的 400。
- **长会话可压缩（compaction）**：按 CJK/ASCII 估算 token，接近窗口 90% 自动摘要，也可 `/compact` 手动触发；摘要作为检查点（checkpoint）写入会话日志，恢复时按“摘要 + 检查点之后的消息”重建上下文。
- **会话就是文件**：`~/.dsh-min/sessions/<id>.jsonl` 追加写，前缀唯一匹配续聊，标题取首条用户消息；崩溃只丢最后半行，失败回合留痕可查。
- **模型与端点可换**：OpenAI 兼容 provider，默认 `deepseek/deepseek-flash`（1M 上下文 / 256K 输出 / `max` 推理），支持自定义 provider 与 `--base-url`，上下文与输出上限按“设置取小、模型上限收窄”生效。
- **凭据与 DSH 共用**：复用 `$DSH_HOME/.credentials.yaml`，`login` 只从 stdin 收 key，`doctor` 只报状态与来源；环境变量始终最高优先。
- **终端体验（TUI）**：全屏界面、状态栏、`@` 文件补全、`/` 命令面板、逐次审批卡片；回答按 ANSI Markdown 渲染，标题/列表/表格/代码块不再吐原文，折行按显示宽度计算（CJK 记 2 列）。
- **桌面端是同一只 Agent 的窗口**：Electron 壳不实现第二套逻辑，经 RPC 复用 CLI；每个会话一个子进程，生成中切会话不打断后台回合；回答完整 Markdown、回合过程卡、右缘回合导航、复制到系统剪贴板。
- **可安装、可分发**：`install.ps1` / `install.sh` 免管理员安装，`build.mjs` 产出 `dist/` 与 zip，启动器只依赖系统 `csc.exe`；包为 `private`，可 `npm pack` 后本地全局安装。
- **工程护栏**：node:test 四层 + vitest 历史层、契约测试（错误码/事件/上限）、strip-only 语法检查、diff/guard 预算、文档策略，统一由 `npm run ci` 收口。

## 安装



### 源码安装（Windows，推荐）

```powershell
cd D:\ai_my_project\mini-agent
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1
```

装到 `%LOCALAPPDATA%\dsh-min`，生成 `dsh-min.cmd` 与 `dsh-min.exe`，并把该目录加入**用户** PATH（不碰机器 PATH，不需管理员）。

### 源码安装（Linux / macOS）

```sh
cd mini-agent
sh scripts/install.sh
```

装到 `~/.local/share/dsh-min`，wrapper 在 `~/.local/bin/dsh-min`；PATH 未包含时脚本会打印一行 `export PATH=...`。

### 便携构建（不安装，直接跑 exe）

```powershell
node scripts/build.mjs
.\dist\dsh-min.exe version
```

`scripts/build.mjs` 产出 `dist/`（payload + `dsh-min.exe`）和 `release/dsh-min-<版本>-<平台>-<架构>.zip`。启动器用系统自带 `csc.exe` 编译，不依赖 .NET SDK。



###  npm 本地全局安装

```powershell
npm i -g .
dsh-min --version
```

包当前为 `private: true`，不发布公共 registry；如需分发 tarball：`npm pack` 后 `npm i -g ./mini-agent-0.4.0.tgz`。



### 卸载

```powershell
pwsh -File scripts\install.ps1 -Uninstall

sh scripts/install.sh --uninstall
```





## 桌面版 mini-agent

为方便下载使用推出终端版本

`desktop/` 是 Electron + node-pty + xterm.js 的窗口壳：终端里仍运行同一个 `dsh-min`。产品显示名为 **mini-agent**，CLI 命令仍是 `dsh-min`。是很多市面上常见的终端一致方便上手即用

```powershell
cd desktop
npm install
npm start          # 开发
npm run dist       # NSIS 安装器 + portable（需镜像变量，见 desktop/README.md）
```

产物在 `release/`：`win-unpacked/`、`mini-agent-0.4.0-x64-setup.exe`、`mini-agent-0.4.0-x64-portable.exe`。安装包未签名，内置 Node 运行时；界面白底、按钮极淡蓝，对话页跟随系统浅/深色。



## 上手

```powershell
dsh-min login                 # 写入 DSH 共用凭据（$DSH_HOME/.credentials.yaml）
dsh-min doctor                # 环境诊断（不打印密钥）
dsh-min                        # 全屏 TUI
dsh-min -p "解释 src/runtime/loop.ts"
dsh-min -p "..." --mode json   # NDJSON 事件流
dsh-min --mode rpc             # stdin/stdout 协议，供编辑器/脚本接入
```

已有 DSH 登录的用户可以跳过 `login`：`DEEPSEEK_API_KEY` 会从 `~/.dsh/.credentials.yaml` 直接复用。环境变量始终优先。



## 工作模式

| 模式 | 触发 | 输出 | 用途 |
| --- | --- | --- | --- |
| interactive | 无参数（TTY） | 回滚区消息 + 底部状态栏/输入 | 日常使用 |
| print | `-p/--print "<text>"` | 纯文本到 stdout，工具轨迹到 stderr | 管道、脚本 |
| json | `-p ... --mode json` | 每行一个 JSON 事件，末尾 `{"type":"result"}` | 程序消费 |
| rpc | `--mode rpc` | NDJSON 请求/响应 + `event` 通知 | 编辑器集成 |

非 TTY 环境不会假装能开 TUI：直接返回用法错误 2，提示改用 `-p` 或 `--mode rpc`。

TUI 与桌面端共用同一套输入规则：行首或空白后输入 `@` 打开当前工作区的直接子项，
含空格路径用 `@"..."` 插入；输入以 `/` 开头且未含空格时打开命令面板，`Tab` 补全、
方向键选择、`Esc` 关闭。桌面端 `/` 面板执行 `/help`、`/new`、`/model`、`/permission`、
`/compact`、`/trace`、`/tools`、`/exit`。



## 命令表

| 命令 | 作用 |
| --- | --- |
| `dsh-min` | 交互模式（TUI）；`--no-tui` 回退行式 REPL |
| `-p, --print <text>` | 单回合 |
| `--mode interactive\|json\|rpc` | 模式选择 |
| `sessions [list\|show\|rm\|new]` | 会话浏览与删除 |
| `model [show\|list\|set]` | 模型/端点/输出/推理 |
| `context [show\|set\|reset]` | 手动上下文上限 |
| `tools [--json]` | 工具源、健康状态与权限投影 |
| `login / logout / whoami` | 凭据（DSH 共用） |
| `doctor [--json]` | Node、配置、凭据来源、会话数、git |
| `update [--check]` | 升级指引 |
| `contract [--json]` | 闭集合契约（错误码/事件/上限） |
| `demo` / `ask` / `run` | 既有桥命令，行为不变 |



## 关键参数

| 参数 | 默认 | 来源 |
| --- | --- | --- |
| `--model` | `deepseek/deepseek-flash` | provider preset / `model set` |
| `--base-url` | `https://api.deepseek.com` | provider preset |
| `--permission` | `ask` | `ask`/`acceptEdits`/`plan`/`allow`/`deny`（也接受 `default`、`bypassPermissions` 别名） |
| `--yolo` | 关 | 等同 `--permission allow`（bypass） |
| `--timeout` | `1200000` ms | DSH 回合看门狗 `1_200_000` |
| 上下文窗口 | 1M（min(设置, 模型上限)） | `contextWindow` / `DSH_MIN_CONTEXT_WINDOW` |
| 输出上限 | 256K（min(设置, 模型上限)） | `maxTokens` / `DSH_MIN_MAX_TOKENS` |
| 推理档位 | `max` | `reasoningEffort` / `DSH_MIN_REASONING` |
| 流空闲超时 | `300000` ms | DSH stream-idle |
| 凭据写锁 | `2000` ms | DSH credential store |

联网搜索默认开启 `web_search` / `web_fetch`：搜索走 DeepSeek 原生 Anthropic Messages
（`DEEPSEEK_SEARCH_BASE_URL`，默认 `https://api.deepseek.com/anthropic/v1`；模型
`DSH_MIN_SEARCH_MODEL`，默认 `deepseek-v4-flash`），`web_fetch` 拒绝私网/回环并逐跳校验重定向。
回合循环上限 64 步；同名同参数工具连续第 5 次中止并回填 `ERROR LOOP`。
`dsh-min tools` 查看各源健康状态。

MCP（首版 stdio）与命名 CLI 工具都在 `config.json` 配置，模型侧名字分别为
`mcp__<server>__<tool>` 与 `cli__<name>`：

```json
{
  "mcpServers": { "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] } },
  "cliTools": { "gh": { "command": "gh", "args": ["pr", "list"], "description": "List PRs", "readOnly": true } }
}
```

CLI 工具参数按 argv 传递、不经过 shell；未标记 `readOnly` 的 CLI/MCP 工具在非 `allow` 模式需要审批。

更多数值（read 2000 行 / 2000 字符 / 50 KiB、bash 120 s 默认、600 s 上限、50 KiB 输出）在 `docs/SPEC-P1.md` 的配置表逐项标注来源。



## 架构

```
bin/dsh-min.mjs                  # 唯一可执行入口：argv → cli/main，退出码归 main
src/cli/                         # 入口层
  main.ts                        #   四模式路由、管理命令、统一错误映射与退出码
  args.ts / context.ts           #   参数解析；每次调用的装配（配置/provider/store/工具面/系统提示）
  print.ts / repl.ts / rpc.ts    #   单回合、行式 REPL、NDJSON-RPC（桌面端走这条）
  commands.ts / auth.ts          #   sessions、model、context、tools、web、doctor…
  legacy.ts                      #   demo/ask/run 桥命令，转发给原桥
src/runtime/                     # Agent 内核（不依赖 CLI/TUI）
  loop.ts                        #   模型步 → 工具调用 → 工具结果 → 下一模型步；看门狗/步数/重复熔断
  provider.ts / sse.ts           #   OpenAI 兼容流式 provider 与 SSE 解析
  tool-runtime.ts                #   统一工具面：builtin | web | mcp | cli 四类源，按权限投影
  tools.ts / permissions.ts      #   read/write/edit/bash/exit_plan_mode；审批矩阵（纯函数）
  compact.ts / checkpoint.ts     #   上下文压缩、摘要检查点与恢复视图
  store.ts / transcript.ts       #   追加式 JSONL 会话；孤儿 tool_call 收尾
src/web/                         # web_search / web_fetch 工具源（搜索 API + 本地抓取）
src/mcp/                         # MCP stdio 客户端与工具源
src/settings/                    # 配置优先级合并、凭据、模型目录
src/tui/                         # 零依赖全屏交互：app / render / markdown / completion / keys / width
src/agent.ts / contract.ts / events.ts  # 原 DSH 桥实现（runTurn/cancelTurn/事件解码），保持不动
desktop/                         # Electron 窗口壳：renderer → IPC → session-pool → 每会话一个 RPC 子进程
launcher/ scripts/               # 薄启动器、安装、构建与 CI 脚本
```

数据流只有一条：

```
bin → cli/main → cli/context
      ├ settings/config + credentials         模型路由、凭据、权限默认值
      ├ web/runtime + mcp/source + cli-source → createToolRuntime（四类工具源）
      └ runtime/loop
           provider.stream        流式文本/推理增量
           tool-runtime.execute   按当前权限过滤后的工具调用
           store.append / compact  JSONL 落盘与摘要检查点
      ↑ LoopEvent 由 tui/app 与 cli/rpc 消费；desktop 经 RPC 复用同一条链路
```

- 只有 `runtime/loop.ts` 一个循环：TUI、print/json、RPC、桌面端都是它的视图，没人实现第二套 Agent。
- `runtime` 不反向依赖 CLI/TUI；四种入口通过 `cli/context.ts` 共用装配，不会在模型解析或工具接线上漂移。
- 工具只有 `tool-runtime.ts` 一个调度点，新增能力以“工具源”接入，不往循环里加分支。
- 桥（`src/agent.ts`、`contract.ts`、`events.ts`…）独立于新运行时，`legacy.ts` 只做转发，不被改动。



## 开发与 CI

```powershell
npm ci
npm run ci        # 总闸门：docs → typecheck → strip 导入 → lint → knip → 注册表 → 测试 → diff/guard → 契约
npm run test:unit
npm run test:integration
npm run test:e2e
npm run build
```

- `npm test` 覆盖 node:test 四层 + vitest 历史层。
- `scripts/check-strip.mjs` 专门拦截 `tsc` 接受、但 Node strip-only 拒绝的语法（参数属性、enum 等）。
- `docs/` 只有 `testing.md` 与 `CI.md` 入库；其余文档（含本任务的 5 份 SPEC 与 CLI 契约）留在本地，规则由 `scripts/docs-policy.mjs` 双向校验。

