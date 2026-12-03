/**
 * Retry policy for idempotent work the bridge actually owns.
 *
 * The Harness already retries model requests inside the loop (`llm/retry`),
 * with its own provider policy. A bridge must not replay a turn that already
 * ran tools — that would duplicate side effects — so this policy only wraps
 * **opening a session**, the one boundary that is safe to repeat.
 *
 * Numbers are copied from `@deepseek-ai/dsh-llm` (`retry-policy.ts`) so the two
 * layers cannot drift: 2 retries, 500 ms initial, 10 s cap, 0.1 symmetric jitter.
 */

import { MinAgentError } from './errors.ts'

/** Bounded exponential backoff with symmetric jitter. */
export interface RetryPolicy {
  /** Retries after the first attempt (0 disables retrying). */
  maxRetries: number
  initialDelayMs: number
  maxDelayMs: number
  jitterRatio: number
}

/** Defaults, kept identical to the Harness provider policy. */
export const DEFAULT_RETRY_POLICY: RetryPolicy = Object.freeze({
  maxRetries: 2,
  initialDelayMs: 500,
  maxDelayMs: 10_000,
  jitterRatio: 0.1,
})

/** Failure codes the Harness treats as transient by default. */
export const RETRYABLE_CODES: readonly string[] = Object.freeze([
  'EMPTY_RESPONSE',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
])

/**
 * Merge overrides onto the Harness defaults and validate them once.
 *
 * @param overrides - partially specified policy, e.g. from CLI flags or env.
 * @returns a frozen policy that {@link withRetry} can trust.
 * @throws MinAgentError `INTERNAL` when a value is outside its domain.
 */
export function resolveRetryPolicy(overrides: Partial<RetryPolicy> = {}): RetryPolicy {
  const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...overrides }
  if (!Number.isSafeInteger(policy.maxRetries) || policy.maxRetries < 0) {
    throw new MinAgentError('INTERNAL', 'maxRetries must be a non-negative integer')
  }
  if (!Number.isFinite(policy.initialDelayMs) || policy.initialDelayMs <= 0) {
    throw new MinAgentError('INTERNAL', 'initialDelayMs must be a positive finite number')
  }
  if (!Number.isFinite(policy.maxDelayMs) || policy.maxDelayMs <= 0) {
    throw new MinAgentError('INTERNAL', 'maxDelayMs must be a positive finite number')
  }
  if (policy.initialDelayMs > policy.maxDelayMs) {
    throw new MinAgentError('INTERNAL', 'initialDelayMs must not exceed maxDelayMs')
  }
  if (!Number.isFinite(policy.jitterRatio) || policy.jitterRatio < 0 || policy.jitterRatio > 1) {
    throw new MinAgentError('INTERNAL', 'jitterRatio must be between 0 and 1')
  }
  return Object.freeze(policy)
}

/** Node/transport codes that are worth one more attempt. */
const TRANSIENT_NETWORK_CODES: readonly string[] = Object.freeze([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
])

/** Message shapes that mean "try again", when no code is available. */
const TRANSIENT_PATTERN = new RegExp(
  [
    'rate limit',
    'too many requests',
    'overloaded',
    'temporar',
    'timed out',
    'socket hang up',
    'fetch failed',
    'network',
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'HTTP (429|500|502|503|504)',
  ].join('|'),
  'i',
)

/**
 * Compute one backoff delay.
 *
 * @param policy - bounded backoff configuration.
 * @param retry - 1-based retry number.
 * @param random - jitter source in [0, 1]; injectable for tests.
 * @returns delay in milliseconds, never above `policy.maxDelayMs`.
 */
export function backoffDelay(policy: RetryPolicy, retry: number, random: () => number = Math.random): number {
  if (!Number.isSafeInteger(retry) || retry < 1) {
    throw new MinAgentError('INTERNAL', `retry must be a positive integer, got ${String(retry)}`)
  }
  const exponent = Math.min(retry - 1, 1024)
  const exponential = Math.min(policy.initialDelayMs * 2 ** exponent, policy.maxDelayMs)
  const jitter = 1 - policy.jitterRatio + 2 * policy.jitterRatio * random()
  return Math.min(exponential * jitter, policy.maxDelayMs)
}

