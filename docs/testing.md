# 测试策略注册表（Testing Registry）

> **本文件是测试策略的唯一事实来源（Single Source of Truth）。**
> 仓库与注册表的一致性由 `node scripts/ci/check-test-registry.mjs` 强制：
> 任何出现在仓库里、但没有登记在下表 Scope 中的测试文件/目录，都会产生明确的 CI 失败。

## 规则

1. **新增测试必须登记**：先把测试放进某个已登记的 Scope 目录，或在本表新增一行，再提交代码。否则注册表检查失败。
2. **一个测试只属于一个层级**：按被测对象的边界选择 Level，不按"写起来方便"。
3. **Metadata 是机器可校验的受控词表**（见下），不允许自由发挥新词；新词先加入 `ci-config.json → testRegistry.allowedMetadata` 并在此说明含义。
4. Runner 只允许出现在 `ci-config.json → testRegistry.allowedRunners` 中。
5. 登记了 Scope 但目录尚不存在是**允许**的（预登记）；目录存在但没有登记是**禁止**的。

## 受控词表（Metadata）

| 词 | 含义 |
|---|---|
| `fast` | 全量运行 < 10s，可随每次提交运行 |
| `slow` | > 10s 或需要真实构建/启动流程 |
| `isolated` | 用例间无共享状态，可安全并行 |
| `needs-network` | 依赖外部网络（打桩除外） |
| `needs-filesystem` | 需要真实文件系统读写 |
| `needs-display` | 需要 GUI/桌面环境（Electron 壳） |
| `needs-vm` | 需要虚拟机或系统级沙箱（landlock/seccomp 等） |
| `serial` | 禁止并行，必须串行执行 |
| `protected` | 受保护回归测试：修改/删除需人工审批（联动 ci-config.protectedTests） |
| `manual` | 不进常规 CI，手动触发 |

## 注册表

| Scope 作用域 | Level 级别 | Runner 运行器 | Args 参数 | Metadata 元数据 |
|---|---|---|---|---|
| `test/unit/` | 单元测试 | node | `--test test/unit/` | fast, isolated |
| `test/contract/` | 契约/回归测试 | node | `--test test/contract/` | fast, protected |
| `test/integration/` | 集成测试 | node | `--test test/integration/` | slow, needs-filesystem |
| `test/e2e/` | 端到端（CLI/桌面壳） | node | `--test test/e2e/` | slow, needs-filesystem, needs-display |
| `test/vm/` | 沙箱/系统级测试 | node | `--test test/vm/` | slow, needs-vm, serial |
| `tests/contract/` | 契约/回归测试（历史路径，CI 保护规则沿用） | vitest | `run tests/contract/` | fast, protected |
| `tests/unit/` | 单元测试（历史路径，CI 检查脚本自测） | vitest | `run tests/unit/` | fast, isolated |
| `tests/e2e/` | 真实 API 冒烟（keyless 自动跳过，AGENT_E2E_KEY 注入后才运行） | vitest | `run tests/e2e/` | slow, needs-network, manual |

桌面冒烟默认跳过，只有显式设置 `DESKTOP_E2E=1` 才启动 GUI；CLI e2e 不需要显示环境。

## 模型与上下文的测试对应

| 行为 | 测试 |
|---|---|
| 模型目录、1M 窗口、256K 输出、显示名 | `test/unit/context-window.test.ts` |
| `config.json` 原子写回与手动上限重置 | `test/unit/config-generation.test.ts` |
| DeepSeek 请求体：`max_tokens`、`thinking`/`reasoning_effort`、`reasoning_content` 回传 | `test/unit/provider-reasoning.test.ts` |
| `dsh-min context set/show/reset` 的 CLI 接线 | `test/e2e/cli.test.ts`（`context` 用例） |
| RPC `context.set` 持久化与 reset | `test/integration/rpc-chat.test.ts` |
| 工具源注册、权限投影、重名与分发 | `test/unit/tool-runtime.test.ts` |
| 原生搜索映射、Web 结果格式与缺 key | `test/unit/web-tools.test.ts` |
| SSRF、逐跳重定向、HTML 文本化、抓取上限 | `test/unit/web-tools.test.ts` |
| 回合无步数上限与重复调用熔断 | `test/unit/runtime-loop.test.ts` |
| `tools --json` CLI 接线 | `test/e2e/cli.test.ts`（`tools` 用例） |
| MCP stdio 初始化、发现、调用、坏服务器降级 | `test/unit/mcp-client.test.ts` |
| 命名 CLI 工具无 shell、argv、审批门 | `test/unit/cli-source.test.ts` |
| `mcpServers` / `cliTools` 配置校验 | `test/unit/config-generation.test.ts` |

## 层级选择指引

- **单元（unit）**：单个函数/模块，依赖全部打桩。CI 每次提交必跑。
- **契约（contract）**：锁定跨模块对外行为（如 CI 检查脚本自身的契约、配置 schema）。改坏=明确失败，修改需审批。
- **集成（integration）**：多个真实模块协作（会话内核 + 插件加载 + 工具管线），真实文件系统、无网络。
- **端到端（e2e）**：从入口启动完整产品路径（CLI 子命令、Electron 壳冒烟），需要显示环境。
- **系统级（vm）**：涉及沙箱、权限边界（landlock/审批策略），在隔离环境串行跑。

## 运行与检查命令

```bash
# 一致性检查（仓库测试 ↔ 本表）——遗漏未登记的测试会明确失败
node scripts/ci/check-test-registry.mjs

# 按层级运行
node --test test/unit/
node --test test/contract/
node --test test/integration/
```

