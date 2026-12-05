/**
 * A turn is the transaction boundary of a session: one user message, every
 * model/tool step it triggers, and the transcript slice it owns.
 *
 * Before this module existed the same sequence — compact → append user message
 * → loop → stats → persist (success *and* failure) → boundary events — was
 * hand-written in `cli/rpc.ts`, `tui/app.ts` and `cli/print.ts`, and the three
 * copies had already drifted (print never compacted, only RPC persisted turn
 * stats). `runTurn` is now the single implementation; orchestrators only map
 * its outcome onto their own frames.
 *
 * Duty of care:
 * - The transcript is mutated **in place**. Compaction splices the array, so a
 *   caller holding the same array reference keeps observing the live history.
 * - Every exit path answers open `tool_calls` (`transcript.ts` invariants), so
 *   the next request can never fail with HTTP 400.
 * - Turn-level failures are returned as `{ ok: false }`, not thrown: a failed
 *   turn is a domain outcome that still has stats and a persisted record.
 *
 * @throws {RuntimeError} only from `compactTranscript` callers that request a
 *         manual compaction; `runTurn` normalises everything into an outcome.
 */
import { RETAIN_RATIO, buildCompactionMessages, compactedMessages, estimateMessagesTokens, selectRetainedTail, shouldCompact } from './compact.ts'
import { RuntimeError, toRuntimeError } from './errors.ts'
import { createEventPipe, type EventStage } from './event-pipe.ts'
import type { ChatProvider } from './factory.ts'
import { runLoop, type LoopEvent } from './loop.ts'
import { pruneToolResults } from './prune.ts'
import { enforceTurnInvariants } from './transcript.ts'
import type { TurnPersistence } from './repository.ts'
import type { SpillStore } from './spill.ts'
import { createTurnRecorder, type TurnRecorder, type TurnStats } from './turn-stats.ts'
import type { ToolRuntime } from './tool-runtime.ts'
import type { ChatMessage, TodoItem, TodoState, ToolContext, ToolSchema, Usage } from './types.ts'

/** Turn identity lives with the rest of the turn state; re-exported for callers. */
export { createTurn } from './turn-context.ts'
export type { Turn } from './turn-context.ts'
import type { Turn, TurnContext } from './turn-context.ts'

/**
 * The session a turn writes to. `id` is read through a getter so a lazily
 * allocated session (desktop leaves no empty file) is visible mid-turn.
 */
export interface TurnSession extends TurnPersistence {
  readonly id: string | null
  /** Allocate the session before compaction, so a checkpoint has a file. */
  ensure?(title: string): Promise<void>
  /** Current task list; absent falls back to an empty in-memory list. */
  loadTodos?(id: string): Promise<TodoItem[]>
}

/** Everything the runner needs to keep the history inside the context window. */
interface TurnCompaction {
  contextWindow: number
  /** Commit the checkpoint before memory is rewritten. */
  persist?: (summary: string, focus: string, retained: readonly ChatMessage[]) => Promise<void>
}

interface TurnHooks {
  /** Fired after compaction, right before the user message enters the transcript. */
  onStart?(context: TurnContext): void
  /**
   * Interception stages applied to every frame before `onEvent`, left to right
   * (masking, filtering). A stage returning `null` drops the frame.
   */
  stages?: readonly EventStage[]
  /** Every loop frame, in order, after `stages`. */
  onEvent?(event: LoopEvent): void
  /** Partial snapshots (after each step) and the final one. */
  onStats?(stats: TurnStats): void
  /** Fired when automatic compaction starts, for a "compressing…" affordance. */
  onCompacting?(reason: string): void
  /** A best-effort compaction failed; the turn continues with the old history. */
  onCompactionError?(error: RuntimeError): void
}

