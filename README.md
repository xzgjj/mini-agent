# mini-agent

**中文** | [English](README.en.md)



## 项目说明



- 一个最小mini的终端 Agent：多参考pi和deepseek harness 功能和架构设计 以及进过多轮试验；

目前对于多轮使用，大项目推进的管理和能力尚且不足，软件细节和成熟agent尚有差距但日常使用没有问题；可作为备用选择



##  功能一览



参考多种agent功能设计，满足对话和项目进行，终端与tui两种形式，但模型设计循环 编排等等深度内容还需要打磨；终端功能和成熟agent还有差距；

- **开箱即用**：内置 `read` / `write` / `edit` / `todo_write` / `bash`，外加 `web_search` / `web_fetch`；所有路径锁在工作目录内，越界 `..` 直接拒绝，`read` 单次最多 51,200 字节、2,000 行、每行 2,000 字符。
- **联网默认开启**：搜索走 DeepSeek 原生 Anthropic Messages（多查询并行、按 URL 去重合并），抓取走本地 HTTP（拒绝私网/回环、逐跳校验重定向）；外部内容一律标注为不可信并要求引用来源。
- **工具源可扩展（tool source）**：MCP stdio 服务与命名 CLI 工具在 `config.json` 注册，模型侧名字为 `mcp__<server>__<tool>` 与 `cli__<name>`；CLI 参数按 argv 传递、不经 shell，坏掉的 MCP 服务降级而不拖垮会话。
- **回合可靠**：1 200 000 ms 看门狗、工具失败以 tool 结果回填、精确重复第 3/5 次只提醒、第 8 次同结果/副作用才熔断、单回合 64 步上限；中断时区分 `TOOL_OUTCOME_UNKNOWN` 与 `TOOL_NOT_STARTED` 并补齐孤儿 tool_call，下一轮不会撞 provider 的 400。
- **长会话可压缩（compaction）**：按 CJK/ASCII 估算 token，达到窗口 80% 先无模型修剪超大工具结果，仍超阈值才生成结构化摘要并保留最近 16% 尾部；摘要作为检查点写入会话日志，恢复时按“摘要 + 保留尾部 + 检查点之后的消息”重建上下文。
- **图像输入**：`read_image` 与桌面附件走同一条六步管线（magic 嗅探 → sha256 内容寻址 → 单图/张数/20 MiB 三档预算 → 能力门占位 → provider 装配）；只有 `model.inputModalities` 声明 `image` 才真正发送像素，否则回固定占位文本。
- **子 Agent**：`subagent` 工具在独立消息数组与独立工具面里跑一次性子任务，父级冻结深度/权限/白名单/预算；父中断级联子中断，结果只以一条 tool 消息回填。默认关闭，用 `settings set enabled true` 打开。
- **记忆与跨会话**：项目层与私有层 JSONL 记忆（去重、锁内追加、坏行跳过），系统提示只注入最多 5 条/4,000 字；`reference_session` 只读回放另一会话的 8,000 字快照。
- **桌面资源视图**：文本/图片/Markdown/HTML 统一 tab，viewer 按 priority→detect→扩展名派发；读路径 realpath 钉根，HTML 走无 `allow-same-origin` 的 sandbox。
- **终端体验（TUI）**：全屏界面、状态栏、`@` 文件补全、`/` 命令面板、逐次审批卡片；回答按 ANSI Markdown 渲染，标题/列表/表格/代码块不再吐原文，折行按显示宽度计算（CJK 记 2 列）。





## 安装

### 构建桌面版（Windows x64）

目前安装包本地自行构建 ，可以让agent帮助安装 ，需要 Node.js >= 22.19 与 git：

```powershell
git clone https://github.com/xzgjj/mini-agent.git
cd mini-agent
npm ci
cd desktop
npm ci
npm run dist
```

`npm run dist` 先跑 `prepare-node.mjs` 准备内置 Node 运行时，再调 electron-builder，产物落在仓库根的 `release/`：`mini-agent-<版本>-x64-setup.exe`（NSIS 安装器）与 `mini-agent-<版本>-x64-portable.exe`（免安装便携版）。首次构建要下载 Electron 与 Node 运行时，约 100 MB。