## 0.4.0 新增覆盖（P1–P4）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| SSE 累积 / 工具参数拼接 | `test/unit/runtime-sse.test.ts` | unit | 文本、推理、usage、坏块边界 |
| 四工具与路径边界 | `test/unit/runtime-tools.test.ts` | unit | read 截断、edit 唯一性、审批、bash 超时 |
| 回合循环 | `test/unit/runtime-loop.test.ts` | unit | 工具回填、空回复、取消、失败不杀回合 |
| 会话存储 | `test/unit/runtime-store.test.ts` | unit | JSONL 往返、前缀、歧义、标题 |
| CLI 参数 | `test/unit/cli-args.test.ts` | unit | 布尔/值/短选项、缺值=2 |
| 中文宽度 / 按键 / 渲染 | `test/unit/tui-*.test.ts` | unit | CJK、ANSI、方向键、覆盖层、输入窗口 |
| DSH 凭据 | `test/unit/credentials.test.ts` | unit | 四层顺序、脱敏、注释、并发锁 |
| Provider 真 socket | `test/integration/provider-http.test.ts` | integration | 成功、401、400 context、坏块、空闲超时 |
| 四模式与退出码 | `test/e2e/cli-modes.test.ts` | e2e | print/json/rpc、2/9、凭据复用、login 落盘 |
| TUI `@`/`/` 面板 | `test/unit/tui-completion.test.ts` | unit | 行首/空白后 `@`、引号路径、`/` 前缀、目录优先、越界拒绝 |
| 桌面 `@`/`/` 面板 | `test/unit/desktop-completion.test.mjs` | unit | 同一 token 规则、工作区直接子项、隐藏文件、绝对路径与符号链接逃逸 |
| 桌面 IPC/CLI/PTY/路径/会话/主题 | `test/unit/desktop-*.test.mjs` | unit | 通道唯一、allowlist、密钥不进 argv、PTY 固定入口、realpath 越界、脱敏、蓝底白按钮对比度、补全查询边界 |
| 桌面聊天状态机 | `test/unit/desktop-chat-state.test.mjs` | unit | 流式聚合、工具配对、审批、历史/轨迹、token 格式 |
| 桌面 Agent 契约 | `test/unit/desktop-agent-contract.test.mjs` | unit | 审批参数、session/权限/模型/标题/workspace id 边界、main/preload/renderer 通道同步 |
| 桌面工作区注册表 | `test/unit/desktop-workspaces.test.mjs` | unit | ensure 幂等、同名标题去重、改名/逻辑删除、损坏文件回退、cwd 分组与未分组桶 |
| 桌面 Agent 客户端 | `test/unit/desktop-agent-client.test.mjs` | unit | 重启后旧进程迟到 exit 不误报、close 拒绝未完成请求 |
| RPC 对话协议 | `test/integration/rpc-chat.test.ts` | integration | 流式、会话落盘、工具审批、压缩检查点、计划批准后切 acceptEdits、回合中 BUSY 守卫、自动压缩摘要不重复入转录 |
| Electron 壳真实冒烟 | `test/e2e/desktop-smoke.test.mjs` | e2e | 窗口尺寸、原生对话骨架、`@` 补全面板可见、UI 驱动一次 prompt 出气泡、两轮后可预览并跳回首轮；默认跳过，`DESKTOP_E2E=1` 才启动 GUI |

## P6 联网覆盖（对齐 DSH）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| Web seam 选择与截断 | `test/unit/web-seam.test.ts` | unit | 配置命中/未注册/不可用/无候选/多候选、截断不改源数组 |
| DeepSeek Search/Fetch API | `test/unit/web-seam.test.ts` | unit | 端点、Bearer、`{query,count,need_content}`、`results` 映射去重、401 文案、坏 JSON/坏 payload、缺 key 不发请求、`statusCode` 非 200 |
| 服务端搜索映射 | `test/unit/web-seam.test.ts` | unit | `web_search_tool_result` + 引用片段去重、无结果块硬错误 |
| 工具契约与文案 | `test/unit/web-tools.test.ts` | unit | 非信任提示、`Sources:`、引用要求、空结果、截断说明、`queries` 校验、并发轮转合并、抓取上限、degraded/ready |
| Web 配置 | `test/unit/web-config.test.ts` | unit | DSH 默认值、非法 provider/count/URL/env 名、尾斜杠归一 |
| `web` CLI | `test/e2e/cli.test.ts` | e2e | `status --json` 结构、`set` 落盘回读、坏值/缺参退出码 2 |
| 原子写回回归 | `test/e2e/cli.test.ts` | e2e | 全新 `DSH_MIN_HOME` 下 `web set` 必须先建目录（曾 ENOENT） |

## P7 模型设置与检测覆盖（对齐 DSH）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| Provider 目录 | `test/unit/model-catalog.test.ts` | unit | 内置 deepseek/openai 字段、context/maxTokens、默认模型 |
| 自定义 provider 合并 | `test/unit/model-catalog.test.ts` | unit | 合并、默认 apiKeyEnv、拒绝重定义内置、坏 id/相对 URL/缺模型 |
| 配置解析路由 | `test/unit/model-catalog.test.ts` | unit | `providers.<id>` 决定 baseUrl/contextWindow，`loadConfig` 读入 merged 目录 |
| 检测状态 | `test/unit/model-catalog.test.ts` | unit | 凭据 configured/source、current 打标唯一、模型行 current |
| `model provider` CLI | `test/e2e/cli.test.ts` | e2e | `list --json` 结构与 `current`、自定义 provider 增删回读、内置拒绝删除（退出码 2） |
| 桌面 IPC 契约 | `test/unit/desktop-contracts.test.mjs` | unit | `model provider set/rm`、`web status/set`、`balance --json` 白名单、URL/provider/整数校验、argv 禁密钥 |
| 桌面设置页 | `test/e2e/desktop-smoke.test.mjs` | e2e | provider 行与缺 key 标记、当前模型/上下文行、联网选择与提示、余额页结构、添加提供商弹窗默认 tab；默认跳过，`DESKTOP_E2E=1` 启动 GUI |
| 余额查询 | `test/unit/settings-balance.test.ts` | unit | DeepSeek/OpenRouter/Kimi/SiliconFlow 解析、未配置/不支持、401/403/404/429/500/超时/网络/协议错误码、输出脱敏 |
| 余额展示 | `test/unit/desktop-balance-model.test.mjs` | unit | 币种/负数、状态词、钱包与 credits 明细、主卡回退、刷新时间 |

新增测试必须先落进上表 Scope；本表只登记 Scope，不逐文件复制。

## P8 回合中断与空值容错覆盖（真实故障回归）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 转录不变量 | `test/unit/transcript.test.ts` | unit | 未回填 tool_call 补 ERROR、顺序与 id 一致、部分回填只补缺、幂等、`toolCalls: null` 清理 |
| 回合中断不悬空 | `test/unit/runtime-loop.test.ts` | unit | 事件回调抛错后补齐全部 tool 消息；`toolCalls: null` 按纯文本收尾；重复调用第 8 次先回填再中止 |
| Provider 空值 | `test/integration/provider-http.test.ts` | integration | 历史 `toolCalls: null` 不发 `tool_calls`、不抛 null.length |
| 失败回合落盘 | `test/integration/rpc-chat.test.ts` | integration | 中途 500 后会话含 `turn-error`、下一轮历史无悬空 tool_call 且能继续；`permission.set` 写入 `config.json` |
| 失败回合存储 | `test/unit/runtime-store.test.ts` | unit | `appendError` 追加后重放仍只返回 message |
| 服务端 null 字段 | `test/unit/web-seam.test.ts` | unit | `title`/`page_age`/`cited_text` 为 null 时按缺失处理；`capSources(null)` → WEB_PROVIDER_ERROR |
| Shell 方言 | `test/unit/runtime-tools.test.ts` | unit | win32 选 PowerShell（优先 pwsh 7）、posix `/bin/sh`、`DSH_MIN_SHELL` 覆盖、Windows 上 `Get-Location` 可执行 |

