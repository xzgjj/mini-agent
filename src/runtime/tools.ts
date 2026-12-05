/**
 * The four built-in tools: read / write / edit / bash.
 *
 * Numeric limits are inherited from DSH, not guessed:
 * - read: 2000 lines, 2000 chars/line, 50 KiB/response
 * - bash: 120_000 ms default, 600_000 ms ceiling, 50 KiB output
 * Paths are confined to the session cwd; escaping `..` is a hard error.
 */
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

import { RuntimeError } from './errors.ts'
import { decidePermission, isReadOnly } from './permissions.ts'
import { shellSpec } from './shell.ts'
import type { PermissionMode, ToolContext, ToolExecution, ToolSchema } from './types.ts'

const READ_MAX_LINES = 2000
const READ_MAX_LINE_CHARS = 2000
export const READ_MAX_BYTES = 50 * 1024
export const BASH_DEFAULT_TIMEOUT_MS = 120_000
const BASH_MAX_TIMEOUT_MS = 600_000
const BASH_MAX_OUTPUT_BYTES = 50 * 1024

/** JSON schemas advertised to the model. */
export const DEFAULT_TOOLS: readonly ToolSchema[] = [
  {
    type: 'function',
    function: {
      name: 'read',
      description: 'Read a UTF-8 text file inside the workspace. Returns numbered lines.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path, relative to the workspace.' },
          offset: { type: 'integer', minimum: 1, description: 'First line (1-based).' },
          limit: { type: 'integer', minimum: 1, maximum: READ_MAX_LINES, description: 'Line count.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write',
      description: 'Create or overwrite a UTF-8 text file inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit',
      description: 'Replace an exact string in a file; fails unless the match is unique.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
          replace_all: { type: 'boolean' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'bash',
      description: `Run a shell command in the workspace and return stdout/stderr. ${process.platform === 'win32' ? 'Windows: commands run in PowerShell, so use cmdlets (Get-ChildItem, Get-Content).' : 'POSIX: commands run in /bin/sh.'}`,
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeout: { type: 'integer', minimum: 1, maximum: BASH_MAX_TIMEOUT_MS, description: 'Milliseconds.' },
        },
        required: ['command'],
      },
    },
  },
]

/**
 * `exit_plan_mode` (计划批准): the only tool that can end plan mode. It never
 * mutates the workspace; the approval hook decides and the TUI flips the mode.
 */
export const EXIT_PLAN_TOOL: ToolSchema = {
  type: 'function',
  function: {
    name: 'exit_plan_mode',
    description: 'Present the completed plan for user approval. Call it only when the plan is ready; approval enables file edits for this session.',
    parameters: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'Numbered plan: goal, steps, files to touch, verification, risks.' },
      },
      required: ['plan'],
    },
  },
}

/** Tool set exposed to the model for one permission mode. */
export function toolsForPermission(mode: PermissionMode): readonly ToolSchema[] {
  const readOnly = [DEFAULT_TOOLS[0]!]
  if (mode === 'plan') return [...readOnly, EXIT_PLAN_TOOL]
  if (isReadOnly(mode)) return readOnly
  return DEFAULT_TOOLS
}

/** Resolve a workspace-relative path and refuse anything that escapes it. */
export function resolveInside(cwd: string, path: string): string {
  const absolute = isAbsolute(path) ? resolve(path) : resolve(cwd, path)
  const rel = relative(cwd, absolute)
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return absolute
  throw new RuntimeError('PERMISSION', `path escapes workspace: ${path}`)
}