安装包未签名，首次运行会被 SmartScreen 拦一次；介意的话选便携版，解压即用。

### 源码安装（Windows）

需要 Node.js >= 22.19 与 git：

```powershell
git clone https://github.com/xzgjj/mini-agent.git
cd mini-agent
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1
```

脚本把 `bin/`、`src/` 与 `package.json` 复制到 `%LOCALAPPDATA%\dsh-min`，生成 `dsh-min.cmd` 与 `dsh-min.exe`，并把该目录加入**用户** PATH（不碰机器 PATH，不需管理员）。装完 clone 目录可以删；升级时重新 clone 再跑一遍。

### 源码安装（Linux / macOS）

需要 Node.js >= 22.19 与 git：

```sh
git clone https://github.com/xzgjj/mini-agent.git
cd mini-agent
sh scripts/install.sh
```

装到 `~/.local/share/dsh-min`，wrapper 在 `~/.local/bin/dsh-min`；PATH 未包含时脚本会打印一行 `export PATH=...`。

### 便携构建（不安装 CLI）

```powershell
git clone https://github.com/xzgjj/mini-agent.git
cd mini-agent
node scripts/build.mjs
.\dist\dsh-min.exe version
```

产出 `dist/`（payload + `dsh-min.exe`）和 `release/dsh-min-<版本>-<平台>-<架构>.zip`（Windows 上是 `dsh-min-0.5.0-win32-x64.zip`）。启动器用系统自带 `csc.exe` 编译，不依赖 .NET SDK；没有 `csc.exe` 时跳过启动器，改用 `node dist\bin\dsh-min.mjs`。

### npm 安装（只有本地目录可行）

公共 registry 上没有这个包（`private: true`，`npm i -g mini-agent` 返回 404）；从 git 或 tarball 安装会落在 `node_modules` 下，而 Node 拒绝在 `node_modules` 里做类型剥离（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），命令起不来。可用的只有本地目录安装——npm 走符号链接，路径不在 `node_modules` 里：

```powershell
git clone https://github.com/xzgjj/mini-agent.git
cd mini-agent
npm i -g .
dsh-min --version
```

### 卸载

```powershell
# 源码安装（在 clone 目录里执行）
pwsh -File scripts\install.ps1 -Uninstall

# npm 全局安装
npm uninstall -g mini-agent
```