## P9 回合导航覆盖

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 预览预算 | `test/unit/desktop-turn-rail.test.mjs` | unit | 空白折叠、49/50 边界、截断 trimEnd、提示词 50 / 回复 120 |
| 回合派生 | `test/unit/desktop-turn-rail.test.mjs` | unit | 用户消息开轮、助手分段取末段、空段落不覆盖、无用户时稳定空数组 |
| 身份稳定 | `test/unit/desktop-turn-rail.test.mjs` | unit | 同内容同数组判定、任一预览/锚点变化即失效 |
| 阅读线与几何 | `test/unit/desktop-turn-rail.test.mjs` | unit | 阅读线二分、首轮之前/末尾兜底、10px 窗口 overscan、中线目标夹紧、两端遮罩 |
| 样式契约 | `test/unit/desktop-turn-rail.test.mjs` | unit | 28px 宽、10px 定距、420px 上限、≤900px 隐藏、减动效 |
| 刻度交互 | `test/e2e/desktop-smoke.test.mjs` | e2e | 两轮后刻度出现、预览文案、点击首轮高亮；默认跳过 |
| 会话池 | `test/unit/desktop-session-pool.test.mjs` | unit | 每会话独立子进程、事件带 `sessionId`、空白会话句柄到首个 prompt 才分配 id、运行中重启被拒、后台回合不阻塞新会话 |
| 生成中切换 | `test/e2e/desktop-smoke.test.mjs` | e2e | 慢回合生成中新建会话并跑完快回合，再切回仍在生成的会话 Stop 可见，最后回到已完成会话；默认跳过 |
| 生成中停止 | `test/e2e/desktop-smoke.test.mjs` | e2e | 慢回合时 Send 隐藏、Stop 占主按钮位，点击后回合并发结束且发送按钮恢复；默认跳过 |

## P10 回合过程卡覆盖

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 分类与目标 | `test/unit/desktop-process-card.test.mjs` | unit | 11 类工具映射、read+图片扩展名→图片、参数坏 JSON 返回 `{}`、目标 80 字截断、`exit N` 解析 |
| 组头归纳 | `test/unit/desktop-process-card.test.mjs` | unit | 去重后的权重排序、前 3 加「等」、无工具时按 running/error/canceled/done 兜底 |
| 思考一行 | `test/unit/desktop-process-card.test.mjs` | unit | 取最新段落首行、未换行不推进、新增 12 字才推进、final 冲刷、120 字截断 |
| 表头与时长 | `test/unit/desktop-process-card.test.mjs` | unit | 8秒/1分7秒/2分/1小时2分、不足 1 秒不报时、运行期按 now 计时、历史无时长 |
| 最短驻留 | `test/unit/desktop-process-card.test.mjs` | unit | 150ms 内不换字、到点换 pending、同值不重排 |
| 滚动几何 | `test/unit/desktop-process-card.test.mjs` | unit | 锚点夹紧 `[0, maxScrollTop]`、24px 跟随边界 |
| 一次成型 | `test/unit/desktop-process-card.test.mjs` | unit | context→reasoning→tool 行序、上下文行只认本回合、输入不被改写 |
| 历史复用 | `test/unit/desktop-process-card.test.mjs` | unit | 从存储消息重建、无计时、错误/取消状态由回合内消息决定 |
| 桌面过程卡 | `test/e2e/desktop-smoke.test.mjs` | e2e | 假 SSE 驱动推理+`read`，一轮合成一张卡、结束即收起、展开可达、答案在卡后；默认跳过 |

## P11 复制与选区覆盖（对齐 DSH MessageIconActions）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 文本准入 | `test/unit/desktop-copy.test.mjs` | unit | 非字符串/空白拒绝、首尾 trim、内部换行保留、CRLF 归一、20 万字符边界与 IPC 契约一致 |
| 选区锚点与摆位 | `test/unit/desktop-copy.test.mjs` | unit | 零面积矩形跳过、多行取末行、上方有位置则上翻、贴顶下翻、左右夹紧、退化视口不出负坐标 |
| 反馈状态机 | `test/unit/desktop-copy.test.mjs` | unit | idle→copied/failed、连点与复制中被吞、settle/reset 回空闲、未知阶段标签回落「复制」 |
| 样式与装配 | `test/unit/desktop-copy.test.mjs` | unit | 22px 幽灵按钮、copied/failed 图标切换、浮层 fixed 且 z-index 低于抽屉、hover 显形与减动效、脚本顺序在 app.js 之前 |
| 回答复制 | `test/e2e/desktop-copy.test.mjs` | e2e | 回合结束后复制行出现、悬停 opacity=1、点击后 aria 变「已复制到剪贴板」、系统剪贴板等于回答正文；默认跳过 |
| 选区复制 | `test/e2e/desktop-copy.test.mjs` | e2e | 选中回答文本后浮层出现且落在内容区、Esc 只收起浮层、点击后标签变「已复制」、系统剪贴板等于选中文本；默认跳过 |
| 打包白名单 | `test/unit/desktop-package-files.test.mjs` | unit | 主进程/preload 的相对导入都在 `build.files` 内且有实体、`index.html` 引用的 renderer 资源可被覆盖、`lib/**` 与根目录脚本的 glob 语义 |
| 构建收尾 | `test/unit/desktop-clean-dist.test.mjs` | unit | `dist` 末尾只留 setup 与 portable 两个交付件：`win-unpacked/`、`builder-debug.yml`、`*.blockmap` 全删，`release/` 不存在时不报错；占用时告警跳过不失败 |
| 打包版复制 | `test/e2e/desktop-packaged.test.mjs` | e2e | 直接跑 `release/win-unpacked/mini-agent.exe`：回答按钮与选区胶囊在**打包产物里**生效、写入系统剪贴板；需先 `npm run dist:dir`（`dist` 会清掉 win-unpacked）且 `DESKTOP_E2E_PACKAGED=1` |
| 打包版渲染 | 同上文件第 3 条 | e2e | 同一个 exe 里答一段带标题/列表/表格/代码的 Markdown：定稿后 h2、`li`、表头、单元格、`python` 语言条、语法 token 全部就位，气泡不残留 `**`，代码卡复制写入剪贴板 |

