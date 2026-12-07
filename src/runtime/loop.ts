/**
 * The agent loop: model step → tool calls → tool results → model step.
 *
 * One turn has a stall watchdog, not a total elapsed cap: every loop frame
 * resets it, so a long but productive turn is never cut. A single point that
 * stops moving warns at 60 minutes and aborts at 120 minutes.
 */
import { COMPACT_RATIO, estimateMessagesTokens } from './compact.ts'
import { TURN_STALL_ABORT_MS, TURN_STALL_WARN_MS } from './limits.ts'
import { RuntimeError, toRuntimeError } from './errors.ts'
import { pruneToolResults } from './prune.ts'
import { RepeatGuard, repeatReminderMessage, repeatStopMessage, type RepeatReminder } from './repeat-guard.ts'
import { executeTool } from './tools.ts'
import type { ToolRuntime } from './tool-runtime.ts'
import type { ChatMessage, ContentBlock, ProviderResult, StreamEvent, ToolCall, ToolContext, ToolContextSource, ToolExecution, ToolSchema, TodoItem, Usage } from './types.ts'
import { resolveToolContext } from './types.ts'
import type { ChatProvider } from './factory.ts'
import { closeOpenToolCalls } from './transcript.ts'
import { addUsage } from './usage.ts'

export type LoopEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'step'; step: number; at: number }
  | {
      type: 'step-end'
      step: number
      at: number
      /** First streamed token of this step; null when the provider sent none. */
      firstTokenAt: number | null
      /** Usage of this step alone (not the turn total). */
      usage: Usage
    }
  | { type: 'tool-start'; call: ToolCall }
  | { type: 'tool-end'; call: ToolCall; content: string; isError: boolean }
  | { type: 'todo-updated'; todos: readonly TodoItem[] }
  | { type: 'loop-reminder'; level: number; tool: string; count: number; text: string }
  | { type: 'stall-warning'; idleMs: number; message: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; result: ProviderResult }

interface LoopOptions {
  provider: ChatProvider
  messages: ChatMessage[]
  /** A fixed list, or a provider re-read every step (plan approval changes it mid-turn). */
  tools?: readonly ToolSchema[] | (() => readonly ToolSchema[])
  /** Unified dispatch; absent keeps the legacy built-in switch for bridge callers. */
  toolRuntime?: ToolRuntime
  /** Re-read before every call, so a mid-turn permission switch takes effect. */
  toolContext: ToolContextSource
  signal?: AbortSignal
  /** No-frame warning threshold; defaults to `TURN_STALL_WARN_MS`. */
  stallWarnMs?: number
  /** No-frame abort threshold; defaults to `TURN_STALL_ABORT_MS`. */
  stallAbortMs?: number
  /**
   * Called once, just before the first model request of the turn is sent.
   *
   * Goal rounds use it as the admission ledger: a reserved round only counts
   * once it actually enters a step, so a turn that fails during preparation
   * never consumes the goal's round budget (same rule as DSH).
   */
  onFirstStep?: () => Promise<void> | void
  /**
   * Turn token budget, checked before each model request. One step may exceed
   * it by its own usage — the cost of a request is only known after it returns;
   * the next request is refused with `BUDGET`.
   */
  maxTokens?: number
  /** Identical-call count that stops a read-only poll or a mutating call. */
  repeatStop?: number
  /** Context ceiling used for pre-request tool-result pruning. */
  contextWindow?: number
  /**
   * Compact after the provider reports `CONTEXT`; return true only when the
   * history actually shrank. Called at most once per turn.
   */
  onContextOverflow?: () => Promise<boolean>
  /** Apply the spill policy to one finished tool result. */
  spill?: (execution: ToolExecution, call: ToolCall) => Promise<ToolExecution>
  /** Read-only lookup; defaults to the built-in `read` only. */
  isReadOnly?: (name: string) => boolean
  /**
   * Interception seam: rewrites every frame before `onEvent` sees it, `null`
   * drops it. Used for masking, filtering and frame accounting (see
   * `event-pipe.ts`); it cannot delay or reorder the turn.
   */
  intercept?: (event: LoopEvent) => LoopEvent | null
  onEvent?: (event: LoopEvent) => void
}

