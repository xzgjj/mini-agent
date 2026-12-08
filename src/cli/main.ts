/**
 * CLI router (four modes + management commands).
 *
 * Everything funnels through `main`: one error handler, one exit-code map.
 * Legacy bridge commands (ask/run/demo) are delegated unchanged.
 */
import { UsageError, parseArgv, textFlag } from './args.ts'
import { authCommand } from './auth.ts'
import { createContext } from './context.ts'
import { contextCommand, doctorCommand, modelCommand, sessionsCommand, toolsCommand, updateCommand, webCommand, whoamiCommand, balanceCommand } from './commands.ts'
import { settingsCommand } from './settings-command.ts'
import { runPrint } from './print.ts'
import { runRepl } from './repl.ts'
import { runRpc } from './rpc.ts'
import { runTui, type TuiContext, type TuiOptions } from '../tui/app.ts'
import { runLegacy } from './legacy.ts'
import { describeError, errorExitCode } from '../runtime/errors.ts'
import { createFileLog } from '../runtime/log-file.ts'
import { homeDir } from '../settings/config.ts'
import { join } from 'node:path'
import { VERSION } from '../version.ts'

const HELP = `dsh-min — 零依赖终端 Agent（不装 DSH 也能跑）

用法:
  dsh-min                       交互模式（TTY）
  dsh-min -p "<问题>"           单回合打印
  dsh-min -p "<问题>" --mode json  NDJSON 事件流
  dsh-min --mode rpc            stdin/stdout NDJSON 协议

模式参数:
  -p, --print <文本>            单回合输入
  -m, --model <provider/model>  模型路由（默认 deepseek/deepseek-flash）
  --provider <名字>             deepseek | openai | 自定义
  --base-url <URL>              OpenAI 兼容 /v1 端点
  --context-window <tokens>     上下文设置上限（默认 1M，按模型上限收窄）
  --max-tokens <tokens>         单次输出上限（默认 256K）
  --reasoning off|high|max      推理档位（默认 max）
  --permission ask|acceptEdits|plan|allow|deny   工具审批模式（默认 ask；deny 已弃用，改用 plan）
  --yolo                        等同 --permission allow（bypass）
  -s, --session <id>            继续已有会话（前缀可唯一匹配）
  --save                        保存本次会话
  --cwd <路径>                  工作目录

管理命令:
  sessions [list|show|rm|new]   会话
  model [show|list|set]         模型、上下文、输出与推理档位
  model modalities text,image   声明模型输入模态（图片输入的门）
  model provider set|rm         自定义模型提供商（第三方 / 自建端点）
  context [show|set|reset]      手动上下文上限
  tools [--json]                工具源、健康状态与各权限可见工具
  web [status|search|fetch|set] 联网：提供方、来源数、DeepSeek Search API
  settings [show|set]           界面与子代理开关（ui.* / subagent.*）
  balance [--json]              余额：按 API 凭据查 DeepSeek / OpenRouter / Kimi 等
  login | logout | whoami       凭据（复用 DSH 凭据文件）
  doctor [--json]               环境诊断
  update [--check]              升级指引
  contract [--json]             闭集合契约
  help | version

既有桥命令（行为不变）:
  demo · ask --request <json|@file> · run --message <文本> --host <模块>

退出码: 0 成功 · 2 用法 · 3 UNAVAILABLE · 4 BUSY · 5 空回复 ·
        6 取消 · 7 超时 · 8 协议 · 9 PROVIDER/内部 · 10 提问失败
`

/** Dispatch one argv and return the exit code. */
export async function main(argv: readonly string[]): Promise<number> {
  try {
    const parsed = parseArgv(argv)
    assertNoTotalTimeout(parsed)
    const early = earlyCode(parsed)
    if (early !== null) return early
    switch (parsed.command) {
      case null:
        return await runDefault(parsed)
      case 'version':
        process.stdout.write(`dsh-min ${VERSION}\n`)
        return 0
      case 'print':
        return await printFrom(parsed)
      case 'rpc':
        return await runRpc(parsed)
      case 'sessions':
        return await sessionsCommand(parsed)
      case 'model':
        return await modelCommand(parsed)
      case 'context':
        return await contextCommand(parsed)
      case 'tools':
        return await toolsCommand(parsed)
      case 'web':
        return await webCommand(parsed)
      case 'settings':
        return await settingsCommand(parsed)
      case 'balance':
        return await balanceCommand(parsed)
      case 'doctor':
        return await doctorCommand(parsed)
      case 'update':
        return await updateCommand(parsed)
      case 'whoami':
        return await whoamiCommand(parsed)
      case 'login':
      case 'logout':
        return await authCommand(parsed)
      case 'contract':
      case 'demo':
      case 'ask':
      case 'run':
        return await runLegacy(argv)
      default:
        throw new UsageError(`unknown command: ${parsed.command}`)
    }
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${HELP}`)
      return 2
    }
    process.stderr.write(`${describeError(error)}\n`)
    recordFailure(error)
    return errorExitCode(error)
  }
}

/** 非用法错误额外落一份文件日志（warn+），用户报障时能回溯现场。 */
function recordFailure(error: unknown): void {
  try {
    createFileLog({ dir: join(homeDir(), 'logs') }).error(describeError(error))
  } catch {
    // 日志是旁路：写不进去也不能改退出码。
  }
}

/** Turns no longer have a total time limit; bridge commands keep their own `--timeout`. */
function assertNoTotalTimeout(parsed: ReturnType<typeof parseArgv>): void {
  const bridge = parsed.command === 'run' || parsed.command === 'ask' || parsed.command === 'demo'
  if (!bridge && parsed.flags.has('timeout')) {
    throw new UsageError('--timeout was removed: turns have no total time limit; set goal.stallAbortMinutes for the stall guard')
  }
}

/** `--version` / `--help` are answered before any command work. */
function earlyCode(parsed: ReturnType<typeof parseArgv>): number | null {
  if (parsed.flags.has('version')) {
    process.stdout.write(`dsh-min ${VERSION}\n`)
    return 0
  }
  if (parsed.flags.has('help') || parsed.command === 'help') {
    process.stdout.write(HELP)
    return 0
  }
  return null
}

/** No subcommand: pick a mode from flags, or start the REPL on a TTY. */
async function runDefault(parsed: ReturnType<typeof parseArgv>): Promise<number> {
  const mode = textFlag(parsed, 'mode')
  if (mode === 'rpc') return await runRpc(parsed)
  if (mode === 'print' || parsed.flags.has('print')) return await printFrom(parsed)
  if (mode === 'json') throw new UsageError('--mode json needs -p "<text>"')
  if (mode !== null && mode !== 'interactive') throw new UsageError(`unknown mode: ${mode} (interactive|print|json|rpc)`)
  if (process.stdin.isTTY !== true) throw new UsageError('no TTY: use -p "<text>" or --mode rpc')
  if (parsed.flags.has('no-tui')) return await runRepl(parsed)
  const context: TuiContext = await createContext(parsed)
  const options: TuiOptions = { session: textFlag(parsed, 'session'), yolo: parsed.flags.has('yolo') }
  return await runTui(context, options)
}

/** Print mode; prompt comes from `-p` or the first positional. */
async function printFrom(parsed: ReturnType<typeof parseArgv>): Promise<number> {
  const prompt = textFlag(parsed, 'print') ?? parsed.positionals.join(' ').trim()
  if (prompt === '') throw new UsageError('print needs a prompt: -p "<text>"')
  return await runPrint(parsed, prompt, parsed.flags.has('json') || textFlag(parsed, 'mode') === 'json')
}
