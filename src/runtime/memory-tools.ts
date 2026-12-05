/**
 * `memory_write`：长期记忆的唯一写入口。
 *
 * 权限矩阵（与 P25 一致）：
 * - `plan` / `deny`：拒绝（不落任何层）。
 * - 私有层：永远需要父侧明确确认（即使 acceptEdits）。
 * - 项目层：`acceptEdits` / `allow` 直接写；`ask` 走确认。
 *
 * 工具只写一段文本 + 标签，不做隐式候选提取；候选过滤是上层（memory-candidate）
 * 的职责，避免「模型以为记得」变成静默写入。
 */
import { RuntimeError } from './errors.ts'
import { MemoryStore, type MemoryScope } from './memory-store.ts'
import type { ToolSource } from './tool-runtime.ts'
import type { ToolContext, ToolExecution, ToolSchema } from './types.ts'

export const MEMORY_WRITE_TOOL: ToolSchema = {
  type: 'function',
  function: {
    name: 'memory_write',
    description: 'Remember one durable fact. Private scope needs explicit user approval; project scope is written to .dsh-min/memory and is shareable.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'One concise fact, at most 500 chars.' },
        scope: { type: 'string', enum: ['project', 'private'], description: 'project = shareable repo memory; private = this machine only.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional short tags.' },
      },
      required: ['text', 'scope'],
    },
  },
}

/** Register the memory source; the store is injectable for tests. */
export function createMemorySource(store: MemoryStore = new MemoryStore()): ToolSource {
  return {
    id: 'memory',
    kind: 'builtin',
    async list() {
      return [{ schema: MEMORY_WRITE_TOOL, source: 'memory', readOnly: false }]
    },
    async execute(name, rawArgs, context) {
      if (name !== 'memory_write') throw new RuntimeError('TOOL', `unknown memory tool ${name}`)
      return await writeMemory(parseArguments(rawArgs), context, store)
    },
    async dispose() {},
  }
}

/** Exported for direct tests; throws only on malformed input or a denied write. */
export async function writeMemory(args: Record<string, unknown>, context: ToolContext, store: MemoryStore): Promise<ToolExecution> {
  const text = typeof args['text'] === 'string' ? args['text'].trim() : ''
  const scope = args['scope']
  if (text === '') throw new RuntimeError('TOOL', 'memory text is required')
  if (scope !== 'project' && scope !== 'private') throw new RuntimeError('TOOL', 'memory scope must be project|private')
  const tags = Array.isArray(args['tags']) ? args['tags'].filter((tag): tag is string => typeof tag === 'string') : []
  await assertMemoryAllowed(scope, context)
  const entry = await store.add(scope, text, tags)
  return { content: `[memory ${entry.scope}] ${entry.text}`, isError: false }
}

async function assertMemoryAllowed(scope: MemoryScope, context: ToolContext): Promise<void> {
  if (context.permission === 'plan' || context.permission === 'deny') {
    throw new RuntimeError('PERMISSION', 'writing memory is refused in read-only mode')
  }
  const needsAsk = scope === 'private' || context.permission === 'ask'
  if (!needsAsk) return
  if (context.confirm === undefined) throw new RuntimeError('PERMISSION', `writing ${scope} memory needs explicit approval`)
  const allowed = await context.confirm({
    tool: 'memory_write',
    summary: `写入${scope === 'private' ? '私有' : '项目'}记忆`,
    detail: scope,
  })
  if (!allowed) throw new RuntimeError('PERMISSION', 'memory write was denied')
}

function parseArguments(rawArgs: string): Record<string, unknown> {
  if (rawArgs.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return parsed as Record<string, unknown>
  } catch {
    throw new RuntimeError('TOOL', 'memory_write arguments must be a JSON object')
  }
}
