/**
 * Usage arithmetic shared by the loop, the session store and the desktop UI.
 *
 * The four buckets are mutually exclusive, which is what DSH folds:
 *
 *     total = uncachedInput + cacheRead + cacheWrite + output
 *
 * `promptTokens` is the provider's total input (DeepSeek already includes its
 * cache hits in it). Anthropic-style providers report the read/write buckets
 * next to `input_tokens`, so the adapters add them back when building Usage.
 * `reasoningTokens` is already part of `completionTokens` and must never be
 * added again.
 */
import type { Usage } from './types.ts'

interface UsageBuckets {
  uncachedInput: number
  cacheRead: number
  cacheWrite: number
  output: number
  /** Sum of the four buckets; equals prompt + completion for well-formed usage. */
  total: number
}

/** Zeroed usage; callers spread it instead of sharing one mutable object. */
export function emptyUsage(): Usage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
}

/** Split a usage record into the four mutually exclusive buckets. */
export function usageBuckets(usage: Usage | undefined): UsageBuckets {
  const cacheRead = Math.max(0, usage?.cacheReadTokens ?? 0)
  const cacheWrite = Math.max(0, usage?.cacheWriteTokens ?? 0)
  const prompt = Math.max(0, usage?.promptTokens ?? 0)
  // A provider that reports cache buckets larger than the prompt total would
  // otherwise produce a negative bucket; clamping keeps the percentages sane.
  const uncachedInput = Math.max(0, prompt - cacheRead - cacheWrite)
  const output = Math.max(0, usage?.completionTokens ?? 0)
  return {
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    total: uncachedInput + cacheRead + cacheWrite + output,
  }
}

/** Sum two usage records; optional fields stay absent when both are absent. */
export function addUsage(total: Usage, delta: Usage): Usage {
  const next: Usage = {
    promptTokens: total.promptTokens + delta.promptTokens,
    completionTokens: total.completionTokens + delta.completionTokens,
    totalTokens: total.totalTokens + delta.totalTokens,
  }
  const cacheRead = (total.cacheReadTokens ?? 0) + (delta.cacheReadTokens ?? 0)
  const cacheWrite = (total.cacheWriteTokens ?? 0) + (delta.cacheWriteTokens ?? 0)
  const reasoning = (total.reasoningTokens ?? 0) + (delta.reasoningTokens ?? 0)
  if (cacheRead > 0 || total.cacheReadTokens !== undefined || delta.cacheReadTokens !== undefined) {
    next.cacheReadTokens = cacheRead
  }
  if (cacheWrite > 0 || total.cacheWriteTokens !== undefined || delta.cacheWriteTokens !== undefined) {
    next.cacheWriteTokens = cacheWrite
  }
  if (reasoning > 0 || total.reasoningTokens !== undefined || delta.reasoningTokens !== undefined) {
    next.reasoningTokens = reasoning
  }
  return next
}

/**
 * Cache hit share of the *input* side, or null when nothing was cached.
 * The denominator deliberately excludes output, matching DSH.
 */
export function cacheHitPercent(buckets: UsageBuckets): number | null {
  const input = buckets.uncachedInput + buckets.cacheRead + buckets.cacheWrite
  if (input <= 0) return null
  return (buckets.cacheRead / input) * 100
}
