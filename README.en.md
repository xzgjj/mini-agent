# mini-agent

[中文](README.md) | **English**

*Chinese is the primary README; this translation may lag behind it.*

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
- **Terminal experience (TUI)**: full-screen UI, status bar, `@` file completion, `/` command palette, per-call approval cards; answers render as ANSI Markdown, so headings, lists, tables and code blocks no longer show raw source, and wrapping follows display width (CJK counts as 2 columns).

## Install

### Build the desktop app (Windows x64)

No binaries are published in this repo; build the installer locally. Requires Node.js >= 22.19 and git:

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

Same requirements as the Windows section above.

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

A windowed build is provided so the agent is easy to download and use.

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
| `balance [--json]` | balances: query vendor billing APIs with the configured key |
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
| `--permission` | `ask` | `ask`/`acceptEdits`/`plan`/`allow`/`deny` (also accepts the `default` and `bypassPermissions` aliases) |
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

```
bin/dsh-min.mjs                  # the only executable entry: argv → cli/main, exit code owned by main
src/cli/                         # entry layer
  main.ts                        #   four-mode routing, management commands, unified error mapping and exit codes
  args.ts / context.ts           #   argv parsing; per-invocation assembly (config/provider/store/tool surface/system prompt)
  print.ts / repl.ts / rpc.ts    #   single turn, line REPL, NDJSON-RPC (the desktop app uses this one)
  tool-wiring.ts                 #   web/MCP/CLI tool sources are built here; the core only receives ports
  commands.ts / auth.ts          #   sessions, model, context, tools, web, doctor…
  legacy.ts                      #   demo/ask/run bridge commands, forwarded to the original bridge
src/runtime/                     # agent core (never imports cli/tui/settings/mcp; enforced by check:imports)
  turn.ts                        #   turn transaction: compact → user message → loop → stats → persist (success and failure)
  turn-context.ts                #   Turn/TurnContext identity snapshot + TurnGate (who runs, who cancels)
  loop.ts                        #   model step → tool calls → tool results → next step; every frame leaves via emit
  event-pipe.ts                  #   frame interception stages (one seam for masking and other cross-cutting work)
  provider.ts / sse.ts           #   OpenAI-compatible streaming provider and SSE parsing
  tool-runtime.ts                #   unified tool surface projected per permission; external sources injected
  tools.ts / permissions.ts      #   read/write/edit/todo_write/bash/exit_plan_mode; approval matrix (pure functions)
  approval.ts / repeat-guard.ts  #   approval signal race; 3/5 reminders and the 8th-call stop
  spill.ts / spill-local.ts      #   tool-result spill policy and private local store
  prune.ts / compact.ts          #   model-free pruning, structured summaries and tail retention
  checkpoint.ts                  #   resume view over summary checkpoints (including the retained tail)
  repository.ts / store.ts       #   session repository port; append-only JSONL implementation
  transcript.ts                  #   orphaned tool_call repair and turn invariants
  system-prompt.ts / limits.ts   #   shared system prompt; watchdog and output ceiling (contract re-exports limits)
src/web/                         # web_search / web_fetch tool source (search API + local fetch)
src/mcp/                         # MCP stdio client and tool source
src/settings/                    # config precedence merge, credentials, model catalog
src/tui/                         # zero-dependency full-screen UI: app / render / markdown / completion / keys / width
src/index.ts                     # public surface: runtime only; the Harness bridge lives in src/legacy.ts
src/agent.ts / contract.ts / events.ts  # original DSH bridge (runTurn/cancelTurn/event decoding), kept unchanged
desktop/                         # Electron shell: renderer → IPC → session-pool → one RPC child per session
launcher/ scripts/               # thin launcher, install, build and CI scripts
```

Data flow:

```
bin → cli/main → cli/context
      ├ settings/config + credentials         model routing, credentials, default permission
      ├ cli/tool-wiring                       web + MCP + CLI sources → ToolSource (the core never sees config)
      └ runtime/turn.runTurn(context)         turn transaction; TurnGate keeps exactly one turn in flight
           ├ runtime/loop                    emit → event pipe (masking) → consumers
           ├ provider.stream                streaming text/reasoning deltas
           └ repository.append / compact     JSONL persistence and summary checkpoints
      ↑ LoopEvent is consumed by tui/app and cli/rpc; desktop reuses the same chain over RPC
```

- Only `runtime/loop.ts` runs the loop: TUI, print/json, RPC and the desktop app are all views over it; nobody implements a second agent.
- `runTurn` (`runtime/turn.ts`) is the public turn entry: compaction, persistence, failure records and boundary events are written once, not copied into four orchestrators.
- The bridge (`src/agent.ts`, `contract.ts`, `events.ts`, …) is independent of the new runtime; `src/legacy.ts` only forwards to it and is not modified.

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