## P12 回答 Markdown 渲染（对齐 DSH MarkdownText）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 块解析 | `test/unit/desktop-markdown.test.mjs` | unit | 标题/段落/分隔线/围栏（含未闭合）、有序起始值、任务框、嵌套列表、表格对齐、引用递归、追加文本不改已有块 key、空文本无块 |
| 行内语法 | `test/unit/desktop-markdown.test.mjs` | unit | 中文紧邻加粗闭合、行内码保护 `**`、裸 HTML 转义、链接/图片协议白名单、斜体删除线、行尾硬换行 |
| 代码着色 | `test/unit/desktop-markdown.test.mjs` | unit | python 五类 token、未知语言原样转义、`__proto__`/`constructor` 语言名不命中原型、空代码块 |
| 桌面渲染 | `test/e2e/desktop-markdown.test.mjs` | e2e | 假 SSE 回一段带标题/加粗/列表/表格/代码的回答：DOM 落地、定稿后有 token、气泡保留原文、渲染结果无 `**` 残留、代码卡复制写入系统剪贴板；默认跳过 |
| 终端渲染 | `test/unit/tui-markdown.test.ts` | unit | 纯文本走 `wrap` 原路、标题去井号加粗、`- `→`•`、`[x]`→`☑`、代码块语言条与竖线正文且不解析行内、行内粗体/行内码上色不留标记、表格拼竖线丢分隔行、CJK 折行不超宽、引用与分隔线形态 |
| 输入区高度 | `test/unit/desktop-composer.test.mjs` | unit | 空内容落最小高度、多行长高、到顶夹住、小数取整 |
| 输入区主按钮 | 同上 | unit | 空闲只有发送、生成中换成停止且占同一位置、非布尔按空闲 |
| 设置分页 | `test/unit/desktop-settings-nav.test.mjs` | unit | 六页固定顺序、未知页回退通用、上下键两端循环 |
| 输入区装配 | `test/e2e/desktop-smoke.test.mjs` | e2e | 卡片高度 ≥140、输入区 ≥96、工具行在卡片内、停止与发送同在主按钮位 |
| 设置弹窗 | 同上 | e2e | `modal` 容器、五页面板、一次只显一页、导航五项顺序、默认落通用 |

## P13 设置收敛与附件拖放（对齐 DSH）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 可切换模型过滤 | `test/unit/desktop-settings-model.test.mjs` | unit | 只列 `configured` 提供商的模型、当前模型不在集合里退回第一个、全未配置给空清单、脏数据不抛 |
| 删除二次确认 | 同上 | unit | 内置不可删、首点只进入确认、同目标再点才删、换目标不误删、超 3 秒要重新点两次 |
| 附件类型与上限 | `test/unit/desktop-attachment-model.test.mjs` | unit | 四种图片类型、常见文本类型、无扩展名不误判、`.env` 仍算文本、5 MB 边界、256 KB 边界、图片总量 100 MB、总数 20、坏类型只拒自己 |
| 附件拼装 | 同上 | unit | 无附件原样返回、只有附件也成消息、属性与正文转义、读取失败写明只给路径、内联总量封顶后退化成路径 |
| 主进程文件校验 | `test/unit/desktop-attachments.test.mjs` | unit | 真实临时文件：文本/图片通过、exe 与目录被拒、超限文本、路径不存在、批量里好坏分流、超 20 个尾部拒、读文本/拒读图片 |
| 拖放 E2E | `test/e2e/desktop-smoke.test.mjs` | e2e | 合成 `dragenter` 出遮罩、`dragleave` 收起、附件条空态隐藏、preload 暴露 `attachments.accept`、真文件走 IPC 收下文本/拒掉 exe 并读回内容 |
| 通用页精简 | 同上 | e2e | 通用页 `kbd` 数量为 0、凭据文案含 `$DSH_HOME/.credentials.yaml` 与环境变量 |
| 模型页删除按钮 | 同上 | e2e | 两个内置提供商的删除按钮都渲染且 `disabled`、切换下拉在没有可用模型时不列任何选项 |

## P14 厂商目录、Anthropic 协议与密钥边界

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 厂商目录自洽 | `test/unit/model-catalog.test.ts` | unit | 至少 20 家、关键厂商齐全、id/协议/baseURL/环境变量/默认模型/上限逐条合法、`HF_TOKEN`、Anthropic 与 MiniMax 走 anthropic 协议 |
| 自定义厂商协议 | 同上 | unit | 自定义 provider 默认 openai 协议、显式 anthropic 生效、非法协议报错 |
| Anthropic SSE 折叠 | `test/unit/anthropic-provider.test.ts` | unit | 文本/思考/工具参数增量、停止原因映射、error 事件、usage 合并 |
| Anthropic 请求体 | 同上 | unit | system 上提、tool_use/tool_result 块、`input_schema`、`x-api-key`/`anthropic-version` 头、`/v1` 不重复拼 |
| Anthropic 错误归一 | 同上 | unit | 401 → AUTH、坏帧 → PROVIDER |
| 配置不含密钥 | `test/unit/config-secrets.test.ts` | unit | 带 `apiKey` 的 provider 条目被拒且不落盘、正常条目 0600 |
| 密钥守卫 | `scripts/ci/check-secrets.mjs`（`npm run check:secrets`） | ci | 已跟踪文件不出现真实 key 形状、不跟踪 `config.json`/`.credentials.yaml`/`.env` |
| 模型页只列可用厂商 | `test/e2e/desktop-smoke.test.mjs` | e2e | 默认只渲染当前那一家；添加弹窗目录仍 ≥20 家；内置不可删 |
| 登录=一个账号 | 同上 | e2e | 登录页没有厂商选择器，有账号卡 / 凭据输入 / 登录按钮 |
| 输入卡白底 | 同上 | e2e | `.composer-card` 计算样式为纯白 + ≤1.5px 发丝边 |
## P15 统计药丸与轨迹账本（对齐 DSH）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| usage 四桶 | `test/unit/runtime-usage.test.ts` | unit | 未缓存输入/缓存读/缓存写/输出互斥相加、缓存率只算输入侧、缺字段不硬造 |
| SSE usage 字段 | `test/unit/runtime-sse.test.ts` | unit | DeepSeek `prompt_cache_hit_tokens`、OpenAI `cached_tokens`、Anthropic 缓存读写回填 prompt、推理 token |
| 回合采集 | `test/unit/runtime-turn-stats.test.ts` | unit | 步开始/结束、首 token、工具挂在请求它的步、部分快照不提前收口、终稿汇总、脏 usage 截断 |
| 统计折叠 | `test/unit/desktop-stats.test.mjs` | unit | 轮/步/工具、解码速度只算首 token 之后、短窗口不报速度、四桶与缓存率、上下文取最后实报、K/M/B 与百分比向下取整 |
| 轨迹行模型 | `test/unit/desktop-trajectory.test.mjs` | unit | 轮组、行身份稳定、工具输出配对、搜索命中强制展开、system 不渲染、摘要单行化 |
| 会话状态 | `test/unit/desktop-chat-state.test.mjs` | unit | `turns` 初始化、`turn-stats` 按 turnId 覆盖并按 turnIndex 排序 |
| 落盘与恢复 | `test/integration/rpc-chat.test.ts` | integration | 回合结束写 `turn-stats` 行、重载 `initialize`/`session.trace` 返回 `turns`、续聊编号从 3 继续而不复用 turn-1、压缩后统计仍在 |
| 快照透传 | `test/unit/desktop-session-pool.test.mjs` | unit | 会话池返回整份 initialize 快照（窗口/模型/turns），重开 live 会话仍保留 |
| 药丸与轨迹 | `test/e2e/desktop-smoke.test.mjs` | e2e | 两轮后三枚药丸出数（轮/步、tok·缓存命中、% 环），轨迹页按轮分组、点行开详情抽屉；默认跳过 |