const DEFAULT_REPEAT_STOP = 8

interface LoopResult {
  messages: ChatMessage[]
  text: string
  steps: number
  toolCalls: number
  usage: Usage
}

/** Run one user turn to completion, mutating `messages` in place. */
export async function runLoop(options: LoopOptions): Promise<LoopResult> {
  const controller = new AbortController()
  const unlinkAbort = linkAbort(options.signal, controller)
  const stallWarnMs = options.stallWarnMs ?? TURN_STALL_WARN_MS
  const stallAbortMs = options.stallAbortMs ?? TURN_STALL_ABORT_MS
  const stall = createStallWatchdog(stallWarnMs, stallAbortMs, controller, event => {
    const next = options.intercept === undefined ? event : options.intercept(event)
    if (next !== null) options.onEvent?.(next)
  })

  /** The one place a frame leaves the loop: intercept, then the consumer. */
  const emit = (event: LoopEvent): void => {
    stall.touch(event.type !== 'stall-warning')
    const next = options.intercept === undefined ? event : options.intercept(event)
    if (next !== null) options.onEvent?.(next)
  }

  // Scale the poll to the configured thresholds so a short test watchdog does
  // not need a 30-second wait; production stays at the 30s cadence.
  const checkEveryMs = Math.max(10, Math.min(30_000, Math.floor(Math.min(stallWarnMs, stallAbortMs) / 10)))
  const timer = setInterval(stall.check, checkEveryMs)

  const usage: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  let text = ''
  let steps = 0
  let toolCalls = 0
  let overflowTried = false
  let admitted = false
  const repeat = new RepeatGuard()
  /** Calls dispatched to a tool, for the interrupted-outcome distinction. */
  const started = new Set<string>()
  const repeatStop = options.repeatStop ?? DEFAULT_REPEAT_STOP

  /**
   * A copy with oversized tool bodies pruned. Only the request uses it; the
   * transcript keeps the originals so the model can re-read them and the log
   * stays complete.
   */
  const requestMessages = (): readonly ChatMessage[] => {
    const window = options.contextWindow ?? 0
    if (window <= 0) return options.messages
    if (estimateMessagesTokens(options.messages) < Math.floor(window * COMPACT_RATIO)) return options.messages
    return pruneToolResults(options.messages)
  }

  const streamStep = async (markFirstToken: () => void): Promise<ProviderResult> => {
    if (!admitted) {
      admitted = true
      await options.onFirstStep?.()
    }
    for (;;) {
      try {
        return await options.provider.stream(
          requestMessages(),
          resolveTools(options.tools),
          {
            onEvent: (event: StreamEvent) => {
              if (event.type === 'text-delta' || event.type === 'reasoning-delta') {
                markFirstToken()
                emit(event)
              }
            },
          },
          controller.signal,
        )
      } catch (error) {
        const runtimeError = toRuntimeError(error)
        if (runtimeError.code !== 'CONTEXT' || overflowTried || options.onContextOverflow === undefined) throw runtimeError
        overflowTried = true
        if (!await options.onContextOverflow()) throw runtimeError
      }
    }
  }

  try {
    for (;;) {
      assertBudget(usage, options.maxTokens)
      steps += 1
      const stepStartedAt = Date.now()
      let firstTokenAt: number | null = null
      emit({ type: 'step', step: steps, at: stepStartedAt })
      const result = await streamStep(() => {
        if (firstTokenAt === null) firstTokenAt = Date.now()
      })
      accumulate(usage, result.usage)
      // Per-step usage and timing are what the stats/trajectory views fold; the
      // turn total stays on `usage` below for the existing consumers.
      emit({
        type: 'step-end',
        step: steps,
        at: Date.now(),
        firstTokenAt,
        usage: result.usage,
      })
      text += result.content
      const calls = Array.isArray(result.toolCalls) ? result.toolCalls : []
      options.messages.push({
        role: 'assistant',
        content: result.content === '' ? null : result.content,
        ...(calls.length === 0 ? {} : { toolCalls: calls }),
        // DeepSeek requires reasoning_content only when this turn carries tool calls.
        ...(calls.length === 0 || result.reasoning === ''
          ? {}
          : { reasoningContent: result.reasoning }),
      })

      if (calls.length === 0) {
        emit({ type: 'usage', usage })
        emit({ type: 'done', result })
        if (result.content.trim() === '') throw new RuntimeError('EMPTY', 'model returned an empty reply')
        return { messages: options.messages, text, steps, toolCalls, usage }
      }

      let loopBroken: RuntimeError | undefined
      const reminders: RepeatReminder[] = []
      const callState = { options, controller, repeat, started, emit, repeatStop }
      for (const call of calls) {
        toolCalls += 1
        const outcome = await executeOneCall(call, callState, loopBroken !== undefined)
        if (outcome.broken !== undefined) loopBroken = outcome.broken
        if (outcome.observation.reminder !== undefined) reminders.push(outcome.observation.reminder)
      }

      if (reminders.length > 0) {
        const content = repeatReminderMessage(reminders)
        options.messages.push({ role: 'user', content })
        for (const reminder of reminders) {
          emit({ type: 'loop-reminder', level: reminder.level, tool: reminder.tool, count: reminder.count, text: reminder.text })
        }
      }
      if (loopBroken !== undefined) throw loopBroken
    }
  } catch (error) {
    // Any abort between "assistant pushed" and "tool results pushed" leaves an
    // orphaned tool_call. Answer it here so the conversation stays replayable;
    // otherwise the next prompt is rejected with HTTP 400.
    const runtimeError = toRuntimeError(error)
    closeOpenToolCalls(options.messages, runtimeError.code, runtimeError.message, started)
    throw runtimeError
  } finally {
    clearInterval(timer)
    unlinkAbort?.()
  }
}

