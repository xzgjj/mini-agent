/**
 * `subagent` tool source: the only public entry to one-shot delegation.
 *
 * Depth, permission and the tool whitelist are frozen by the parent before the
 * child starts; the model cannot raise them by argument. Depth overflow is a
 * tool-level `PERMISSION` error, not a crash.
 */
import type { ToolSource } from '../tool-runtime.ts'
import { RuntimeError } from '../errors.ts'
import type { SubagentDriverDeps } from './in-process-driver.ts'
import type { SubagentManager } from './manager.ts'
import type { SubagentPermission, SubagentRequest } from './types.ts'
import type { PermissionMode, ToolContext, ToolSchema } from '../types.ts'

export const SUBAGENT_TOOL: ToolSchema = {
  type: 'function',
  function: {
    name: 'subagent',
    description: 'Delegate one self-contained task to a fresh child agent and wait for its final report. The child cannot talk to the user, so ask the parent to relay findings. Use when a separate context pays off.',
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Short Chinese label shown in the parent list.' },
        prompt: { type: 'string', description: 'Complete, self-contained task with acceptance criteria.' },
      },
      required: ['label', 'prompt'],
    },
  },
}

/** Stricter of two child permissions; a child may never outrank its parent. */
export function stricterPermission(left: SubagentPermission, right: SubagentPermission): SubagentPermission {
  const rank: Record<SubagentPermission, number> = { plan: 0, ask: 1, acceptEdits: 2 }
  return rank[left] <= rank[right] ? left : right
}

/** Parent mode → child snapshot: read-only stays read-only; writes need approval. */
export function childPermission(parent: PermissionMode): SubagentPermission {
  if (parent === 'plan' || parent === 'deny') return 'plan'
  if (parent === 'acceptEdits') return 'acceptEdits'
  return 'ask'
}

export interface SubagentSourceOptions {
  manager: SubagentManager
  maxDepth: number
  maxSteps: number
  maxTokens: number
  /** Configured child permission; the effective one is the stricter of this and the parent snapshot. */
  permission: SubagentPermission
  /** Default whitelist; `undefined` means every tool the parent has. */
  toolFilter?: readonly string[]
  /** Provider/transcript/runtime wiring owned by the composition root. */
  buildDeps: (context: ToolContext) => Omit<SubagentDriverDeps, 'parentContext' | 'parentSignal'>
}

/** Build the source; the manager owns concurrency and event fan-out. */
export function createSubagentSource(options: SubagentSourceOptions): ToolSource {
  return {
    id: 'subagent',
    kind: 'subagent',
    async list() {
      return [{ schema: SUBAGENT_TOOL, source: 'subagent', readOnly: false }]
    },
    async execute(name, rawArgs, context) {
      if (name !== 'subagent') throw new RuntimeError('TOOL', `unknown subagent tool ${name}`)
      return await executeSubagent(parseArguments(rawArgs), context, options)
    },
    async dispose() {},
  }
}

/** Exported for the source and for direct unit tests. */
export async function executeSubagent(
  args: Record<string, unknown>,
  context: ToolContext,
  options: SubagentSourceOptions,
): Promise<import('../types.ts').ToolExecution> {
  const label = typeof args['label'] === 'string' ? args['label'].trim() : ''
  const prompt = typeof args['prompt'] === 'string' ? args['prompt'].trim() : ''
  if (label === '' || prompt === '') throw new RuntimeError('TOOL', 'label and prompt are required')
  const control = context.subagent
  if (control === undefined) throw new RuntimeError('PERMISSION', 'subagent delegation is not enabled in this session')
  if (control.depth >= options.maxDepth) {
    throw new RuntimeError('PERMISSION', `subagent depth limit ${String(options.maxDepth)} reached`)
  }
  const filter = control.toolFilter ?? options.toolFilter
  const request: SubagentRequest = {
    label,
    prompt,
    parentDepth: control.depth,
    maxSteps: options.maxSteps,
    maxTokens: options.maxTokens,
    permission: stricterPermission(control.permission, options.permission),
    ...(filter === undefined ? {} : { toolFilter: filter }),
    cwd: context.cwd,
  }
  // 一次性委派：父步骤停在这次工具调用上，等子会话结算后拿回一条报告。
  // 没有后台句柄，所以不存在「父回合继续跑、结果稍后回来」的语义。
  const handle = options.manager.run(request, {
    ...options.buildDeps(context),
    parentContext: context,
    ...(context.signal === undefined ? {} : { parentSignal: context.signal }),
  })
  const outcome = await handle.result
  const header = `[subagent ${label} · depth ${String(control.depth + 1)} · ${outcome.stopReason}]`
  return {
    content: `${header}\n${outcome.output}`,
    isError: outcome.stopReason === 'error',
  }
}

function parseArguments(rawArgs: string): Record<string, unknown> {
  if (rawArgs.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return parsed as Record<string, unknown>
  } catch {
    throw new RuntimeError('TOOL', 'subagent arguments must be a JSON object')
  }
}
