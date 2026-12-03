/**
 * Per-turn event projection.
 *
 * One accumulator per turn: it consumes the decoded `session/event` stream and
 * produces exactly what the caller needs afterwards — reply text, step and tool
 * counters, token usage, retry visibility, and the `turn/end` latch that says
 * the turn is really over.
 *
 * Completion is keyed to `turn/end`, never to bare `whenIdle()`: whole-agent
 * quiescence does not settle any particular message, so a tool that never
 * settles would otherwise strand the conversation.
 */

import { REQUIRED_EVENT_TYPES, decodeEvent, type TurnReason, type UsageDelta } from './events.ts'
import { MinAgentError } from './errors.ts'
import { ASK_USER_TOOL_NAME } from './ask-user.ts'

/** Context window used when the Harness never reports one. */
export const CONTEXT_WINDOW_FALLBACK = 128_000

/** Token accounting for one turn. */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  /** input + output + cache reads, for one-number display. */
  totalTokens: number
  /** Window reported by `request/context`, or the fallback. */
  contextWindow: number
  /** Latest prompt size as a percentage of the window, clamped to 0–100. */
  contextPercent: number
}

/** Accumulates one turn's projection. */
export class TurnAccumulator {
  /** Streamed text, including deltas that a later message may replace. */
  text = ''
  /** Completed `step/start` events. */
  steps = 0
  /** Completed `tool/call` events. */
  toolCalls = 0
  /** Provider retries reported by the Harness for this turn. */
  retries = 0
  /** `ask_user_question` calls made in this turn. */
  questionsAsked = 0
  /** Event types outside the vocabulary; observable, not fatal. */
  unknownEvents = 0
  /** Known event types with a broken shape; required ones become `PROTOCOL`. */
  malformedEvents = 0

  private readonly onDelta: ((text: string) => void) | undefined
  private lastReply = ''
  private inputTokens = 0
  private outputTokens = 0
  private cacheReadTokens = 0
  private latestInput = 0
  private contextWindow: number | null = null
  private protocolDetail: string | null = null
  private settled = false
  private turnStarted = false
  private readonly endDeferred: { promise: Promise<TurnReason>; resolve: (reason: TurnReason) => void }

  /**
   * @param onDelta - optional streaming sink; receives non-empty text deltas only.
   */
  constructor(onDelta?: (text: string) => void) {
    this.onDelta = onDelta
    let resolve!: (reason: TurnReason) => void
    const promise = new Promise<TurnReason>(done => { resolve = done })
    this.endDeferred = { promise, resolve }
  }

  /** Resolves once with the `turn/end` reason. Never rejects. */
  get ended(): Promise<TurnReason> {
    return this.endDeferred.promise
  }

  /** True when this turn has produced a `turn/start` event. */
  get started(): boolean {
    return this.turnStarted
  }

  /** True when a `turn/end` boundary has been observed. */
  get endedAlready(): boolean {
    return this.settled
  }

  /**
   * Feed one raw event.
   *
   * @param raw - payload from the Harness `session/event` listener.
   */
  observe(raw: unknown): void {
    const event = decodeEvent(raw)
    switch (event.type) {
      case 'turn/start':
        this.turnStarted = true
        return
      case 'turn/end':
        this.turnStarted = true
        this.settle(event.reason)
        return
      case 'text-delta':
        this.text += event.text
        if (event.text !== '') this.onDelta?.(event.text)
        return
      case 'reasoning-delta':
        return
      case 'assistant/message':
        if (event.text.trim() !== '') this.lastReply = event.text
        if (event.usage !== null) this.addUsage(event.usage)
        return
      case 'step/start':
        this.steps += 1
        return
      case 'tool/call':
        this.toolCalls += 1
        // Only the ask tool changes the turn's shape (it waits for a human), so
        // it gets its own counter instead of being buried in `toolCalls`.
        if (event.name === ASK_USER_TOOL_NAME) this.questionsAsked += 1
        return
      case 'request/context':
        this.contextWindow = event.contextWindow
        return
      case 'llm/retry':
        this.retries += 1
        return
      case 'malformed': {
        this.malformedEvents += 1
        const base = event.event.split(':')[0] ?? event.event
        if (this.protocolDetail === null && REQUIRED_EVENT_TYPES.has(base)) {
          this.protocolDetail = `${event.event}: ${event.detail}`
        }
        return
      }
      case 'unknown':
        this.unknownEvents += 1
        return
      default:
        return
    }
  }

  /** Assistant text for this turn; the assembled message wins over deltas. */
  reply(): string {
    return (this.lastReply.trim() === '' ? this.text : this.lastReply).trim()
  }

  /** Protocol failure, when a required event was malformed. */
  protocolError(): MinAgentError | null {
    return this.protocolDetail === null
      ? null
      : new MinAgentError('PROTOCOL', `required session event is malformed (${this.protocolDetail})`)
  }

  /** Token accounting for this turn. */
  usage(): TokenUsage {
    const window = this.contextWindow ?? CONTEXT_WINDOW_FALLBACK
    const total = this.inputTokens + this.outputTokens + this.cacheReadTokens
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cacheReadTokens: this.cacheReadTokens,
      totalTokens: total,
      contextWindow: window,
      contextPercent: Math.min(100, Math.round((this.latestInput / window) * 100)),
    }
  }

  /** Output tokens per second over the turn wall clock. */
  tokensPerSecond(durationMs: number): number {
    const seconds = Math.max(durationMs, 1) / 1000
    return Math.round(this.outputTokens / seconds)
  }

  /** Accumulate one message's usage; `latestInput` tracks prompt pressure. */
  private addUsage(usage: UsageDelta): void {
    this.inputTokens += usage.inputTokens
    this.outputTokens += usage.outputTokens
    this.cacheReadTokens += usage.cacheReadTokens
    this.latestInput = usage.inputTokens + usage.cacheReadTokens
  }

  /** Settle the turn latch once; later boundaries are ignored. */
  private settle(reason: TurnReason): void {
    if (this.settled) return
    this.settled = true
    this.endDeferred.resolve(reason)
  }
}