/** Refuse the next request once the turn has already spent its budget. */
function assertBudget(usage: Usage, maxTokens: number | undefined): void {
  if (maxTokens !== undefined && usage.totalTokens >= maxTokens) {
    throw new RuntimeError('BUDGET', `token budget ${String(maxTokens)} exhausted after ${String(usage.totalTokens)} tokens`)
  }
}

/**
 * Bridge a caller signal into the turn controller.
 *
 * An abort that arrives before the listener is attached must not be lost:
 * `addEventListener` on an already-aborted signal never fires.
 */
function linkAbort(signal: AbortSignal | undefined, controller: AbortController): (() => void) | null {
  if (signal === undefined) return null
  const onAbort = (): void => controller.abort(new RuntimeError('CANCELED', 'canceled'))
  if (signal.aborted) {
    onAbort()
    return null
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return () => signal.removeEventListener('abort', onAbort)
}

/** Re-read the tool list every step, so a mid-turn mode switch takes effect. */
function resolveTools(tools: LoopOptions['tools']): readonly ToolSchema[] {
  if (typeof tools === 'function') return tools()
  return tools ?? []
}

interface CallState {
  options: LoopOptions
  controller: AbortController
  repeat: RepeatGuard
  started: Set<string>
  emit: (event: LoopEvent) => void
  repeatStop: number
}

type Observation = ReturnType<RepeatGuard['observe']>

/** Run or refuse one tool call, always answering its `tool_call`. */
async function executeOneCall(
  call: ToolCall,
  state: CallState,
  alreadyBroken: boolean,
): Promise<{ observation: Observation; broken?: RuntimeError }> {
  const { options, emit } = state
  const observation = state.repeat.observe(call)
  const readOnly = options.isReadOnly?.(call.name) ?? call.name === 'read'
  emit({ type: 'tool-start', call })

  let execution: ToolExecution
  let broken: RuntimeError | undefined
  if (alreadyBroken) {
    execution = { content: 'ERROR LOOP: turn aborted after a repeated call', isError: true }
  } else if (observation.count >= state.repeatStop && !readOnly) {
    execution = { content: repeatStopMessage(call.name, observation.count, 'side-effect'), isError: true }
    broken = new RuntimeError('TOOL', execution.content)
  } else {
    const dispatched = await dispatchCall(call, state, observation, readOnly)
    execution = dispatched.execution
    broken = dispatched.broken
  }

  // Always answer every tool_call: an orphaned call makes the next request a 400.
  options.messages.push({ role: 'tool', content: toolMessageContent(execution), toolCallId: call.id })
  emit({ type: 'tool-end', call, content: execution.content, isError: execution.isError })
  emitTodoUpdate(call, execution, resolveToolContext(options.toolContext), emit)
  state.started.delete(call.id)
  return { observation, ...(broken === undefined ? {} : { broken }) }
}

/** Execute on the runtime, apply spill, and stop an 8th identical read-only result. */
async function dispatchCall(
  call: ToolCall,
  state: CallState,
  observation: Observation,
  readOnly: boolean,
): Promise<{ execution: ToolExecution; broken?: RuntimeError }> {
  const { options, controller, repeat } = state
  state.started.add(call.id)
  const base = resolveToolContext(options.toolContext)
  let execution = await runTool(call, { ...base, signal: controller.signal }, options.toolRuntime)
  if (options.spill !== undefined) execution = await options.spill(execution, call)
  if (readOnly && repeat.noteResult(execution.content) && observation.count >= state.repeatStop) {
    const content = repeatStopMessage(call.name, observation.count, 'same-result')
    return { execution: { content, isError: true }, broken: new RuntimeError('TOOL', content) }
  }
  return { execution }
}

function emitTodoUpdate(
  call: ToolCall,
  execution: ToolExecution,
  context: ToolContext,
  emit: (event: LoopEvent) => void,
): void {
  if (call.name === 'todo_write' && !execution.isError && context.todos !== undefined) {
    emit({ type: 'todo-updated', todos: context.todos.items })
  }
}

/** Tool result → tool message content: text plus optional structured blocks. */
function toolMessageContent(execution: ToolExecution): ChatMessage['content'] {
  if (execution.blocks === undefined) return execution.content
  const blocks: ContentBlock[] = execution.content === ''
    ? [...execution.blocks]
    : [{ type: 'text', text: execution.content }, ...execution.blocks]
  return blocks
}

/** Execute one call, converting every failure into a tool result the model can read. */
async function runTool(call: ToolCall, context: ToolContext, runtime?: ToolRuntime): Promise<ToolExecution> {
  try {
    return runtime === undefined
      ? await executeTool(call.name, call.arguments, context)
      : await runtime.execute(call, context)
  } catch (error) {
    // A thrown tool must still produce a tool message: the transcript contract
    // (one tool message per tool_call id) is what the provider validates.
    const runtimeError = toRuntimeError(error)
    return { content: `ERROR ${runtimeError.code}: ${runtimeError.message}`, isError: true }
  }
}

function accumulate(total: Usage, delta: Usage): void {
  // `addUsage` keeps optional cache/reasoning buckets absent until a provider
  // actually reports them, so a plain assignment here would drop them again.
  Object.assign(total, addUsage(total, delta))
}

/**
 * Turn stall watchdog: any real frame refreshes the deadline; a warning frame
 * does not. A timer checks the threshold and aborts the turn controller.
 */
function createStallWatchdog(
  warnMs: number,
  abortMs: number,
  controller: AbortController,
  emit: (event: LoopEvent) => void,
): { touch(real: boolean): void; check(): void } {
  let lastEventAt = Date.now()
  let warned = false
  return {
    touch(real) {
      if (!real) return
      lastEventAt = Date.now()
      warned = false
    },
    check() {
      if (controller.signal.aborted) return
      const idleMs = Date.now() - lastEventAt
      if (idleMs >= abortMs) {
        controller.abort(new RuntimeError('TIMEOUT', `turn made no progress for ${String(Math.round(idleMs / 60_000))} minutes`))
        return
      }
      if (warned || idleMs < warnMs) return
      warned = true
      emit({
        type: 'stall-warning',
        idleMs,
        message: `turn has made no progress for ${String(Math.round(idleMs / 60_000))} minutes; it will abort at ${String(Math.round(abortMs / 60_000))} minutes`,
      })
    },
  }
}
