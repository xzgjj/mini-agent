/**
 * Turn state, made explicit.
 *
 * A turn used to be implicit: `rpc.ts` kept `messages`, `sessionId`, `busy`,
 * `active` and `turnSeq` as five mutable closure variables, so the turn existed
 * only as a control-flow convention — nothing could construct, inspect or test
 * one, and "is a turn running?" was answered by reading a boolean in six places.
 *
 * Two records live here:
 * - `TurnContext` — the immutable facts one turn runs under (identity, session,
 *   cwd, model, permission). Built once by the orchestrator and handed to the
 *   runner and its hooks, so a frame can be attributed without reaching back
 *   into the caller's mutable state.
 * - `TurnGate` — the single owner of "is a turn in flight, and what cancels it".
 *   Concurrency is therefore a property of one object, not a scatter of flags;
 *   a second prompt is refused by `enter()`, and an in-flight turn is cancelled
 *   by `abort()` no matter which path asks for it.
 *
 * This module is not a step towards concurrent turns inside one session: the
 * transcript is still a single array mutated in place. It is what makes that
 * limitation visible and cheap to lift (per-turn snapshots) instead of hidden.
 *
 * @throws {RuntimeError} `BUSY` from `TurnGate.enter` / `assertIdle` when a turn
 *         is already in flight (the shell's `requireIdle` used the same code).
 */
import { RuntimeError } from './errors.ts'
import type { PermissionMode } from './types.ts'

/** Identity of one turn; `id` is what the UI pairs stats and frames with. */
export interface Turn {
  readonly id: string
  /** 1-based ordinal inside the session (survives compaction and reload). */
  readonly index: number
  readonly startedAt: number
  readonly input: string
}

/** Allocate the identity of a turn. `now` is injectable for deterministic tests. */
export function createTurn(input: { turnIndex: number; message: string; now?: () => number }): Turn {
  return {
    id: `turn-${String(input.turnIndex)}`,
    index: input.turnIndex,
    startedAt: (input.now ?? Date.now)(),
    input: input.message,
  }
}

/** Immutable facts a turn runs under. */
export interface TurnContext {
  readonly turn: Turn
  /** Session id at the moment the turn started; `null` for an in-memory turn. */
  readonly session: string | null
  readonly cwd: string
  readonly model: string
  /**
   * Permission mode when the turn started — a ledger fact for attribution.
   * Tool execution does not read it: the live mode comes from the tool-context
   * source at each call, so an approval or downgrade mid-turn is honoured.
   */
  readonly permission: PermissionMode
}

export function createTurnContext(input: Omit<TurnContext, 'turn'> & { turn: Turn }): TurnContext {
  return {
    turn: input.turn,
    session: input.session,
    cwd: input.cwd,
    model: input.model,
    permission: input.permission,
  }
}

/** Exclusive ownership of the running turn, with its cancellation token. */
export class TurnGate {
  #active: AbortController | null = null

  get busy(): boolean {
    return this.#active !== null
  }

  /** Token of the running turn, or `null` when idle. */
  get signal(): AbortSignal | null {
    return this.#active?.signal ?? null
  }

  /**
   * Take ownership and return the turn's abort controller.
   *
   * @throws {RuntimeError} `BUSY` when a turn is already running.
   */
  enter(): AbortController {
    const controller = this.tryEnter()
    if (controller === null) throw new RuntimeError('BUSY', 'a prompt is already running')
    return controller
  }

  /**
   * Non-throwing `enter` for a background driver: null means a human prompt
   * already owns the gate, and the driver should try again after that turn.
   */
  tryEnter(): AbortController | null {
    if (this.#active !== null) return null
    this.#active = new AbortController()
    return this.#active
  }

  /** Release ownership; a foreign controller is ignored (not this turn's token). */
  leave(controller: AbortController): void {
    if (this.#active === controller) this.#active = null
  }

  /**
   * Cancel the running turn. Returns whether one was running; the caller stays
   * responsible for releasing the gate once the turn unwinds.
   */
  abort(reason: RuntimeError): boolean {
    if (this.#active === null) return false
    this.#active.abort(reason)
    return true
  }

  /**
   * Refuse a mutation that cannot run beside a live turn.
   *
   * @throws {RuntimeError} `BUSY` with the caller's wording.
   */
  assertIdle(what: string): void {
    if (this.#active !== null) throw new RuntimeError('BUSY', `${what} is not allowed while a prompt is running`)
  }

  /**
   * Wait until the running turn unwinds. Returns `false` when the deadline
   * passes first — the caller then decides between a hard abort and a hang.
   */
  async waitIdle(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (this.#active !== null) {
      if (Date.now() >= deadline) return false
      await new Promise<void>(resolve => setTimeout(resolve, 25))
    }
    return true
  }
}
