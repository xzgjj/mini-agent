/**
 * Runtime error vocabulary.
 *
 * The standalone runtime has its own codes (CONFIG/AUTH/CONTEXT/...), but every
 * exit path funnels through `errorExitCode`, which maps them into the bridge's
 * closed exit-code set (0/2/3/4/5/6/7/8/9/10). One error type, one mapping.
 */
export type RuntimeErrorCode =
  | 'CONFIG'
  | 'AUTH'
  | 'CONTEXT'
  | 'TRANSPORT'
  | 'PROVIDER'
  | 'TIMEOUT'
  | 'CANCELED'
  | 'BUSY'
  | 'TOOL'
  | 'TOOL_OUTCOME_UNKNOWN'
  | 'TOOL_NOT_STARTED'
  | 'PERMISSION'
  | 'EMPTY'
  | 'BUDGET'
  | 'INTERNAL'
  | 'IMAGE_UNSUPPORTED_FORMAT'

/** Exit codes owned by the CLI; kept identical to the bridge contract. */
const EXIT: Readonly<Record<RuntimeErrorCode, number>> = {
  CONFIG: 2,
  AUTH: 9,
  CONTEXT: 9,
  TRANSPORT: 9,
  PROVIDER: 9,
  TIMEOUT: 7,
  CANCELED: 6,
  BUSY: 4,
  TOOL: 9,
  TOOL_OUTCOME_UNKNOWN: 9,
  TOOL_NOT_STARTED: 9,
  PERMISSION: 9,
  EMPTY: 5,
  BUDGET: 9,
  INTERNAL: 9,
  IMAGE_UNSUPPORTED_FORMAT: 9,
}

/** The only error shape the runtime throws intentionally. */
export class RuntimeError extends Error {
  readonly code: RuntimeErrorCode
  readonly cause: unknown

  constructor(code: RuntimeErrorCode, message: string, cause?: unknown) {
    super(message)
    this.name = 'RuntimeError'
    this.code = code
    this.cause = cause
  }
}

/** Narrow unknown values at error boundaries. */
export function isRuntimeError(value: unknown): value is RuntimeError {
  return value instanceof RuntimeError
}

/** Map any thrown value onto the closed exit-code set. */
export function errorExitCode(error: unknown): number {
  if (isRuntimeError(error)) return EXIT[error.code]
  return EXIT.INTERNAL
}

/** Convert anything thrown into a RuntimeError without losing the cause. */
export function toRuntimeError(error: unknown, fallback: RuntimeErrorCode = 'INTERNAL'): RuntimeError {
  if (isRuntimeError(error)) return error
  if (error instanceof Error) {
    const aborted = error.name === 'AbortError'
    return new RuntimeError(aborted ? 'CANCELED' : fallback, error.message, error)
  }
  return new RuntimeError(fallback, String(error))
}

/** One-line rendering for stderr: `CODE: message`. */
export function describeError(error: unknown): string {
  const runtime = toRuntimeError(error)
  return `${runtime.code}: ${runtime.message}`
}
