/**
 * Context compaction (上下文压缩): pure planning helpers.
 *
 * Token counting is an estimate on purpose — the provider does not return a
 * live context meter between turns, and the decision only needs to be right
 * near an 80 % threshold. CJK counts as one token per character, ASCII as
 * roughly four characters per token; that over-estimates ASCII slightly, which
 * is the safe direction.
 */
import { pruneToolResults } from './prune.ts'
import type { ChatMessage } from './types.ts'
import { textOf } from './types.ts'

/** Compact when the estimate reaches this share of the window. */
export const COMPACT_RATIO = 0.8

/** Share of the window kept verbatim after a summary (DSH: 16 %). */
export const RETAIN_RATIO = 0.16

const MESSAGE_OVERHEAD_TOKENS = 4
const CLIP_PER_MESSAGE_CHARS = 2_000
const MAX_TRANSCRIPT_CHARS = 400_000

/** Rough token count for free text. */
export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (isWide(char.codePointAt(0) ?? 0)) cjk += 1
    else other += 1
  }
  return cjk + Math.ceil(other / 4)
}

/** Whole-history estimate, including tool-call arguments. */
export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  let total = 0
  for (const message of messages) {
    total += MESSAGE_OVERHEAD_TOKENS + estimateTokens(textOf(message.content))
    // `toolCalls` can be `null` in hand-edited or legacy session rows.
    for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
      total += MESSAGE_OVERHEAD_TOKENS + estimateTokens(call.arguments)
    }
  }
  return total
}

/** True when the history is close enough to the ceiling to summarize. */
export function shouldCompact(usedTokens: number, windowTokens: number, ratio = COMPACT_RATIO): boolean {
  if (windowTokens <= 0) return false
  return usedTokens >= Math.floor(windowTokens * ratio)
}

/** One request that asks the model for a handoff summary. */
export function buildCompactionMessages(
  messages: readonly ChatMessage[],
  targetTokens: number,
  focus = '',
): ChatMessage[] {
  const transcript = renderTranscript(pruneToolResults(messages))
  const instructions = [
    'Compress the conversation below into a handoff summary so the agent can continue with less context.',
    'Use exactly these headings, keeping the order:',
    '主要请求与意图 / 关键技术概念 / 文件与代码 / 错误与修复 / 待办工作 / 当前工作 / 下一步 / 关键上下文.',
    'Keep exact paths, commands, error strings, identifiers and numbers. Do not invent anything.',
    'Do not mention the compaction itself. If the transcript already contains a <compacted-summary>, merge it instead of copying it.',
    'Write in the language the user writes in. Output only <compacted-summary>...</compacted-summary>.',
    `Aim for about ${String(Math.max(200, Math.floor(targetTokens)))} tokens.`,
    focus === '' ? '' : `Extra focus requested by the user: ${focus}`,
  ].filter(Boolean).join('\n')
  return [
    { role: 'system', content: 'You compress agent conversations. You never call tools.' },
    { role: 'user', content: `${instructions}\n\n<conversation>\n${transcript}\n</conversation>` },
  ]
}

/** History after compaction: system prompt + summary + optional verbatim tail. */
export function compactedMessages(system: ChatMessage, summary: string, retained: readonly ChatMessage[] = []): ChatMessage[] {
  return [system, compactionSummaryMessage(summary), ...retained.filter(message => message.role !== 'system')]
}

/**
 * Keep the most recent messages up to `budget`, starting on a safe boundary.
 *
 * A tail may not start with a `tool` result (its assistant would be missing),
 * and it may not split an assistant's `tool_calls` from their results. When the
 * budget cuts inside a tool group, the whole group moves into the tail.
 */
export function selectRetainedTail(messages: readonly ChatMessage[], budget: number): ChatMessage[] {
  if (budget <= 0 || messages.length <= 1) return []
  let start = messages.length
  let used = 0
  for (let index = messages.length - 1; index >= 1; index -= 1) {
    const message = messages[index]
    if (message === undefined) continue
    const cost = estimateMessagesTokens([message])
    if (used + cost > budget) break
    used += cost
    start = index
  }
  // Never begin with a tool result: walk back to the assistant that owns it.
  while (start > 1 && messages[start]?.role === 'tool') start -= 1
  // A system row is always owned by the caller; keep it out of the tail.
  while (start < messages.length && messages[start]?.role === 'system') start += 1
  return messages.slice(start)
}

/** The single user-role carrier of a compaction summary (also used on resume). */
export function compactionSummaryMessage(summary: string): ChatMessage {
  const trimmed = summary.trim()
  const framed = trimmed.startsWith('<compacted-summary>')
    ? trimmed
    : `<compacted-summary>\n${trimmed}\n</compacted-summary>`
  return {
    role: 'user',
    content: `## 会话摘要（compact）\n${framed}\n\n（这是之前对话的压缩摘要；需要细节时重新读取文件或命令输出。）`,
  }
}

/** `1234` → `1.2K`, `128000` → `128K`, `1000000` → `1.0M`. */
export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${String(Math.round(value / 1_000))}K`
  return String(Math.max(0, Math.floor(value)))
}

/** Roles and clipped bodies; tool calls stay visible so paths are not lost. */
function renderTranscript(messages: readonly ChatMessage[]): string {
  const lines: string[] = []
  let used = 0
  for (const message of messages) {
    if (message.role === 'system') continue
    const label = message.role === 'tool' ? `tool(${message.toolCallId ?? '?'})` : message.role
    const body = clip(textOf(message.content).trim(), CLIP_PER_MESSAGE_CHARS)
    const calls = (Array.isArray(message.toolCalls) ? message.toolCalls : [])
      .map(call => `  → ${call.name} ${clip(call.arguments, 300)}`)
      .join('\n')
    const block = `[${label}] ${body}${calls === '' ? '' : `\n${calls}`}`
    if (used + block.length > MAX_TRANSCRIPT_CHARS) {
      lines.push('[… transcript truncated before the end …]')
      break
    }
    lines.push(block)
    used += block.length
  }
  return lines.join('\n\n')
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

function isWide(codePoint: number): boolean {
  return (codePoint >= 0x2e80 && codePoint <= 0x9fff)
    || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xff00 && codePoint <= 0xff60)
    || (codePoint >= 0x20000 && codePoint <= 0x3fffd)
}
