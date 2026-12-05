/**
 * `reference_session`：把另一个会话的只读快照带回当前上下文。
 *
 * 工具本身不写任何东西：`SessionRepository.load` 是只读端口，快照有字符上限；
 * 渲染成一条 user 消息还是直接回文本，由调用方决定（这里回文本给模型）。
 */
import { RuntimeError } from './errors.ts'
import { takeSessionSnapshot } from './session-reference.ts'
import type { ToolSource } from './tool-runtime.ts'
import type { ToolContext, ToolExecution, ToolSchema } from './types.ts'

export const REFERENCE_SESSION_TOOL: ToolSchema = {
  type: 'function',
  function: {
    name: 'reference_session',
    description: 'Read a bounded, read-only snapshot of another stored session (by id or unique prefix).',
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Session id or 4+ char prefix.' },
      },
      required: ['session'],
    },
  },
}

export function createReferenceSource(): ToolSource {
  return {
    id: 'session-reference',
    kind: 'builtin',
    async list() {
      return [{ schema: REFERENCE_SESSION_TOOL, source: 'session-reference', readOnly: true }]
    },
    async execute(name, rawArgs, context) {
      if (name !== 'reference_session') throw new RuntimeError('TOOL', `unknown reference tool ${name}`)
      return await referenceSession(parseArguments(rawArgs), context)
    },
    async dispose() {},
  }
}

export async function referenceSession(args: Record<string, unknown>, context: ToolContext): Promise<ToolExecution> {
  const id = typeof args['session'] === 'string' ? args['session'].trim() : ''
  if (id === '') throw new RuntimeError('TOOL', 'session id is required')
  if (context.sessions === undefined) throw new RuntimeError('PERMISSION', 'cross-session reference is not available here')
  const record = await context.sessions.load(id)
  const snapshot = takeSessionSnapshot(record)
  return {
    content: `[session ${snapshot.title} · ${snapshot.at} · ${String(snapshot.messages)} messages]\n${snapshot.text}`,
    isError: false,
  }
}

function parseArguments(rawArgs: string): Record<string, unknown> {
  if (rawArgs.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return parsed as Record<string, unknown>
  } catch {
    throw new RuntimeError('TOOL', 'reference_session arguments must be a JSON object')
  }
}
