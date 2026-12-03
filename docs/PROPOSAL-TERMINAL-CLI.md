# mini-agent 能力评估与「终端 + exe」方案

> v0.1 调研稿 · 2026-12-03 · 状态：**待确认，未改动任何代码**
>
> 依据：本地实测（Node 22.23.2 / 99 单测 / CI 6 步）、`D:\dsh\deepseek-harness` 源码与文档、Pi 与 Codex 官方文档。
>
> 范围：现状评估 → 与 Pi / DeepSeek Harness 对标 → 终端布局 → 安装与 exe 外壳 → API 登录复用 → 分阶段实施。

---

## 0 结论

1. **桥很强，产品很弱。** 契约（contract）、错误码闭集合（closed error set）、事件投影（event projection）、句柄隔离（quarantine）都到了生产级；但没有独立运行时、终端界面、安装、登录、会话持久化。`run` 必须 `--host`，离开 DSH 只能跑假 Host。
2. **Pi 是“可改造的终端外壳”。** `pi-ai`（模型）/ `pi-agent-core`（循环）/ `pi-tui`（终端）/ `pi-coding-agent`（CLI）四层，四模式入口、`/login` 写 `auth.json`、npm 与安装脚本分发。适合抄外壳，不适合抄内核。
3. **DSH 是“事件溯源的全量产品”。** cordis 插件内核 + append-only 会话日志 + `turn/end` 持久边界 + settings/credentials 双缝 + Electron/Web/CLI 三入口。适合抄协议与配置存储，不适合抄体量。
4. **路线：外壳复用 Pi，内核仍归 DSH。** TUI 用 `pi-tui`（MIT，日志式差量渲染），登录直接读写 `$DSH_HOME/settings.yaml` 与 `.credentials.yaml`（与桌面端同源），`turn/end` 语义不动。
5. **分发按 Codex 形态。** npm 全局 + `install.ps1/sh` → Node SEA 单 exe（约 95MB、冷启 <100ms）→ winget。**不要**用 Electron 做终端首屏（现有外壳 exe 235MB + `app.asar` 199MB，冷启约 1–2s）。

---

## 1 现状评估

### 1.1 结构与体量

| 层 | 文件 | 行数 | 职责 |
| --- | --- | --- | --- |
| L1 编排（orchestration） | `agent.ts` | 287 | 认领会话 → 打开/复用 → followup → 等边界 → 校验 → 释放/隔离 |
| L2 会话注册表（session registry） | `session.ts` | 163 | `SessionState`、busy 互斥、`quarantine`、`disposeAll` |
| L3 结构化契约（structural contract） | `contract.ts` | 115 | 鸭子类型描述 `ctx.agents` / handle / agent / setup |
| L4 事件投影（event projection） | `events.ts` + `projection.ts` | 252 + 174 | 11 类事件解码 → `TurnAccumulator` → reply / steps / usage |
| 横向支撑 | `errors.ts` / `retry.ts` / `index.ts` | 70 / 215 / 98 | 8 码闭集合、有界退避、唯一出口 |
| 提问通道（ask-user） | `questions.ts` / `ask-user.ts` / `question-broker.ts` | 265 / 274 / 181 | 9 码闭集合、工具 schema、帧与待答表 |
| CLI | `cli.ts` | 412 | `help / contract / demo / ask / run` |
| 通用对照 | `generic.ts` | 270 | 无工具、provider-neutral 的历史保留版本 |

合计 **2,853 行源码 / 1,693 行测试 / 901 行文档**；99 个单测全绿，CI 6 步全绿（2026-12-03 实测）。

### 1.2 能力清单

