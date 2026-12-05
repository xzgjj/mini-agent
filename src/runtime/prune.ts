/**
 * Pre-compaction tool-result pruning (无模型修剪).
 *
 * A single `bash`/`read` result can dominate the window, but the transcript is
 * evidence: it must stay intact on disk. This module therefore returns a **new**
 * message array for the request only, replacing the middle of oversized tool
 * bodies with a marker. The model can re-read the file or command if it needs
 * the omitted middle.
 *
 * Defaults follow DSH's pruner: 8,192 chars threshold, 4,096 head, 1,024 tail.
 * Slicing walks code points so a surrogate pair is never split.
 */
import type { ChatMessage } from './types.ts'

export const PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n'

export interface PruneOptions {
  thresholdChars?: number
  headChars?: number
  tailChars?: number
}

const DEFAULTS: Required<PruneOptions> = {
  thresholdChars: 8_192,
  headChars: 4_096,
  tailChars: 1_024,
}

/** A copy with oversized tool results replaced by head + marker + tail. */
export function pruneToolResults(
  messages: readonly ChatMessage[],
  options: PruneOptions = {},
): ChatMessage[] {
  const config = { ...DEFAULTS, ...options }
  return messages.map(message => {
    if (message.role !== 'tool' || typeof message.content !== 'string') return message
    if (message.content.length <= config.thresholdChars) return message
    return {
      ...message,
      content: `${takeStart(message.content, config.headChars)}${PRUNE_MARKER}${takeEnd(message.content, config.tailChars)}`,
    }
  })
}

/** First `limit` code points. */
export function takeStart(text: string, limit: number): string {
  let index = 0
  let count = 0
  while (index < text.length && count < limit) {
    index += (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1
    count += 1
  }
  return text.slice(0, index)
}

/** Last `limit` code points, without starting on a low surrogate. */
export function takeEnd(text: string, limit: number): string {
  let index = text.length
  let count = 0
  while (index > 0 && count < limit) {
    const low = text.charCodeAt(index - 1)
    const step = low >= 0xdc00 && low <= 0xdfff && index >= 2 ? 2 : 1
    index -= step
    count += 1
  }
  return text.slice(index)
}