## P16 回合内核（TurnRunner）与不变量（P0）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| Turn 身份 | `test/unit/runtime-turn.test.ts` | unit | `turn-<n>` 命名、1-based 序号、时间可注入 |
| 成功回合一次收口 | 同上 | unit | 用户消息入转录、落盘切片从用户消息起、终态统计唯一 |
| 失败回合留痕 | 同上 | unit | `turn-error` 落盘、`started` 语义、失败也写统计 |
| 压缩先于用户消息 | 同上 | unit | 检查点先持久化、摘要 splice 进历史、切片不含摘要（不重复入档） |
| 统计节拍 | 同上 | unit | 步结束给 `final=false` 快照，收口只给一次 `final=true` |
| 懒分配会话 | 同上 | unit | `ensure → persist → append` 顺序，会话 id 生成后检查点可落盘 |
| 无会话 | 同上 | unit | 内存回合 `persisted=false`，不写任何行 |
| 空摘要 | 同上 | unit | `EMPTY` 抛出且历史保持不变 |
| 转录不变量 | `test/unit/transcript.test.ts` | unit | 尾部/中段悬空 tool_call、孤儿 tool 消息、就地修复、幂等 |
| 三编排器共用 | `test/integration/rpc-chat.test.ts`、`test/e2e/cli-modes.test.ts` | integration / e2e | RPC 流式与落盘、print 退出码、压缩后统计仍成对 |

## P17 模块边界守卫、TS 复杂度与公共面拆分（P1）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 分层判定 | `test/unit/ci-import-boundaries.test.mjs` | unit | 目录归层、runtime→settings/mcp/cli 违规、re-export 与动态 import 同样受检、node: 与同层放行 |
| 复杂度口径 | `test/unit/ci-complexity.test.mjs` | unit | 分支计数（if/for/case/catch/三元/&&/\\|\\|/??）、嵌套函数独立计分、类方法键稳定 |
| 基线棘轮 | 同上 | unit | 未登记超标=违规、上升=违规、下降/消失=陈旧、`--update` 拒绝放宽 |
| 工具装配端口 | `test/unit/tool-wiring.test.ts` | unit | `CliToolSpec` 与 `settings.CliToolConfig` 双向可赋值、内核只收 `ToolSource`、CLI 源真实执行 |
| 公共面 | `npm run unused`（knip，`src/legacy.ts` 作为入口） | ci | `index.ts` 只导出 runtime；Harness 桥不被新代码引用 |
| 真实分层 | `npm run check:imports` | ci | 全仓 `src/` 无越层 import |
| 真实复杂度 | `npm run check:complexity` | ci | 887 个函数，51 条历史基线只降不升 |

## P18 事件拦截管道（P2）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 阶段组合 | `test/unit/event-pipe.test.ts` | unit | 左到右依次改写；`null` 短路且后续阶段不执行；空管道同引用透传 |
| 脱敏 | 同上 | unit | 文本/推理增量、工具参数、工具输出、`done` 里的 provider 结果都替换密钥，非文本帧原样 |
| 唯一出口 | 同上 | unit | `runLoop` 的 `onEvent` 只看到拦截后的帧，而返回的 `text` 与用量保持原值（脱敏只作用于展示面） |
| 桌面消费 | `src/cli/rpc.ts` 的 `hooks.stages` | 集成 | RPC 帧在离开进程前已脱敏，桌面无需各自实现 |
## P19 会话仓储接口（P2）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 可换实现 | `test/unit/session-repository.test.ts` | unit | 内存实现与 `SessionStore` 都满足 `SessionRepository`；`TurnPersistence` 是其子集，回合只认这一面 |
| 落盘不变 | 同上 | unit | 换实现不改变调用方语义：create/append/load/list/remove 全走接口 |
| 错误出口统一 | 同上 | unit | 空摘要、未知 id、路径形 id、无头文件一律 `RuntimeError('CONFIG')`，不泄漏 `ENOENT` 等底层异常 |
## P20 回合状态显式化（P2）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 上下文快照 | `test/unit/turn-context.test.ts` | unit | `createTurnContext` 字段逐项对齐、`turn` 与 `createTurn` 的身份一致 |
| 回合独占 | 同上 | unit | 第二个 `enter()` 得到 `BUSY`；别人的 `leave` 不释放；释放后可再次进入 |
| 取消语义 | 同上 | unit | `abort` 只在有在飞回合时返回 true，`reason` 原样传给 `signal` |
| 空闲断言 | 同上 | unit | `assertIdle` 沿用调用方措辞；`waitIdle` 超时返回 false、释放后立即 true |
| 单测穿针 | `test/unit/runtime-turn.test.ts` | unit | `runTurn` 只认 `context`，`onStart` 收到完整快照 |
| 行为不回归 | `test/integration/rpc-chat.test.ts` | integration | RPC 的 BUSY 拒绝、取消、shutdown 等待与以前一致 |
## P21 版本单一来源（0.5.0）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 三处清单一致 | `test/unit/version.test.ts` | unit | `VERSION` == `package.json` == `package-lock.json`（含 `packages['']`）== `desktop/package.json` == `desktop/package-lock.json` |
| 无版本副本 | 同上 | unit | MCP 握手、HTTP user-agent、桥契约不写死 `x.y.z`，一律读 `runtime/version.ts` |
| 产物自检 | `scripts/build.mjs` | build | `dist` 的 `version` 输出必须等于清单版本，`help` 必须能加载整条 CLI 链 |