| 能力 | 状态 | 证据 / 边界 |
| --- | --- | --- |
| 单回合编排（turn orchestration） | ✅ | `runTurn` 单出口，公开 API 只有 3 个函数 |
| 回合边界结算（turn boundary） | ✅ | `turn/end` 首选，`agent/error` / 取消 / 看门狗 / `whenIdle` 兜底五路竞速 |
| 会话互斥与隔离（busy / quarantine） | ✅ | 同会话并发返回 `BUSY`；失败即 dispose，下轮从干净句柄重建 |
| 事件投影（11 类 / 必需 3 类） | ✅ | 未知类型计数、畸形必需事件升级 `PROTOCOL` |
| token 与上下文统计 | ✅ | `input/output/cacheRead`、窗口占比、吐字速率 |
| 有界重试（bounded retry） | ✅ | 只包“打开会话”，不重放已执行工具的回合 |
| 提问通道（ask-user） | ✅ | 9 码、`question/requested|resolved` 帧、认领即删表、1:1 卡片 |
| CLI | 🟡 | 5 个命令，但都是单回合进程；无连续会话、无交互 REPL |
| 独立运行时（不依赖 Host） | ❌ | `run --host` 是必填；内置 Host 只有假实现 `demo.ts` |
| 工具 / 权限 / 沙箱 | ❌ | 完全委托 Host；CLI 侧没有工具卡片与审批 |
| 终端界面（TUI） | ❌ | 只有流式 stdout；无布局、无覆盖层、无键位 |
| 会话持久化 / 续聊 / 列表 | ❌ | 句柄在内存注册表，进程退出即失；持久化在 Harness 侧 |
| 设置 / 凭据 / 登录 | ❌ | 由 Host 持有；CLI 不读任何凭据 |
| 安装 / 分发 / 自更新 | ❌ | 无 `bin`、无脚本、无签名、无 LICENSE |
| 多会话并发 / 多 agent | ❌ | 同 `conversationId` 显式拒绝并发 |
| 可观测（日志 / 轨迹 / 诊断） | 🟡 | 计数齐全，但不落盘；只有 stderr |

### 1.3 工程优点

- **闭集合契约。** 8 个错误码、11 类事件、9 个提问错误码各自有闸门（gate），新增即契约变更，必须同步 CLI、文档与 CI。
- **边界优先。** 完成判定绑 `turn/end` 而不是 `whenIdle()`，这是本项目最有价值的一条判断；它把“工具永不返回”从会话级死锁降为单回合失败。
- **异常安全。** `finally` 只做清理、`quarantine` 的 dispose fire-and-forget、`disposeAll` 用 `allSettled`；错误路径不会二次抛错。
- **零依赖可复现。** Node 22 类型剥离直跑，无第三方依赖，CI 在干净环境一次通过。

### 1.4 问题与风险

| 级别 | 问题 | 证据 | 影响 |
| --- | --- | --- | --- |
| P0 | 无 `.git`、无 `LICENSE` | 目录只有 `.snapshots/`；`package.json` 无 license 字段 | 无法合规分发，也无法按分支并行开发 |
| P0 | 无真实 Host 路径 | `src/cli.ts` 的 `--host` 必填，唯一实例是假 Host `demo.ts` | 产品化“最后一公里”缺失，双击即用做不到 |
| P1 | 版本与文档漂移 | `package.json` 仍是 `0.2.0`，文档已写到 v0.3（ASK-USER）；README 仍写 `D:\ai_my_project\dsh-min-agent`，实际目录是 `mini-agent` | 发布与回溯都不可信 |
| P1 | 不能全局安装 | `package.json` 无 `bin` / `files` / `repository` | `npm i -g` 装不出命令 |
| P1 | CLI 单文件 412 行 | 参数解析、命令分派、终端渲染、退出码混在一处 | 加 TUI 前必须拆分，否则测试面会失控 |
| P1 | 无凭据抽象 | 现在“不读凭据”是优点，但一加登录就容易把 key 写进配置 | 需要先落 `CredentialRef` 语义再写登录 |
| P2 | 快照上限 5 份 | `scripts/snapshot.mjs` 固定保留最近 5 份 | 无法支撑多分支并行 |
| P2 | 无落盘日志 | `TIMEOUT` / `PROTOCOL` 只有 stderr | 线上问题无法复盘 |

### 1.5 复杂度评估（complexity）

