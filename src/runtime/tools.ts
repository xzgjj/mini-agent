/**
 * The four built-in tools: read / write / edit / bash.
 *
 * Numeric limits are inherited from DSH, not guessed:
 * - read: 2,000 lines, 2,000 chars/line, 51,200 bytes/response
 * - bash: 120_000 ms default, 600_000 ms ceiling, 4 MiB captured output
 * Paths are confined to the session cwd; escaping `..` is a hard error.
 */
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

import { RuntimeError } from './errors.ts'
import { raceApproval } from './approval.ts'
import { decidePermission, isReadOnly } from './permissions.ts'
import { shellSpec } from './shell.ts'
import type { PermissionMode, TodoItem, ToolContext, ToolExecution, ToolSchema } from './types.ts'

const READ_MAX_LINES = 2000
const READ_MAX_LINE_CHARS = 2000
export const READ_MAX_BYTES = 51_200
export const BASH_DEFAULT_TIMEOUT_MS = 120_000
const BASH_MAX_TIMEOUT_MS = 600_000
/** Capture ceiling; the spill policy moves anything larger out of the transcript. */
const BASH_MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const TODO_MAX_ITEMS = 50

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
      name: 'todo_write',
      description: 'Replace the session task list. Use it for multi-step work; one item may be in_progress.',
      parameters: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            maxItems: TODO_MAX_ITEMS,
            items: {
              type: 'object',
              properties: {
                content: { type: 'string', description: 'One concrete task.' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              },
              required: ['content', 'status'],
            },
          },
        },
        required: ['todos'],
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

/** Resolve a workspace-relative path and refuse anything outside the allowed roots. */
export function resolveInside(cwd: string, path: string, readRoots: readonly string[] = []): string {
  const absolute = isAbsolute(path) ? resolve(path) : resolve(cwd, path)
  for (const root of [cwd, ...readRoots]) {
    const rel = relative(root, absolute)
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return absolute
  }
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
    return await dispatchTool(name, args, ctx)
  } catch (error) {
    if (error instanceof RuntimeError) throw error
    throw new RuntimeError('TOOL', error instanceof Error ? error.message : String(error), error)
  }
}

async function dispatchTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecution> {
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
    case 'todo_write':
      return await todoTool(args, ctx)
    case 'exit_plan_mode':
      return await exitPlanTool(args, ctx)
    default:
      throw new RuntimeError('TOOL', `unknown tool: ${name}`)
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
  const approved = await raceApproval(() => ctx.confirm!({ tool, summary, detail }), ctx.signal)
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
  const outcome = await raceApproval(() => ctx.approvePlan!(plan), ctx.signal)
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
  const absolute = resolveInside(ctx.cwd, path, ctx.readRoots)
  await assertTextFile(absolute, path)

  const picked: string[] = []
  let total = 0
  let usedBytes = 0
  let capped = false
  let truncatedLine = false
  const input = createReadStream(absolute, { encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      total += 1
      if (total < offset || picked.length >= limit || capped) continue
      const clipped = line.length > READ_MAX_LINE_CHARS
      if (clipped) truncatedLine = true
      const body = clipped
        ? `${Array.from(line).slice(0, READ_MAX_LINE_CHARS).join('')}… (line truncated to ${String(READ_MAX_LINE_CHARS)} chars)`
        : line
      const rendered = `${String(total).padStart(5, ' ')}\t${body}`
      const bytes = Buffer.byteLength(`${rendered}\n`, 'utf8')
      if (usedBytes + bytes > READ_MAX_BYTES) {
        capped = true
        continue
      }
      picked.push(rendered)
      usedBytes += bytes
    }
  } finally {
    lines.close()
    input.destroy()
  }

  const first = offset
  const last = offset + picked.length - 1
  const header = picked.length === 0
    ? `(No lines at offset ${String(offset)}; file has ${String(total)} lines.)`
    : `(Showing lines ${String(first)}-${String(last)} of ${String(total)}. Use offset=${String(last + 1)} to continue.)`
  return {
    content: `${picked.join('\n')}\n${header}${truncatedLine ? `\n(Some lines were truncated to ${String(READ_MAX_LINE_CHARS)} chars.)` : ''}`,
    isError: false,
  }
}

