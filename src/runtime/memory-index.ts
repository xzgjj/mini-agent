/**
 * 记忆轻量索引（memory index）：倒排表 + 简单排序，不为几万条记忆上向量库。
 *
 * 中文按二元字组切词（无分词依赖），英文/数字按词切；查询用同样的切法，
 * 命中条目数 ≥ 200 才走索引，小集合直接线性扫描更省。
 */
import type { MemoryEntry } from './memory-store.ts'

export interface MemoryIndex {
  readonly postings: Map<string, Set<string>>
  readonly byId: Map<string, MemoryEntry>
}

const CJK = /[\u3400-\u9fff]/u

/** Lowercase tokens: ASCII words plus CJK bigrams (single char kept as-is). */
export function tokenize(text: string): string[] {
  const tokens: string[] = []
  const normalized = text.toLowerCase()
  for (const match of normalized.matchAll(/[a-z0-9_]{2,}/gu)) tokens.push(match[0])
  const chars = [...normalized]
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!
    if (!CJK.test(char)) continue
    const next = chars[index + 1]
    tokens.push(next !== undefined && CJK.test(next) ? `${char}${next}` : char)
  }
  return tokens
}

export function buildIndex(entries: readonly MemoryEntry[]): MemoryIndex {
  const postings = new Map<string, Set<string>>()
  const byId = new Map<string, MemoryEntry>()
  for (const entry of entries) {
    byId.set(entry.id, entry)
    const text = `${entry.text} ${entry.tags.join(' ')}`
    for (const token of new Set(tokenize(text))) {
      const bucket = postings.get(token)
      if (bucket === undefined) postings.set(token, new Set([entry.id]))
      else bucket.add(entry.id)
    }
  }
  return { postings, byId }
}

/** Score = distinct query tokens that hit; ties break by recency (newest first). */
export function searchIndex(index: MemoryIndex, fallback: readonly MemoryEntry[], query: string, limit = 8): MemoryEntry[] {
  const all = [...new Set(tokenize(query))]
  // A trailing CJK char ("构建" -> also "建") would reward partial bigram hits;
  // keep single chars only for genuinely single-character queries.
  const tokens = all.some(token => token.length > 1) ? all.filter(token => token.length > 1) : all
  if (tokens.length === 0) return [...fallback].reverse().slice(0, limit)
  const scores = new Map<string, number>()
  for (const token of tokens) {
    for (const id of index.postings.get(token) ?? []) scores.set(id, (scores.get(id) ?? 0) + 1)
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ entry: index.byId.get(id), score }))
    .filter((item): item is { entry: MemoryEntry; score: number } => item.entry !== undefined)
    .sort((left, right) => right.score - left.score || Date.parse(right.entry.at) - Date.parse(left.entry.at))
    .slice(0, limit)
    .map(item => item.entry)
}
