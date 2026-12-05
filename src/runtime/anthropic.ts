/**
 * Anthropic Messages provider (`POST /v1/messages`, SSE in).
 *
 * Wire differences from the OpenAI route: `system` is top-level, content is a
 * block array, tool results are user blocks, and the stream is a sequence of
 * typed events instead of `choices[].delta`. The public surface stays the same
 * as `OpenAIProvider.stream` so the loop, TUI and RPC never branch on protocol.
 */
import { RuntimeError, isRuntimeError } from './errors.ts'
import { applyAnthropicEvent, createAnthropicState, finalizeAnthropic, parseSseLine } from './anthropic-sse.ts'
import type { ChatMessage, ContentBlock, ProviderConfig, ProviderResult, StreamCallbacks, ToolSchema } from './types.ts'
import { textOf } from './types.ts'

/** Upstream silence budget; same as the OpenAI route (DSH stream-idle watchdog). */
const STREAM_IDLE_TIMEOUT_MS = 300_000

/** Error bodies are read only for the message; cap keeps stderr readable. */
const ERROR_BODY_LIMIT = 4096

/** Anthropic requires an explicit output cap; this matches the OpenAI fallback. */
const DEFAULT_MAX_TOKENS = 4096

interface TextBlock {
  type: 'text'
  text: string
}

interface ImageBlock {
  type: 'image'
  source: { type: 'base64'; media_type: string; data: string } | { type: 'file'; file_id: string }
}

interface ToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input: unknown
}

interface ToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content: string | Array<TextBlock | ImageBlock>
}

type WireBlock = TextBlock | ImageBlock | ToolUseBlock | ToolResultBlock

interface WireMessage {
  role: 'user' | 'assistant'
  content: WireBlock[]
}

/** Provider calls one model step; the loop owns tool execution and history. */
export class AnthropicProvider {
  readonly config: ProviderConfig
  readonly idleTimeoutMs: number
  readonly fetchImpl: typeof fetch

  constructor(config: ProviderConfig, options: { idleTimeoutMs?: number; fetchImpl?: typeof fetch } = {}) {
    this.config = config
    this.idleTimeoutMs = options.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  /** POST one message and stream it into `callbacks`. */
  async stream(
    messages: readonly ChatMessage[],
    tools: readonly ToolSchema[],
    callbacks: StreamCallbacks = {},
    signal?: AbortSignal,
  ): Promise<ProviderResult> {
    if (signal?.aborted === true) throw new RuntimeError('CANCELED', 'canceled before request')
    const controller = new AbortController()
    const onAbort = (): void => controller.abort(new RuntimeError('CANCELED', 'canceled'))
    signal?.addEventListener('abort', onAbort, { once: true })
    let timer: NodeJS.Timeout | undefined
    const arm = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        controller.abort(new RuntimeError('TIMEOUT', `no bytes for ${String(this.idleTimeoutMs)} ms`))
      }, this.idleTimeoutMs)
    }
    arm()

    try {
      const response = await this.fetchImpl(this.endpoint(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.config.apiKey,
          'anthropic-version': '2023-06-01',
          accept: 'text/event-stream',
          ...this.config.headers,
        },
        body: JSON.stringify(this.body(messages, tools)),
        signal: controller.signal,
      })
      if (!response.ok) throw await this.httpError(response)

      const state = createAnthropicState()
      const decoder = new TextDecoder()
      let buffer = ''
      const reader = response.body?.getReader()
      if (reader === undefined) throw new RuntimeError('PROVIDER', 'upstream returned no body')

      /** Fold one raw SSE line; returns normally for keep-alives and event names. */
      const consume = (line: string): void => {
        const field = parseSseLine(line.replace(/\r$/, ''))
        if (field?.field !== 'data') return
        if (field.value === '' || field.value === '[DONE]') return
        let payload: Parameters<typeof applyAnthropicEvent>[1]
        try {
          payload = JSON.parse(field.value) as Parameters<typeof applyAnthropicEvent>[1]
        } catch {
          throw new RuntimeError('PROVIDER', `malformed SSE payload: ${field.value.slice(0, 200)}`)
        }
        const applied = applyAnthropicEvent(state, payload)
        for (const event of applied.events) callbacks.onEvent?.(event)
        if (applied.error !== null) throw new RuntimeError('PROVIDER', applied.error)
      }

      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        arm()
        callbacks.onActivity?.()
        buffer += decoder.decode(value, { stream: true })
        let newline = buffer.indexOf('\n')
        while (newline !== -1) {
          consume(buffer.slice(0, newline))
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf('\n')
        }
      }
      // 末尾可能没有换行：最后一帧不能因为缺 \n 就被丢掉。
      if (buffer.trim() !== '') consume(buffer)
      return finalizeAnthropic(state)
    } catch (error) {
      if (isRuntimeError(error)) throw error
      if (wasAborted(signal)) throw new RuntimeError('CANCELED', 'canceled', error)
      const reason = controller.signal.reason
      if (isRuntimeError(reason)) throw reason
      throw new RuntimeError('TRANSPORT', `request failed: ${error instanceof Error ? error.message : String(error)}`, error)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /** `/v1/messages`, accepting base URLs with or without `/v1`. */
  private endpoint(): string {
    const base = this.config.baseUrl.replace(/\/+$/, '')
    return base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
  }

  /** Request body; `system` is lifted out and tool calls become blocks. */
  private body(messages: readonly ChatMessage[], tools: readonly ToolSchema[]): Record<string, unknown> {
    const system: string[] = []
    const wire: WireMessage[] = []
    for (const message of messages) {
      if (message.role === 'system') {
        const systemText = textOf(message.content)
        if (systemText !== '') system.push(systemText)
        continue
      }
      const blocks = toBlocks(message)
      if (blocks.length === 0) continue
      const last = wire[wire.length - 1]
      if (last !== undefined && last.role === toRole(message)) last.content.push(...blocks)
      else wire.push({ role: toRole(message), content: blocks })
    }
    return {
      model: this.config.model,
      max_tokens: this.config.maxTokens ?? DEFAULT_MAX_TOKENS,
      stream: true,
      ...(system.length === 0 ? {} : { system: system.join('\n\n') }),
      messages: wire,
      ...(tools.length === 0 ? {} : { tools: tools.map(toWireTool) }),
    }
  }

  /** Map HTTP failures onto the small runtime vocabulary. */
  private async httpError(response: Response): Promise<RuntimeError> {
    const body = (await response.text().catch(() => '')).slice(0, ERROR_BODY_LIMIT)
    const detail = body === '' ? response.statusText : body
    if (response.status === 401 || response.status === 403) return new RuntimeError('AUTH', `HTTP ${String(response.status)}: ${detail}`)
    if (response.status === 400 && /context|token|too long|maximum|prompt is too long/i.test(body)) {
      return new RuntimeError('CONTEXT', `HTTP 400: ${detail}`)
    }
    return new RuntimeError('PROVIDER', `HTTP ${String(response.status)}: ${detail}`)
  }
}