| 维度 | 现状 | 结论 |
| --- | --- | --- |
| 单回合时间 | O(E)，E 为事件数；解码 O(1)/条 | 线性且常数小，可接受 |
| 单回合空间 | O(L) 文本 + O(1) 计数；不保留历史 | 流式场景安全 |
| 会话注册表 | O(S)，S 为活跃会话 | 单进程规模下可忽略 |
| CLI 重构 | 412 行拆 5 模块（args / commands / render / prompt / exit） | 中等风险，收益是测试可分层 |
| TUI 渲染 | 差量渲染 O(变更行)；全屏重绘 O(W×H)/帧（120×40≈4.8k 单元） | 选差量，不选全屏重绘 |
| 分发 | SEA 引导约 40–70ms + 2.8k 行解析约 10ms；Electron 约 1–2s | SEA 更适合“终端优先” |

---

## 2 与 Pi / DeepSeek Harness 对标

### 2.1 三者定位

```
Pi      pi-ai ── pi-agent-core ── pi-tui ── pi-coding-agent(CLI)      终端优先，靠扩展长大
DSH     cordis 内核 ── session 事件溯源 ── tools/settings/credentials ── web/Electron/CLI
mini    runTurn 桥（无引擎、无工具、无 UI）—— 夹在两者之间的“回合结算层”
```

| 维度 | Pi | DeepSeek Harness | mini-agent |
| --- | --- | --- | --- |
| 产品形态 | 终端 coding agent（TUI 为主） | 全量工作台（桌面/网页/CLI/headless） | 库 + 单回合 CLI |
| 许可 / 体量 | MIT，约 12.4 万 star，v1.7 | MIT，`0.1.0-rc.5`，monorepo 约 40+ 包 | 无 LICENSE，2.85k 行 |
| 运行时 | Node + TypeScript，npm 分发 | Node 22/24，pnpm workspace | Node 22，零依赖 |

### 2.2 功能矩阵

| 维度 | Pi | DeepSeek Harness | mini-agent（现状） |
| --- | --- | --- | --- |
| 核心架构 | `AgentSession` 串起 agent/core/tools/TUI | cordis 插件内核 + 事件溯源日志 | 四层回合桥 |
| 会话模型 | 树状 JSONL，`/tree` `/fork` `/clone` | append-only `SessionEvent` 日志，可投影/重放 | `conversationId` + 内存句柄，不持久化 |
| 回合结算 | 循环结束 | `turn/end` 持久边界 | `turn/end` + 四路竞速（已对齐） |
| 事件协议 | agent 事件 + JSON 模式输出 | 合并式事件词汇表 + projection | 11 类闭集合解码器 |
| 工具系统 | 内置 4 个（read/write/edit/bash） | 40+（fs/bash/pwsh/PTY/todo/subagent/skill/web/workflow…） | 无，委托 Host |
| 扩展机制 | TypeScript extensions / skills / prompts / themes / packages | cordis 插件 + profile/bundle/patch 分层 | 仅 `--host` 模块接缝 |
| 终端 UI | `pi-tui`：retained-mode 差量渲染，写回滚区 | 曾有 `dsh-tui`（基于 pi-tui，2026-08 归档），现以桌面为主 | 无 |
| 图形 UI | `pi-web-ui` 组件 | Electron 桌面 + Web UI | 仅一张静态提问卡片 |
| 认证 / 登录 | `/login` → `~/.pi/agent/auth.json`（0600），OAuth 订阅 + API Key + 环境变量 | 设置页写 `credentials.set`，派生 `<ROUTE>_API_KEY`；`$DSH_HOME/.credentials.yaml` | 无，Host 持有 |
| 设置 | `settings.json` + `/settings` | 命名空间 + `settings.yaml` + schema 分层 | 无 |
| 分发安装 | `curl|sh`、`irm|iex`、npm `--ignore-scripts`、`pi update` | npm `dsh` + profile + Electron 安装器 | 无 |
| 自更新 | `pi update` / `pi update --all` | electron-updater → `app-update.yml` | 无 |
| 可观测 | 成本/上下文状态栏、`/export` | 轨迹 / 统计 / session telemetry | 计数，不落盘 |
| 测试 / CI | 未核实 | vitest + 多道 gate + 快照 | `node:test` 99 例 + 6 步 CI |
| 供应链 | 精确锁版本 + shrinkwrap + `--ignore-scripts` | pnpm lock + 多平台门禁 | 零依赖（最简单也最安全） |

