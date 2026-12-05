/**
 * Tool-result spill: keep the transcript small by moving oversized output to a
 * file and leaving a short, retrievable preview in the tool message.
 *
 * The policy is token-based (not byte-based) because the context window is
 * token-based. `read` is exempt: spilling a file read would force another read
 * to read the preview of the read. A failed save never turns a successful tool
 * into an error — the original inline body is kept instead.
 */
import { estimateTokens } from './compact.ts'
import { takeEnd, takeStart } from './prune.ts'
import type { ToolExecution } from './types.ts'

export interface SpillSaveInput {
  content: string
  toolName: string
  sessionId?: string
}

export interface SpillSaveResult {
  locator: string
  bytes: number
}

/** Storage seam; the policy never learns the directory layout. */
export interface SpillStore {
  readonly readRoots: readonly string[]
  saveText(input: SpillSaveInput): Promise<SpillSaveResult>
}

export interface SpillPolicyOptions {
  store: SpillStore
  toolName: string
  sessionId?: string
  maxInlineTokens?: number
  onWarn?: (message: string) => void
}

export const DEFAULT_MAX_INLINE_TOKENS = 12_500
const PREVIEW_MARKER = '\n\n[... middle omitted; read the full output file ...]\n\n'

/**
 * Apply the spill policy to one finished tool result.
 *
 * @returns the original execution when it fits, is an error, is `read`, or the
 *          save failed; otherwise a preview plus the absolute locator.
 */
export async function applySpill(execution: ToolExecution, options: SpillPolicyOptions): Promise<ToolExecution> {
  if (execution.isError || options.toolName === 'read') return execution
  const budget = options.maxInlineTokens ?? DEFAULT_MAX_INLINE_TOKENS
  if (estimateTokens(execution.content) <= budget) return execution

  try {
    const saved = await options.store.saveText({
      content: execution.content,
      toolName: options.toolName,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    })
    const notice = `[spilled: ${String(saved.bytes)} bytes omitted; full output: ${saved.locator}]\nUse read with offset/limit, or bash grep this path.`
    const previewBudget = budget - estimateTokens(notice) - estimateTokens(PREVIEW_MARKER) - 8
    if (previewBudget <= 0) return { content: notice, isError: false }
    const half = Math.floor(previewBudget / 2)
    const head = takeStart(execution.content, half)
    const tail = takeEnd(execution.content, previewBudget - half)
    return { content: `${notice}\n${head}${PREVIEW_MARKER}${tail}`, isError: false }
  } catch (error) {
    options.onWarn?.(`spill failed for ${options.toolName}: ${error instanceof Error ? error.message : String(error)}`)
    return execution
  }
}