/** Reject binary files before streaming; a NUL in the first 8 KiB is enough. */
async function assertTextFile(absolute: string, display: string): Promise<void> {
  const handle = await open(absolute, 'r').catch(error => {
    throw new RuntimeError('TOOL', `cannot read ${display}: ${errorMessage(error)}`)
  })
  try {
    const sample = Buffer.alloc(8 * 1024)
    const { bytesRead } = await handle.read(sample, 0, sample.length, 0)
    if (sample.subarray(0, bytesRead).includes(0)) throw new RuntimeError('TOOL', `${display} looks binary`)
  } finally {
    await handle.close()
  }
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

async function todoTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecution> {
  const items = parseTodoItems(args['todos'])
  if (ctx.todos === undefined) throw new RuntimeError('TOOL', 'todo store is unavailable in this mode')
  await ctx.todos.replace(items)
  const done = items.filter(item => item.status === 'completed').length
  return { content: `Updated ${String(items.length)} tasks (${String(done)} completed).`, isError: false }
}

function parseTodoItems(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > TODO_MAX_ITEMS) {
    throw new RuntimeError('TOOL', `todos must be an array with 1-${String(TODO_MAX_ITEMS)} items`)
  }
  const items: TodoItem[] = []
  const contents = new Set<string>()
  for (const value of raw) {
    const item = parseTodoItem(value)
    if (contents.has(item.content)) throw new RuntimeError('TOOL', `duplicate todo content: ${item.content}`)
    contents.add(item.content)
    items.push(item)
  }
  if (items.filter(item => item.status === 'in_progress').length > 1) {
    throw new RuntimeError('TOOL', 'at most one todo may be in_progress')
  }
  return items
}

function parseTodoItem(value: unknown): TodoItem {
  if (value === null || typeof value !== 'object') throw new RuntimeError('TOOL', 'each todo must be an object')
  const row = value as Record<string, unknown>
  const content = typeof row['content'] === 'string' ? row['content'].trim() : ''
  if (content === '') throw new RuntimeError('TOOL', 'todo content must be a non-empty string')
  const status = row['status']
  if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') {
    throw new RuntimeError('TOOL', `todo status must be pending|in_progress|completed; got ${String(status)}`)
  }
  return { content, status }
}

async function bashTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecution> {
  const command = stringArg(args, 'command')
  const timeout = integerArg(args, 'timeout', BASH_DEFAULT_TIMEOUT_MS, 1, BASH_MAX_TIMEOUT_MS)
  return await new Promise<ToolExecution>((resolvePromise, reject) => {
    const shell = shellSpec()
    const child = spawn(shell.file, [...shell.args, command], { cwd: ctx.cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    let captured = 0
    let timedOut = false
    let aborted = false
    let settled = false
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ctx.signal?.removeEventListener('abort', onAbort)
      const output = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n')
      const reason = timedOut
        ? `[timed out after ${String(timeout)} ms]`
        : aborted
          ? '[canceled]'
          : `[exit code: ${String(code ?? 'null')}]`
      resolvePromise({ content: `${output}\n${reason}`.trim(), isError: timedOut || aborted || code !== 0 })
    }
    const append = (chunk: Buffer): string => {
      if (captured >= BASH_MAX_OUTPUT_BYTES) return ''
      const room = BASH_MAX_OUTPUT_BYTES - captured
      const kept = chunk.length <= room ? chunk : chunk.subarray(0, room)
      captured += kept.length
      return kept.toString('utf8')
    }
    const onAbort = (): void => {
      aborted = true
      child.kill('SIGKILL')
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeout)

    if (ctx.signal?.aborted === true) onAbort()
    else ctx.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (data: Buffer) => { stdout += append(data) })
    child.stderr.on('data', (data: Buffer) => { stderr += append(data) })
    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ctx.signal?.removeEventListener('abort', onAbort)
      reject(new RuntimeError('TOOL', `cannot start command: ${error.message}`, error))
    })
    child.on('close', code => { finish(code) })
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