### 2.3 借鉴决策

| 来源 | 能力 | 结论 | 理由 |
| --- | --- | --- | --- |
| Pi | 四模式入口（interactive / print-JSON / RPC / SDK） | **抄** | 同一份内核支撑人用、脚本、跨进程、嵌入 |
| Pi | `pi-tui` 差量渲染 + 回滚区 | **抄** | 保留终端原生滚动/搜索/复制，中文 IME 风险最低 |
| Pi | 按 wire protocol 抽象 provider | **抄** | 4 种协议覆盖 30+ 供应商，比逐家写客户端省一个量级 |
| Pi | `auth.json` 优先级 + 0600 + `!command` 取密钥 | **改** | 文件格式换成 DSH 的 `.credentials.yaml`，优先级语义照抄 |
| Pi | `install.ps1` / `install.sh` / npm `--ignore-scripts` | **抄** | 安装骨架最成熟，改域名与包名即可 |
| Pi | 无内置权限弹窗、无子代理、无 MCP | **不抄** | 企业场景需要审批与工具治理 |
| DSH | `turn/end` 边界 + 四路竞速 + 隔离 | **已有** | 本项目的立身之本，保持不动 |
| DSH | settings 命名空间 + `CredentialRef` + `describe()` | **抄** | 与桌面端共用一份登录，且 UI 永远拿不到明文 |
| DSH | profile / bundle / patch 分层 | **改** | 只借“有序叠加”思想，不搬 cordis 内核 |
| DSH | 轨迹 / 统计 / token / 缓存命中指标 | **抄** | 直接作为 TUI 状态栏与 `/stats` 覆盖层 |
| DSH | `ctx.tui.openOverlay` 单一焦点 FIFO | **抄** | 避免多个弹窗抢焦点、卸载后残留 |
| DSH | Electron 外壳（235MB exe + 199MB asar） | **不抄** | 与“终端优先、双击即用”冲突 |
| DSH | 树状会话 / 多 agent 编排 | **不抄（v1）** | 先线性 + resume，树状留到 v2 |

### 2.4 三条产品化路径

| 路径 | 做法 | 工作量 | 风险 | 结论 |
| --- | --- | --- | --- | --- |
| A 桥 + 新外壳 | 内核不动；TUI/CLI/安装/登录作为新层；Host 仍用 DSH | 8–10 人日 | 低 | **推荐** |
| B 自建 Pi 式终端内核 | 自己写 agent loop、4 工具、压缩、会话树、权限 | 20 人日+ | 高，且与 DSH 重复 | 不推荐 |
| C DSH profile 化 | 做成 `dsh --profile tui` 的一个 bundle | 3–4 人日 | 低，但强绑定 DSH 安装 | 备选（内网/企业） |

---

## 3 目标架构：一个内核，两层外壳

### 3.1 分层

```
┌ 外壳层 shell（新增）────────────────────────────────────────────┐
│ interactive TUI（pi-tui） │ print / JSON │ RPC │ headless        │
│ login / settings / doctor / update  ← 复用 DSH 的 settings+cred │
├ 运行时适配层 adapter（新增）───────────────────────────────────┤
│ HostAdapter：DSH ctx.agents（默认） │ standalone adapter（可选） │
├ 回合桥 bridge（现有，不动）────────────────────────────────────┤
│ runTurn / cancelTurn / disposeSessions                          │
│ events 11 · errors 8 · questions 9 · quarantine · retry        │
└────────────────────────────────────────────────────────────────┘
```

