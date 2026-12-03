/**
 * Turn orchestration for the minimal agent bridge.
 *
 * This module owns the shape of one turn and nothing else:
 * precondition → claim the conversation → open/reuse a session → follow up →
 * wait for a durable boundary → validate the projection → release or quarantine.
 *
 * Completion is keyed to `turn/end` (plus `agent/error`, cancellation and a
 * 20-minute watchdog), not to `whenIdle()`: the Harness documents that
 * `whenIdle()` observes whole-agent quiescence and does not settle any
 * particular message. `whenIdle()` is kept only as a compatibility fallback for
 * hosts that never emit a turn boundary, and the result says which one won.
 */

import { randomUUID } from 'node:crypto'

import {
  MAX_TOKENS,
  SYSTEM_PROMPT,
  TURN_TIMEOUT_MS,
  type AgentFactoryLike,
  type AgentHandleLike,
  type AgentLike,
  type AgentMessageLike,
  type AgentSetupContext,
  type RunInput,
  type RunOutput,
} from './contract.ts'
import { MinAgentError, toMinAgentError } from './errors.ts'
import type { TurnReason } from './events.ts'
import { TurnAccumulator } from './projection.ts'
import { withRetry } from './retry.ts'
import { TurnFailure, isMissingSession, registry, type SessionState } from './session.ts'

/** A turn reason plus which signal actually closed it. */
interface TurnOutcome {
  reason: TurnReason
  completion: 'turn-end' | 'idle'
}

/**
 * Run one user turn through the Harness agent loop.
 *
 * The first turn resumes the durable session when it exists and creates one
 * otherwise; later turns reuse the live handle so context and tool state stay
 * warm. Any failed, timed-out or canceled turn quarantines the handle so the
 * next message starts from a clean agent.
 *
 * @param factory - the Host `ctx.agents` service.
 * @param input - conversation id, message, route, stream hook and watchdog bound.
 * @returns assistant text plus projection counters and token accounting.
 * @throws MinAgentError with a closed `code`; see {@link MinAgentError}.
 */
export async function runTurn(factory: AgentFactoryLike | undefined, input: RunInput): Promise<RunOutput> {
  if (factory === undefined) throw new MinAgentError('UNAVAILABLE', 'the Harness agent service is unavailable')
  if (input.signal?.aborted === true) throw new MinAgentError('CANCELED', 'the turn was canceled')

  const claim = registry.begin(input.conversationId)
  if (claim === null) throw new MinAgentError('BUSY', 'a turn is already running for this conversation')
  const { state } = claim

  try {
    const handle = await ensureHandle(factory, input, state)
    if (input.signal?.aborted) {
      registry.quarantine(input.conversationId)
      throw new MinAgentError('CANCELED', 'the turn was canceled')
    }
    return await executeTurn(handle, input, state)
  } finally {
    if (state.busy) registry.end(state)
  }
}

/**
 * Cancel one in-flight turn without dropping the caller's stream.
 *
 * @param conversationId - conversation whose turn should stop.
 * @returns true when a turn was found and aborted.
 */
export function cancelTurn(conversationId: string): boolean {
  const state = registry.get(conversationId)
  if (state === undefined || state.controller === null) return false
  state.controller.abort()
  return true
}

/** Dispose every live session; call when the owning plugin unloads. */
export async function disposeSessions(): Promise<void> {
  await registry.disposeAll()
}

export { MinAgentError }
export type { MinAgentErrorCode } from './errors.ts'

/** Execute one claimed turn. */
async function executeTurn(handle: AgentHandleLike, input: RunInput, state: SessionState): Promise<RunOutput> {
  const startedAt = Date.now()
  const accumulator = new TurnAccumulator(input.onDelta)
  const failure = new TurnFailure()
  const controller = new AbortController()
  state.accumulator = accumulator
  state.failure = failure
  state.controller = controller

  const relay = (): void => controller.abort()
  const cancel = (): void => handle.agent.cancel({ kind: 'user' })
  input.signal?.addEventListener('abort', relay, { once: true })
  controller.signal.addEventListener('abort', cancel, { once: true })

  let outcome: TurnOutcome
  try {
    handle.agent.followup(userMessage(input.message))
    outcome = await waitForTurn(
      handle.agent,
      accumulator,
      failure,
      controller.signal,
      timeoutOf(input.turnTimeoutMs),
    )
  } catch (error) {
    registry.quarantine(input.conversationId)
    throw toMinAgentError(error, 'PROVIDER_ERROR')
  } finally {
    input.signal?.removeEventListener('abort', relay)
  }

  if (controller.signal.aborted || outcome.reason.kind === 'aborted') {
    registry.quarantine(input.conversationId)
    throw new MinAgentError('CANCELED', 'the turn was canceled')
  }
  if (outcome.reason.kind === 'error' || outcome.reason.kind === 'blocked' || outcome.reason.kind === 'interrupted') {
    registry.quarantine(input.conversationId)
    throw new MinAgentError('PROVIDER_ERROR', failureText(outcome.reason.error, outcome.reason.kind))
  }

  const protocol = accumulator.protocolError()
  if (protocol !== null) {
    registry.quarantine(input.conversationId)
    throw protocol
  }

  const reply = accumulator.reply()
  if (reply === '') {
    registry.quarantine(input.conversationId)
    throw new MinAgentError('EMPTY_REPLY', 'the agent finished without a text reply')
  }

  const durationMs = Date.now() - startedAt
  return {
    reply,
    steps: accumulator.steps,
    toolCalls: accumulator.toolCalls,
    usage: accumulator.usage(),
    durationMs,
    tokensPerSecond: accumulator.tokensPerSecond(durationMs),
    retries: accumulator.retries,
    questionsAsked: accumulator.questionsAsked,
    unknownEvents: accumulator.unknownEvents,
    completion: outcome.completion,
  }
}

