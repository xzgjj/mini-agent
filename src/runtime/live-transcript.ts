/**
 * The turn's view of one live transcript array.
 *
 * Orchestrators share the array by reference — `rpc`, `print`, `tui` and the
 * in-process subagent driver all keep the same instance across turns — so the
 * array identity is part of the contract and every wholesale replacement
 * mutates in place.
 *
 * What this view adds is *provenance*. A `mark` is only meaningful while the
 * contents it points past are still there; a compaction rewrites the array and
 * bumps `generation`, after which a stale mark yields `[]` instead of a slice
 * that would be appended to the session log a second time.
 */
import type { ChatMessage } from './types.ts'

/** A position in the transcript, valid only for the generation it was taken in. */
export interface TranscriptMark {
  readonly generation: number
  readonly index: number
}

/** Anything that hands out the array and can replace its contents wholesale. */
export interface TranscriptSink {
  readonly messages: ChatMessage[]
  replaceAll(next: readonly ChatMessage[]): void
}

export class LiveTranscript implements TranscriptSink {
  readonly #messages: ChatMessage[]
  #generation = 0

  constructor(messages: ChatMessage[]) {
    this.#messages = messages
  }

  /** The shared array: append-only while a turn runs; replaced only via `replaceAll`. */
  get messages(): ChatMessage[] {
    return this.#messages
  }

  /** Bumped by every wholesale replacement; marks from an older one are stale. */
  get generation(): number {
    return this.#generation
  }

  /** Take a position now; `sliceSince` returns exactly the messages appended after it. */
  mark(): TranscriptMark {
    return { generation: this.#generation, index: this.#messages.length }
  }

  /**
   * Messages appended since `mark`.
   *
   * `[]` after a replacement is deliberate: compaction writes the summary and
   * the retained tail into the checkpoint, so re-appending them would duplicate
   * the transcript. Failing closed is the only safe answer for a stale mark.
   */
  sliceSince(mark: TranscriptMark): ChatMessage[] {
    if (mark.generation !== this.#generation) return []
    return this.#messages.slice(mark.index)
  }

  /** Replace contents in place, so every caller holding the array keeps seeing the truth. */
  replaceAll(next: readonly ChatMessage[]): void {
    this.#messages.splice(0, this.#messages.length, ...next)
    this.#generation += 1
  }
}