原则：**外壳可以换，协议不许动。** TUI、CLI、登录都只消费 `RunOutput` 与问题帧；`src/agent.ts` 一行不改。

### 3.2 入口四模式（entry modes）

| 模式 | 命令 | 用途 | 常驻 |
| --- | --- | --- | --- |
| 交互（interactive） | `dsh-min` | TUI，人用 | 是 |
| 打印 / JSON（print） | `dsh-min -p "…"` / `--mode json` | 脚本、CI、管道 | 否 |
| RPC | `dsh-min --mode rpc` | stdin/stdout JSON 协议，跨语言 | 是 |
| 无头（headless） | `dsh-min --profile headless "job"` | 一次性任务，输出最终答案 | 否 |

命令面：`help / login / logout / whoami / model / sessions / new / resume / compact / stats / doctor / update / contract / demo / ask / run`。退出码继续沿用现有 0 / 2–10。

### 3.3 终端布局（TUI layout）

设计原则（5 条）：

1. **信息分层照 DSH 桌面端**：身份 → 上下文 → 对话 → 输入 → 状态。
2. **渲染照 Pi**：只追加、不重绘历史；状态行单行原地更新；不占备用屏（alt-buffer）。
3. **单一焦点**：覆盖层按 FIFO 排队，关闭后把焦点还给编辑器（照 `ctx.tui.openOverlay` 的语义）。
4. **工具行内化**：一次工具调用最多 3 行，不铺整屏卡片。
5. **宽度降级**：<80 列隐藏状态右段；≥120 列才允许右侧“轨迹”浮层（不是固定栏）。

```
 dsh-min v0.4.0  ·  D:\ai_my_project\mini-agent        profile default · sid 8f2c1a
 ────────────────────────────────────────────────────────────────────────────────
 esc 中断 · ctrl+c 两次退出 · / 命令 · @ 文件 · ! bash · ctrl+o 更多

 [Context] AGENTS.md · 2 skills · 1 extension
 [Session] 3 轮 93 步 · 222 tok/s · 缓存命中 98%

 ╭─ 你 ───────────────────────────────────────────────────────────────────────╮
 │ 评估一下项目与能力，并给出终端与安装方案                                   │
 ╰────────────────────────────────────────────────────────────────────────────╯

 ◆ 助手
   先给结论：桥很强、产品很弱。下面按「现状 → 对标 → 方案」三段展开……

   ⚙ read   src/agent.ts                 12ms   ✓
   ⚙ bash   npm run ci                   38s    ✓  99 passed
   ↳ 5.8M in · 12.4k out · cache 98% · ctx 23%

 ╭─ › ───────────────────────────────────────────────────────────────────────╮
 │ ▍                                                        ⏎ 发送  ⇧⏎ 换行 │
 ╰────────────────────────────────────────────────────────────────────────────╯
 ctx 23% · 222 tok/s · $0.012        deepseek-v4 · high · 完全权限 · 3 轮 93 步
```

| 区域 | 行数 | 更新方式 | 内容 |
| --- | --- | --- | --- |
| 头部 header | 1（仅启动） | 只打印一次 | 品牌、版本、工作区、profile、sid |
| 启动块 startup | 4–8 | 可 `ctrl+o` 展开 | 快捷键、Context（AGENTS.md）、Skills、Extensions |
| 对话 transcript | 不限 | append-only | 用户块、助手文本、工具行、用量行、提问卡 |
| 输入 composer | 1–6 | 原地 | `›` 提示符、多行、`@` 补全、`!` 直跑、`/` 命令 |
| 状态 status | 1 | 原地单行 | ctx%、tok/s、成本；模型、effort、权限、轮/步 |
| 覆盖层 overlay | ≤60% 高 | 打开/关闭 | `/sessions` `/model` `/login` `/help` `/stats` 提问面板 |

键位（Windows Terminal 上 `Shift+Enter` 不一定可区分，故保留 `Ctrl+J`）：

