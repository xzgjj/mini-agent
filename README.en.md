# mini-agent

[中文](README.md) | **English**

## About

- A minimal terminal agent: its features and architecture borrow from pi and DeepSeek Harness, refined over several rounds of experiments.

For multi-turn work it is still weak at driving large projects; the details and maturity still trail a full agent, but it is fine for daily use and works as a fallback.

## Features

It follows the feature design of several agents and covers chat and project work in both terminal and TUI form; the model loop, orchestration and other deep parts still need work, and the terminal experience still trails mature agents.

- **Works out of the box**: built-in `read` / `write` / `edit` / `todo_write` / `bash`, plus `web_search` / `web_fetch`; every path is locked to the workspace, escaping `..` is rejected outright, and `read` is capped at 51,200 bytes, 2,000 lines and 2,000 chars per line.
- **Web access on by default**: search goes through DeepSeek's native Anthropic Messages (queries run in parallel, results are merged and de-duplicated by URL); fetch uses local HTTP (refuses private and loopback addresses, re-validates every redirect hop); external content is always marked untrusted and the model is told to cite its sources.
- **Extensible tool sources**: MCP stdio servers and named CLI tools are declared in `config.json` and exposed to the model as `mcp__<server>__<tool>` and `cli__<name>`; CLI arguments are passed as argv and never through a shell, and a broken MCP server degrades instead of taking the session down.
- **Reliable turns**: a 1,200,000 ms watchdog, tool failures returned as tool results, reminders on the 3rd/5th exact repeat, a hard stop only on the 8th identical call with the same result (or an 8th side-effecting call), and a 64-step cap per turn; an interrupted turn distinguishes `TOOL_OUTCOME_UNKNOWN` from `TOOL_NOT_STARTED` and fills in orphaned tool calls, so the next request never hits the provider's 400.
- **Compactable long sessions**: token counts are estimated from CJK/ASCII; at 80% of the window oversized tool results are pruned without the model, and only then is a structured summary generated with the most recent 16% kept verbatim; the summary is stored as a checkpoint and resume rebuilds “summary + retained tail + messages after the checkpoint”.
- **Image input**: `read_image` and desktop attachments share one six-step pipeline (magic sniffing → sha256 content addressing → three budgets for image size, image count and 20 MiB → capability-gate placeholder → provider assembly); pixels are only sent when `model.inputModalities` declares `image`, otherwise a fixed placeholder text is used.
- **Sub-agents**: the `subagent` tool runs a one-shot subtask in its own message array and tool surface, while the parent freezes depth, permissions, allowlist and budget; aborting the parent cascades to the child, and the result comes back as a single tool message. Off by default; enable with `settings set enabled true`.
- **Memory and cross-session**: project-level and private-level JSONL memory (de-duplicated, appended under a lock, bad lines skipped), and the system prompt injects at most 5 entries / 4,000 chars; `reference_session` replays an 8,000-char snapshot of another session read-only.
- **Desktop resource view**: text, images, Markdown and HTML share one tab set, with the viewer dispatched by priority → detect → extension; read paths are pinned to the root via realpath, and HTML runs in a sandbox without `allow-same-origin`.
- **Terminal experience (TUI)**: full-screen UI, status bar, `@` file completion, `/` command palette, per-call approval cards; answers render as ANSI Markdown, so headings, lists, tables and code blocks no longer show raw source, and wrapping follows display width (CJK counts as 2 columns).

## Install

### Build the desktop app (Windows x64)

Installers are built locally for now — the agent can walk you through installing — and need Node.js >= 22.19 and git:

```powershell
git clone https://github.com/xzgjj/mini-agent.git
cd mini-agent
npm ci
cd desktop
npm ci
npm run dist
```

`npm run dist` runs `prepare-node.mjs` to stage the bundled Node runtime, then electron-builder. Artifacts land in `release/` at the repo root: `mini-agent-<version>-x64-setup.exe` (NSIS installer) and `mini-agent-<version>-x64-portable.exe` (no-install build). The first build downloads Electron and the Node runtime, roughly 100 MB.

The installer is unsigned, so SmartScreen warns once on first run; pick the portable build if that bothers you.

### From source (Windows)

Requires Node.js >= 22.19 and git:

