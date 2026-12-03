/**
 * Session event vocabulary and decoding for the minimal agent bridge.
 *
 * The Harness publishes a durable `session/event` feed whose payload is
 * `unknown`. This module is the single place where that feed becomes a typed,
 * discriminated union: one row per event type this build understands, plus two
 * explicit escape hatches — {@link DecodedEvent} `unknown` (a type outside the
 * vocabulary) and `malformed` (a known type whose required fields are wrong).
 *
 * Policy (mirrors the Harness `KNOWN_SESSION_EVENT_TYPES` contract):
 * - unknown type → counted, never fatal: a newer Harness may add events;
 * - malformed required event (`turn/end`, `assistant/message`, `text-delta`)
 *   → surfaces as `PROTOCOL` at the end of the turn, because silently ignoring
 *   it would misreport the turn as an empty reply.
 */

/** How a turn ended, reduced to the fields the bridge needs. */
export type TurnReasonKind =
  | 'completed'
  | 'max-tokens'
  | 'blocked'
  | 'interrupted'
  | 'aborted'
  | 'error'
  | 'timeout'

/** One reduced turn reason. */
export interface TurnReason {
  kind: TurnReasonKind
  error?: unknown
}

/** Usage counters carried by one assistant message. */
export interface UsageDelta {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
}

/** One decoded session event. */
export type DecodedEvent =
  | { type: 'turn/start'; turn: number }
  | { type: 'turn/end'; turn: number; reason: TurnReason }
  | { type: 'step/start'; turn: number; step: number }
  | { type: 'step/end'; turn: number; step: number }
  | { type: 'text-delta'; turn: number | null; step: number | null; text: string }
  | { type: 'reasoning-delta'; turn: number | null; step: number | null; text: string }
  | { type: 'assistant/message'; text: string; usage: UsageDelta | null }
  | { type: 'tool/call'; turn: number | null; step: number | null; callId: string | null; name: string; arguments: string }
  | { type: 'tool/result'; callId: string | null; ok: boolean; result: string }
  | { type: 'request/context'; contextWindow: number }
  | { type: 'llm/retry'; turn: number | null; step: number | null; retry: number; delayMs: number; mode: string; provider: string }
  | { type: 'llm/retry-started'; turn: number | null; step: number | null; retry: number }
  | { type: 'ignored'; event: string }
  | { type: 'unknown'; event: string }
  | { type: 'malformed'; event: string; detail: string }

/**
 * Every `session/event` type this build interprets.
 *
 * Kept as an explicit set so a new Harness event shows up as an observable
 * `unknownEvents` counter instead of silently changing behaviour.
 */
export const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'assistant/chunk',
  'assistant/message',
  'tool/call',
  'tool/result',
  'request/context',
  'llm/retry',
  'llm/retry-started',
])

/** Required events: a malformed shape here is a protocol error, not a skip. */
export const REQUIRED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'turn/end',
  'assistant/message',
  'assistant/chunk',
])

/**
 * Decode one raw `session/event` payload.
 *
 * Never throws: shape problems are returned as data so the caller can count
 * them and decide whether the turn is still trustworthy.
 *
 * @param raw - value delivered by the Harness listener.
 * @returns a discriminated event, or an `unknown`/`malformed` marker.
 */
