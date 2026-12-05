/**
 * Resume view over a stored transcript with an optional compaction checkpoint.
 *
 * Kept separate from the store (which stays a dumb append-only log) and from
 * the TUI (which owns presentation): clients ask for "the messages to replay"
 * and get the same shape whether or not the session was ever compacted.
 */
import { compactionSummaryMessage } from './compact.ts'
import type { CompactionCheckpoint } from './repository.ts'
import type { ChatMessage } from './types.ts'

/**
 * Build the message list to continue from:
 * - no checkpoint → current system prompt + the whole stored transcript;
 * - checkpoint → current system prompt + summary + turns after `upto`.
 *
 * Stored system rows are always dropped: the current mode owns the prompt.
 */
export function resumeFromCheckpoint(
  system: ChatMessage,
  stored: readonly ChatMessage[],
  checkpoint: CompactionCheckpoint | null,
): ChatMessage[] {
  if (checkpoint === null) {
    return [system, ...stored.filter(message => message.role !== 'system')]
  }
  const after = stored.slice(Math.min(Math.max(checkpoint.upto, 0), stored.length)).filter(message => message.role !== 'system')
  const tail = checkpoint.retained === undefined
    ? after
    : [...checkpoint.retained.filter(message => message.role !== 'system'), ...after]
  return [system, compactionSummaryMessage(checkpoint.summary), ...tail]
}
