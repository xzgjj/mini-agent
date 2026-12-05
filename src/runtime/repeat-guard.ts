/**
 * Exact-repeat guard (重复调用提醒/熔断).
 *
 * DSH only reminds at 3, 5 and 8 identical calls and never blocks. This repo
 * needs a hard cost boundary as well: an eighth read that returns the same body
 * cannot produce new information, and an eighth mutating call is unsafe to
 * repeat blindly. The guard therefore keeps DSH's reminder levels and adds a
 * stop at 8:
 *
 * - 3rd / 5th: inject one advisory user message after the tool results;
 * - 8th, read-only + same result body: replace the result with `ERROR LOOP`
 *   and fail the turn;
 * - 8th, side effect: do not execute it, answer the call with `ERROR LOOP`,
 *   and fail the turn;
 * - a changed signature resets the chain; a read-only poll whose body changed
 *   keeps running until the step cap.
 *
 * Only exact canonical matches count. Fuzzy/structural similarity is
 * intentionally out of scope (DSH rejects it too: false positives are worse
 * than a few wasted calls).
 */
import { createHash } from 'node:crypto'

import { toolSignature } from './canonical.ts'
import type { ToolCall } from './types.ts'

export const REPEAT_REMINDER_LEVELS = [3, 5] as const
export const REPEAT_STOP_COUNT = 8

export type RepeatReminderLevel = (typeof REPEAT_REMINDER_LEVELS)[number]

export interface RepeatReminder {
  level: RepeatReminderLevel
  tool: string
  count: number
  text: string
}

export interface RepeatObservation {
  signature: string
  canonical: string
  count: number
  reminder?: RepeatReminder
}

/** Per-turn chain; create one per `runLoop`, never share across turns. */
export class RepeatGuard {
  private signature = ''
  private canonical = ''
  private count = 0
  private lastResultHash: string | undefined

  /** Count this call and return the reminder that crossing 3/5 earns. */
  observe(call: ToolCall): RepeatObservation {
    const signature = toolSignature(call.name, call.arguments)
    if (signature !== this.signature) {
      this.signature = signature
      this.canonical = call.arguments
      this.count = 0
      this.lastResultHash = undefined
    }
    this.count += 1
    const observation: RepeatObservation = {
      signature,
      canonical: this.canonical,
      count: this.count,
    }
    if (this.count === 3 || this.count === 5) {
      observation.reminder = {
        level: this.count,
        tool: call.name,
        count: this.count,
        text: reminderText(call.name, this.count, this.canonical),
      }
    }
    return observation
  }

  /**
   * Remember a read-only result body.
   *
   * @returns true when the body is byte-for-byte the same as the previous
   *          execution of this same signature.
   */
  noteResult(content: string): boolean {
    const digest = createHash('sha256').update(content).digest('hex')
    const same = this.lastResultHash === digest
    this.lastResultHash = digest
    return same
  }
}

/** Content of the synthetic user message injected after the tool results. */
export function repeatReminderMessage(reminders: readonly RepeatReminder[]): string {
  return [
    '[repeat-reminder]',
    ...reminders.map(reminder => reminder.text),
    'If the call is still necessary, change the arguments or take a different approach.',
  ].join('\n')
}

export function repeatStopMessage(tool: string, count: number, reason: 'same-result' | 'side-effect'): string {
  return reason === 'same-result'
    ? `ERROR LOOP: repeated identical tool call ${tool} ${String(count)} times with the same result; stop polling and use the result you already have`
    : `ERROR LOOP: repeated identical tool call ${tool} ${String(count)} times; this tool may have side effects, so the call was not executed`
}

function reminderText(tool: string, count: number, canonical: string): string {
  const preview = canonical.length <= 500 ? canonical : `${canonical.slice(0, 500)}…`
  if (count === 3) {
    return `You are repeating the exact same tool call (${tool}) with identical arguments ${String(count)} times. Re-check whether you already have the answer.`
  }
  return `You have now sent the same ${tool} call ${String(count)} times. Arguments: ${preview}`
}
