/**
 * Transcript invariants shared by the loop, the RPC server and session load.
 *
 * Upstream validates strictly: every `tool_calls` entry on an assistant message
 * must be followed by a `tool` message carrying the same id. A turn that dies
 * between those two writes (stream error, approval plumbing, cancel) otherwise
 * poisons the whole conversation — the next request fails with HTTP 400
 * "An assistant message with 'tool_calls' must be followed by tool messages".
 * Rather than discarding history, these helpers repair it in place.
 */
import type { ChatMessage } from './types.ts'

/** Placeholder answer for a call whose tool never reported back. */
function repairContent(code: string, detail: string): string {
  return `ERROR ${code}: ${detail}`
}

/**
 * Drop `toolCalls: null` and non-array values.
 *
 * Older session files and half-built messages can carry `null`; wire mapping and
 * token estimation both iterate the array, so a null used to crash the whole
 * turn with `Cannot read properties of null (reading 'length')`.
 */
export function sanitizeMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map(message => {
    if (message.role !== 'assistant' || Array.isArray(message.toolCalls)) return message
    const { toolCalls: _dropped, ...rest } = message
    return rest
  })
}

/**
 * Repair a whole transcript, including orphans that are no longer at the tail.
 *
 * Session load is the case that matters: a turn died, the user typed again, so
 * the unanswered `tool_calls` now sit in the middle of the history and the next
 * request would be rejected even though the tail looks fine.
 *
 * @returns a new array; the input is never mutated.
 */
export function repairTranscript(
  messages: readonly ChatMessage[],
  code = 'CANCELED',
  detail = 'turn ended before this tool returned',
): ChatMessage[] {
  const repaired: ChatMessage[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message === undefined) continue
    repaired.push(message)
    const calls = message.role === 'assistant' && Array.isArray(message.toolCalls) ? message.toolCalls : []
    if (calls.length === 0) continue

    // `tool` messages must follow immediately; collect the ids answered here.
    const answered = new Set<string>()
    let cursor = index + 1
    while (cursor < messages.length && messages[cursor]?.role === 'tool') {
      const toolCallId = messages[cursor]?.toolCallId
      if (typeof toolCallId === 'string') answered.add(toolCallId)
      cursor += 1
    }
    for (const call of calls) {
      if (answered.has(call.id)) continue
      repaired.push({ role: 'tool', content: repairContent(code, detail), toolCallId: call.id })
    }
  }
  return repaired
}

/**
 * Answer every unanswered tool call attached to the trailing assistant message.
 *
 * @returns how many synthetic `tool` messages were appended (0 when the
 *          transcript already satisfies the provider contract).
 */
export function closeOpenToolCalls(
  messages: ChatMessage[],
  code = 'CANCELED',
  detail = 'turn ended before this tool returned',
): number {
  let assistantIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'assistant') {
      assistantIndex = index
      break
    }
  }
  if (assistantIndex === -1) return 0
  const calls = messages[assistantIndex]?.toolCalls
  if (!Array.isArray(calls) || calls.length === 0) return 0

  const answered = new Set<string>()
  for (let index = assistantIndex + 1; index < messages.length; index += 1) {
    const message = messages[index]
    if (message?.role === 'tool' && typeof message.toolCallId === 'string') answered.add(message.toolCallId)
  }

  let appended = 0
  for (const call of calls) {
    if (answered.has(call.id)) continue
    messages.push({ role: 'tool', content: repairContent(code, detail), toolCallId: call.id })
    answered.add(call.id)
    appended += 1
  }
  return appended
}
