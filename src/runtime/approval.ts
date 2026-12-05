/**
 * Approval waits must be interruptible.
 *
 * A tool approval is answered by a human, so it can take arbitrarily long. The
 * turn watchdog, the user's cancel and an RPC `cancel` all abort the turn
 * signal; without racing the answer against that signal, the tool call would
 * outlive the turn and keep the UI card (and the RPC pending map) alive.
 *
 * Semantics follow DSH's `decide()`: an abort settles immediately with the
 * signal's reason; a late answer is ignored rather than resolving twice.
 */
import { RuntimeError } from './errors.ts'

/**
 * Run `work` until it settles or `signal` aborts, whichever comes first.
 *
 * @throws {RuntimeError} the signal reason when it is already a `RuntimeError`
 *         (the loop stores `TIMEOUT` / `CANCELED` there), otherwise `code`.
 */
export async function raceApproval<T>(
  work: () => Promise<T>,
  signal: AbortSignal | undefined,
  code: 'CANCELED' | 'TIMEOUT' = 'CANCELED',
): Promise<T> {
  if (signal === undefined) return await work()
  if (signal.aborted) throw abortReason(signal, code)

  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const settle = (action: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      action()
    }
    const onAbort = (): void => {
      settle(() => { reject(abortReason(signal, code)) })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    // Abort may have fired between the early check and `addEventListener`.
    if (signal.aborted) onAbort()
    // `then` also catches a callback that throws synchronously; a bare
    // `work()` would leave the abort listener attached until the signal fires.
    void Promise.resolve()
      .then(work)
      .then(
        value => { settle(() => { resolve(value) }) },
        error => { settle(() => { reject(error) }) },
      )
  })
}

/** The loop already stores a RuntimeError in `reason`; keep its exact code. */
function abortReason(signal: AbortSignal, fallback: 'CANCELED' | 'TIMEOUT'): RuntimeError {
  const reason: unknown = signal.reason
  if (reason instanceof RuntimeError) return reason
  return fallback === 'TIMEOUT'
    ? new RuntimeError('TIMEOUT', 'timed out while waiting for approval')
    : new RuntimeError('CANCELED', 'canceled while waiting for approval')
}