/** Chat role → Anthropic role; tool results ride user turns. */
function toRole(message: ChatMessage): 'user' | 'assistant' {
  return message.role === 'assistant' ? 'assistant' : 'user'
}

/** One history row → content blocks (text, image, tool_use, tool_result). */
function toBlocks(message: ChatMessage): WireBlock[] {
  if (message.role === 'tool') return toolResultBlocks(message)
  const blocks: WireBlock[] = []
  blocks.push(...toContentBlocks(message.content ?? ''))
  for (const call of message.toolCalls ?? []) blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: parseArguments(call.arguments) })
  return blocks
}

/** A tool message carries either text or blocks; empty either way emits nothing. */
function toolResultBlocks(message: ChatMessage): WireBlock[] {
  const content = message.content ?? ''
  if (content === '') return []
  const id = message.toolCallId ?? ''
  if (typeof content === 'string') return [{ type: 'tool_result', tool_use_id: id, content }]
  const blocks = toContentBlocks(content)
  return blocks.length === 0 ? [] : [{ type: 'tool_result', tool_use_id: id, content: blocks }]
}

/**
 * Our blocks → Anthropic blocks.
 *
 * Base64 stays bare (`data` has no `data:` prefix and no newlines); the file
 * form is only used when the caller already uploaded through the Files API.
 */
function toContentBlocks(content: ChatMessage['content']): Array<TextBlock | ImageBlock> {
  if (content === null) return []
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }]
  const blocks: Array<TextBlock | ImageBlock> = []
  for (const block of content as readonly ContentBlock[]) {
    if (block.type === 'text') {
      blocks.push({ type: 'text', text: block.text })
    } else if (block.source.type === 'base64') {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: block.source.mediaType, data: block.source.data } })
    } else {
      blocks.push({ type: 'image', source: { type: 'file', file_id: block.source.fileId } })
    }
  }
  return blocks
}

/** Tool arguments arrive as a JSON string; a broken one must not kill the turn. */
function parseArguments(raw: string): unknown {
  if (raw.trim() === '') return {}
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return {}
  }
}

/** Our tool schema → Anthropic's `{name, description, input_schema}`. */
function toWireTool(tool: ToolSchema): Record<string, unknown> {
  return {
    name: tool.function.name,
    description: tool.function.description,
    input_schema: tool.function.parameters,
  }
}

/** Live abort probe; keeps the post-await check from being flow-narrowed away. */
function wasAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}
