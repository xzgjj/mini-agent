/**
 * OpenAI-compatible streaming provider (DeepSeek, OpenAI, and any `/v1` clone).
 * One POST per step, SSE in, assembled chunks out. No SDK, only `fetch`.
 */
import { RuntimeError, isRuntimeError } from './errors.ts'
import { applyChunk, createStreamState, finalizeStream, parseDataLine } from './sse.ts'
import type { ChatMessage, ContentBlock, ProviderConfig, ProviderResult, StreamCallbacks, ToolSchema } from './types.ts'
import { textOf } from './types.ts'
import { MAX_TOKENS } from './limits.ts'

/** Upstream silence budget. Source: DSH stream-idle watchdog (300_000 ms). */
const STREAM_IDLE_TIMEOUT_MS = 300_000

/** Error bodies are read only for the message; cap keeps stderr readable. */
const ERROR_BODY_LIMIT = 4096

/**
 * Base URL → `chat/completions` endpoint.
 *
 * Provider presets carry their own version segment (`/v1`, `.../v4`, `/openai`),
 * so only a bare host gets `/v1` appended — otherwise Gemini's
 * `.../v1beta/openai` or Z.AI's `.../paas/v4` would end up with a second `/v1`.
 */
export function chatEndpoint(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  return /\/(?:v\d+|openai)$/u.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`
}

interface WireMessage {
  role: string
  content: string | WireContentBlock[] | null
  reasoning_content?: string
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
  tool_call_id?: string
}

/** OpenAI-compatible block form; images carry a `data:` URL. */
type WireContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail: 'auto' } }

/** Provider calls one model step; the loop owns tool execution and history. */
export class OpenAIProvider {
  readonly config: ProviderConfig
  readonly idleTimeoutMs: number
  readonly fetchImpl: typeof fetch

  constructor(config: ProviderConfig, options: { idleTimeoutMs?: number; fetchImpl?: typeof fetch } = {}) {
    this.config = config
    this.idleTimeoutMs = options.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  /** POST one completion and stream it into `callbacks`. */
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
          authorization: `Bearer ${this.config.apiKey}`,
          accept: 'text/event-stream',
          ...this.config.headers,
        },
        body: JSON.stringify(this.body(messages, tools)),
        signal: controller.signal,
      })
      if (!response.ok) throw await this.httpError(response)

      const state = createStreamState()
      const decoder = new TextDecoder()
      let buffer = ''
      const reader = response.body?.getReader()
      if (reader === undefined) throw new RuntimeError('PROVIDER', 'upstream returned no body')

      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        arm()
        callbacks.onActivity?.()
        buffer += decoder.decode(value, { stream: true })
        let newline = buffer.indexOf('\n')
        while (newline !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, '')
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf('\n')
          if (line === '') continue
          const data = parseDataLine(line)
          if (data === null) continue
          if (data === '[DONE]') return finalizeStream(state)
          let chunk: unknown
          try {
            chunk = JSON.parse(data)
          } catch {
            throw new RuntimeError('PROVIDER', `malformed SSE chunk: ${data.slice(0, 200)}`)
          }
          for (const event of applyChunk(state, chunk as Parameters<typeof applyChunk>[1])) callbacks.onEvent?.(event)
        }
      }
      return finalizeStream(state)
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

  /** `/chat/completions` under whatever base the provider preset already carries. */
  private endpoint(): string {
    return chatEndpoint(this.config.baseUrl)
  }

  /** Request body; only fields this runtime actually understands. */
  private body(messages: readonly ChatMessage[], tools: readonly ToolSchema[]): Record<string, unknown> {
    const reasoning = this.config.provider === 'deepseek' ? this.reasoningFields() : {}
    return {
      model: this.config.model,
      messages: messages.map(toWire),
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: this.config.maxTokens ?? MAX_TOKENS,
      ...reasoning,
      ...(tools.length === 0 ? {} : { tools }),
    }
  }

  /** DSH DeepSeek mapping: max/high use `reasoning_effort`, off disables thinking. */
  private reasoningFields(): Record<string, unknown> {
    const effort = this.config.reasoningEffort ?? 'max'
    if (effort === 'off') return { thinking: { type: 'disabled' } }
    return { reasoning_effort: effort }
  }

  /** Map HTTP failures onto the small runtime vocabulary. */
  private async httpError(response: Response): Promise<RuntimeError> {
    const body = (await response.text().catch(() => '')).slice(0, ERROR_BODY_LIMIT)
    const detail = body === '' ? response.statusText : body
    if (response.status === 401 || response.status === 403) return new RuntimeError('AUTH', `HTTP ${String(response.status)}: ${detail}`)
    if (response.status === 400 && /context|token|too long|maximum/i.test(body)) {
      return new RuntimeError('CONTEXT', `HTTP 400: ${detail}`)
    }
    return new RuntimeError('PROVIDER', `HTTP ${String(response.status)}: ${detail}`)
  }
}

/** Live abort probe; keeps the post-await check from being flow-narrowed away. */
function wasAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

/** ChatMessage → wire message (tool calls are snake_case upstream). */
function toWire(message: ChatMessage): WireMessage {
  const wire: WireMessage = { role: message.role, content: toWireContent(message.content) }
  // Older session rows may carry `toolCalls: null`; treat it as "no calls"
  // instead of crashing the request build with a bare TypeError.
  const calls = Array.isArray(message.toolCalls) ? message.toolCalls : []
  if (calls.length > 0) {
    wire.tool_calls = calls.map(call => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }))
    if (message.reasoningContent !== undefined && message.reasoningContent !== '') {
      wire.reasoning_content = message.reasoningContent
    }
  }
  if (typeof message.toolCallId === 'string') wire.tool_call_id = message.toolCallId
  return wire
}

/**
 * Content blocks → OpenAI's `image_url` form.
 *
 * A `data:` prefix belongs only in `image_url.url`; the source's `data` stays
 * bare base64. Unknown block kinds are skipped, never stringified.
 */
function toWireContent(content: ChatMessage['content']): string | WireContentBlock[] | null {
  if (content === null || typeof content === 'string') return content
  const blocks: WireContentBlock[] = []
  for (const block of content as readonly ContentBlock[]) {
    if (block.type === 'text') {
      blocks.push({ type: 'text', text: block.text })
      continue
    }
    if (block.source.type === 'base64') {
      blocks.push({ type: 'image_url', image_url: { url: `data:${block.source.mediaType};base64,${block.source.data}`, detail: 'auto' } })
    } else {
      blocks.push({ type: 'text', text: `[image file ${block.source.fileId}]` })
    }
  }
  // Some gateways reject an empty block array; a single text block is equivalent.
  return blocks.length === 0 ? textOf(content) : blocks
}
