# mini-agent desktop

Electron + node-pty + xterm.js 的桌面壳。它不实现第二套 Agent：窗口里的终端直接运行仓库根的 `bin/dsh-min.mjs`，会话、模型、凭据、工具审批全部复用 CLI。

## 运行

```powershell
cd desktop
npm install
npm start
```

`npm install` 会自动执行 `postinstall`：
- `scripts/prepare-vendor.mjs` 把 `@xterm/xterm` 与 `addon-fit` 复制到 `renderer/vendor/`（生成物，不入库）；
- `scripts/prepare-native.mjs` 把 `node-pty` 的 `prebuilds/win32-x64/*` 复制到 `build/Release/`，供 winpty fallback 使用。

本机没有 Visual Studio 也能安装：`node-pty` 是 N-API prebuild，不需要按 Electron ABI 重编译。

打包时 `scripts/prepare-node.mjs` 会把**当前构建用的 Node**复制成 `resources/runtime/node.exe`，安装后的机器不需要另装 Node。

## 开发冒烟

```powershell
$env:DSH_MIN_CWD='D:\ai_my_project\mini-agent'
$env:DSH_MIN_API_KEY='test-key'
$env:DESKTOP_SMOKE_SHOT='D:\ai_my_project\mini-agent\docs\desktop-ui-implementation.png'
npm run start:smoke
```

输出一行 JSON（窗口尺寸、运行时根、workspace、主题），并截图。真实窗口 E2E：

```powershell
$env:DESKTOP_E2E='1'
node --test ..\test\e2e\desktop-smoke.test.mjs
```

## 打包

```powershell
$env:ELECTRON_BUILDER_BINARIES_MIRROR='https://npmmirror.com/mirrors/electron-builder-binaries/'
npm run dist          # NSIS 安装器 + portable
npm run dist:dir      # 只出 release/win-unpacked
```

`build.electronDist` 指向 `node_modules/electron/dist`，打包不再下载 Electron；仍建议设置上面的镜像变量，NSIS/7zip 首次需要下载。

产物只有两个交付件（`dist` 末尾自动跑 `clean-dist.mjs`，中间产物不留在 `release/`）：

- `release/mini-agent-0.5.0-x64-setup.exe`
- `release/mini-agent-0.5.0-x64-portable.exe`

需要看解包目录时用 `npm run dist:dir`，它会保留 `release/win-unpacked/mini-agent.exe`；目录被占用导致清理跳过时，关掉应用后跑 `npm run dist:clean`。

安装包未签名；首次运行 SmartScreen 会提示。图标在 `assets/icon.png`。

## 结构

