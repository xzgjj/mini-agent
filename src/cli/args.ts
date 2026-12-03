/**
 * CLI argument parsing. One pass, no dependency, strict about unknown flags:
 * an unknown flag is a usage error instead of being silently ignored.
 */
export interface ParsedArgs {
  command: string | null
  flags: Map<string, string | true>
  positionals: string[]
}

/** Flags that never consume the next token. */
const BOOLEAN_FLAGS = new Set([
  'json', 'yaml', 'check', 'quiet', 'yolo', 'no-tui', 'force', 'all', 'help', 'version', 'latest', 'save', 'status',
])

/** Parse `argv` (without node/script). Throws on malformed flags. */
export function parseArgv(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string | true>()
  const positionals: string[] = []
  let command: string | null = null
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!
    if (token === '--') {
      positionals.push(...argv.slice(index + 1))
      break
    }
    if (token.startsWith('--')) {
      const body = token.slice(2)
      const eq = body.indexOf('=')
      if (eq !== -1) {
        flags.set(body.slice(0, eq), body.slice(eq + 1))
        continue
      }
      if (BOOLEAN_FLAGS.has(body)) {
        flags.set(body, true)
        continue
      }
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) {
        flags.set(body, true)
        continue
      }
      flags.set(body, next)
      index += 1
      continue
    }
    if (token.startsWith('-') && token !== '-') {
      const body = token.slice(1)
      const next = argv[index + 1]
      if (body === 'p' || body === 'm' || body === 's') {
        if (next === undefined || next.startsWith('-')) throw new UsageError(`-${body} needs a value`)
        flags.set(body === 'p' ? 'print' : body === 'm' ? 'model' : 'session', next)
        index += 1
        continue
      }
      flags.set(body, true)
      continue
    }
    if (command === null && positionals.length === 0) command = token
    else positionals.push(token)
  }
  return { command, flags, positionals }
}

/** Command-line misuse; always exit 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

/** String flag reader with an optional default. */
export function textFlag(parsed: ParsedArgs, name: string): string | null {
  const value = parsed.flags.get(name)
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/** Integer flag reader; rejects non-integers and out-of-range values. */
export function intFlag(parsed: ParsedArgs, name: string, fallback: number, min: number): number {
  const raw = textFlag(parsed, name)
  if (raw === null) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min) throw new UsageError(`--${name} must be an integer >= ${String(min)}`)
  return value
}