## P22 机制加固（P20-1..P20-11，0.5.0）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 审批与取消竞速 | `test/unit/runtime-approval.test.ts`、`test/unit/runtime-tools.test.ts` | unit | 已中止不发起回调、等待中 abort、迟到批准不落文件 |
| RPC 取消清卡 | `test/integration/rpc-chat.test.ts` | integration | 审批卡等待中 cancel → 关闭卡片、下一 prompt 不被 BUSY 拒绝 |
| 工具结果 spill | `test/unit/spill.test.ts` | unit | 预算内/错误/read 不落盘、通知与头尾预览、保存失败保留原文 |
| spill 生命周期 | `test/unit/spill.test.ts`、`test/unit/runtime-store.test.ts` | unit | 会话目录、私有文件名、删除会话、30 天清理、`cleanupDays=0` |
| 重复调用护栏 | `test/unit/repeat-guard.test.ts`、`test/unit/runtime-loop.test.ts` | unit | 键序规范化、3/5 提醒、8 次同结果只读/副作用不执行、换签名重置 |
| 未决调用分级 | `test/unit/transcript.test.ts` | unit | `TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED` 分流、已回填不重复 |
| 无模型修剪 | `test/unit/prune.test.ts` | unit | 阈值、头尾保留、标记、码点切片、不改源数组 |
| 结构化压缩 | `test/unit/compact.test.ts`、`test/unit/runtime-turn.test.ts` | unit | 80% 阈值、16% 尾部、空尾部、摘要模板、溢出只重试一次 |
| 工具级提示 | `test/unit/system-prompt.test.ts` | unit | 普通/计划模式工具清单、bash 退出码、完成证据、计划建议 |
| 审批三态契约 | `test/contract/tool-approval-parity.test.ts` | contract | plan/deny 拒绝且不弹卡、ask 批准/拒绝、acceptEdits 差异、未知工具与 todo_write |
| read 流式/字节 | `test/unit/runtime-tools.test.ts` | unit | 字节上限与续读提示、二进制拒绝、`readRoots`、行号 |
| bash 部分输出 | `test/unit/runtime-tools.test.ts` | unit | 超时保留已输出、`[exit code: N]`、取消/超时错误位 |
| todo 状态 | `test/unit/repeat-guard.test.ts`、`test/unit/runtime-turn.test.ts`、`test/unit/runtime-store.test.ts` | unit | 整表校验、`todo-updated` 事件、回合加载、JSONL 往返与删除 |

## P23 子 Agent 与设置（0.5.0）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 一次性子代理驱动 | `test/unit/subagent-driver.test.ts` | unit | 平衡前缀不含在飞轮、父子数组互不串改、失败 stopReason、取消级联、dispose 幂等、token 预算、无步数上限、失败保留步数、子会话 transcript 落盘 |
| 管理器并发与快照 | `test/unit/subagent-manager.test.ts` | unit | FIFO 信号量、waiting/running/settled、started/finished 配对、未知 interrupt no-op、已结算记录按条数/保留期清理 |
| 委派工具 schema 与深度 | `test/unit/subagent-source.test.ts` | unit | 无后台参数、权限只收紧不放宽、toolFilter 强制拦截、深度上限 PERMISSION |
| 子会话可视化 | `test/integration/rpc-subagent.test.ts` | integration | 子会话文件含完整 transcript、列表 sessionId 可打开、父回合拿到报告 |
| 七项设置 | `test/unit/settings-ui.test.ts`、`test/unit/settings-subagent.test.ts` | unit | 默认值、非法枚举/越界 CONFIG、原子写回只改目标键 |
| 设置分页 | `test/unit/desktop-settings-nav.test.mjs` | unit | 子 Agent 页命中、既有六页顺序、未知页回退 |
| 同步契约 | `test/unit/settings-sync-contract.test.ts` | unit | 八类不同步字段白名单、冲突解析 |

## P24 资源视图与图像输入（0.5.0）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 图像存储 | `test/unit/image-store.test.ts` | unit | magic 嗅探、sha256 内容寻址去重、坏 hash 拒绝 |
| 三档预算 | `test/unit/image-budget.test.ts` | unit | 单图/张数/累积 20 MiB、最旧先 offload、reason |
| 能力门与占位 | `test/unit/image-gate.test.ts` | unit | 未声明 image 走占位、三条固定文案 |
| 六步管线 | `test/unit/image-pipeline.test.ts` | unit | 文本路由不装配像素、跳过坏格式、句柄+像素双块、空图说明 |
| `read_image` | `test/unit/read-image.test.ts` | unit | 钉根、`IMAGE_UNSUPPORTED_FORMAT`、结果带 image block |
| Provider 装配 | `test/unit/provider-image.test.ts` | unit | OpenAI data URL、Anthropic 裸 base64/file、tool_result blocks |
| 资源视图注册/派发 | `test/unit/desktop-viewer.test.mjs` | unit | priority→detect→exts→兜底、重复 id、disposer |
| Viewer IPC 契约 | `test/unit/desktop-viewer-contract.test.mjs` | unit | 通道唯一、绝对路径/../NUL/超长拒绝 |
| Viewer 读路径 | `test/unit/desktop-viewer-io.test.mjs` | unit | realpath 钉根、文本/二进制/图片分支 |
| 桌面 CLI 白名单 | `test/unit/desktop-cli-allowlist.test.mjs` | unit | 扫 `main.mjs` 全部字面量 `cli.run` 必须放行、`settings show --json` 必在表内、prompt 走可空校验（回归 2026-12-06 设置页空白的白名单漏登记） |
| 提示图片可空 | `test/unit/desktop-viewer-contract.test.mjs` | unit | `undefined`/`[]` 合法、非空数组仍逐项校验、空字符串拒绝（回归 2026-12-06 发送失败的 `attachment paths must not be empty`） |

## P25 记忆与跨会话（0.5.0）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 双层记忆存储 | `test/unit/memory-store.test.ts` | unit | 项目/私有分文件、幂等去重、坏行容错、5 条/4000 字预算 |
| 轻量索引 | `test/unit/memory-index.test.ts` | unit | CJK 二元切词、命中排序、空查询回退 |
| 写入权限矩阵 | `test/unit/memory-tools.test.ts` | unit | plan/deny 拒绝、私有必确认、项目直写、参数错误写前失败 |
| 跨会话引用 | `test/unit/session-reference.test.ts` | unit | 快照截断、XML 转义、未知 id 抛 CONFIG、无 sessions 明确失败 |