```text
main.mjs              app/window/单实例/生命周期/IPC 路由
preload.cjs           contextBridge；sandbox 下 CJS
lib/contracts.mjs     通道常量、CLI allowlist、参数校验
lib/session-pool.mjs  每会话一个 RPC 子进程；事件带 sessionId，切视图不杀回合
lib/pty-manager.mjs   node-pty spawn/write/resize/kill
lib/cli-bridge.mjs    固定命令 execFile；登录走 stdin
lib/paths.mjs         workspace realpath 授权
lib/sessions.mjs      sessions/doctor 输出整形
renderer/index.html   结构
renderer/app.js       状态机；无框架、无 Node；多会话视图缓存
renderer/chat-state.cjs   事件→视图模型
renderer/process-card.cjs    过程卡纯模型：回合分组、行派生、归纳、思考摘要、时长、锚点
renderer/process-card-ui.cjs 过程卡 DOM：表头/组头/行、驻留定时器、折叠、遮罩
renderer/turn-rail.cjs    回合导航纯几何与预览预算
renderer/turn-rail-ui.cjs 刻度 DOM、滚动跟随、悬停/聚焦预览
renderer/theme.css    design tokens、玻璃、浅/深主题
renderer/session-running.css 侧栏后台会话运行点
renderer/copy-model.cjs    复制纯模型：文本准入、选区锚点、浮层摆位、反馈状态机
renderer/copy-ui.cjs       复制 DOM：回答复制行、选区复制胶囊
renderer/copy-actions.css  复制按钮与浮层样式
renderer/markdown.cjs      回答渲染：块/行内解析、五类 token 着色、增量复用
renderer/composer-model.cjs 输入区纯模型：高度夹取、发送↔停止主按钮、空草稿判定
renderer/turn-tail.cjs     回合尾部纯模型：状态/用时/步数/用量/时钟/复制文本
renderer/turn-tail-ui.cjs  回合尾部 DOM：状态点、读数、复制对勾
renderer/update-model.cjs  侧栏更新按钮视图：只有 available + https 才显示
lib/update.mjs             远端 release 检查：版本比较、6 小时缓存、原子写与临时文件清理
renderer/voice-wav.cjs     语音 WAV 纯函数：降采样、PCM16 编码、草稿拼接、时长格式
renderer/voice-input.cjs   语音录音编排：点击才开、电平、30 秒上限、runId 让迟到结果失效
lib/voice-transcribe.mjs   语音 WAV 校验与 SAPI 旧实现（单测保留；桌面默认走 SenseVoice）
lib/speech-plugin.mjs      语音插件：模型检查、下载/SHA 校验、启停、常驻 Worker、转写
lib/sensevoice-worker.cjs  SenseVoiceSmall + Silero VAD 独立识别进程（CJS，内置 node.exe 运行）
renderer/settings-nav.cjs   设置弹窗分页模型：分页顺序、未知页回退、键盘循环
renderer/markdown.css      Markdown 排版：标题/列表/表格/代码卡数值
```

## 输入区

- 输入卡贴住窗口底边，上下各留 6px；聊天网格不再保留底部 50px 空行，空会话时对话区多出约 80px。
- 空输入高度 83px、最大 208px，都是旧值 104/260 的 80%；宽度和发送按钮位置不变。
- JS 夹取值在 `composer-model.cjs`，CSS 两处在 `theme.css`，`desktop-composer-layout.test.mjs` 断言两边同值。

## 语音输入

- 麦克风在输入卡工具栏内（模型 chip 与发送按钮之间），**点击才开**，不常开、不唤醒、不做流式字幕；再点停止后转写文字追加到草稿。
- 采集为 16kHz 单声道 PCM16 WAV，30 秒自动停；主进程把 WAV 交给常驻的 SenseVoiceSmall（含 Silero VAD）子进程，本地离线识别，音频不落远端。
- 模型默认在用户目录 `~/ai_model/models/sensevoice`：`model.int8.onnx`、`tokens.txt`、`silero_vad.onnx`。首次加载约 1.5 秒，之后单段识别约 0.15 秒；模型加载在独立进程，不阻塞窗口。真实目录可用 `MINI_AGENT_SENSE_MODEL_DIR` 或设置页「选择目录」覆盖，不写入仓库。
- 设置「插件」页第一个插件是「语音识别」：可启用/停用、选择模型目录、重新加载；模型缺失时显示「下载模型（约 240MB）」，走 `hf-mirror.com`，`.part` 落盘、大小与 SHA-256 校验后原子改名。模型存在时默认启用；关闭后麦克风仍显示，但点击会提示去插件页开启。
- 没录到有效声音、识别结果为空时明确提示「没有识别到语音，请再说一次」，不会把空结果塞进草稿。
- 权限只放行主窗口的 `media` + `audio`；插件未启用/模型缺失/下载中/加载中返回 `VOICE_UNAVAILABLE`，识别为空返回 `VOICE_EMPTY`，其余失败为 `VOICE_FAILED`。
- 冒烟用 Chromium 假麦克风喂 16k TTS WAV，真实走完 `getUserMedia → 编码 → IPC → SenseVoice → 草稿`；设置插件页另有独立冒烟，断言「已就绪」与模型目录。

