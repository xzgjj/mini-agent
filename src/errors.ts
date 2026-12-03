/**
 * Closed failure vocabulary of the minimal agent bridge.
 *
 * Every path out of this module throws a {@link MinAgentError}; the `code`
 * field is the only thing callers are expected to branch on, so adding a code
 * here is a contract change. `cause` is always preserved for logs.
 */

/** Machine-readable failure codes. */
export type MinAgentErrorCode =
  /** No Harness agent factory was injected by the Host. */
  | 'UNAVAILABLE'
  /** Another turn is already running on the same conversation. */
  | 'BUSY'
  /** The turn ended without any assistant text. */
  | 'EMPTY_REPLY'
  /** The caller aborted, before or during the turn. */
  | 'CANCELED'
  /** The turn watchdog expired before a turn boundary arrived. */
  | 'TIMEOUT'
  /** The Harness reported a failure, or the turn ended in error/blocked/interrupted. */
  | 'PROVIDER_ERROR'
  /** A required session event did not match its schema. */
  | 'PROTOCOL'
  /** An unexpected exception inside the bridge. */
  | 'INTERNAL'

/** Every code in the closed vocabulary, in documentation order. */
export const MIN_AGENT_ERROR_CODES: readonly MinAgentErrorCode[] = Object.freeze([
  'UNAVAILABLE',
  'BUSY',
  'EMPTY_REPLY',
  'CANCELED',
  'TIMEOUT',
  'PROVIDER_ERROR',
  'PROTOCOL',
  'INTERNAL',
])

/** Typed failure so callers can map it to their own error envelope. */
export class MinAgentError extends Error {
  readonly code: MinAgentErrorCode
  override readonly cause?: unknown

  /**
   * @param code - closed failure code.
   * @param message - human-readable detail; safe to log.
   * @param cause - the original exception, when there is one.
   */
  constructor(code: MinAgentErrorCode, message: string, cause?: unknown) {
    super(message)
    this.name = 'MinAgentError'
    this.code = code
    if (cause !== undefined) this.cause = cause
  }
}

/** Structural check that survives crossing a serialization boundary. */
export function isMinAgentError(value: unknown): value is MinAgentError {
  return value instanceof MinAgentError
}

/**
 * Wrap any thrown value into the closed vocabulary.
 *
 * @param caught - whatever the failure surface threw.
 * @param code - code to use when the value is not already a {@link MinAgentError}.
 * @returns a {@link MinAgentError} that keeps the original as `cause`.
 */
export function toMinAgentError(caught: unknown, code: MinAgentErrorCode = 'INTERNAL'): MinAgentError {
  if (isMinAgentError(caught)) return caught
  const message = caught instanceof Error && caught.message.trim() !== ''
    ? caught.message
    : String(caught)
  return new MinAgentError(code, message, caught)
}