## P26 回合内核可靠性与入口收口（0.5.0）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 门闩释放 | `test/integration/rpc-chat.test.ts` | integration | 图片读取失败报 `CONFIG`、同进程下一条 prompt 不被 `BUSY` 拒绝、`shutdown` 不等 30 s 兜底（回归 2026-12-06 的永久 BUSY） |
| 会话身份与行校验 | `test/unit/runtime-store.test.ts` | unit | 头 id 被改写仍以文件名为身份、`append` 拒绝非八位十六进制、坏 message 行/非对象行丢弃（回归 2026-12-06 的路径逃逸与脏行透传） |
| 分层越界 | `test/unit/ci-import-boundaries.test.mjs` | unit | 逃出分层根（`src/`）的相对导入判违规、`src` 内未登记层仍按 root 判（回归 2026-12-06 的规则漏洞） |
| 单一入口与 deny | `test/e2e/cli.test.ts`、`test/unit/permissions.test.ts` | e2e+unit | 只经 `bin/dsh-min.mjs` 一条路由、`deny` 仍只读且不给 `exit_plan_mode`、弃用提示只进 stderr、其余模式无提示 |
| 持久化边界 | `test/unit/live-transcript.test.ts`、`test/unit/runtime-turn.test.ts` | unit | mark 只对同一代有效、replaceAll 保持数组身份、压缩后旧标记返回空切片、溢出压缩不重复追加摘要（回归 2026-12-06 的下标同步） |
| 桌面图片附件 | `test/unit/desktop-attachment-model.test.mjs`、`test/e2e/desktop-smoke.test.mjs`、`test/integration/rpc-chat.test.ts` | unit+e2e+integration | 附件条目必须带 `path`（回归 2026-12-06 的 `attachment path must be a non-empty string`）、打包应用里拖入图片后 kept 条目保留路径、真实 PNG 经 RPC 送达 provider 时请求体含 `image_url` data URL |
| 图片能力三态 | `test/unit/image-capability.test.ts`、`test/unit/image-pipeline.test.ts`、`test/integration/rpc-chat.test.ts` | unit+integration | 声明 > 目录 > unknown；unknown 不静默降级；纯文本路由无像素但占位给出可读副本（回归 2026-12-06 的“只留 sha256、工作区找不到图”） |
| 视觉代看 | `test/unit/vision-fallback.test.ts`、`test/integration/rpc-chat.test.ts` | unit+integration | 纯文本主路由下选同厂商视觉模型 → 跨厂商 → 无候选返回 null；同厂商多款视觉模型全部入列、隐藏路由排最后；代看请求真的带 `image_url`，主请求收到描述且仍无像素；只认该厂商自己的凭据（回归 2026-12-06 的“图片依然看不到”） |
| 大图预算 | `test/unit/image-budget.test.ts` | unit | 3.4M base64（2.5 MB 截图）在默认 6 MiB 单图预算内不再被丢弃（回归 2026-12-06 的“大 PNG 只剩 all images were omitted”） |
| 长提示词 | `test/unit/desktop-contracts.test.mjs`、`test/e2e/desktop-smoke.test.mjs` | unit+e2e | 52k 字符经 IPC 可发送、1,000,001 才拒绝（回归 2026-12-06 的 `prompt too long`） |

## P27 六项 P0/P1 修复（2026-12，0.5.0 终端版本）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 回合内实时权限 | `test/unit/runtime-turn.test.ts`、`test/integration/rpc-chat.test.ts` | unit+integration | 同回合 plan→acceptEdits 后 write 真正落盘（回归 P0：权限上下文被展开固化）、allow→plan 后下一次调用立即拒绝 |
| 令牌预算与取消步数上限 | `test/unit/runtime-turn.test.ts`、`test/unit/subagent-driver.test.ts` | unit | 超预算下一请求 `BUDGET`、子代理收口为 `max-tokens` 且保留已执行步数、主/子回合均无步数截断 |
| 门禁全绿与统一 | `tests/contract/ci-contract.test.mjs`、`test/unit/desktop-agent-contract.test.mjs` | contract+unit | `test/` 与 `tests/` 同等禁删、prompt 上限 1M（回归 20k 误拒）、复杂度基线只降不升 |
| 会话级路由 | `test/unit/desktop-session-pool.test.mjs` | unit | subagent 查询只发给拥有该会话的进程、未打开返回空、空闲 LRU 淘汰且运行中不淘汰 |
| 资源热点 | `test/unit/runtime-store.test.ts`、`test/unit/runtime-turn.test.ts`、`test/unit/desktop-markdown.test.mjs`、`test/unit/desktop-process-card.test.mjs` | unit | 会话列表元数据缓存随写入失效、回合返回最终任务单、Markdown 增量解析与全量解析逐字符等价、时间线前缀复用且结果与全量一致 |

## P28 桌面交互（2026-12，0.5.0 终端版本）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 右键菜单模板 | `test/unit/desktop-context-menu.test.mjs` | unit | 输入框含粘贴且 editFlags 置灰生效、只读区只给复制/全选、空白不弹（回归：输入框无法右键粘贴） |
| 关窗与托盘 | `test/unit/desktop-window-lifecycle.test.mjs` | unit | × 只 hide、托盘退出放行、无托盘退化为关闭、菜单动作映射（回归：点 × 直接退出） |
| 滚动对齐 | `test/unit/desktop-scroll-policy.test.mjs`、`test/unit/desktop-process-card.test.mjs` | unit | 贴底 24px 判定、发送/回合结束/切会话强制落底、上翻不被新内容拽走（回归：发送后视图停在上一轮） |
| IPC 通道 | `test/unit/desktop-contracts.test.mjs` | unit | `desktop:app:quit` 与 preload 一致、通道名唯一 |

## P30 目标轮次、软令牌与停滞看门狗（2026-12，0.5.0 终端版本）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| goal 状态机 | `test/unit/goal-state.test.ts` | unit | 创建/编辑/暂停/恢复/完成/阻塞、200 轮与 1B 默认、`stalledRounds`、旧行缺字段容错、`time-limit` 仅解码 |
| 轮次驱动 | `test/unit/goal-runner.test.ts` | unit | 准入只计一次、人类抢占让位、取消/异常暂停不重试、round-limit、stalled、令牌 80%/100% 提醒、clear 后旧驱动不写回 |
| 会话级生命周期 | `test/unit/goal-session.test.ts` | unit | 只显式创建、未完成不可替换、pause/resume/clear、load 后 disarmed；clear 先停续行再落墓碑，落盘失败也保持 disarmed |
| `/goal` 解析与状态 | `test/unit/goal-command.test.ts` | unit | show/create/edit/pause/resume/clear、控制词必须占满整行、`/goal edit` 缺目标 `CONFIG` |
| goal 配置 | `test/unit/settings-goal.test.ts` | unit | 默认 200/1B/60/120/3、范围错误、abort 必须大于 warn、五项环境变量覆盖 |
| 停滞看门狗 | `test/unit/runtime-loop-stall.test.ts` | unit | 完全无事件先 warning 后 `TIMEOUT`；持续文本事件超过 abort 阈值仍正常完成（回归：把总时长当硬闸） |
| goal 持久化 | `test/unit/runtime-store.test.ts` | unit | `goal` 行往返、null 墓碑、最后合法行胜出、旧会话无行返回 null |
| 桌面目标条 | `test/unit/desktop-chat-state.test.mjs` | unit | `goal-*` 投影到 `state.goal`、提醒进入时间线、clear 后清空 |
| 会话仓储兼容 | `test/unit/session-repository.test.ts`、`test/unit/session-reference.test.ts` | unit | MemoryRepository/fixture 带 `goal:null`，旧构造不破 |
| 无步数上限回归 | `test/unit/runtime-turn.test.ts`、`test/unit/subagent-driver.test.ts` | unit | 主/子回合均无 64/16 步截断；预算只由 `maxTokens` 收口 |



| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 子进程失败诊断 | `test/unit/desktop-agent-diagnostics.test.mjs` | unit | stderr 只留尾部且不无限增长、退出信息带出错行、运行时缺失/配置损坏/密钥失效/路径消失各有可执行提示（回归：`agent exited with code 1` 无任何线索） |
| 运行时前置检查 | `test/unit/desktop-agent-diagnostics.test.mjs` | unit | node 与入口脚本缺失各自单列，不再等到第一次发消息才报错 |
| 配置一代备份 | `test/unit/config-backup.test.ts` | unit | 覆盖前留下 `config.json.bak`、内容未变不重写备份、备份路径固定（回归：更新后本地模型配置无可恢复副本） |

## P31 输入区贴底、回合尾部与更新提示（2026-12，0.5.0 终端版本）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 输入区高度 | `test/unit/desktop-composer.test.mjs`、`test/unit/desktop-composer-layout.test.mjs` | unit | 83/208 是 104/260 的 80%、卡片上下 6px、聊天网格不再保留固定 50px 空行（回归：输入卡悬浮在半空） |
| 回合尾部读数 | `test/unit/desktop-turn-tail.test.mjs` | unit | 状态/用时/步数/用量/时钟一次算齐、流式隐藏、失败/取消、turnId 优先于序号、缺统计时只报状态（回归：尾部编造「用时 0 秒」） |
| 尾部格式 | 同上 | unit | 不足一秒按一秒、分钟/小时剩余、同日 HH:mm、跨日补日期、跨年补年份 |
| 更新版本比较 | `test/unit/desktop-update.test.mjs` | unit | v 前缀/预发布、三段数字比较、非法版本返回 null |
| 更新状态机 | 同上 | unit | 新版本 available、同版本/404 current、6 小时缓存、force、并发单请求、失败 error 且不写缓存 |
| 更新缓存清理 | 同上 | unit | 坏缓存丢弃并重写合法缓存、超过 1 小时的 `update-check*.tmp` 删除、新临时文件保留 |
| 更新按钮视图 | 同上 | unit | 只有 available 且 https 才显示，其他状态全部隐藏 |
| 通用页手动检查 | 同上、`test/e2e/desktop-smoke.test.mjs` | unit+e2e | 未检查/检查中/已最新/有更新/失败五种文案与动作；force 绕过缓存；按钮在 general 页真实存在 |
| release 收尾 | `test/unit/desktop-clean-dist.test.mjs` | unit | `release/` 只留两个 exe，`latest.yml`、blockmap、解包目录一并清掉 |

## P32 点击式语音输入（2026-12，0.5.0 终端版本）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| WAV 编码 | `test/unit/desktop-voice.test.mjs` | unit | 44 字节头、16k/单声道/PCM16、降采样保幅度、草稿拼接、`mm:ss` |
| WAV 校验 | 同上 | unit | 拒绝空负载/非 RIFF/非 16k/立体声/超 8MB/超 31 秒；SAPI 在 `fmt` 后附 2 字节 `cbSize` 仍能定位 `data`（回归：真实 WAV 报「录音为空」） |
| 错误码 | 同上 | unit | `VOICE_UNAVAILABLE/VOICE_EMPTY/VOICE_FAILED` 闭集，缺 PowerShell、退出码 3、空输出、进程失败各自命中；空结果文案必须是「没有识别到语音」 |
| 静音 | `desktop/renderer/voice-input.cjs` | unit+e2e | 录音 RMS 低于 0.001 或不足 0.2 秒直接提示「没有识别到语音」，不调用识别 |
| 临时文件 | 同上 | unit | 每次 `mkdtemp` 独立目录，成功/失败都删；非 Windows 直接拒绝 |
| 点击录音 | `test/e2e/desktop-smoke.test.mjs` | e2e | 按钮在输入卡内、初始不录音、点击才开、停止后文字落进草稿（Chromium 假麦克风 + 16k TTS WAV + SenseVoice） |
| 打包版 | `test/e2e/desktop-packaged.test.mjs`、`release` 冒烟 | packaged e2e | 重编译 exe 内语音入口、输入区布局、更新按钮与首屏都可用 |

## P33 SenseVoice 语音插件（2026-12，0.5.0 终端版本）

| 能力 | 测试文件 | 层级 | 抓什么 |
| --- | --- | --- | --- |
| 模型检查 | `test/unit/desktop-speech-plugin.test.mjs` | unit | 三个文件按字节数齐全才算就绪、缺一个就列出该文件；空目录列出全部 |
| 下载校验 | 同上 | unit | `.part` 落盘、进度回调、大小与 SHA-256 双重校验、成功后原子改名；大小错/SHA 错都不留目标文件 |
| 下载回退 | 同上 | unit | 镜像 404/500 换下一个源；全部失败给出「下载 a.bin 失败」 |
| 插件启停 | `test/unit/desktop-speech-plugin.test.mjs`、`test/e2e/desktop-smoke.test.mjs` | unit+e2e | 模型存在默认启用、关掉后 `disabled`、转写拒绝 `VOICE_UNAVAILABLE`；插件页真实点击「关→开」状态从 `disabled` 回到 `ready`；模型缺失时下载失败停在 `error` 不假装就绪 |
| 目录约束 | 同上 | unit | 空值/NUL/超长路径拒绝 |
| 设置插件页 | `test/e2e/desktop-smoke.test.mjs` | e2e | 插件页显示「已就绪」、模型目录、开关打开；按 `plugins` 停留时只显示插件页 |
| SenseVoice 识别 | `test/e2e/desktop-smoke.test.mjs` | e2e | 假麦克风 + 16k TTS WAV 走完 `getUserMedia → IPC → SenseVoice + VAD → 草稿`，中文内容包含「检查今天」 |
| 打包版 | `test/e2e/desktop-packaged.test.mjs`、`release` 冒烟 | packaged e2e | 重编译 exe 内 SenseVoice 插件、模型目录、语音入口与设置页都可用 |
