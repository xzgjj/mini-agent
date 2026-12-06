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
 * - The transcript is mutated **in place**. Compaction replaces the contents,
 *   so a caller holding the same array reference keeps observing the live
 *   history. The persist boundary is a `LiveTranscript` mark, not an index: a
 *   compaction invalidates it instead of leaving a stale offset behind.
 * - Every exit path answers open `tool_calls` (`transcript.ts` invariants), so
 *   the next request can never fail with HTTP 400.
 * - Turn-level failures are returned as `{ ok: false }`, not thrown: a failed
 *   turn is a domain outcome that still has stats and a persisted record.
 *
 * @throws {RuntimeError} only from `compactTranscript` callers that request a
 *         manual compaction; `runTurn` normalises everything into an outcome.
 */
import { COMPACT_RATIO, RETAIN_RATIO, buildCompactionMessages, compactedMessages, estimateMessagesTokens, selectRetainedTail, shouldCompact } from './compact.ts'
import { RuntimeError, toRuntimeError } from './errors.ts'
import { createEventPipe, type EventStage } from './event-pipe.ts'
import type { ChatProvider } from './factory.ts'
import { runLoop, type LoopEvent } from './loop.ts'
import { LiveTranscript, type TranscriptMark, type TranscriptSink } from './live-transcript.ts'
import { pruneToolResults } from './prune.ts'
import { enforceTurnInvariants } from './transcript.ts'
import type { TurnPersistence } from './repository.ts'
import type { SpillStore } from './spill.ts'
import { applySpill } from './spill.ts'
import { createTurnRecorder, type TurnRecorder, type TurnStats } from './turn-stats.ts'
import type { ToolRuntime } from './tool-runtime.ts'
import type { ChatMessage, MessageContent, TodoItem, TodoState, ToolContext, ToolContextSource, ToolSchema, Usage } from './types.ts'
import { resolveToolContext, textOf } from './types.ts'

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
   * Fired once, immediately before the first model request of the turn.
   *
   * Goal rounds reserve a slot before the turn starts but only consume it here:
   * a turn that fails during preparation must not burn a round (DSH admits a
   * round only when its goal message actually enters a step).
   */
  onFirstStep?(): Promise<void> | void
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
  /** User content for this turn, appended as a `user` message. */
  input: MessageContent
  provider: ChatProvider
  /** Live transcript; mutated in place, including by compaction. */
  messages: ChatMessage[]
  tools: () => readonly ToolSchema[]
  toolRuntime: ToolRuntime
  /** Signal of the enclosing turn; the runner adds it to tool calls, not to itself. */
  signal?: AbortSignal
  /**
   * Ambient tool facts. A factory (or an object with getters) is re-read before
   * every tool call, which is what makes a mid-turn plan approval or permission
   * downgrade reach the very next tool; a plain object is a frozen snapshot.
   */
  toolContext: ToolContextSource
  session?: TurnSession | null
  compaction?: TurnCompaction
  /** Local spill backend; absent keeps large tool results inline. */
  spill?: SpillStore
  /** Initial task list; when omitted it is loaded from the session. */
  todos?: readonly TodoItem[]
  /** Per-turn token budget, enforced before every request after the first. */
  maxTokens?: number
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
  /** Final task list, so callers never re-read the session to stay in sync. */
  todos: readonly TodoItem[]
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
  /** Whatever the task list looked like when the turn stopped; `null` if it never got one. */
  todos: readonly TodoItem[] | null
}

type TurnOutcome = TurnSuccess | TurnFailure

/**
 * Run one compaction and splice the result into `messages`.
 *
 * Order matters: the checkpoint is written **before** the in-memory history is
 * replaced, so a failed write leaves the uncompacted transcript intact.
 *
 * @throws {RuntimeError} `EMPTY` when the model returns no summary; `CONTEXT`
 *         when the summary would not shrink the transcript (automatic paths);
 *         provider/transport errors and a failed `persist` propagate unchanged.
 */
