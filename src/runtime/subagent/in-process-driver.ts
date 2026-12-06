/**
 * 进程内一次性子代理驱动（one-shot subagent driver）。
 *
 * 不另起 RPC 进程、不排队：子回合就是同一进程里的一个 `runTurn`，独立
 * transcript、独立 TurnSession、独立 abort 控制器；只把 fork 出的平衡前缀当
 * 种子，绝不改动父历史。失败是 `SubagentResult.stopReason`，promise 不 reject，
 * 保证父侧永远能回一条 tool 消息。
 */
import { randomUUID } from 'node:crypto'

import type { ChatProvider } from '../factory.ts'
import type { SessionRepository } from '../repository.ts'
import type { ToolRuntime } from '../tool-runtime.ts'
import { runTurn, type TurnSession } from '../turn.ts'
import { createTurnContext } from '../turn-context.ts'
import type { ChatMessage, ToolCall, ToolContext, ToolSchema, Usage } from '../types.ts'
import { emptyUsage } from '../usage.ts'
import type { SubagentHandle, SubagentRequest, SubagentResult, SubagentStopReason } from './types.ts'

/** Parent facts the driver cannot get from the request alone. */
export interface SubagentDriverDeps {
  provider: ChatProvider
  /** Parent transcript; only the balanced prefix is copied. */
  messages: readonly ChatMessage[]
  tools: () => readonly ToolSchema[]
  toolRuntime: ToolRuntime
  model: string
  parentContext: ToolContext
  parentSignal?: AbortSignal
  /** Allocate a child session; absent keeps the child fully in memory. */
  createSession?: (title: string) => Promise<string | null>
  /** Persist the child transcript under that session; absent keeps it in memory. */
  persistence?: Pick<SessionRepository, 'append' | 'appendTurnStats' | 'appendError' | 'appendTodos' | 'loadTodos'>
  now?: () => number
  idFactory?: () => string
}

/**
 * Last completed assistant turn, inclusive.
 *
 * A completed turn ends at an assistant message without pending `toolCalls`;
 * everything after it is the in-flight slice and must not seed a child.
 */
export function forkBalancedPrefix(messages: readonly ChatMessage[]): ChatMessage[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === 'assistant' && (message.toolCalls === undefined || message.toolCalls.length === 0)) {
      return structuredClone(messages.slice(0, index + 1)) as ChatMessage[]
    }
  }
  return []
}

/** Run one child and return a handle that can be interrupted. */
export function startSubagent(request: SubagentRequest, deps: SubagentDriverDeps): SubagentHandle {
  const id = deps.idFactory?.() ?? `sub-${randomUUID()}`
  const controller = new AbortController()
  let status: SubagentHandle['status'] = 'running'
  let sessionId: string | null = null
  let steps = 0
  let usage: Usage = emptyUsage()

  const parentSignal = deps.parentSignal ?? deps.parentContext.signal
  const onParentAbort = (): void => controller.abort(parentSignal?.reason)
  if (parentSignal?.aborted === true) controller.abort(parentSignal.reason)
  else parentSignal?.addEventListener('abort', onParentAbort, { once: true })

  const result = (async (): Promise<SubagentResult> => {
    try {
      if (deps.createSession !== undefined) sessionId = await deps.createSession(request.label)
      const session = sessionOf(sessionId, deps.persistence)
      const messages = forkBalancedPrefix(deps.messages)
      const toolContext = childContext(request, deps, controller.signal)
      const allowed = new Set(request.toolFilter ?? [])
      const outcome = await runTurn({
        context: createTurnContext({
          turn: { id: `${id}-turn-1`, index: 1, startedAt: (deps.now ?? Date.now)(), input: request.prompt },
          session: sessionId,
          cwd: request.cwd,
          model: deps.model,
          permission: request.permission,
        }),
        input: request.prompt,
        provider: deps.provider,
        messages,
        tools: () => {
          const schemas = deps.tools()
          return request.toolFilter === undefined ? schemas : schemas.filter(tool => allowed.has(tool.function.name))
        },
        toolRuntime: gatedRuntime(deps.toolRuntime, allowed),
        toolContext,
        maxSteps: request.maxSteps,
        maxTokens: request.maxTokens,
        ...(session === null ? {} : { session }),
        signal: controller.signal,
      })
      const summary = summarize(outcome, controller.signal.aborted)
      usage = summary.usage
      steps = summary.steps
      return { ...summary, sessionId }
    } catch (error) {
      const reason = controller.signal.aborted ? 'aborted' : 'error'
      return { output: error instanceof Error ? error.message : String(error), stopReason: reason, usage, sessionId, steps }
    } finally {
      status = 'settled'
      parentSignal?.removeEventListener('abort', onParentAbort)
    }
  })()

  return {
    id,
    get sessionId() { return sessionId },
    get status() { return status },
    label: request.label,
    result,
    async interrupt() {
      if (status === 'settled') return
      status = 'waiting'
      controller.abort(new Error('subagent interrupted'))
    },
    async dispose() {
      controller.abort(new Error('subagent disposed'))
    }
  }
}

