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
 * `started` distinguishes the two failure modes the model must treat
 * differently: a call that was dispatched may have changed external state, so a
 * blind retry is unsafe; a call that never started can simply be retried.
 *
 * @returns how many synthetic `tool` messages were appended (0 when the
 *          transcript already satisfies the provider contract).
 */
export function closeOpenToolCalls(
  messages: ChatMessage[],
  code = 'CANCELED',
  detail = 'turn ended before this tool returned',
  started?: ReadonlySet<string>,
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
    const outcome = repairOutcome(call.id, started, code, detail)
    messages.push({ role: 'tool', content: repairContent(outcome.code, outcome.detail), toolCallId: call.id })
    answered.add(call.id)
    appended += 1
  }
  return appended
}

function repairOutcome(
  callId: string,
  started: ReadonlySet<string> | undefined,
  code: string,
  detail: string,
): { code: string; detail: string } {
  if (started === undefined) return { code, detail }
  if (started.has(callId)) return { code: 'TOOL_OUTCOME_UNKNOWN', detail: OUTCOME_UNKNOWN_DETAIL }
  return { code: 'TOOL_NOT_STARTED', detail: NOT_STARTED_DETAIL }
}

const OUTCOME_UNKNOWN_DETAIL = 'The tool call was interrupted after dispatch; its outcome is unknown. Retry only if the operation is read-only or idempotent; if it may have side effects, verify external state or ask the user. Do not retry blindly.'
const NOT_STARTED_DETAIL = 'The tool call was interrupted before dispatch. Retry it if still needed.'

/** One broken spot in a transcript, phrased for a log line rather than a stack. */
interface TranscriptViolation {
  /** Index of the message that introduced the problem. */
  message: number
  detail: string
}

/**
 * Check the two structural invariants the provider enforces, anywhere in the
 * history rather than only at the tail:
 *
 * 1. every `tool_calls` entry is answered by a `tool` message carrying that id,
 *    and the answers follow immediately (no assistant/user message in between);
 * 2. no `tool` message exists without an unanswered call to attach to.
 *
 * @returns an empty array when the transcript is replayable as-is.
 */
export function findTranscriptViolations(messages: readonly ChatMessage[]): TranscriptViolation[] {
  const violations: TranscriptViolation[] = []
  let pending: string[] = []
  let owner = -1
  for (const [index, message] of messages.entries()) {
    const answerId = message.role === 'tool' ? message.toolCallId : undefined
    if (pending.length > 0) {
      if (typeof answerId === 'string' && pending.includes(answerId)) {
        pending = pending.filter(id => id !== answerId)
        continue
      }
      violations.push({
        message: owner,
        detail: `tool_call ${pending.join(', ')} 未由紧随的 tool 消息回填（第 ${String(index)} 条是 ${message.role}）`,
      })
      pending = []
    }
    if (message.role === 'tool') {
      violations.push({ message: index, detail: `孤儿 tool 消息 ${message.toolCallId ?? '(无 id)'}` })
      continue
    }
    if (message.role !== 'assistant') continue
    const ids = (Array.isArray(message.toolCalls) ? message.toolCalls : [])
      .map(call => call.id)
      .filter(id => typeof id === 'string')
    if (ids.length > 0) {
      pending = ids
      owner = index
    }
  }
  if (pending.length > 0) {
    violations.push({ message: owner, detail: `回合结束仍有未回填的 tool_call：${pending.join(', ')}` })
  }
  return violations
}

/**
 * Repair a transcript until both invariants hold, in place.
 *
 * Called at every turn boundary (success and failure) so a partially written
 * turn can never poison the next request.
 *
 * @returns how many violations were found before repairing; 0 means the
 *          transcript was already valid.
 * @throws nothing — repair only appends synthesised `tool` messages.
 */
export function enforceTurnInvariants(
  messages: ChatMessage[],
  code = 'CANCELED',
  detail = 'turn ended before this tool returned',
): number {
  const violations = findTranscriptViolations(messages)
  if (violations.length === 0) return 0
  messages.splice(0, messages.length, ...repairTranscript(messages, code, detail))
  return violations.length
}