export async function compactTranscript(request: {
  provider: ChatProvider
  transcript: TranscriptSink
  contextWindow: number
  reason: string
  focus?: string
  signal?: AbortSignal
  persist?: (summary: string, focus: string, retained: readonly ChatMessage[]) => Promise<void>
  onStart?: (reason: string) => void
  /** Manual compaction may add framing to a tiny transcript; overflow retries may not. */
  requireReduction?: boolean
}): Promise<{ summary: string; retained: ChatMessage[] }> {
  const { transcript } = request
  const messages = transcript.messages
  if (messages.length <= 1) return { summary: '', retained: [] }
  const focus = request.focus ?? ''
  const target = Math.max(400, Math.floor(request.contextWindow * 0.15))
  const retainTokens = Math.max(0, Math.floor(request.contextWindow * RETAIN_RATIO))
  const before = estimateMessagesTokens(messages)
  request.onStart?.(request.reason)
  const response = await request.provider.stream(buildCompactionMessages(messages, target, focus), [], {}, request.signal)
  const summary = response.content.trim()
  if (summary === '') throw new RuntimeError('EMPTY', 'compaction produced an empty summary')
  const retained = selectRetainedTail(messages, retainTokens)
  const next = compactedMessages(messages[0]!, summary, retained)
  if (estimateMessagesTokens(next) >= before && request.requireReduction !== false) {
    throw new RuntimeError('CONTEXT', 'compaction did not reduce the transcript')
  }
  if (request.persist !== undefined) await request.persist(summary, focus, retained)
  transcript.replaceAll(next)
  return { summary, retained }
}