| 键 | 行为 |
| --- | --- |
| `Enter` | 发送 |
| `Alt+Enter` | 排队为下一回合 |
| `Ctrl+J` / `Shift+Enter` | 换行 |
| `Esc` | 中断当前回合（`cancelTurn`） |
| `Ctrl+C` ×2 | 退出 |
| `Ctrl+O` | 展开启动信息 |
| `Ctrl+L` | 模型选择 |
| `Ctrl+R` | 会话列表 |
| `/` `@` `!` | 命令 / 文件补全 / 直接 bash |

覆盖层示例（同一焦点队列）：

```
 ╭─ /sessions ─────────────────────────╮   ╭─ /login ───────────────────────────╮
 │ ▸ 8f2c  评估项目…        3 轮 16:09 │   │ ● DeepSeek   已配置 · file        │
 │   7a1e  终端布局         12 轮 15:40 │   │ ○ OpenAI     未配置               │
 │   + 新会话                           │   │ ○ 自定义     baseURL + model      │
 ╰──────────────────────────────────────╯   ╰────────────────────────────────────╯
```

### 3.4 设置与 API 登录复用（settings & credentials）

**同一份文件，两个入口。** 桌面端在设置页写入，CLI 读取；CLI 写入，桌面端热重载（`settings-file` 的 watcher 去抖 100ms）。

| 文件 | 默认路径 | 内容 | 权限 |
| --- | --- | --- | --- |
| 设置 | `$DSH_HOME/settings.yaml` | 命名空间段（`llm-deepseek` / `llm-pi-ai` / `ui-onboarding`…），只存引用不存密钥 | 用户文档 |
| 凭据 | `$DSH_HOME/.credentials.yaml` | `CRED_REF: value` 映射，空值视为不存在 | 0600 |

优先级（照 DSH `credentials-local`，从高到低）：进程环境变量 `env`（只读、永远赢）→ `.credentials.yaml`（可写）→ 项目 `.env` → 用户 `.env`。`describe()` 只返回 `configured / source / writable`，**永不返回值**。

写入规则（照桌面端模型页）：密钥只经 `credentials.set` 写入，按路由派生 `<ROUTE>_API_KEY`；`settings.yaml` 里只落 provider profile 与引用名；删除 provider 时只清理“该页自己派生且可写”的引用。

命令面：

```powershell
dsh-min login                 # 选供应商：API Key 或 OAuth 设备码
dsh-min login --provider deepseek --key-stdin
dsh-min whoami                # 打印 configured/source/writable，不回显密钥
dsh-min model                 # 列表 + 切换（写 settings，不写密钥）
dsh-min doctor                # Node 版本、DSH 安装、凭据来源、网络、PATH
dsh-min logout --provider deepseek
```

与 Pi 的关系：Pi 用 `~/.pi/agent/auth.json`（API Key / OAuth Token / `!command` 取密钥）。本项目**不**把它作为主存储，只在 `login --import-pi` 做一次性迁移，避免双份真源。

---

## 4 安装与 exe 外壳

### 4.1 分发通道矩阵

| 通道 | 命令 | 落点 | 升级 | 备注 |
| --- | --- | --- | --- | --- |
| npm 全局 | `npm i -g --ignore-scripts @dsh/min-agent` | `%APPDATA%\npm\dsh-min.cmd` | `npm i -g @dsh/min-agent@latest` | 照 Pi 的 `--ignore-scripts` 供应链约束 |
| Windows 脚本 | `powershell -ExecutionPolicy ByPass -c "irm https://<host>/dsh-min/install.ps1 | iex"` | `%LOCALAPPDATA%\dsh-min\{bin,runtime}` + 用户 PATH | `dsh-min update` | 骨架照 Pi / Codex |
| Unix 脚本 | `curl -fsSL https://<host>/dsh-min/install.sh | sh` | `~/.local/bin` | 同上 | 同一份发布清单 |
| winget | `winget install DeepSeek.MinAgent` | 系统包目录 | `winget upgrade` | 照 Codex 的 `OpenAI.Codex` 形态 |
| 源码 | `git clone … && npm ci && npm run build && npm link` | 仓库 | `git pull` | 开发/内网 |