/**
 * Wait for the turn to actually close.
 *
 * Races the durable `turn/end` latch, the `agent/error` latch, cancellation and
 * the watchdog. `whenIdle()` joins the race only after the boundary, so a host
 * that never emits one still completes instead of hanging.
 */
async function waitForTurn(
  agent: AgentLike,
  accumulator: TurnAccumulator,
  failure: TurnFailure,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<TurnOutcome> {
  const timeout = deferred<TurnOutcome>()
  const timer = setTimeout(() => {
    timeout.resolve({ reason: { kind: 'timeout' }, completion: 'turn-end' })
  }, timeoutMs)

  const canceled = new Promise<TurnOutcome>(resolve => {
    if (signal.aborted) {
      resolve({ reason: { kind: 'aborted' }, completion: 'turn-end' })
      return
    }
    signal.addEventListener('abort', () => resolve({ reason: { kind: 'aborted' }, completion: 'turn-end' }), { once: true })
  })
  const failed: Promise<TurnOutcome> = failure.promise.then(error => ({
    reason: { kind: 'error', error },
    completion: 'turn-end',
  }))
  const idle: Promise<TurnOutcome> = agent.whenIdle()
    .then(async () => {
      // Let a boundary emitted in the same tick win before accepting idleness.
      await new Promise<void>(resolve => setImmediate(resolve))
      return {
        reason: { kind: 'completed' as const },
        completion: accumulator.endedAlready ? 'turn-end' as const : 'idle' as const,
      }
    })
    .catch((error: unknown) => ({ reason: { kind: 'error' as const, error }, completion: 'turn-end' as const }))

  try {
    const winner = await Promise.race([
      accumulator.ended.then(reason => ({ reason, completion: 'turn-end' as const })),
      failed,
      canceled,
      timeout.promise,
      idle,
    ])
    if (winner.reason.kind === 'timeout') {
      agent.cancel({ kind: 'user' })
      throw new MinAgentError('TIMEOUT', `no turn boundary arrived within ${Math.round(timeoutMs / 1000)}s`)
    }
    return winner
  } finally {
    clearTimeout(timer)
  }
}

/** Reuse a healthy handle, or open a new one; the old handle is always released. */
async function ensureHandle(
  factory: AgentFactoryLike,
  input: RunInput,
  state: SessionState,
): Promise<AgentHandleLike> {
  const existing = state.handle
  if (existing !== null && existing.agent.status !== 'disposed') return existing
  if (existing !== null) {
    state.handle = null
    await existing.dispose().catch(() => { /* an unusable handle must not block a fresh one */ })
  }

  const setup = (ctx: AgentSetupContext): void => {
    ctx.systemPrompt.section({ name: 'min-agent', order: 90, text: SYSTEM_PROMPT })
    ctx.on('session/event', (_session: unknown, event: unknown) => {
      registry.get(input.conversationId)?.accumulator?.observe(event)
    })
    ctx.on('agent/error', payload => {
      registry.get(input.conversationId)?.failure?.record(payload.error)
    })
  }
  const base = {
    agentOptions: {
      maxTokens: MAX_TOKENS,
      ...(input.model === undefined ? {} : { provider: input.model.provider, model: input.model.model }),
    },
    setup,
  }

  const operation = async (): Promise<AgentHandleLike> => {
    try {
      return await factory.resume({ resumeSessionId: input.conversationId, ...base })
    } catch (error) {
      if (input.signal?.aborted) {
        throw new MinAgentError('CANCELED', 'the turn was canceled', error)
      }
      if (!isMissingSession(error)) throw error
      return factory.create({
        sessionId: input.conversationId,
        ...(input.cwd === undefined ? {} : { meta: { cwd: input.cwd } }),
        ...base,
      })
    }
  }

  try {
    const handle = await withRetry(operation, { signal: input.signal, policy: input.retryPolicy })
    state.handle = handle
    return handle
  } catch (error) {
    throw toMinAgentError(error, 'PROVIDER_ERROR')
  }
}

/** Validate the optional per-turn watchdog override. */
function timeoutOf(value: number | undefined): number {
  if (value === undefined) return TURN_TIMEOUT_MS
  if (!Number.isFinite(value) || value <= 0) {
    throw new MinAgentError('INTERNAL', `turnTimeoutMs must be a positive finite number, got ${String(value)}`)
  }
  return Math.min(value, TURN_TIMEOUT_MS)
}

/** Human-readable failure from an `agent/error` payload or turn reason. */
function failureText(error: unknown, kind: string): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    const message = record['message']
    if (typeof message === 'string' && message.trim() !== '') return message
  }
  if (kind === 'blocked') return 'the agent rejected this turn before entering a model step'
  if (kind === 'interrupted') return 'the previous turn was interrupted before it finished'
  return 'the turn ended with an error reason'
}

/** One user-role message with a collision-free id. */
function userMessage(text: string): AgentMessageLike {
  return {
    id: `min-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/** Minimal deferred helper. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