/** Execute one tool call; all failures become RuntimeError. */
export async function executeTool(name: string, rawArguments: string, ctx: ToolContext): Promise<ToolExecution> {
  let args: Record<string, unknown>
  try {
    args = JSON.parse(rawArguments) as Record<string, unknown>
  } catch {
    throw new RuntimeError('TOOL', `arguments are not valid JSON: ${rawArguments.slice(0, 200)}`)
  }
  try {
    switch (name) {
      case 'read':
        return await readTool(args, ctx)
      case 'write':
        await requirePermission(ctx, 'write', String(args['path']), summarize(args['content']))
        return await writeTool(args, ctx)
      case 'edit':
        await requirePermission(ctx, 'edit', String(args['path']), 'replace text')
        return await editTool(args, ctx)
      case 'bash':
        await requirePermission(ctx, 'bash', String(args['command']), 'shell command')
        return await bashTool(args, ctx)
      case 'exit_plan_mode':
        return await exitPlanTool(args, ctx)
      default:
        throw new RuntimeError('TOOL', `unknown tool: ${name}`)
    }
  } catch (error) {
    if (error instanceof RuntimeError) throw error
    throw new RuntimeError('TOOL', error instanceof Error ? error.message : String(error), error)
  }
}

/** Approval gate; read never asks, mutating tools always go through the policy. */
async function requirePermission(ctx: ToolContext, tool: 'write' | 'edit' | 'bash', summary: string, detail: string): Promise<void> {
  const decision = decidePermission(ctx.permission, tool)
  if (decision === 'allow') return
  if (decision === 'block') {
    if (isReadOnly(ctx.permission)) {
      throw new RuntimeError(
        'PERMISSION',
        `${tool} blocked: plan mode is read-only. Present the plan and wait for approval before changing files.`,
      )
    }
    throw new RuntimeError('PERMISSION', `permission=${ctx.permission} blocked ${tool}`)
  }
  if (ctx.confirm === undefined) {
    throw new RuntimeError('PERMISSION', `${tool} needs approval but no interactive UI is attached (use --permission allow)`)
  }
  const approved = await ctx.confirm({ tool, summary, detail })
  if (!approved) throw new RuntimeError('PERMISSION', `user denied ${tool}`)
}

/** Short description for the approval prompt. */
function summarize(value: unknown): string {
  const text = typeof value === 'string' ? value : ''
  return text.length <= 80 ? text : `${text.slice(0, 77)}...`
}

/** Plan approval: no workspace change, only a mode switch owned by the UI. */
async function exitPlanTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecution> {
  const plan = stringArg(args, 'plan')
  if (ctx.approvePlan === undefined) {
    throw new RuntimeError('PERMISSION', 'exit_plan_mode needs an interactive approval UI; run the TUI or stay in plan mode')
  }
  const outcome = await ctx.approvePlan(plan)
  if (outcome.approved) {
    return {
      content: 'The user approved the plan. Edits and shell commands are now enabled; continue executing the plan step by step.',
      isError: false,
    }
  }
  const feedback = outcome.feedback?.trim() ?? ''
  return {
    content: `The user declined the plan. Stay in plan mode (read-only) and revise it.${feedback === '' ? '' : ` User feedback: ${feedback}`}`,
    isError: false,
  }
}

async function readTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecution> {
  const path = stringArg(args, 'path')
  const offset = integerArg(args, 'offset', 1, 1)
  const limit = integerArg(args, 'limit', READ_MAX_LINES, 1, READ_MAX_LINES)
  const absolute = resolveInside(ctx.cwd, path)
  const text = await readFile(absolute, 'utf8').catch(error => {
    throw new RuntimeError('TOOL', `cannot read ${path}: ${errorMessage(error)}`)
  })
  if (text.includes('\u0000')) throw new RuntimeError('TOOL', `${path} looks binary`)
  const lines = text.split('\n')
  const picked = lines.slice(offset - 1, offset - 1 + limit)
  const rendered = picked
    .map((line, index) => {
      const clipped = line.length > READ_MAX_LINE_CHARS ? `${line.slice(0, READ_MAX_LINE_CHARS)}…` : line
      return `${String(offset + index).padStart(5, ' ')}\t${clipped}`
    })
    .join('\n')
  const capped = rendered.length > READ_MAX_BYTES
    ? `${rendered.slice(0, READ_MAX_BYTES)}\n… (truncated at ${String(READ_MAX_BYTES)} bytes)`
    : rendered
  const tail = offset - 1 + picked.length < lines.length ? `\n… (${String(lines.length - offset + 1 - picked.length)} more lines)` : ''
  return { content: `${capped}${tail}`, isError: false }
}