/**
 * Bind a repository to one child session.
 *
 * Repository methods use `this`, so they are wrapped rather than spread; a child
 * without a session or a repo stays fully in memory (unit tests and `--print`).
 */
function sessionOf(
  id: string | null,
  persistence: SubagentDriverDeps['persistence'],
): TurnSession | null {
  if (id === null || persistence === undefined) return null
  return {
    id,
    append: async (target, messages) => await persistence.append(target, messages),
    appendTurnStats: async (target, stats) => await persistence.appendTurnStats(target, stats),
    appendError: async (target, input) => await persistence.appendError(target, input),
    appendTodos: async (target, items) => await persistence.appendTodos(target, items),
    loadTodos: async target => await persistence.loadTodos(target),
  }
}

/** Child tool context: parent facts plus lineage, permission and its own signal. */
function childContext(request: SubagentRequest, deps: SubagentDriverDeps, signal: AbortSignal): ToolContext {
  const confirm = deps.parentContext.confirm
  const parent = deps.parentContext.subagent
  return {
    ...deps.parentContext,
    cwd: request.cwd,
    permission: request.permission,
    signal,
    // 子代理没有独立审批 UI：把谱系写进标题，父侧审批框能看出是谁在要权限。
    ...(confirm === undefined ? {} : {
      confirm: approval => confirm({ ...approval, summary: `[${request.label} · depth ${String(request.parentDepth + 1)}] ${approval.summary}` }),
    }),
    subagent: parent === undefined ? undefined : {
      ...parent,
      depth: request.parentDepth + 1,
      permission: request.permission,
      ...(request.toolFilter === undefined ? {} : { toolFilter: request.toolFilter }),
    },
  }
}

/** Filter schemas by the child's allow-list; an empty list means "inherit". */
function gatedRuntime(runtime: ToolRuntime, allowed: ReadonlySet<string>): ToolRuntime {
  return {
    execute: async (call: ToolCall, context: ToolContext) => {
      if (allowed.size > 0 && !allowed.has(call.name)) {
        return { content: `ERROR PERMISSION: tool "${call.name}" is not allowed for this subagent`, isError: true }
      }
      return await runtime.execute(call, context)
    },
    isReadOnly: (name: string) => runtime.isReadOnly?.(name) ?? false,
  } as unknown as ToolRuntime
}

/** One shape for both success and failure so callers never branch on promises. */
function summarize(
  outcome: Awaited<ReturnType<typeof runTurn>>,
  aborted: boolean,
): Omit<SubagentResult, 'sessionId'> {
  if (!outcome.ok) {
    return {
      output: '',
      stopReason: stopReasonOf(false, aborted, outcome.error.code),
      usage: outcome.stats.usage,
      // The ledger already counted every step that started; reporting 0 hid
      // where a failed child actually stopped.
      steps: outcome.stats.steps.length,
    }
  }
  return {
    output: outcome.text,
    stopReason: stopReasonOf(true, aborted, null),
    usage: outcome.usage,
    steps: outcome.steps,
  }
}

/** Map outcome/abort/error facts onto the four public stop reasons. */
function stopReasonOf(ok: boolean, aborted: boolean, code: string | null): SubagentStopReason {
  if (aborted) return 'aborted'
  if (ok) return 'completed'
  if (code === 'EMPTY') return 'refusal'
  if (code === 'BUDGET') return 'max-tokens'
  return 'error'
}