interface TurnOptions {
  /** Identity and ambient facts of this turn, built once by the orchestrator. */
  context: TurnContext
  /** User text for this turn, appended as a `user` message. */
  input: string
  provider: ChatProvider
  /** Live transcript; mutated in place, including by compaction. */
  messages: ChatMessage[]
  tools: () => readonly ToolSchema[]
  toolRuntime: ToolRuntime
  /** Signal of the enclosing turn; the runner adds it to tool calls, not to itself. */
  signal?: AbortSignal
  toolContext: ToolContext
  session?: TurnSession | null
  compaction?: TurnCompaction
  /** Local spill backend; absent keeps large tool results inline. */
  spill?: SpillStore
  /** Initial task list; when omitted it is loaded from the session. */
  todos?: readonly TodoItem[]
  hooks?: TurnHooks
  now?: () => number
}

interface TurnSuccess {
  ok: true
  turn: Turn
  text: string
  steps: number
  toolCalls: number
  usage: Usage
  stats: TurnStats
  /** True when the transcript slice reached the session file. */
  persisted: boolean
  /** Open `tool_calls` the invariant pass had to answer (0 on a healthy turn). */
  repaired: number
}

interface TurnFailure {
  ok: false
  turn: Turn
  error: RuntimeError
  stats: TurnStats
  /** False when the failure happened before the user message entered the transcript. */
  started: boolean
  persisted: boolean
  repaired: number
}

type TurnOutcome = TurnSuccess | TurnFailure

/**
 * Run one compaction and splice the result into `messages`.
 *
 * Order matters: the checkpoint is written **before** the in-memory history is
 * replaced, so a failed write leaves the uncompacted transcript intact.
 *
 * @throws {RuntimeError} `EMPTY` when the model returns no summary; provider and
 *         transport errors propagate unchanged.
 */
export async function compactTranscript(request: {
  provider: ChatProvider
  messages: ChatMessage[]
  contextWindow: number
  reason: string
  focus?: string
  signal?: AbortSignal
  persist?: (summary: string, focus: string, retained: readonly ChatMessage[]) => Promise<void>
  onStart?: (reason: string) => void
}): Promise<{ summary: string; retained: ChatMessage[] }> {
  const { messages } = request
  if (messages.length <= 1) return { summary: '', retained: [] }
  const focus = request.focus ?? ''
  const target = Math.max(400, Math.floor(request.contextWindow * 0.15))
  const retainTokens = Math.max(0, Math.floor(request.contextWindow * RETAIN_RATIO))
  const before = estimateMessagesTokens(messages)
  request.onStart?.(request.reason)
  const response = await request.provider.stream(buildCompactionMessages(messages, target, focus), [], {}, request.signal)
  const summary = response.content.trim()
  if (summary === '') throw new RuntimeError('EMPTY', 'compaction produced an empty summary')
  const retained = selectTail(messages, retainTokens)
  const next = compactedMessages(messages[0]!, summary, retained)
  if (estimateMessagesTokens(next) >= before) {
    throw new RuntimeError('CONTEXT', 'compaction did not reduce the transcript')
  }
  if (request.persist !== undefined) await request.persist(summary, focus, retained)
  messages.splice(0, messages.length, ...next)
  return { summary, retained }
}

/** Local wrapper so the boundary rule stays testable through this module. */
function selectTail(messages: readonly ChatMessage[], budget: number): ChatMessage[] {
  if (budget <= 0 || messages.length <= 1) return []
  let start = messages.length
  let used = 0
  for (let index = messages.length - 1; index >= 1; index -= 1) {
    const message = messages[index]
    if (message === undefined) continue
    const cost = estimateMessagesTokens([message])
    if (used + cost > budget && start < messages.length) break
    used += cost
    start = index
  }
  while (start > 1 && messages[start]?.role === 'tool') start -= 1
  while (start < messages.length && messages[start]?.role === 'system') start += 1
  return messages.slice(start)
}