## 回合尾部与更新

- 回答结束后，正文下方出现一行弱化尾部：状态 · 用时 · 步数 · 用量 · 本地时间，复制按钮在右侧；流式中不显示。数据来自 `turn-stats`，历史消息缺统计时只报状态与时间。
- 远端 release 高于当前版本时，左侧账号行右侧出现「更新 x.y.z」；点击由主进程打开 https 发布页，不做下载/自替换。检查结果缓存 6 小时，404/断网静默隐藏；缓存为原子写，超过 1 小时的临时文件在下次检查时清掉。
- 设置「通用」里同时有更新行：显示当前版本、上次检查时间和结论，可手动强制检查；发现新版本时按钮变为「打开发布页」。自动检查失败只在设置页显示，不打断对话。

## 回答渲染

- 模型输出按 Markdown 解析成 DOM：标题、段落、列表（含任务框、嵌套、有序起始值）、引用、表格（横向滚动容器）、代码块（语言条 + 复制 + 五类 token 着色）、行内码、粗斜体、链接、图片。
- 流式只重建尾部 2 块、其余按块 key 复用；定稿时整树重建一次，把代码高亮、表格这些"会重排"的部分一次落地。超过 12 万字符降级为纯文本，避免长回答卡滚动。
- 只放行 `http/https/mailto` 链接与绝对 `http(s)` 图片；正文一律先转义，裸 HTML 当文本，不走 `innerHTML` 拼接模型原文。
- 代码卡的复制走 `desktop:clipboard:write`，取 `pre.textContent`（高亮后的 DOM 也能原样复制）；整条回答的复制取渲染层保留的原文（`mdSource`），贴到别处仍是 Markdown。

## 复制

- 回答结束后，气泡左下角出现复制按钮（悬停或 Tab 聚焦时显形），点击写入系统剪贴板，图标在 1 秒内变为对勾。
- 在对话里选中任意文字，选区末端上方浮出「复制」胶囊；复制后显示「已复制」，1 秒后自动收起。
- 两条路径都走 `desktop:clipboard:write`：渲染层没有剪贴板权限，写入由主进程的 `clipboard` 完成，文本先过 `assertClipboardText`（非空、≤ 20 万字符、无 NUL）。
- 打包版要重新 `npm run dist` 才会有这两个入口；旧安装包/便携版是在功能之前构建的，装回去也看不到。打包后可用 `DESKTOP_E2E_PACKAGED=1 node --test test/e2e/desktop-packaged.test.mjs` 直接验收 exe。

## 安全边界

- Renderer：`nodeIntegration=false`、`contextIsolation=true`、`sandbox=true`，没有 Node/fs。
- IPC：固定通道 + 参数类型/范围校验；sender 必须是主窗口且 URL 是 `file://.../renderer/index.html`。
- PTY：只 spawn 固定入口；`cwd` 必须 realpath 在授权根内；不接受任意 shell 命令。
- CLI：只允许 `sessions/model/whoami/doctor/contract/update/login/logout` 的固定动词；密钥只从 stdin 进入，绝不进 argv。
- 导航/新窗口/权限请求一律拒绝；日志不写密钥与完整会话。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| `File not found: ...winpty-agent.exe` | 重新 `npm run postinstall`，确认 `node_modules/node-pty/build/Release/` 有 prebuild 文件 |
| ConPTY 启动失败 | 已默认 `useConpty:false` 走 winpty；不要强行开启 |
| 窗口空白/终端不启动 | 看主进程 stderr；确认 `bin/dsh-min.mjs` 能被当前 Node 加载 |
| 打包时 Electron 下载卡住 | 确认 `electronDist` 生效；清理 `%TEMP%\electron-download-*` |
| 状态栏换行 | PTY 列数取 `term.cols - 1`，给 xterm 留一列 |
