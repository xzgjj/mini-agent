/**
 * The agent loop: model step → tool calls → tool results → model step.
 *
 * One turn has a hard watchdog (DSH: 1_200_000 ms). Tool failures are fed back
 * to the model as tool results instead of killing the turn; transport/auth
 * failures abort the turn and surface through `RuntimeError`.
 */
import { TURN_TIMEOUT_MS } from '../contract.ts'
import { RuntimeError, isRuntimeError } from './errors.ts'
import { executeTool } from './tools.ts'
import type { ToolRuntime } from './tool-runtime.ts'
import type {
  ChatMessage,
  ProviderResult,
  StreamEvent,
  ToolCall,
  ToolContext,
  ToolSchema,
  Usage,
} from './types.ts'
import type { OpenAIProvider } from './provider.ts'

export type LoopEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'step'; step: number }
  | { type: 'tool-start'; call: ToolCall }
  | { type: 'tool-end'; call: ToolCall; content: string; isError: boolean }
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; result: ProviderResult }

interface LoopOptions {
  provider: OpenAIProvider
  messages: ChatMessage[]
  /** A fixed list, or a provider re-read every step (plan approval changes it mid-turn). */
  tools?: readonly ToolSchema[] | (() => readonly ToolSchema[])
  /** Unified dispatch; absent keeps the legacy built-in switch for bridge callers. */
  toolRuntime?: ToolRuntime
  toolContext: ToolContext
  signal?: AbortSignal
  timeoutMs?: number
  /** Hard cap on model steps in one turn. */
  maxSteps?: number
  /** Consecutive identical tool calls tolerated before aborting the turn. */
  repeatLimit?: number
  onEvent?: (event: LoopEvent) => void
}

const DEFAULT_MAX_STEPS = 64
const DEFAULT_REPEAT_LIMIT = 5

interface LoopResult {
  messages: ChatMessage[]
  text: string
  steps: number
  toolCalls: number
  usage: Usage
}

/** Run one user turn to completion, mutating `messages` in place. */
export async function runLoop(options: LoopOptions): Promise<LoopResult> {
  const controller = new AbortController()
  const timeoutMs = options.timeoutMs ?? TURN_TIMEOUT_MS
  const timer = setTimeout(() => {
    controller.abort(new RuntimeError('TIMEOUT', `turn exceeded ${String(timeoutMs)} ms`))
  }, timeoutMs)
  const onAbort = (): void => controller.abort(new RuntimeError('CANCELED', 'canceled'))
  options.signal?.addEventListener('abort', onAbort, { once: true })

  const usage: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  let text = ''
  let steps = 0
  let toolCalls = 0
  let lastCallKey = ''
  let repeated = 0
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS
  const repeatLimit = options.repeatLimit ?? DEFAULT_REPEAT_LIMIT

  try {
    for (;;) {
      if (steps >= maxSteps) throw new RuntimeError('TOOL', `step limit ${String(maxSteps)} exceeded`)
      steps += 1
      options.onEvent?.({ type: 'step', step: steps })
      const result = await options.provider.stream(
        options.messages,
        resolveTools(options.tools),
        {
          onEvent: (event: StreamEvent) => {
            if (event.type === 'text-delta' || event.type === 'reasoning-delta') options.onEvent?.(event)
          },
        },
        controller.signal,
      )
      accumulate(usage, result.usage)
      text += result.content
      options.messages.push({
        role: 'assistant',
        content: result.content === '' ? null : result.content,
        ...(result.toolCalls.length === 0 ? {} : { toolCalls: result.toolCalls }),
        // DeepSeek requires reasoning_content only when this turn carries tool calls.
        ...(result.toolCalls.length === 0 || result.reasoning === ''
          ? {}
          : { reasoningContent: result.reasoning }),
      })

      if (result.toolCalls.length === 0) {
        options.onEvent?.({ type: 'usage', usage })
        options.onEvent?.({ type: 'done', result })
        if (result.content.trim() === '') throw new RuntimeError('EMPTY', 'model returned an empty reply')
        return { messages: options.messages, text, steps, toolCalls, usage }
      }

      for (const call of result.toolCalls) {
        toolCalls += 1
        const key = `${call.name}\u0000${call.arguments}`
        if (key === lastCallKey) repeated += 1
        else {
          lastCallKey = key
          repeated = 1
        }
        if (repeated >= repeatLimit) {
          throw new RuntimeError('TOOL', `repeated identical tool call ${String(call.name)} ${String(repeatLimit)} times`)
        }
        options.onEvent?.({ type: 'tool-start', call })
        const execution = repeated > 1
          ? { content: 'ERROR LOOP: repeated identical tool call; change strategy or arguments', isError: true }
          : await runTool(call, { ...options.toolContext, signal: controller.signal }, options.toolRuntime)
        options.onEvent?.({ type: 'tool-end', call, content: execution.content, isError: execution.isError })
        options.messages.push({ role: 'tool', content: execution.content, toolCallId: call.id })
      }
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

/** Re-read the tool list every step, so a mid-turn mode switch takes effect. */
function resolveTools(tools: LoopOptions['tools']): readonly ToolSchema[] {
  if (typeof tools === 'function') return tools()
  return tools ?? []
}

/** Execute one call, converting failures into tool results the model can read. */
async function runTool(call: ToolCall, context: ToolContext, runtime?: ToolRuntime): Promise<{ content: string; isError: boolean }> {
  try {
    return runtime === undefined
      ? await executeTool(call.name, call.arguments, context)
      : await runtime.execute(call, context)
  } catch (error) {
    if (!isRuntimeError(error)) throw error
    return { content: `ERROR ${error.code}: ${error.message}`, isError: true }
  }
}

function accumulate(total: Usage, delta: Usage): void {
  total.promptTokens += delta.promptTokens
  total.completionTokens += delta.completionTokens
  total.totalTokens += delta.totalTokens
}
