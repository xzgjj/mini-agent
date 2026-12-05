/**
 * Named CLI programs exposed as model tools without a shell.
 *
 * The command and fixed args come from trusted config; the model may append an
 * `args` array. Every argument is passed as its own argv element, so no
 * metacharacter is interpreted. Mutating tools require the same approval gate
 * as `bash` unless the session is in `allow`.
 */
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'

import { RuntimeError } from './errors.ts'
import { raceApproval } from './approval.ts'
import { resolveInside } from './tools.ts'
import type { ToolContext, ToolExecution, ToolSchema } from './types.ts'
import type { ToolDescriptor, ToolSource } from './tool-runtime.ts'

const TIMEOUT_MS = 60_000
const MAX_OUTPUT = 20_000

/**
 * Structural view of one configured program — a consumer-owned port.
 *
 * `settings/config.ts → CliToolConfig` is structurally identical and is what the
 * composition root passes in; the kernel never imports the config module. The
 * contract test `test/unit/tool-wiring.test.ts` keeps the two shapes aligned.
 */
export interface CliToolSpec {
  command: string
  args: string[]
  description: string
  readOnly: boolean
  cwd?: string
}

export class CliToolSource implements ToolSource {
  readonly id = 'cli'
  readonly kind = 'cli' as const
  private readonly tools: Readonly<Record<string, CliToolSpec>>

  constructor(tools: Readonly<Record<string, CliToolSpec>>) {
    this.tools = tools
  }

  async list(): Promise<readonly ToolDescriptor[]> {
    return Object.entries(this.tools).map(([name, config]): ToolDescriptor => ({
      schema: cliSchema(name, config),
      source: this.id,
      readOnly: config.readOnly,
    }))
  }

  async execute(name: string, rawArgs: string, context: ToolContext): Promise<ToolExecution> {
    const key = Object.keys(this.tools).find(item => `cli__${item}` === name)
    const config = key === undefined ? undefined : this.tools[key]
    if (config === undefined) throw new RuntimeError('TOOL', `unknown CLI tool "${name}"`)
    const args = parseArgs(rawArgs, name)
    if (!config.readOnly && context.permission !== 'allow') {
      if (context.permission === 'plan' || context.permission === 'deny') {
        throw new RuntimeError('PERMISSION', `${name} is unavailable in ${context.permission} mode`)
      }
      const confirm = context.confirm
      const allowed = confirm === undefined
        ? undefined
        : await raceApproval(() => confirm({ tool: name, summary: [config.command, ...config.args, ...args].join(' ') }), context.signal)
      if (allowed !== true) throw new RuntimeError('PERMISSION', `${name} was not approved`)
    }
    const cwd = config.cwd === undefined ? context.cwd : resolveInside(context.cwd, config.cwd)
    return await run(config.command, [...config.args, ...args], cwd, context.signal)
  }

  async dispose(): Promise<void> {}
}

function cliSchema(name: string, config: CliToolSpec): ToolSchema {
  return {
    type: 'function',
    function: {
      name: `cli__${name}`,
      description: `${config.description} (runs ${config.command}; no shell)`,
      parameters: {
        type: 'object',
        properties: {
          args: {
            type: 'array',
            items: { type: 'string' },
            description: 'Additional argv items appended after the configured args.',
          },
        },
      },
    },
  }
}

function parseArgs(rawArgs: string, tool: string): string[] {
  if (rawArgs.trim() === '') return []
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('arguments must be an object')
    const args = (parsed as Record<string, unknown>)['args']
    if (args === undefined) return []
    if (!Array.isArray(args) || args.some(item => typeof item !== 'string')) throw new Error('args must be a string array')
    return args as string[]
  } catch (error) {
    throw new RuntimeError('TOOL', `${tool} arguments are invalid: ${String(error)}`)
  }
}

async function run(command: string, args: string[], cwd: string, signal?: AbortSignal): Promise<ToolExecution> {
  if (signal?.aborted === true) throw new RuntimeError('CANCELED', `${command} canceled before start`)
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: resolve(cwd), shell: false, windowsHide: true })
    let stdout = ''
    let stderr = ''
    let finished = false
    const timer = setTimeout(() => {
      child.kill()
      settleReject(new RuntimeError('TIMEOUT', `${command} timed out after ${String(TIMEOUT_MS)}ms`))
    }, TIMEOUT_MS)
    const onAbort = (): void => {
      child.kill()
      settleReject(new RuntimeError('CANCELED', `${command} canceled`))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const settleReject = (error: Error): void => {
      if (finished) return
      finished = true
      cleanup()
      reject(error)
    }
    child.stdout.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk.toString('utf8')) })
    child.stderr.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk.toString('utf8')) })
    child.on('error', error => { settleReject(new RuntimeError('TOOL', `${command} failed: ${error.message}`)) })
    child.on('close', (code, _signal) => {
      if (finished) return
      finished = true
      cleanup()
      const parts = [stdout.trim(), stderr.trim()].filter(part => part !== '')
      const text = parts.length === 0 ? '(no output)' : clip(parts.join('\n'))
      resolvePromise({ content: `exit ${String(code ?? 'null')}\n${text}`, isError: code !== 0 })
    })
  })
}

function append(current: string, chunk: string): string {
  return current.length >= MAX_OUTPUT ? current : `${current}${chunk}`.slice(0, MAX_OUTPUT)
}

function clip(text: string): string {
  return text.length <= MAX_OUTPUT ? text : `${text.slice(0, MAX_OUTPUT)}\n[truncated]`
}