### 4.2 exe 外壳三方案

| 方案 | 体积 | 冷启 | 前置 | 构建复杂度 | 结论 |
| --- | --- | --- | --- | --- | --- |
| Node SEA（Single Executable Application） | 约 95MB | 60–100ms | 无（内置 Node） | 中：TS→JS + `postject`（仅构建期依赖） | **推荐（便携）** |
| 薄启动器（Rust / C#） | 2–3MB | 与 Node 同 | 需 Node 或自带运行时 | 低，但要签名与工具链 | 备选（要窗口图标/单实例时） |
| 复用 Electron 外壳 | 500MB+ | 1–2s | 无 | 低（已有安装器/更新器） | 不推荐（与终端优先冲突） |

“exe 启动的终端”不自己画窗口，复用 Windows Terminal（MIT）：

```powershell
wt.exe -w 0 new-tab --title "dsh-min" -- pwsh -NoLogo -NoExit -Command "dsh-min"
# 回退（无 wt.exe）
cmd /c start "" cmd /k dsh-min
```

Node 22.23 已具备 `module.stripTypeScriptTypes()` 与 `--experimental-sea-config`，因此 SEA 路线**运行期仍然零依赖**，只在构建期引入 `postject`。

### 4.3 命令清单（目标形态）

```powershell
# 安装
npm i -g --ignore-scripts @dsh/min-agent
powershell -ExecutionPolicy ByPass -c "irm https://<host>/dsh-min/install.ps1 | iex"

# 校验
dsh-min --version
dsh-min doctor
dsh-min -p "用一句话说明你已就绪"

# 升级 / 卸载
dsh-min update
npm i -g @dsh/min-agent@latest
powershell -c "irm https://<host>/dsh-min/install.ps1 -Uninstall | iex"
npm rm -g @dsh/min-agent
```

今天就能跑的命令（现状，不改代码）：

```powershell
node --version                                  # ≥ 22.19
cd D:\ai_my_project\mini-agent
npm run ci                                      # 语法 → 99 单测 → 契约 → 冒烟
node --experimental-strip-types src\cli.ts demo
node --experimental-strip-types src\cli.ts contract --json
```

### 4.4 目录约定

| 路径 | 用途 |
| --- | --- |
| `%LOCALAPPDATA%\dsh-min\bin` | `dsh-min.exe` / 启动 shim |
| `%LOCALAPPDATA%\dsh-min\runtime` | 可选的内置 Node 运行时（SEA 不需要） |
| `$DSH_HOME\settings.yaml` | 与桌面端共享的设置 |
| `$DSH_HOME\.credentials.yaml` | 与桌面端共享的凭据（0600） |
| `%LOCALAPPDATA%\dsh-min\logs` | 回合日志、诊断包 |

---

## 5 实施计划

| 阶段 | 目标 | 产出 | 验收 | 单测 |
| --- | --- | --- | --- | --- |
| P0 基线（0.5d） | 可发布的最小工程面 | `git init` + MIT LICENSE；`package.json` 补 `bin/files/repository/license`；版本统一 0.4.0；README 路径修正；CI 加 `npm pack` 冒烟 | `npm pack` 产物可安装；`dsh-min help` 可跑 | `npm pack` 冒烟 1 条 |
| P1 CLI 拆分 + 四模式（1.5d） | 外壳骨架 | `src/cli/{args,commands,render,exit,index}.ts`；`-p`、`--mode json`、`rpc`；兼容原 5 命令 | 四模式各有 golden 输出；退出码 0/2–10 全覆盖 | 99 → 约 125 条，逐码覆盖 |
| P2 TUI（3d） | 终端布局 | `pi-tui` 适配层（pin 精确版本）；interactive；覆盖层 FIFO；ANSI golden | 120×40 / 80×24 两种宽度快照；中文 IME、粘贴、Ctrl+C 手测清单 | 渲染与焦点各 5+ 条 |
| P3 登录 / 设置（2d） | 与桌面端同源 | 读写 DSH 两文件（原子写 + 写锁）；`login/logout/whoami/model/doctor` | 桌面写→CLI 读、CLI 写→桌面热重载；`whoami` 无明文 | 优先级 4 层 × 正反例 + 9 条错误路径 |
| P4 分发（2d） | 安装与 exe | `install.ps1` / `install.sh`；npm 发布；SEA 构建脚本；`update`；winget 清单草案 | 干净 Windows 沙箱一次装成；双击 exe 拉起终端；卸载无残留 | 安装冒烟脚本 3 条 |
| P5 独立引擎（可选，3d） | 不装 DSH 也能对话 | `DeepSeekAdapter`（fetch SSE）+ 本地 session store（无工具） | `-p` 直连真实模型；断流/超时/取消 | 适配器 8 条 |