```powershell
git clone https://github.com/xzgjj/mini-agent.git
cd mini-agent
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1
```

The script copies `bin/`, `src/` and `package.json` to `%LOCALAPPDATA%\dsh-min`, generates `dsh-min.cmd` and `dsh-min.exe`, and adds that directory to the **user** PATH (the machine PATH is untouched, no admin rights needed). The clone can be deleted afterwards; to upgrade, clone again and re-run the script.

### From source (Linux / macOS)

Same requirements as the Windows path above — Node.js >= 22.19 and git:

```sh
git clone https://github.com/xzgjj/mini-agent.git
cd mini-agent
sh scripts/install.sh
```

Installs to `~/.local/share/dsh-min`, with the wrapper at `~/.local/bin/dsh-min`; if PATH does not include it, the script prints an `export PATH=...` line.

### Portable build (CLI, no install)

```powershell
git clone https://github.com/xzgjj/mini-agent.git
cd mini-agent
node scripts/build.mjs
.\dist\dsh-min.exe version
```

`scripts/build.mjs` produces `dist/` (payload + `dsh-min.exe`) and `release/dsh-min-<version>-<platform>-<arch>.zip` (`dsh-min-0.5.0-win32-x64.zip` on Windows). The launcher is compiled with the system `csc.exe`, so no .NET SDK is required; without `csc.exe` the launcher is skipped and you can run `node dist\bin\dsh-min.mjs` instead.

### npm (local directory only)

