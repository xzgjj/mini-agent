import type { RetryPolicy } from './retry.ts'
import { MAX_TOKENS as RUNTIME_MAX_TOKENS, TURN_TIMEOUT_MS as RUNTIME_TURN_TIMEOUT_MS } from './runtime/limits.ts'

/**
 * Structural contract between this bridge and the DeepSeek Harness.
 *
 * Deliberately structural (duck-typed) rather than imported: the bridge must
 * load in a Host that only exposes `ctx.agents`, and in tests that inject a
 * fake. Nothing here describes tools, SSE or the workbench.
 */

/** One scoped agent context handed to `setup`. */
export interface AgentSetupContext {
  systemPrompt: {
    section(section: { name: string; order: number; text: string }): () => void
  }
  on(event: 'session/event', listener: (session: unknown, event: unknown) => void): () => void
  on(event: 'agent/error', listener: (payload: AgentErrorPayload) => void): () => void
}

/** Payload of the Harness `agent/error` notification. */
export interface AgentErrorPayload {
  agent?: unknown
  turn?: number
  step?: number
  error?: unknown
}

/** Handle returned by `ctx.agents.create` / `ctx.agents.resume`. */
export interface AgentHandleLike {
  agent: AgentLike
  dispose(): Promise<void>
}

/** Subset of the Harness agent used by this bridge. */
export interface AgentLike {
  followup(message: AgentMessageLike): void
  inject(message: AgentMessageLike): void
  cancel(cause: { kind: 'user' }): void
  whenIdle(): Promise<void>
  readonly status: string
}

/** A user-role message accepted by the agent inbox. */
export interface AgentMessageLike {
  id: string
  role: 'user'
  content: Array<{ type: 'text'; text: string }>
  source: { kind: 'user' } | { kind: 'plugin'; plugin: string }
}

/** Structural view of `ctx.agents`. */
export interface AgentFactoryLike {
  create(options: {
    sessionId: string
    meta?: { cwd?: string }
    agentOptions?: { provider?: string; model?: string; maxTokens?: number }
    setup?: (ctx: AgentSetupContext) => void
  }): Promise<AgentHandleLike>
  resume(options: {
    resumeSessionId: string
    agentOptions?: { provider?: string; model?: string; maxTokens?: number }
    setup?: (ctx: AgentSetupContext) => void
  }): Promise<AgentHandleLike>
  /** Optional: release a live handle without disposing the whole service. */
  dispose?(handle: AgentHandleLike): Promise<void>
}

/** Per-turn output budget, same as the workbench. */
export const MAX_TOKENS = RUNTIME_MAX_TOKENS

/**
 * Turn watchdog. Copied from `dsh-rea` (`TURN_TIMEOUT_MS`): a silent tool must
 * not pin a conversation for longer than a real long analysis can take.
 */
export const TURN_TIMEOUT_MS = RUNTIME_TURN_TIMEOUT_MS

/** Prompt injected as one system-prompt section, order 90. */
export const SYSTEM_PROMPT = [
  '你是一个最小 Agent，用简体中文回答。',
  '优先调用当前已提供的工具；不要声称执行了未实际调用的工具。',
  '不要复述内部草稿；不确定时直接说明，并给出下一步可验证的动作。',
  '遇到「字面要求没覆盖、且会影响结果」的岔路时，先用 ask_user_question 向用户提问，不要自行猜测，也不要直接动手。',
  '提问要短：一次说清在决定什么；能给出选项就给 2–4 个，推荐项放第一位并在标签末尾加“(Recommended)”。',
  '用户跳过的问题按空答案处理，不要重复追问同一件事。',
].join('\n')

/** One turn request. */
export interface RunInput {
  conversationId: string
  message: string
  /** Absolute working directory for a newly created session. */
  cwd?: string
  model?: { provider: string; model: string }
  onDelta?: (text: string) => void
  signal?: AbortSignal
  /** Watchdog bound for this turn; tests shorten it, production uses 20 min. */
  turnTimeoutMs?: number
  /** Override the session-open retry policy; defaults to the Harness numbers. */
  retryPolicy?: RetryPolicy
}

/** Token accounting returned with every successful turn. */
export interface RunUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  totalTokens: number
  contextWindow: number
  contextPercent: number
}

/** One turn result. */
export interface RunOutput {
  reply: string
  steps: number
  toolCalls: number
  usage: RunUsage
  durationMs: number
  tokensPerSecond: number
  /** Provider retries the Harness performed inside this turn. */
  retries: number
  /** `ask_user_question` calls the model made in this turn (trigger visibility). */
  questionsAsked: number
  /** Event types this build did not understand; should normally stay 0. */
  unknownEvents: number
  /** Which signal closed the turn: the durable boundary or the idle fallback. */
  completion: 'turn-end' | 'idle'
}
