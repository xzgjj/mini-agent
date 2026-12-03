/**
 * 通用（无工具）Agent：dsh-rea 的 Harness 版本之外的最小对照实现。
 *
 * 这里刻意不包含工具调用、工具卡片、SSE 事件或 REA/MCP 概念：
 * - 输入：system 提示 + 历史消息 + 本轮用户消息，按字符预算裁剪历史；
 * - 注意力设置：`historyChars` / `maxTurns` 控制保留多少历史，`maxContextChars`
 *   是硬上限；`maxOutputTokens`、`temperature`、`model` 与 `timeoutMs` 交给
 *   模型端口（与主桥的 `MAX_TOKENS`、20 分钟看门狗同值）。
 * - 输出：一段文本（可流式回调）与用量；错误以 `AgentError` 统一抛出。
 *
 * 需要工具循环时请用 dsh-rea 的 Harness 装配（`src/host/agent.ts`），不要把工具语义
 * 塞进这个通用版本。
 */

/** One chat message the port understands. */
export interface GenericMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/** Token accounting reported by a port, when it has one. */
export interface ModelUsage {
  inputTokens?: number
  outputTokens?: number
}

/** A model reply: text plus optional usage. */
export interface ModelReply {
  text: string
  usage?: ModelUsage
  /** Provider route label, for logs only. */
  model?: string
}

/** Provider route, the same shape as the bridge contract (`provider/model`). */
export interface ModelRoute {
  provider: string
  model: string
}

/** What the agent hands to the port for one turn. */
export interface ModelRequest {
  system: string
  messages: GenericMessage[]
  maxOutputTokens: number
  temperature: number
  /** Optional provider route, passed through untouched. */
  model?: ModelRoute
  signal?: AbortSignal
}

/** Provider-neutral model port. No tool calls: the port resolves everything. */
export interface ModelPort {
  complete(request: ModelRequest, onDelta?: (text: string) => void): Promise<ModelReply>
}

/** Knobs for context and generation. */
export interface AgentSettings {
  /** System prompt; counted against the context budget. */
  system: string
  /** Hard cap for system + history + user message, in characters. */
  maxContextChars: number
  /** Budget for history alone; newest messages win. */
  historyChars: number
  /** Maximum retained history messages (user + assistant pairs). */
  maxTurns: number
  /** Generation budget handed to the port. */
  maxOutputTokens: number
  /** Sampling temperature handed to the port. */
  temperature: number
  /** Optional provider route, passed through to the port. */
  model?: ModelRoute
  /** Watchdog for one model call; `0` disables it. */
  timeoutMs: number
}

/** Machine-readable failure codes. */
export type AgentErrorCode =
  | 'INVALID_REQUEST'
  | 'CONTEXT_OVERFLOW'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'MODEL_ERROR'

/** Unified error exit for the generic agent. */
export class AgentError extends Error {
  readonly code: AgentErrorCode
  readonly cause?: unknown

  constructor(code: AgentErrorCode, message: string, cause?: unknown) {
    super(message)
    this.name = 'AgentError'
    this.code = code
    if (cause !== undefined) this.cause = cause
  }
}

/** Output budget, synchronized with the bridge `MAX_TOKENS`. */
export const MAX_OUTPUT_TOKENS = 4096

/** Model-call watchdog, synchronized with the bridge turn watchdog. */
export const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000

/** Default settings, aligned with the bridge where the generic surface allows it. */
export const DEFAULT_SETTINGS: AgentSettings = {
  system: [
    '你是一个最小 Agent，用简体中文回答。',
    '回答简洁、准确；不要复述内部草稿。',
    '不确定时直接说明，并给出下一步可验证的动作。',
    '不要声称执行了未实际调用的工具。',
  ].join('\n'),
  maxContextChars: 12_000,
  historyChars: 8_000,
  maxTurns: 8,
  maxOutputTokens: MAX_OUTPUT_TOKENS,
  temperature: 0.3,
  timeoutMs: DEFAULT_TIMEOUT_MS,
}

/** Result of one turn. */
export interface TurnResult {
  text: string
  usage?: ModelUsage
  /** Characters actually sent (system + history + user). */
  contextChars: number
  /** History messages dropped to fit the budget. */
  droppedMessages: number
}

/**
 * Multi-turn agent without tools.
 *
 * History is kept in memory only; persistence is the caller's concern. A turn
 * fails atomically: on error or abort the history is untouched, so the next
 * call sees exactly the messages that succeeded before.
 */
export class GenericAgent {
  private readonly port: ModelPort
  private readonly settings: AgentSettings
  private history: GenericMessage[] = []

  constructor(port: ModelPort, settings: Partial<AgentSettings> = {}) {
    this.port = port
    this.settings = { ...DEFAULT_SETTINGS, ...settings }
    if (this.settings.maxContextChars <= 0) {
      throw new AgentError('INVALID_REQUEST', 'maxContextChars must be positive')
    }
    if (this.settings.historyChars > this.settings.maxContextChars) {
      throw new AgentError('INVALID_REQUEST', 'historyChars must not exceed maxContextChars')
    }
    if (!Number.isInteger(this.settings.maxOutputTokens) || this.settings.maxOutputTokens <= 0) {
      throw new AgentError('INVALID_REQUEST', 'maxOutputTokens must be a positive integer')
    }
    if (!Number.isFinite(this.settings.timeoutMs) || this.settings.timeoutMs < 0) {
      throw new AgentError('INVALID_REQUEST', 'timeoutMs must be zero or a positive number')
    }
    const route = this.settings.model
    if (route !== undefined) {
      const provider = route.provider.trim()
      const model = route.model.trim()
      if (provider === '' || model === '') {
        throw new AgentError('INVALID_REQUEST', 'model route needs a provider and a model')
      }
      this.settings = { ...this.settings, model: { provider, model } }
    }
  }