The package is not on the public registry (`private: true`, so `npm i -g mini-agent` is a 404); installing from git or a tarball lands the files under `node_modules`, where Node refuses to strip types (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`) and the command fails. Only a local directory install works — npm links it, so the real path is not under `node_modules`:

```powershell
git clone https://github.com/xzgjj/mini-agent.git
cd mini-agent
npm i -g .
dsh-min --version
```

### Uninstall

```powershell
# source install (run inside the clone)
pwsh -File scripts\install.ps1 -Uninstall

# npm global install
npm uninstall -g mini-agent
```

```sh
# Linux / macOS (run inside the clone)
sh scripts/install.sh --uninstall
```

## Desktop app

A terminal build is provided so the agent is easy to download and use.

`desktop/` is an Electron + node-pty + xterm.js shell: the same `dsh-min` still runs inside the terminal. The product is named **mini-agent**; the CLI command is still `dsh-min`. It behaves like the common terminals people already know, so it is easy to pick up.

```powershell
cd desktop
npm install
npm start          # development
npm run dist       # NSIS installer + portable (needs the mirror variable, see desktop/README.md)
```

Artifacts land in `release/` with exactly two deliverables: `mini-agent-0.5.0-x64-setup.exe` (NSIS installer) and `mini-agent-0.5.0-x64-portable.exe` (no-install build). The build runs `clean-dist.mjs` at the end, which removes `win-unpacked/`, `builder-debug.yml` and `*.blockmap`; if a directory is locked by a running app it warns and skips, and `npm run dist:clean` finishes the job later. The installers are unsigned and bundle a Node runtime; the UI is white with very light blue buttons, and the chat page follows the system light/dark theme.

## Getting started

```powershell
dsh-min login                 # write shared DSH credentials ($DSH_HOME/.credentials.yaml)
dsh-min doctor                # environment diagnostics (never prints secrets)
dsh-min                        # full-screen TUI
dsh-min -p "explain src/runtime/loop.ts"
dsh-min -p "..." --mode json   # NDJSON event stream
dsh-min --mode rpc             # stdin/stdout protocol for editors and scripts
```

Users already signed in to DSH can skip `login`: `DEEPSEEK_API_KEY` is reused from `~/.dsh/.credentials.yaml`. Environment variables always win.

## Modes

| Mode | Trigger | Output | Use |
| --- | --- | --- | --- |
| interactive | no arguments (TTY) | scrollback messages + bottom status bar/input | daily use |
| print | `-p/--print "<text>"` | plain text to stdout, tool trace to stderr | pipes, scripts |
| json | `-p ... --mode json` | one JSON event per line, final `{"type":"result"}` | programmatic consumption |
| rpc | `--mode rpc` | NDJSON requests/responses + `event` notifications | editor integration |

Non-TTY environments do not pretend to open a TUI: they return usage error 2 and suggest `-p` or `--mode rpc`.

TUI and desktop share the same input rules: type `@` at line start or after whitespace to open the direct children of the workspace, and insert paths containing spaces as `@"..."`; input starting with `/` and containing no space opens the command palette, where `Tab` completes, arrow keys select and `Esc` closes. The desktop `/` palette runs `/help`, `/new`, `/model`, `/permission`, `/compact`, `/trace`, `/tools`, `/exit`.

## Commands

| Command | Purpose |
| --- | --- |
| `dsh-min` | interactive mode (TUI); `--no-tui` falls back to a line REPL |
| `-p, --print <text>` | single turn |
| `--mode interactive\|json\|rpc` | mode selection |
| `sessions [list\|show\|rm\|new]` | browse and delete sessions |
| `model [show\|list\|set]` | model, endpoint, output and reasoning |
| `context [show\|set\|reset]` | manual context limit |
| `tools [--json]` | tool sources, health and permission projection |
| `balance [--json]` | balances: look up DeepSeek / OpenRouter / Kimi with the API credential |
| `login / logout / whoami` | credentials (shared with DSH) |
| `doctor [--json]` | Node, config, credential source, session count, git |
| `update [--check]` | upgrade guidance |
| `contract [--json]` | closed-set contract (error codes/events/limits) |
| `demo` / `ask` / `run` | existing bridge commands, behaviour unchanged |

## Key options

| Option | Default | Source |
| --- | --- | --- |
| `--model` | `deepseek/deepseek-flash` | provider preset / `model set` |
| `--base-url` | `https://api.deepseek.com` | provider preset |
| `--permission` | `ask` | `ask`/`acceptEdits`/`plan`/`allow`/`deny` (`deny` is deprecated and goes away in 0.6 — use `plan`; also accepts the `default` and `bypassPermissions` aliases) |
| `--yolo` | off | same as `--permission allow` (bypass) |
| `--timeout` | `1200000` ms | DSH turn watchdog `1_200_000` |
| Context window | 1M (min(setting, model limit)) | `contextWindow` / `DSH_MIN_CONTEXT_WINDOW` |
| Output limit | 256K (min(setting, model limit)) | `maxTokens` / `DSH_MIN_MAX_TOKENS` |
| Reasoning effort | `max` | `reasoningEffort` / `DSH_MIN_REASONING` |
| Stream idle timeout | `300000` ms | DSH stream-idle |
| Credential write lock | `2000` ms | DSH credential store |

Web search is on by default through `web_search` / `web_fetch`: search uses DeepSeek's native Anthropic Messages
(`DEEPSEEK_SEARCH_BASE_URL`, default `https://api.deepseek.com/anthropic/v1`; model
`DSH_MIN_SEARCH_MODEL`, default `deepseek-v4-flash`), and `web_fetch` refuses private and loopback targets and re-validates every redirect.
The turn loop is capped at 64 steps; the 3rd/5th exact repeat injects a reminder, and the 8th identical read-only call with the same result (or the 8th side-effecting call) is aborted with `ERROR LOOP`.
Run `dsh-min tools` to see the health of each source.

MCP (stdio in the first version) and named CLI tools are configured in `config.json` and exposed to the model as
`mcp__<server>__<tool>` and `cli__<name>`:

```json
{
  "mcpServers": { "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] } },
  "cliTools": { "gh": { "command": "gh", "args": ["pr", "list"], "description": "List PRs", "readOnly": true } }
}
```

CLI tool arguments are passed as argv and never through a shell; CLI/MCP tools not marked `readOnly` need approval outside `allow` mode.

More numbers (read 2,000 lines / 2,000 chars / 51,200 bytes, bash 120 s default / 600 s ceiling / 4 MiB capture, 12,500 estimated tokens before spill, compaction at 80% with a 16% tail) are listed with their sources in `docs/SPEC-P20.md` and the mechanism table in `docs/CLI.md`.

## Architecture

- One-way, layered

| Layer | Main modules | Responsibilities |
| ---------- | ------------------------------------------------------------ | ------------------------------------------------------------ |
| Base vocabulary | `runtime/types.ts`, `errors.ts`, `permissions.ts`, `limits.ts` | Defines messages, permissions, error codes and runtime limits shared by every other module. |
| Agent core | `runtime/turn.ts`, `loop.ts`, `transcript.ts`, `compact.ts`, `turn-stats.ts` | `runTurn()` owns one user turn; `runLoop()` advances the model and tool steps; transcript rules, compaction, stats and failure records also live in the runtime. |
| Capabilities and adapters | `runtime/factory.ts`, `tool-runtime.ts`, `web/`, `mcp/` | The model protocol is adapted behind `ChatProvider`; tools from every source are gathered by `ToolRuntime`; Web and MCP each provide their own implementation. |
| Config and sessions | `settings/`, `runtime/repository.ts`, `store.ts`, `spill*.ts` | Resolves model, credential and permission config; sessions are read and written through `SessionRepository`, whose default implementation appends messages, stats, errors and compaction checkpoints to JSONL; large tool results can be stored out of band. |
| Orchestration entry | `cli/main.ts`, `cli/context.ts`, `cli/rpc.ts`, `desktop/main.mjs` | Parses the launch mode, builds dependencies, coordinates turns and the process lifecycle. CLI and desktop each have their own composition root. |
| Interfaces | `tui/`, `desktop/renderer/`, `desktop/preload.cjs` | The TUI renders and collects input in the terminal; the desktop renderer calls the main process through the limited surface preload exposes and never reaches Node filesystem APIs directly. |

- **One turn kernel connects the model, tools, session storage and every interface.** CLI and desktop each own their assembly and interaction; the core agent logic lives only in `runtime/`, so interface differences never leak into the kernel.

![Call chain: desktop / CLI → composition root → runTurn → runLoop → model and tools](assets/architecture.jpg)

- Only `runtime/loop.ts` runs the loop: TUI, print/json, RPC and the desktop app are all views over it; nobody implements a second agent.
- `runTurn` (`runtime/turn.ts`) is the public turn entry: compaction, persistence, failure records and boundary events are written once, not copied into four orchestrators.
- The bridge (`src/agent.ts`, `contract.ts`, `events.ts`, …) is independent of the new runtime; `src/legacy.ts` only forwards to it and is not modified.

### Frontend architecture

The desktop Renderer owns the chat UI, settings and run-process views. The terminal entry point dispatches CLI modes to the TUI, REPL, print or RPC interfaces.

![Frontend architecture: Renderer and terminal entry points](assets/architecture-frontend.jpg)

### Backend architecture

The Electron main process handles IPC routing and desktop capabilities such as windows and workspaces. It manages Agent child processes through `SessionPool`; desktop session requests enter a CLI RPC child before reaching the shared runtime. The terminal path builds its runtime context directly from the CLI/TUI entry point.

`createContext` is the composition root for runtime dependencies, including model configuration, the tool runtime and session storage.

![Backend architecture: desktop main process, RPC and shared runtime](assets/architecture-backend.jpg)

### Model and runtime loop architecture

`runTurn` and `runLoop` have distinct responsibilities:

- **`runTurn` owns one user turn**: it prepares history, handles context compaction, appends the user input, records stats and persists successful or failed outcomes.
- **`runLoop` owns the model steps within that turn**: it sends the conversation and available tools to the model; when the model requests a tool, it executes the tool, appends the result and calls the model again until a final answer is returned.

The model adapter handles protocol conversion and streaming. It converts the shared message format to the provider's API format and returns streamed responses to the runtime. The runtime executes tool calls.

![Model and runtime loop architecture: model calls, tools and turn control](assets/architecture-model-loop.jpg)

## Development and CI

```powershell
npm ci
npm run ci        # gate: docs → typecheck → strip imports → lint → knip → registry → tests → diff/guard → contract
npm run test:unit
npm run test:integration
npm run test:e2e
npm run build
```

- `npm test` covers four node:test layers plus the legacy vitest layer.
- `scripts/check-strip.mjs` catches syntax that `tsc` accepts but Node's strip-only mode rejects (parameter properties, enums, …).
- Only `testing.md` and `CI.md` are committed under `docs/`; other documents (including the five SPECs and the CLI contract) stay local, and `scripts/docs-policy.mjs` enforces the rule in both directions.
