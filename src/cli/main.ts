/**
 * P0 CLI entry: version/help/contract plus a temporary delegate to the legacy
 * single-file CLI. P1 replaces the delegate with the four-mode command router.
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

import { MIN_AGENT_ERROR_CODES } from '../errors.ts'
import { KNOWN_EVENT_TYPES, REQUIRED_EVENT_TYPES } from '../events.ts'
import { DEFAULT_RETRY_POLICY } from '../retry.ts'
import { MAX_TOKENS, TURN_TIMEOUT_MS } from '../contract.ts'

export const VERSION = '0.4.0'

const ROOT = resolve(import.meta.dirname, '..', '..')

const HELP = `dsh-min — 最小 Agent 桥 + 独立终端 Agent

用法:
  dsh-min                    启动终端界面（P2 起）
  dsh-min -p "<问题>"        单回合打印
  dsh-min --mode json        事件流（NDJSON）
  dsh-min --mode rpc         stdin/stdout JSON 协议
  dsh-min help               显示帮助
  dsh-min version            显示版本
  dsh-min contract [--json]  打印闭集合契约

既有桥命令（P0 由 src/cli.ts 提供，P1 并入本入口）:
  dsh-min demo
  dsh-min ask --request <json|@file>
  dsh-min run --message <text> --host <module>
`

/** Dispatch one argv; returns the process exit code. */
export async function main(argv: readonly string[]): Promise<number> {
  const [command = 'help', ...rest] = argv
  switch (command) {
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP)
      return 0
    case 'version':
    case '--version':
    case '-v':
      process.stdout.write(`dsh-min ${VERSION}\n`)
      return 0
    case 'contract':
      return contract(rest.includes('--json'))
    default:
      return delegate(argv)
  }
}

/** Machine-readable contract: the closed sets this build implements. */
function contract(json: boolean): number {
  const payload = {
    name: 'dsh-min',
    version: VERSION,
    errorCodes: [...MIN_AGENT_ERROR_CODES],
    events: [...KNOWN_EVENT_TYPES],
    requiredEvents: [...REQUIRED_EVENT_TYPES],
    limits: { maxTokens: MAX_TOKENS, turnTimeoutMs: TURN_TIMEOUT_MS },
    retry: DEFAULT_RETRY_POLICY,
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    return 0
  }
  process.stdout.write(`dsh-min ${VERSION}\nerrors: ${payload.errorCodes.join(', ')}\nevents: ${payload.events.join(', ')}\n`)
  return 0
}

/** Temporary bridge to the legacy CLI until P1 owns the full command table. */
function delegate(argv: readonly string[]): number {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', resolve(ROOT, 'src', 'cli.ts'), ...argv], {
    stdio: 'inherit',
  })
  return result.status ?? 1
}