/** Decide whether the history is close enough to the ceiling; splice when it is. */
async function compactIfNeeded(options: TurnOptions, transcript: TranscriptSink): Promise<boolean> {
  const config = options.compaction
  if (config === undefined || transcript.messages.length <= 1) return false
  const used = estimateMessagesTokens(transcript.messages)
  if (!shouldCompact(used, config.contextWindow)) return false
  // 5a: pruning alone may bring the request under the threshold; then the
  // summary call is unnecessary. `runLoop` applies the same pruned copy.
  if (estimateMessagesTokens(pruneToolResults(transcript.messages)) < Math.floor(config.contextWindow * COMPACT_RATIO)) return false
  await compactTranscript({
    provider: options.provider,
    transcript,
    contextWindow: config.contextWindow,
    reason: `上下文 ~${String(used)} / ${String(config.contextWindow)}，自动压缩`,
    ...(config.persist === undefined ? {} : { persist: config.persist }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.hooks?.onCompacting === undefined ? {} : { onStart: options.hooks.onCompacting }),
  })
  return true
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
  const messages = options.messages
  const transcript = new LiveTranscript(messages)
  const turn = options.context.turn
  const recorder = createTurnRecorder({
    turnId: turn.id,
    turnIndex: turn.index,
    model: options.context.model,
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  let mark = transcript.mark()
  let started = false
  let todoState: TodoState | null = null
  try {
    mark = await prepareTurn(options, transcript)
    started = true
    options.hooks?.onStart?.(options.context)
    messages.push({ role: 'user', content: options.input })

    const todos = await createTodoState(options)
    todoState = todos
    const toolContext = toolContextFor(options, todos)

    const result = await runLoop({
      provider: options.provider,
      messages,
      tools: options.tools,
      toolRuntime: options.toolRuntime,
      toolContext,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      onFirstStep: async () => { await options.hooks?.onFirstStep?.() },
      ...(options.compaction === undefined ? {} : { contextWindow: options.compaction.contextWindow }),
      onContextOverflow: async () => {
        const changed = await compactForOverflow(options, transcript)
        if (changed) mark = transcript.mark()
        return changed
      },
      ...(options.spill === undefined ? {} : {
        spill: async (execution, call) => await applySpill(execution, {
          store: options.spill!,
          toolName: call.name,
          ...(options.session?.id === null || options.session?.id === undefined ? {} : { sessionId: options.session.id }),
        }),
      }),
      isReadOnly: name => options.toolRuntime.isReadOnly?.(name) ?? name === 'read',
      intercept: createEventPipe(options.hooks?.stages ?? []),
      onEvent: event => { observe(recorder, options.hooks, event) },
    })
    const repaired = enforceTurnInvariants(messages, 'INTERNAL', 'turn closed with an unanswered tool call')
    const stats = recorder.finish()
    options.hooks?.onStats?.(stats)
    const persisted = await persistSuccess(options.session, transcript.sliceSince(mark), stats)
    return { ok: true, turn, text: result.text, steps: result.steps, toolCalls: result.toolCalls, usage: result.usage, stats, persisted, repaired, todos: todos.items }
  } catch (error) {
    const runtimeError = toRuntimeError(error)
    // Any abort between "assistant pushed" and "tool results pushed" leaves an
    // orphaned `tool_call`; answering it here keeps the transcript replayable.
    const repaired = enforceTurnInvariants(messages, runtimeError.code, runtimeError.message)
    const stats = recorder.finish()
    options.hooks?.onStats?.(stats)
    const persisted = started
      ? await persistFailure(options.session, transcript.sliceSince(mark), stats, runtimeError)
      : false
    return { ok: false, turn, error: runtimeError, stats, started, persisted, repaired, todos: todoSnapshot(todoState) }
  }
}

/**
 * Ensure the session exists, compact if needed, and return the persist boundary.
 *
 * The boundary is a mark taken *after* compaction: the summary and the retained
 * tail are already in the checkpoint, so only what follows may be appended.
 */
async function prepareTurn(options: TurnOptions, transcript: LiveTranscript): Promise<TranscriptMark> {
  await options.session?.ensure?.(textOf(options.input))
  try {
    await compactIfNeeded(options, transcript)
  } catch (error) {
    const runtimeError = toRuntimeError(error)
    if (runtimeError.code === 'CANCELED' || runtimeError.code === 'TIMEOUT') throw runtimeError
    // Compaction is an optimisation, not the user's task: keep the turn alive.
    options.hooks?.onCompactionError?.(runtimeError)
  }
  return transcript.mark()
}

/**
 * Compose the per-call tool context: the caller's ambient facts plus this
 * turn's task list and every spill root allowed for `read`.
 *
 * The result is a factory, not an object: `base` may be a live view (the TUI
 * reads permission through a getter), and spreading it once here would freeze
 * the mode for the rest of the turn.
 */
function toolContextFor(options: TurnOptions, todos: TodoState): () => ToolContext {
  return () => {
    const base = resolveToolContext(options.toolContext)
    const readRoots = [...(base.readRoots ?? []), ...(options.spill?.readRoots ?? [])]
    return {
      ...base,
      todos,
      ...(readRoots.length === 0 ? {} : { readRoots }),
    }
  }
}

/** Task list as of a stopped turn; `null` means the turn failed before building one. */
function todoSnapshot(state: TodoState | null): readonly TodoItem[] | null {
  return state === null ? null : state.items
}

/** Compact once after a provider `CONTEXT`; failures are reported but not fatal. */
async function compactForOverflow(options: TurnOptions, transcript: TranscriptSink): Promise<boolean> {
  const config = options.compaction
  if (config === undefined) return false
  try {
    const compacted = await compactTranscript({
      provider: options.provider,
      transcript,
      contextWindow: config.contextWindow,
      reason: '上下文溢出，压缩后重试',
      ...(config.persist === undefined ? {} : { persist: config.persist }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.hooks?.onCompacting === undefined ? {} : { onStart: options.hooks.onCompacting }),
    })
    return compacted.summary !== ''
  } catch (error) {
    options.hooks?.onCompactionError?.(toRuntimeError(error))
    return false
  }
}

/** Session-owned task list; a read failure degrades to an empty list. */
async function createTodoState(options: TurnOptions): Promise<TodoState> {
  const session = options.session
  let current: readonly TodoItem[] = options.todos ?? []
  if (options.todos === undefined && session?.id !== null && session?.id !== undefined && session.loadTodos !== undefined) {
    current = await session.loadTodos(session.id).catch(() => [])
  }
  return {
    get items() { return current },
    async replace(items): Promise<void> {
      if (session?.id !== null && session?.id !== undefined) await session.appendTodos(session.id, items)
      current = [...items]
    },
  }
}