  /** Current history, oldest first (read-only copy). */
  messages(): GenericMessage[] {
    return this.history.map(message => ({ ...message }))
  }

  /** Drop all history. */
  reset(): void {
    this.history = []
  }

  /**
   * Run one turn.
   *
   * @param input - user message, already trimmed by the caller.
   * @param options - abort signal and a text-only streaming callback.
   * @returns the answer plus what the context looked like.
   * @throws AgentError `INVALID_REQUEST` for empty input, `CONTEXT_OVERFLOW` when
   *   the system prompt and input alone do not fit, `ABORTED` when the signal
   *   fires, `TIMEOUT` when the call watchdog expires, `MODEL_ERROR` when the
   *   port rejects.
   */
  async send(
    input: string,
    options: { signal?: AbortSignal; onDelta?: (text: string) => void } = {},
  ): Promise<TurnResult> {
    const text = input.trim()
    if (text === '') throw new AgentError('INVALID_REQUEST', 'input must not be empty')
    if (options.signal?.aborted === true) throw new AgentError('ABORTED', 'the turn was aborted before it started')

    const fixed = this.settings.system.length + text.length
    if (fixed > this.settings.maxContextChars) {
      throw new AgentError(
        'CONTEXT_OVERFLOW',
        `system + input use ${String(fixed)} chars, over the ${String(this.settings.maxContextChars)} limit`,
      )
    }

    const trimmed = this.trimHistory(
      Math.min(this.settings.historyChars, this.settings.maxContextChars - fixed),
    )
    const droppedMessages = this.history.length - trimmed.length
    const messages: GenericMessage[] = [...trimmed, { role: 'user', content: text }]
    const contextChars = fixed + trimmed.reduce((total, message) => total + message.content.length, 0)

    const externalSignal = options.signal
    const controller = new AbortController()
    let rejectAborted: ((error: AgentError) => void) | undefined
    const abortDeadline =
      externalSignal === undefined
        ? undefined
        : new Promise<never>((_resolve, reject) => {
            rejectAborted = reject
          })
    const relayAbort = (): void => {
      controller.abort()
      rejectAborted?.(new AgentError('ABORTED', 'the turn was aborted'))
    }
    if (externalSignal !== undefined) {
      externalSignal.addEventListener('abort', relayAbort, { once: true })
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const timeoutMs = this.settings.timeoutMs
    const deadline =
      timeoutMs > 0
        ? new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              timedOut = true
              controller.abort()
              reject(new AgentError('TIMEOUT', `the model call exceeded ${String(timeoutMs)} ms`))
            }, timeoutMs)
          })
        : undefined

    let reply: ModelReply
    try {
      const call = this.port.complete(
        {
          system: this.settings.system,
          messages,
          maxOutputTokens: this.settings.maxOutputTokens,
          temperature: this.settings.temperature,
          ...(this.settings.model === undefined ? {} : { model: { ...this.settings.model } }),
          signal: controller.signal,
        },
        options.onDelta,
      )
      const races: Array<Promise<ModelReply>> = [call]
      if (deadline !== undefined) races.push(deadline)
      if (abortDeadline !== undefined) races.push(abortDeadline)
      reply = races.length === 1 ? await call : await Promise.race(races)
    } catch (error) {
      if (timedOut) {
        throw new AgentError('TIMEOUT', `the model call exceeded ${String(timeoutMs)} ms`, error)
      }
      if (externalSignal?.aborted === true) {
        throw new AgentError('ABORTED', 'the turn was aborted', error)
      }
      throw new AgentError(
        'MODEL_ERROR',
        error instanceof Error ? error.message : String(error),
        error,
      )
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (externalSignal !== undefined) externalSignal.removeEventListener('abort', relayAbort)
    }
    if (externalSignal?.aborted === true) throw new AgentError('ABORTED', 'the turn was aborted')
    const answer = reply.text.trim()
    if (answer === '') throw new AgentError('MODEL_ERROR', 'the model returned no text')

    this.history = [
      ...this.history,
      { role: 'user' as const, content: text },
      { role: 'assistant' as const, content: answer },
    ].slice(-this.settings.maxTurns)

    return {
      text: answer,
      ...(reply.usage === undefined ? {} : { usage: reply.usage }),
      contextChars,
      droppedMessages,
    }
  }

  /** Keep the newest history messages within the char budget. */
  private trimHistory(budget: number): GenericMessage[] {
    const kept: GenericMessage[] = []
    let used = 0
    for (let index = this.history.length - 1; index >= 0; index -= 1) {
      const message = this.history[index]
      if (message === undefined) continue
      const cost = message.content.length
      if (used + cost > budget) break
      kept.unshift({ ...message })
      used += cost
    }
    return kept
  }
}