总计约 10 人日（不含 P5）。每个功能随实现落直接单测，错误码路径逐一覆盖——这是现有 99 条测试已经立下的规矩。

---

## 6 风险与不做

| 风险 | 应对 |
| --- | --- |
| `pi-tui` API 漂移 | 精确锁版本 + `ui/` 适配层隔离，升级只改一层 |
| DSH 设置 schema 漂移 | 只经 `describe()` / 命名空间读取，不假设字段；写前校验 |
| Windows 中文 IME / 粘贴 | 回滚区渲染 + `Ctrl+J` 换行；IME 组合期不重绘 |
| PATH / 杀软误报（SEA） | 签名 + winget 通道；提供 npm 通道兜底 |
| 凭据文件 ACL | 0600 + 原子写；Windows 上补 ACL 校验，`doctor` 报告 |
| 与桌面端双写冲突 | 复用 DSH 的写锁与“读-改-写”语义，不做第二套 |

**不做（non-goals）**：不自建 Electron 外壳；v1 不做工具/权限系统（委托 DSH）；不做多 agent 编排；不改事件协议；v1 不做树状会话；不把密钥写进 `settings.yaml`。

---

## 7 待确认（6 个问题）

1. **引擎归属**：TUI 只做 DSH profile（复用 Host），还是要“不装 DSH 也能跑”的独立对话版（P5）？
2. **命名**：命令 `dsh-min`、包名 `@dsh/min-agent` 是否可用？是否需要避开 DeepSeek 商标？
3. **TUI 依赖**：允许引入 `pi-tui`（MIT，pin 版本）吗？还是坚持零依赖、自研约 300 行渲染？
4. **登录范围**：只认 `$DSH_HOME/.credentials.yaml`，还是同时兼容 Pi `auth.json` 与环境变量？
5. **exe 形态**：SEA（约 95MB、无 Node）还是薄启动器（2–3MB、需 Node）？是否需要代码签名？
6. **首发渠道**：先 npm + 脚本，还是直接做 winget / 图形安装器？

---

## 8 参考来源

- Pi 官方文档：<https://pi.dev/docs>；Provider 与登录：<https://pi.dev/docs/latest/providers>；安装矩阵：<https://pi.dev/>
- Pi 架构与包结构：<https://agentarchitectures.com/framework/pi-dev>、<https://www.developersdigest.tech/blog/pi-deep-dive-agent-toolkit-architecture>
- Pi 版本与体量（v1.7，2026-11）：<https://andrew.ooo/posts/pi-coding-agent-minimal-terminal-harness-review/>
- Codex CLI 安装与分发：<https://developers.openai.com/codex/cli>、<https://www.npmjs.com/package/@openai/codex>
- DSH 本地源码：`apps/cli/README.md`、`docs/subsystems/core.md`、`session.md`、`settings.md`、`credentials.md`、`packages/settings/settings-file/README.md`、`packages/credentials/credentials-local/README.md`
- DSH 旧 TUI（基于 pi-tui）：`.agents/notes/archived/architecture/2026-07-22-tui-interactive-extension-service.zh.md`
- 本项目实测：`npm run ci`（99 通过）、`cli help`、`cli contract --json`、`npm pack` 前置检查