async function writeTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecution> {
  const path = stringArg(args, 'path')
  const content = stringArg(args, 'content', true)
  const absolute = resolveInside(ctx.cwd, path)
  await mkdir(dirname(absolute), { recursive: true })
  await writeFile(absolute, content, 'utf8').catch(error => {
    throw new RuntimeError('TOOL', `cannot write ${path}: ${errorMessage(error)}`)
  })
  return { content: `Wrote ${String(content.length)} bytes to ${path}`, isError: false }
}

async function editTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecution> {
  const path = stringArg(args, 'path')
  const oldString = stringArg(args, 'old_string', true)
  const newString = stringArg(args, 'new_string', true)
  const replaceAll = args['replace_all'] === true
  const absolute = resolveInside(ctx.cwd, path)
  const text = await readFile(absolute, 'utf8').catch(error => {
    throw new RuntimeError('TOOL', `cannot read ${path}: ${errorMessage(error)}`)
  })
  const occurrences = text.split(oldString).length - 1
  if (occurrences === 0) throw new RuntimeError('TOOL', `old_string not found in ${path}`)
  if (occurrences > 1 && !replaceAll) throw new RuntimeError('TOOL', `old_string matches ${String(occurrences)} times in ${path}; pass replace_all`)
  const next = text.replaceAll(oldString, newString)
  await writeFile(absolute, next, 'utf8')
  return { content: `Edited ${path} (${String(replaceAll ? occurrences : 1)} replacement${occurrences === 1 ? '' : 's'})`, isError: false }
}

async function bashTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecution> {
  const command = stringArg(args, 'command')
  const timeout = integerArg(args, 'timeout', BASH_DEFAULT_TIMEOUT_MS, 1, BASH_MAX_TIMEOUT_MS)
  return await new Promise<ToolExecution>((resolvePromise, reject) => {
    const shell = shellSpec()
    const child = spawn(shell.file, [...shell.args, command], { cwd: ctx.cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    let killed = false
    const timer = setTimeout(() => {
      killed = true
      child.kill('SIGKILL')
    }, timeout)
    child.stdout.on('data', (data: Buffer) => {
      if (stdout.length < BASH_MAX_OUTPUT_BYTES) stdout += data.toString()
    })
    child.stderr.on('data', (data: Buffer) => {
      if (stderr.length < BASH_MAX_OUTPUT_BYTES) stderr += data.toString()
    })
    child.on('error', error => {
      clearTimeout(timer)
      reject(new RuntimeError('TOOL', `cannot start command: ${error.message}`, error))
    })
    child.on('close', code => {
      clearTimeout(timer)
      if (killed) {
        reject(new RuntimeError('TIMEOUT', `command exceeded ${String(timeout)} ms`))
        return
      }
      const output = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n')
      const capped = output.length > BASH_MAX_OUTPUT_BYTES
        ? `${output.slice(0, BASH_MAX_OUTPUT_BYTES)}\n… (truncated)`
        : output
      resolvePromise({ content: `exit ${String(code)}\n${capped}`, isError: code !== 0 })
    })
  })
}

function stringArg(args: Record<string, unknown>, key: string, allowEmpty = false): string {
  const value = args[key]
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '')) {
    throw new RuntimeError('TOOL', `${key} must be a non-empty string`)
  }
  return value
}

function integerArg(args: Record<string, unknown>, key: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const value = args[key]
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RuntimeError('TOOL', `${key} must be an integer in [${String(min)}, ${String(max)}]`)
  }
  return value
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
