/**
 * Live session ownership: one handle per conversation, quarantine on failure.
 *
 * The registry is the only place that mutates handle lifecycle. A failed,
 * timed-out or canceled turn is never retried on the same handle: the handle is
 * disposed and the next turn starts from a clean agent, which is what keeps a
 * stuck tool from poisoning the conversation.
 */

import type { AgentHandleLike } from './contract.ts'
import type { TurnAccumulator } from './projection.ts'

/** Settles once with the `agent/error` payload of the current turn. */
export class TurnFailure {
  private settled = false
  private readonly deferred: { promise: Promise<unknown>; resolve: (error: unknown) => void }

  constructor() {
    let resolve!: (error: unknown) => void
    const promise = new Promise<unknown>(done => { resolve = done })
    this.deferred = { promise, resolve }
  }

  /** Resolves once with the first failure reason. */
  get promise(): Promise<unknown> {
    return this.deferred.promise
  }

  /**
   * Record one failure; later records in the same turn are ignored.
   *
   * @param error - `agent/error` payload error field.
   */
  record(error: unknown): void {
    if (this.settled) return
    this.settled = true
    this.deferred.resolve(error)
  }
}

/** Mutable per-conversation state. */
export interface SessionState {
  handle: AgentHandleLike | null
  /** Accumulator for the turn currently streaming; null between turns. */
  accumulator: TurnAccumulator | null
  /** Failure latch for the turn currently streaming. */
  failure: TurnFailure | null
  /** True while a turn owns this conversation. */
  busy: boolean
  /** Abort handle for the turn currently streaming. */
  controller: AbortController | null
}

/** Conversation → live session registry. */
class SessionRegistry {
  private readonly sessions = new Map<string, SessionState>()

  /** Read state without claiming it. */
  get(conversationId: string): SessionState | undefined {
    return this.sessions.get(conversationId)
  }

  /**
   * Claim a conversation for one turn.
   *
   * @param conversationId - durable conversation identity.
   * @returns the claimed state, or null when another turn already owns it.
   */
  begin(conversationId: string): { state: SessionState; created: boolean } | null {
    const existing = this.sessions.get(conversationId)
    if (existing !== undefined) {
      if (existing.busy) return null
      existing.busy = true
      return { state: existing, created: false }
    }
    const state: SessionState = {
      handle: null,
      accumulator: null,
      failure: null,
      busy: true,
      controller: null,
    }
    this.sessions.set(conversationId, state)
    return { state, created: true }
  }

  /** Release a conversation after one turn, successful or not. */
  end(state: SessionState): void {
    state.busy = false
    state.accumulator = null
    state.failure = null
    state.controller = null
  }

  /** Number of live conversations; used by tests and the CLI. */
  get size(): number {
    return this.sessions.size
  }

  /**
   * Drop a handle after a failed turn so the next message starts clean.
   *
   * Disposal is fire-and-forget: a stuck tool must not keep the caller waiting,
   * and the state is already removed before the promise settles.
   *
   * @param conversationId - conversation to quarantine.
   */
  quarantine(conversationId: string): void {
    const state = this.sessions.get(conversationId)
    if (state === undefined) return
    this.sessions.delete(conversationId)
    state.busy = false
    state.accumulator = null
    state.failure = null
    state.controller = null
    const handle = state.handle
    state.handle = null
    if (handle !== null) void handle.dispose().catch(() => { /* quarantine must not throw */ })
  }

  /** Dispose every live handle; call when the owning plugin unloads. */
  async disposeAll(): Promise<void> {
    const states = [...this.sessions.values()]
    this.sessions.clear()
    const handles = states
      .map(state => state.handle)
      .filter((handle): handle is AgentHandleLike => handle !== null)
    await Promise.allSettled(handles.map(handle => handle.dispose()))
  }
}

/** Process-wide registry; plugins share one conversation namespace per process. */
export const registry = new SessionRegistry()

/** Codes a Host may use to say "that session does not exist any more". */
const MISSING_SESSION_CODES: readonly string[] = Object.freeze(['SESSION_NOT_FOUND', 'SESSION_GONE', 'NOT_FOUND'])

/** Messages a Host may use instead of a code. */
const MISSING_SESSION_PATTERN = new RegExp(
  [
    'session not found',
    'no such session',
    'unknown session',
    'session does not exist',
    'session no longer exists',
    'session (is )?gone',
    'missing session',
    'resumeSessionId[^.]*not found',
  ].join('|'),
  'i',
)

/**
 * Decide whether a failed `resume` means "no stored session" (recoverable by
 * creating one) rather than a real failure that must be surfaced.
 *
 * @param error - failure thrown by `factory.resume`.
 * @returns true only for an explicitly missing session.
 */
export function isMissingSession(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 3 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof Error) {
      const record = current as unknown as Record<string, unknown>
      if (typeof record['code'] === 'string' && MISSING_SESSION_CODES.includes(record['code'])) return true
      if (MISSING_SESSION_PATTERN.test(current.message)) return true
      current = current.cause
      continue
    }
    if (typeof current === 'object') {
      const record = current as Record<string, unknown>
      if (typeof record['code'] === 'string' && MISSING_SESSION_CODES.includes(record['code'])) return true
      if (typeof record['message'] === 'string' && MISSING_SESSION_PATTERN.test(record['message'])) return true
      current = record['cause']
      continue
    }
    break
  }
  return false
}