```sh
# Linux / macOS（在 clone 目录里执行）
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

产物落在 `release/`，只有两个交付件：`mini-agent-0.5.0-x64-setup.exe`（NSIS 安装器）与 `mini-agent-0.5.0-x64-portable.exe`（免安装便携版）。构建末尾会自动跑 `clean-dist.mjs`，把 `win-unpacked/`、`builder-debug.yml`、`*.blockmap` 这些中间产物删掉；如果目录被正在运行的程序占用，会告警跳过，关掉应用后跑 `npm run dist:clean` 补清。安装包未签名，内置 Node 运行时；界面白底、按钮极淡蓝，对话页跟随系统浅/深色。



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
| `balance [--json]` | 余额：按 API 凭据查 DeepSeek / OpenRouter / Kimi |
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
| `--permission` | `ask` | `ask`/`acceptEdits`/`plan`/`allow`/`deny`（`deny` 已弃用，0.6 移除，改用 `plan`；也接受 `default`、`bypassPermissions` 别名） |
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
回合循环上限 64 步；精确重复调用第 3/5 次注入提醒，第 8 次同结果只读或副作用调用中止并回填 `ERROR LOOP`。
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

更多数值（read 2,000 行 / 2,000 字符 / 51,200 字节、bash 120 s 默认 / 600 s 上限 / 4 MiB 捕获、spill 12,500 估算 token、压缩 80% / 16%）在 `docs/SPEC-P20.md` 与 `docs/CLI.md` 的机制表逐项标注来源。



## 架构



- **单向分层架构**

| 层次       | 主要模块                                                     | 职责与实现                                                   |
| ---------- | ------------------------------------------------------------ | ------------------------------------------------------------ |
| 基础词汇   | `runtime/types.ts`、`errors.ts`、`permissions.ts`、`limits.ts` | 定义消息、权限、错误码和运行限制，供其他模块共同使用。       |
| Agent 内核 | `runtime/turn.ts`、`loop.ts`、`transcript.ts`、`compact.ts`、`turn-stats.ts` | `runTurn()` 管理一次用户回合；`runLoop()` 推进模型与工具步骤；转录本规则、上下文压缩、统计和失败收尾也集中在运行时。 |
| 能力与适配 | `runtime/factory.ts`、`tool-runtime.ts`、`web/`、`mcp/`      | 模型协议由 `ChatProvider` 适配；工具由 `ToolRuntime` 汇总不同来源；Web 和 MCP 提供各自的实现。 |
| 配置与会话 | `settings/`、`runtime/repository.ts`、`store.ts`、`spill*.ts` | 解析模型、凭据和权限配置；会话通过 `SessionRepository` 读写，默认实现以 JSONL 追加消息、统计、错误和压缩检查点；大型工具结果可以外置保存。 |
| 编排入口   | `cli/main.ts`、`cli/context.ts`、`cli/rpc.ts`、`desktop/main.mjs` | 解析启动模式、创建依赖、协调回合和进程生命周期。CLI 与桌面分别有组合根。 |
| 交互界面   | `tui/`、`desktop/renderer/`、`desktop/preload.cjs`           | TUI 在终端显示和收集输入；桌面渲染进程通过 preload 暴露的有限接口调用主进程，不直接访问 Node 文件系统能力 |



- **通过统一的回合内核连接模型、工具、会话存储和多种交互界面**。CLI 和桌面端各自负责装配与交互，核心 Agent 运行逻辑只放在 `runtime/`，界面的差异不会渗进内核。

![调用链：桌面端 / CLI → 组合根 → runTurn → runLoop → 模型与工具](assets/architecture.jpg)

- 只有 `runtime/loop.ts` 一个循环：TUI、print/json、RPC、桌面端都是它的视图，没人实现第二套 Agent。

回合的公共入口是 `runTurn`（`runtime/turn.ts`）：压缩、落盘、失败留痕、边界事件只写一遍，四个入口不再各抄一份。

桥（`src/agent.ts`、`contract.ts`、`events.ts`…）独立于新运行时，`src/legacy.ts` 只做转发，不被改动。



### 前端架构

桌面版的 Renderer 负责聊天界面、设置和运行过程展示；终端版则由 CLI 分发到 TUI、REPL、Print 或 RPC 模式。

![前端架构：Renderer 与终端入口](assets/architecture-frontend.jpg)

### 后端架构

Electron 主进程负责 IPC 路由、窗口和工作区等桌面侧能力，并通过 `SessionPool` 管理 Agent 子进程。桌面会话请求进入 CLI RPC 子进程后，再进入共享运行时。终端路径则从 CLI/TUI 入口直接组装运行上下文，不经过桌面主进程。

`createContext` 是运行时的组装入口，负责准备模型配置、工具运行时和会话存储等依赖。

![后端架构：桌面主进程、RPC 与共享运行时](assets/architecture-backend.jpg)

### 模型与运行 Loop 架构

`runTurn` 和 `runLoop` 分工不同：

- **`runTurn` 管一整轮**：准备历史消息、处理上下文压缩、加入用户输入、收集统计，并保存成功或失败的回合结果。
- **`runLoop` 管一轮中的多次模型步骤**：把对话历史和可用工具交给模型；收到工具调用后执行工具、回填结果，再次请求模型，直到模型返回最终回答。

模型适配器负责协议转换和流式通信：它将统一消息格式转换为对应厂商的 API 格式，再把流式响应交给运行时处理。工具调用由运行时执行。

![模型与运行 Loop 架构：模型调用、工具执行与回合控制](assets/architecture-model-loop.jpg)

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