/**
 * Decide whether one failure is worth retrying.
 *
 * Authentication, invalid request, missing session and protocol failures are
 * permanent: retrying them only adds latency and hides the real cause.
 *
 * @param error - failure thrown by the wrapped operation.
 * @returns true when the policy should schedule another attempt.
 */
export function isRetryableFailure(error: unknown): boolean {
  const facts = factsOf(error)
  if (facts.code !== null && RETRYABLE_CODES.includes(facts.code)) return true
  if (facts.code !== null && TRANSIENT_NETWORK_CODES.includes(facts.code)) return true
  if (facts.status !== null && (facts.status === 429 || facts.status >= 500)) return true
  return TRANSIENT_PATTERN.test(facts.message)
}

/** Options for {@link withRetry}. */
interface RetryOptions {
  policy?: RetryPolicy
  signal?: AbortSignal
  /** Jitter source; tests pass a constant. */
  random?: () => number
  /** Override the wait, mainly to keep tests instant. */
  sleep?: (delayMs: number, signal?: AbortSignal) => Promise<boolean>
  /** Observability hook fired before each wait. */
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void
}

/**
 * Run one idempotent operation with bounded retries.
 *
 * @param operation - receives the 1-based attempt number.
 * @param options - policy, cancellation, jitter and observability hooks.
 * @returns the first successful result.
 * @throws MinAgentError `CANCELED` when the signal fires, otherwise the last
 *   failure the operation produced (unwrapped, so the caller adds context).
 */
export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const policy = options.policy ?? DEFAULT_RETRY_POLICY
  const sleep = options.sleep ?? cancellableDelay
  let attempt = 1
  for (;;) {
    if (options.signal?.aborted === true) {
      throw new MinAgentError('CANCELED', 'the turn was canceled')
    }
    try {
      return await operation(attempt)
    } catch (error) {
      if (options.signal?.aborted) {
        throw new MinAgentError('CANCELED', 'the turn was canceled', error)
      }
      if (attempt > policy.maxRetries || !isRetryableFailure(error)) throw error
      const delayMs = backoffDelay(policy, attempt, options.random)
      options.onRetry?.({ attempt, delayMs, error })
      const waited = await sleep(delayMs, options.signal)
      if (!waited) throw new MinAgentError('CANCELED', 'the turn was canceled while waiting to retry')
      attempt += 1
    }
  }
}

/** Wait that resolves false when the caller aborts mid-delay. */
function cancellableDelay(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted === true) return Promise.resolve(false)
  return new Promise<boolean>(resolve => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort(): void {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Flatten code/status/message from an error and its `cause` chain. */
function factsOf(error: unknown): { code: string | null; status: number | null; message: string } {
  let current: unknown = error
  const messages: string[] = []
  let code: string | null = null
  let status: number | null = null
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof Error) {
      if (current.message.trim() !== '') messages.push(current.message)
      const record = current as unknown as Record<string, unknown>
      if (code === null && typeof record['code'] === 'string') code = record['code']
      if (status === null) {
        const candidate = record['status'] ?? record['statusCode']
        if (typeof candidate === 'number' && Number.isFinite(candidate)) status = candidate
      }
      current = current.cause
      continue
    }
    if (typeof current === 'object') {
      const record = current as Record<string, unknown>
      if (code === null && typeof record['code'] === 'string') code = record['code']
      if (status === null) {
        const candidate = record['status'] ?? record['statusCode']
        if (typeof candidate === 'number' && Number.isFinite(candidate)) status = candidate
      }
      current = record['cause']
      continue
    }
    messages.push(String(current))
    break
  }
  return { code, status, message: messages.join(' | ') }
}