export function decodeEvent(raw: unknown): DecodedEvent {
  const envelope = asRecord(raw)
  const type = envelope === null ? null : stringField(envelope, 'type')
  if (envelope === null || type === null) return { type: 'malformed', event: 'envelope', detail: 'missing type' }
  if (!KNOWN_EVENT_TYPES.has(type)) return { type: 'unknown', event: type }

  const data = recordField(envelope, 'data')
  if (data === null) return { type: 'malformed', event: type, detail: 'missing data' }

  switch (type) {
    case 'turn/start':
      return { type: 'turn/start', turn: numberField(data, 'turn') ?? 0 }

    case 'turn/end': {
      const reason = recordField(data, 'reason')
      return {
        type: 'turn/end',
        turn: numberField(data, 'turn') ?? 0,
        reason: reason === null
          ? { kind: 'completed' }
          : reasonOf(stringField(reason, 'kind'), reason['error']),
      }
    }

    case 'step/start':
    case 'step/end':
      return {
        type,
        turn: numberField(data, 'turn') ?? 0,
        step: numberField(data, 'step') ?? 0,
      }

    case 'assistant/chunk': {
      const chunk = recordField(data, 'chunk')
      if (chunk === null) return { type: 'malformed', event: type, detail: 'missing chunk' }
      const kind = stringField(chunk, 'type')
      if (kind !== 'text-delta' && kind !== 'reasoning-delta') return { type: 'ignored', event: `${type}:${kind ?? 'unknown'}` }
      const text = stringField(chunk, 'text')
      if (text === null) return { type: 'malformed', event: `${type}:${kind}`, detail: 'missing text' }
      return {
        type: kind,
        turn: numberField(data, 'turn'),
        step: numberField(data, 'step'),
        text,
      }
    }

    case 'assistant/message': {
      const message = recordField(data, 'message')
      if (message === null) return { type: 'malformed', event: type, detail: 'missing message' }
      const content = message['content']
      if (!Array.isArray(content)) return { type: 'malformed', event: type, detail: 'message.content is not an array' }
      return { type: 'assistant/message', text: textOf(content), usage: usageOf(recordField(data, 'usage')) }
    }

    case 'tool/call':
      return {
        type: 'tool/call',
        turn: numberField(data, 'turn'),
        step: numberField(data, 'step'),
        callId: stringField(data, 'callId'),
        name: stringField(data, 'name') ?? 'tool',
        arguments: stringField(data, 'arguments') ?? '',
      }

    case 'tool/result': {
      const message = recordField(data, 'message')
      const block = message === null ? null : firstBlock(message)
      const callId = block === null ? null : (stringField(block, 'toolCallId') ?? stringField(block, 'callId'))
      const isError = block === null ? null : block['isError']
      const ok = typeof isError === 'boolean' ? isError === false : recordField(data, 'error') === null
      return { type: 'tool/result', callId, ok, result: block === null ? '' : blockText(block) }
    }

    case 'request/context': {
      const window = numberField(data, 'contextWindow')
      if (window === null || window <= 0) return { type: 'malformed', event: type, detail: 'contextWindow must be positive' }
      return { type: 'request/context', contextWindow: window }
    }

    case 'llm/retry': {
      const retry = numberField(data, 'retry')
      const delayMs = numberField(data, 'delayMs')
      if (retry === null || delayMs === null) return { type: 'malformed', event: type, detail: 'retry/delayMs must be numbers' }
      return {
        type: 'llm/retry',
        turn: numberField(data, 'turn'),
        step: numberField(data, 'step'),
        retry,
        delayMs,
        mode: stringField(data, 'mode') ?? 'normal',
        provider: stringField(data, 'provider') ?? '',
      }
    }

    case 'llm/retry-started':
      return {
        type: 'llm/retry-started',
        turn: numberField(data, 'turn'),
        step: numberField(data, 'step'),
        retry: numberField(data, 'retry') ?? 0,
      }

    default:
      return { type: 'unknown', event: type }
  }
}

/** Map a raw `turn/end.reason.kind` onto the closed reason vocabulary. */
function reasonOf(kind: string | null, error: unknown): TurnReason {
  switch (kind) {
    case 'error':
      return error === undefined ? { kind: 'error' } : { kind: 'error', error }
    case 'aborted':
      return { kind: 'aborted' }
    case 'blocked':
      return { kind: 'blocked' }
    case 'interrupted':
      return { kind: 'interrupted' }
    case 'max-tokens':
      return { kind: 'max-tokens' }
    default:
      return { kind: 'completed' }
  }
}

/** Read usage counters; any missing field is zero, not an error. */
function usageOf(usage: Record<string, unknown> | null): UsageDelta | null {
  if (usage === null) return null
  return {
    inputTokens: numberField(usage, 'inputTokens') ?? 0,
    outputTokens: numberField(usage, 'outputTokens') ?? 0,
    cacheReadTokens: numberField(usage, 'cacheReadTokens') ?? 0,
  }
}

/** Join visible text blocks; reasoning and tool blocks are not reply text. */
function textOf(content: readonly unknown[]): string {
  return content
    .flatMap(item => {
      const block = asRecord(item)
      if (block === null) return []
      const type = stringField(block, 'type')
      if (type !== null && type !== 'text') return []
      const text = stringField(block, 'text')
      return text === null ? [] : [text]
    })
    .join('')
}

/** Visible text of one tool-result block: direct text, value, or nested content. */
function blockText(block: Record<string, unknown>): string {
  return stringField(block, 'text')
    ?? stringField(block, 'value')
    ?? textOf(Array.isArray(block['content']) ? block['content'] : [])
}

/** First content block of a tool-result message. */
function firstBlock(message: Record<string, unknown>): Record<string, unknown> | null {
  const content = message['content']
  if (!Array.isArray(content)) return null
  for (const item of content) {
    const block = asRecord(item)
    if (block !== null) return block
  }
  return null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function recordField(value: Record<string, unknown>, key: string): Record<string, unknown> | null {
  return asRecord(value[key])
}

function stringField(value: Record<string, unknown>, key: string): string | null {
  const field = value[key]
  return typeof field === 'string' ? field : null
}

function numberField(value: Record<string, unknown>, key: string): number | null {
  const field = value[key]
  return typeof field === 'number' && Number.isFinite(field) ? field : null
}
