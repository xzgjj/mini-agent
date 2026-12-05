/**
 * OpenAI-compatible SSE decoding, kept pure so it can be unit-tested without
 * sockets: bytes → lines → JSON chunks → accumulated result.
 */
import type { ProviderResult, StreamEvent, ToolCall, Usage } from './types.ts'

/** One `data:` payload; `[DONE]` is surfaced as-is and handled by the caller. */
export function parseDataLine(line: string): string | null {
  if (!line.startsWith('data:')) return null
  const value = line.slice(5).trimStart()
  return value === '' ? null : value
}

interface ChunkToolCall {
  index?: number
  id?: string
  function?: { name?: string; arguments?: string }
}

interface ChunkChoice {
  delta?: { content?: string | null; reasoning_content?: string | null; tool_calls?: ChunkToolCall[] }
  finish_reason?: string | null
}

interface ChunkUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  /** DeepSeek: prompt tokens served from the context cache. */
  prompt_cache_hit_tokens?: number
  prompt_cache_miss_tokens?: number
  /** OpenAI-compatible providers nest the cached count here. */
  prompt_tokens_details?: { cached_tokens?: number } | null
  /** Anthropic-shaped usage, kept for `/anthropic/v1` style endpoints. */
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  input_tokens?: number
  completion_tokens_details?: { reasoning_tokens?: number } | null
}

interface Chunk {
  choices?: ChunkChoice[]
  usage?: ChunkUsage | null
}

interface StreamState {
  content: string
  reasoning: string
  tools: Map<number, { id: string; name: string; args: string }>
  usage: Usage
  finishReason: string | null
}

/** Fresh accumulator for one completion. */
export function createStreamState(): StreamState {
  return {
    content: '',
    reasoning: '',
    tools: new Map(),
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    finishReason: null,
  }
}

/** Fold one decoded chunk into the state, returning UI events for this chunk. */
export function applyChunk(state: StreamState, chunk: Chunk): StreamEvent[] {
  const events: StreamEvent[] = []
  const choice = chunk.choices?.[0]
  if (choice?.delta?.content !== undefined && choice.delta.content !== null) {
    state.content += choice.delta.content
    events.push({ type: 'text-delta', text: choice.delta.content })
  }
  if (choice?.delta?.reasoning_content !== undefined && choice.delta.reasoning_content !== null) {
    state.reasoning += choice.delta.reasoning_content
    events.push({ type: 'reasoning-delta', text: choice.delta.reasoning_content })
  }
  for (const delta of choice?.delta?.tool_calls ?? []) {
    const index = delta.index ?? 0
    const slot = state.tools.get(index) ?? { id: '', name: '', args: '' }
    if (delta.id !== undefined) slot.id = delta.id
    if (delta.function?.name !== undefined) slot.name = delta.function.name
    if (delta.function?.arguments !== undefined) slot.args += delta.function.arguments
    state.tools.set(index, slot)
  }
  if (choice?.finish_reason !== undefined && choice.finish_reason !== null) {
    state.finishReason = choice.finish_reason
  }
  if (chunk.usage !== undefined && chunk.usage !== null) {
    const wire = chunk.usage
    const cacheRead = wire.prompt_cache_hit_tokens ?? wire.prompt_tokens_details?.cached_tokens ?? wire.cache_read_input_tokens
    const cacheWrite = wire.cache_creation_input_tokens
    // Anthropic-style payloads report uncached input separately; DeepSeek and
    // OpenAI already fold the cache reads into `prompt_tokens`.
    const promptTokens = wire.prompt_tokens ?? (wire.input_tokens ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
    const completionTokens = wire.completion_tokens ?? 0
    state.usage = {
      promptTokens,
      completionTokens,
      totalTokens: wire.total_tokens ?? promptTokens + completionTokens,
      ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
      ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
      ...(wire.completion_tokens_details?.reasoning_tokens === undefined
        ? {}
        : { reasoningTokens: wire.completion_tokens_details.reasoning_tokens }),
    }
  }
  return events
}

/** Assemble the final provider result, including any partially-streamed tools. */
export function finalizeStream(state: StreamState): ProviderResult {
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
    finishReason: state.finishReason,
  }
}
