/**
 * Runtime types shared by provider, loop, tools, store and CLI.
 * Wire format is OpenAI-compatible: one message shape, one tool shape.
 */
export type ChatRole = 'system' | 'user' | 'assistant' | 'tool'

export interface ToolCall {
  id: string
  name: string
  /** Raw JSON string as streamed by the provider; parsed at execution time. */
  arguments: string
}

export interface ChatMessage {
  role: ChatRole
  /** `null` is legal for an assistant message that only carries tool calls. */
  content: string | null
  toolCalls?: ToolCall[]
  toolCallId?: string
  /** DeepSeek V4 requires this back on tool-call assistant turns only. */
  reasoningContent?: string
}

export interface ToolSchema {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface Usage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** Prompt tokens served from the provider cache (billed cheaper). */
  cacheReadTokens?: number
  /** Prompt tokens written into the cache (Anthropic-style providers). */
  cacheWriteTokens?: number
  /** Reasoning tokens, when the provider reports them separately. */
  reasoningTokens?: number
}

export interface ProviderConfig {
  /** Provider route, used only for wire-specific options such as reasoning. */
  provider?: string
  /** Wire protocol; omitted keeps the OpenAI-compatible route. */
  api?: 'openai-completions' | 'anthropic-messages'
  baseUrl: string
  apiKey: string
  model: string
  /** Per-request output cap; omitted keeps the adapter's 4096 fallback. */
  maxTokens?: number
  reasoningEffort?: 'off' | 'high' | 'max'
  /** Extra request headers, e.g. an organization id. */
  headers?: Record<string, string>
}

export interface ProviderResult {
  content: string
  reasoning: string
  toolCalls: ToolCall[]
  usage: Usage
  finishReason: string | null
}

/** Streaming events surfaced to the TUI/RPC layer. */
export type StreamEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'tool-call'; call: ToolCall }

export interface StreamCallbacks {
  onEvent?: (event: StreamEvent) => void
  /** Called whenever the upstream connection produced bytes (idle timer reset). */
  onActivity?: () => void
}

export interface ToolContext {
  cwd: string
  permission: PermissionMode
  /** Abort signal for long-running tools (web/MCP); absent means no external cancel. */
  signal?: AbortSignal
  /** Extra roots `read` may open (spill files); write/edit/bash stay in `cwd`. */
  readRoots?: readonly string[]
  /** Approval hook; absent means non-interactive and write tools are denied. */
  confirm?: (request: PermissionRequest) => Promise<boolean>
  /** Plan approval hook (`exit_plan_mode`); absent means non-interactive. */
  approvePlan?: (plan: string) => Promise<PlanApproval>
  /** Session task list; absent means the in-memory direct-tool path has none. */
  todos?: TodoState
}

/** Mutable task list shared by the loop and the `todo_write` tool. */
export interface TodoState {
  readonly items: readonly TodoItem[]
  replace(items: readonly TodoItem[]): Promise<void>
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface TodoItem {
  content: string
  status: TodoStatus
}

/** Outcome of presenting a plan; `feedback` rides back to the model on rejection. */
export interface PlanApproval {
  approved: boolean
  feedback?: string
}

/**
 * Permission modes, aligned with Claude Code's four-mode model:
 * `ask` (default/manual), `acceptEdits`, `plan` (read-only), `allow`
 * (bypassPermissions). `deny` is the legacy read-only alias kept for the
 * pre-0.5 CLI contract and is normalized to `plan` on load.
 */
export type PermissionMode = 'ask' | 'acceptEdits' | 'plan' | 'allow' | 'deny'

export interface PermissionRequest {
  tool: string
  summary: string
  detail?: string
}

export interface ToolExecution {
  content: string
  isError: boolean
}
