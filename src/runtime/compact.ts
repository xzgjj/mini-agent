/**
 * Context compaction (上下文压缩): pure planning helpers.
 *
 * Token counting is an estimate on purpose — the provider does not return a
 * live context meter between turns, and the decision only needs to be right
 * near a 90 % threshold. CJK counts as one token per character, ASCII as
 * roughly four characters per token; that over-estimates ASCII slightly, which
 * is the safe direction.
 */
import type { ChatMessage } from './types.ts'

/** Compact when the estimate reaches this share of the window. */
export const COMPACT_RATIO = 0.9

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
    total += MESSAGE_OVERHEAD_TOKENS + estimateTokens(message.content ?? '')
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
  const transcript = renderTranscript(messages)
  const instructions = [
    'Compress the conversation below into a handoff summary so the agent can continue with less context.',
    'Keep: the user goal, constraints and preferences, decisions and their reasons, files/commands touched (exact paths), current state, open questions, next steps.',
    'Do not invent anything. Write in the language the user writes in.',
    `Output only the summary, within about ${String(Math.max(200, Math.floor(targetTokens)))} tokens.`,
    focus === '' ? '' : `Extra focus requested by the user: ${focus}`,
  ].filter(Boolean).join('\n')
  return [
    { role: 'system', content: 'You compress agent conversations. You never call tools.' },
    { role: 'user', content: `${instructions}\n\n<conversation>\n${transcript}\n</conversation>` },
  ]
}

/** History after compaction: system prompt + one summary message. */
export function compactedMessages(system: ChatMessage, summary: string): ChatMessage[] {
  return [system, compactionSummaryMessage(summary)]
}

/** The single user-role carrier of a compaction summary (also used on resume). */
export function compactionSummaryMessage(summary: string): ChatMessage {
  return {
    role: 'user',
    content: `## 会话摘要（compact）\n${summary.trim()}\n\n（这是之前对话的压缩摘要；需要细节时重新读取文件或命令输出。）`,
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
    const body = clip((message.content ?? '').trim(), CLIP_PER_MESSAGE_CHARS)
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
