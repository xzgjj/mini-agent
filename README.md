# mini-agent · dsh-min

一个**零第三方运行时依赖**的终端 Agent：既保留原来的最小多轮桥（bridge），也能脱离 DeepSeek Harness（DSH）独立运行。安装后得到 `dsh-min` 命令与可双击的 `dsh-min.exe` 薄启动器。

- 版本：`0.4.0`
- 运行时：Node.js `>= 22.19`（默认类型剥离，无需构建）
- 许可：Apache-2.0
- 上游对照：`D:\dsh\deepseek-harness`、Pi（`pi-tui` 的交互层级，仅借鉴设计，不引依赖）

## 两条运行路径

| 路径 | 需要 DSH？ | 入口 | 说明 |
| --- | --- | --- | --- |
| 独立 Agent | 否 | `dsh-min` / `dsh-min.exe` | 自带 OpenAI 兼容 provider、工具、会话、TUI、凭据 |
| 桥（兼容保留） | 是 | `dsh-min run --host <module>` | 把一轮消息送进 DSH 的 agent 循环，`turn/end` 结算 |

独立路径的模型默认走 DeepSeek：`https://api.deepseek.com` + `deepseek/deepseek-flash`
（`DeepSeek-V4.1-Flash`，1M 上下文 / 256K 输出），可被配置或参数覆盖。

## 安装（四选一）

### 1. 源码安装（Windows，推荐）

```powershell
cd D:\ai_my_project\mini-agent
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1
```

装到 `%LOCALAPPDATA%\dsh-min`，生成 `dsh-min.cmd` 与 `dsh-min.exe`，并把该目录加入**用户** PATH（不碰机器 PATH，不需管理员）。

### 2. 源码安装（Linux / macOS）

```sh
cd mini-agent
sh scripts/install.sh
```

装到 `~/.local/share/dsh-min`，wrapper 在 `~/.local/bin/dsh-min`；PATH 未包含时脚本会打印一行 `export PATH=...`。

### 3. 便携构建（不安装，直接跑 exe）

```powershell
node scripts/build.mjs
.\dist\dsh-min.exe version
```

`scripts/build.mjs` 产出 `dist/`（payload + `dsh-min.exe`）和 `release/dsh-min-<版本>-<平台>-<架构>.zip`。启动器用系统自带 `csc.exe` 编译，不依赖 .NET SDK。

### 4. npm 本地全局安装

```powershell
npm i -g .
dsh-min --version
```

包当前为 `private: true`，不发布公共 registry；如需分发 tarball：`npm pack` 后 `npm i -g ./mini-agent-0.4.0.tgz`。

### 卸载

```powershell
pwsh -File scripts\install.ps1 -Uninstall
```

```sh
sh scripts/install.sh --uninstall
```

## 桌面版 mini-agent

`desktop/` 是 Electron + node-pty + xterm.js 的窗口壳：终端里仍运行同一个 `dsh-min`，会话栏、设置/登录、只读轨迹页都是 CLI 的视图；对话页右缘另有回合导航（一轮一刻度，悬停预览、点击跳转）。每个打开过的会话各有一个 RPC 子进程，生成中切换会话不会打断后台回合；忙碌时 Send 原位变为 Stop。回答悬停即出现复制按钮，在对话里选中文字会浮出复制胶囊，两者都写入系统剪贴板并给 1 秒反馈。回答按 Markdown 渲染：标题、列表、表格、代码卡（语言条 + 复制 + 五类 token 着色），流式只重排尾部、定稿整树重建一次。产品显示名为 **mini-agent**，CLI 命令仍是 `dsh-min`。

```powershell
cd desktop
npm install
npm start          # 开发
npm run dist       # NSIS 安装器 + portable（需镜像变量，见 desktop/README.md）
```

产物在 `release/`：`win-unpacked/`、`mini-agent-0.4.0-x64-setup.exe`、`mini-agent-0.4.0-x64-portable.exe`。安装包未签名，内置 Node 运行时；界面白底、按钮极淡蓝，对话页跟随系统浅/深色。

## 30 秒上手

```powershell
dsh-min login                 # 写入 DSH 共用凭据（$DSH_HOME/.credentials.yaml）
dsh-min doctor                # 环境诊断（不打印密钥）
dsh-min                        # 全屏 TUI
dsh-min -p "解释 src/runtime/loop.ts"
dsh-min -p "..." --mode json   # NDJSON 事件流
dsh-min --mode rpc             # stdin/stdout 协议，供编辑器/脚本接入
```

已有 DSH 登录的用户可以跳过 `login`：`DEEPSEEK_API_KEY` 会从 `~/.dsh/.credentials.yaml` 直接复用。环境变量始终优先。

## 四种模式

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

## 命令表（完整契约见 `docs/CLI.md`）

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
bin/dsh-min.mjs             # 唯一可执行入口（Node 类型剥离）
src/cli/                    # 参数、四模式、管理命令、旧桥兼容
src/runtime/                # errors / sse / provider / loop / tools / store
src/settings/               # config / credentials（DSH 共用）
src/tui/                    # width / keys / render / app（零依赖）
src/agent.ts 等             # 原桥实现，保持不动
launcher/DshMinLauncher.cs  # 5 KB 薄启动器（csc 编译）
scripts/install.ps1|sh      # 无管理员安装
scripts/build.mjs           # dist + zip
```

依赖方向单向：`cli → runtime/settings/tui`，`runtime` 不反向依赖 CLI；桥模块不被独立运行时修改。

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

## 文档地图

| 文档 | 内容 | 入库 |
| --- | --- | --- |
| `docs/CLI.md` | 命令/参数/配置/插件/环境变量/示例 | 本地 |
| `docs/SPEC-P0.md` … `SPEC-P4.md` | 分阶段功能 + 架构 + 示例 + 验收 | 本地 |
| `docs/SPEC-D0.md` | 桌面壳契约、D1–D4 实测与验收 | 本地 |
| `desktop/README.md` | 桌面运行、打包、安全边界、排障 | 是 |
| `docs/PROPOSAL-TERMINAL-CLI.md` | Pi / DSH / Codex 对标与取舍 | 本地 |
| `docs/testing.md` | 测试注册表（唯一事实源） | 是 |
| `docs/CI.md` | CI 与文档策略 | 是 |
| `docs/CLI.md` | 入口模式、命令表、配置与插件、回答渲染契约 | 是 |
