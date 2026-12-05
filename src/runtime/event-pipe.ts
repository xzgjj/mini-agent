/**
 * Event pipeline: the seam between "the loop produced a frame" and "a consumer
 * sees it".
 *
 * Before this module the only hook was a read-only `onEvent`: every consumer
 * (RPC frames, TUI rendering, stats ledger, audit) was a separate listener and
 * any cross-cutting concern — masking a key the model echoed, hiding reasoning,
 * counting frames — had to be re-implemented next to each listener. A stage sits
 * in that gap: it receives a frame and returns a replacement or `null`
 * (dropped), so one implementation serves every consumer behind it.
 *
 * Stages are pure and synchronous on purpose: interception must not be able to
 * stall or reorder the turn.
 */
import type { LoopEvent } from './loop.ts'

/** One interception step: rewrite a frame, or return `null` to drop it. */
export type EventStage = (event: LoopEvent) => LoopEvent | null

/** Compose stages left to right; the first `null` drops the frame. */
export function createEventPipe(stages: readonly EventStage[]): EventStage {
  return event => {
    let current: LoopEvent | null = event
    for (const stage of stages) {
      if (current === null) return null
      current = stage(current)
    }
    return current
  }
}

/** Provider keys the model may echo back inside its own text or tool output. */
const SECRET = /(sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{8,})/gu

function scrub(text: string): string {
  return text.replace(SECRET, '[REDACTED]')
}

/**
 * Mask credentials in every frame that carries model- or tool-authored text.
 *
 * The desktop renders these frames verbatim; a key pasted into a prompt and
 * echoed by the model would otherwise land in the window, the logs and any
 * screenshot of them.
 */
export function redactSecrets(): EventStage {
  return event => {
    if (event.type === 'text-delta' || event.type === 'reasoning-delta') {
      return { ...event, text: scrub(event.text) }
    }
    if (event.type === 'tool-start') {
      return { ...event, call: { ...event.call, arguments: scrub(event.call.arguments) } }
    }
    if (event.type === 'tool-end') return { ...event, content: scrub(event.content) }
    // `done` carries the whole provider result, i.e. the same text again.
    if (event.type === 'done') {
      return { ...event, result: { ...event.result, content: scrub(event.result.content), reasoning: scrub(event.result.reasoning) } }
    }
    return event
  }
}