/** Decide whether the history is close enough to the ceiling; splice when it is. */
async function compactIfNeeded(options: TurnOptions): Promise<void> {
  const config = options.compaction
  if (config === undefined || options.messages.length <= 1) return
  const used = estimateMessagesTokens(options.messages)
  if (!shouldCompact(used, config.contextWindow)) return
  await compactTranscript({
    provider: options.provider,
    messages: options.messages,
    contextWindow: config.contextWindow,
    reason: `上下文 ~${String(used)} / ${String(config.contextWindow)}，自动压缩`,
    ...(config.persist === undefined ? {} : { persist: config.persist }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.hooks?.onCompacting === undefined ? {} : { onStart: options.hooks.onCompacting }),
  })
}

/** Fold one loop frame into the recorder, the caller's view and partial stats. */
function observe(recorder: TurnRecorder, hooks: TurnHooks | undefined, event: LoopEvent): void {
  recorder.observe(event)
  hooks?.onEvent?.(event)
  if (event.type === 'step-end') hooks?.onStats?.(recorder.snapshot())
}

/** Stats are a ledger: a failed write must not turn a finished reply into an error. */
async function bestEffort(work: () => Promise<unknown>): Promise<boolean> {
  try {
    await work()
    return true
  } catch {
    return false
  }
}

/** Persist a finished turn; the transcript itself is the durable contract. */
async function persistSuccess(
  session: TurnSession | null | undefined,
  slice: readonly ChatMessage[],
  stats: TurnStats,
): Promise<boolean> {
  if (session === null || session === undefined || session.id === null) return false
  const id = session.id
  await session.append(id, slice)
  await bestEffort(() => session.appendTurnStats(id, stats))
  return true
}

/** Failure record: transcript slice, stats and `turn-error`, each best effort. */
async function persistFailure(
  session: TurnSession | null | undefined,
  slice: readonly ChatMessage[],
  stats: TurnStats,
  error: RuntimeError,
): Promise<boolean> {
  if (session === null || session === undefined || session.id === null) return false
  const id = session.id
  const appended = await bestEffort(() => session.append(id, slice))
  await bestEffort(() => session.appendTurnStats(id, stats))
  await bestEffort(() => session.appendError(id, { turnId: stats.turnId, code: error.code, message: error.message }))
  return appended
}

/** Run one user turn to completion and return its outcome. */
export async function runTurn(options: TurnOptions): Promise<TurnOutcome> {
  const { messages } = options
  const turn = options.context.turn
  const recorder = createTurnRecorder({
    turnId: turn.id,
    turnIndex: turn.index,
    model: options.context.model,
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  let before = messages.length
  let started = false
  try {
    await options.session?.ensure?.(options.input)
    await compactIfNeeded(options)
    // The persisted slice starts after compaction: the summary already lives in
    // the checkpoint line and must not be appended a second time.
    before = messages.length
    started = true
    options.hooks?.onStart?.(options.context)
    messages.push({ role: 'user', content: options.input })
    const result = await runLoop({
      provider: options.provider,
      messages,
      tools: options.tools,
      toolRuntime: options.toolRuntime,
      toolContext: options.toolContext,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      intercept: createEventPipe(options.hooks?.stages ?? []),
      onEvent: event => { observe(recorder, options.hooks, event) },
    })
    const repaired = enforceTurnInvariants(messages, 'INTERNAL', 'turn closed with an unanswered tool call')
    const stats = recorder.finish()
    options.hooks?.onStats?.(stats)
    const persisted = await persistSuccess(options.session, messages.slice(before), stats)
    return { ok: true, turn, text: result.text, steps: result.steps, toolCalls: result.toolCalls, usage: result.usage, stats, persisted, repaired }
  } catch (error) {
    const runtimeError = toRuntimeError(error)
    // Any abort between "assistant pushed" and "tool results pushed" leaves an
    // orphaned `tool_call`; answering it here keeps the transcript replayable.
    const repaired = enforceTurnInvariants(messages, runtimeError.code, runtimeError.message)
    const stats = recorder.finish()
    options.hooks?.onStats?.(stats)
    const persisted = started
      ? await persistFailure(options.session, messages.slice(before), stats, runtimeError)
      : false
    return { ok: false, turn, error: runtimeError, stats, started, persisted, repaired }
  }
}
