/**
 * Anthropic Messages SSE decoding, kept pure so it can be unit-tested without
 * sockets. One SSE frame is `event: <name>` + `data: <json>`; blocks are keyed
 * by index, text and thinking stream as deltas, tool arguments as partial JSON.
 */
import type { ProviderResult, StreamEvent, ToolCall, Usage } from './types.ts'

interface ToolSlot {
  id: string
  name: string
  args: string
}

interface AnthropicState {
  content: string
  reasoning: string
  tools: Map<number, ToolSlot>
  usage: Usage
  stopReason: string | null
}

/** Fresh accumulator for one message. */
export function createAnthropicState(): AnthropicState {
  return {
    content: '',
    reasoning: '',
    tools: new Map(),
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    stopReason: null,
  }
}

/** `event: x` / `data: {...}` line pair; blank lines are frame separators. */
export function parseSseLine(line: string): { field: 'event' | 'data'; value: string } | null {
  if (line.startsWith('event:')) return { field: 'event', value: line.slice(6).trim() }
  if (line.startsWith('data:')) return { field: 'data', value: line.slice(5).trim() }
  return null
}

interface BlockStart {
  type?: string
  id?: string
  name?: string
}

interface Delta {
  type?: string
  text?: string
  thinking?: string
  partial_json?: string
  stop_reason?: string | null
}

interface EventPayload {
  type?: string
  index?: number
  message?: { usage?: { input_tokens?: number; output_tokens?: number } }
  content_block?: BlockStart
  delta?: Delta
  usage?: { input_tokens?: number; output_tokens?: number }
  error?: { type?: string; message?: string }
}

/** Wire stop reason → the small vocabulary the loop already understands. */
export function mapStopReason(value: string | null): string | null {
  if (value === null) return null
  if (value === 'tool_use') return 'tool_calls'
  if (value === 'max_tokens') return 'length'
  if (value === 'end_turn' || value === 'stop_sequence') return 'stop'
  return value
}

/** Fold one decoded event into the state; returns UI events and a stream error. */
export function applyAnthropicEvent(state: AnthropicState, payload: EventPayload): { events: StreamEvent[]; error: string | null } {
  const events: StreamEvent[] = []
  if (payload.type === 'error') {
    return { events, error: payload.error?.message ?? payload.error?.type ?? 'upstream error' }
  }
  if (payload.type === 'message_start') {
    const prompt = payload.message?.usage?.input_tokens ?? 0
    state.usage = { promptTokens: prompt, completionTokens: 0, totalTokens: prompt }
    return { events, error: null }
  }
  if (payload.type === 'content_block_start') {
    const index = payload.index ?? 0
    if (payload.content_block?.type === 'tool_use') {
      state.tools.set(index, { id: payload.content_block.id ?? '', name: payload.content_block.name ?? '', args: '' })
    }
    return { events, error: null }
  }
  if (payload.type === 'content_block_delta') {
    const delta = payload.delta ?? {}
    if (delta.type === 'text_delta' && typeof delta.text === 'string') {
      state.content += delta.text
      events.push({ type: 'text-delta', text: delta.text })
    } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
      state.reasoning += delta.thinking
      events.push({ type: 'reasoning-delta', text: delta.thinking })
    } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
      const index = payload.index ?? 0
      const slot = state.tools.get(index) ?? { id: '', name: '', args: '' }
      slot.args += delta.partial_json
      state.tools.set(index, slot)
    }
    return { events, error: null }
  }
  if (payload.type === 'message_delta') {
    if (payload.delta?.stop_reason !== undefined) state.stopReason = mapStopReason(payload.delta.stop_reason)
    const output = payload.usage?.output_tokens
    if (typeof output === 'number') {
      state.usage = { promptTokens: state.usage.promptTokens, completionTokens: output, totalTokens: state.usage.promptTokens + output }
    }
    return { events, error: null }
  }
  return { events, error: null }
}

/** Assemble the final result; tool arguments fall back to `{}` when never sent. */
export function finalizeAnthropic(state: AnthropicState): ProviderResult {
  const toolCalls: ToolCall[] = [...state.tools.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, slot]) => ({
      id: slot.id === '' ? `call_${String(index)}` : slot.id,
      name: slot.name,
      arguments: slot.args === '' ? '{}' : slot.args,
    }))
    .filter(call => call.name !== '')
  return {
    content: state.content,
    reasoning: state.reasoning,
    toolCalls,
    usage: state.usage,
    finishReason: state.stopReason,
  }
}
