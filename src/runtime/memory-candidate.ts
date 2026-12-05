/**
 * 记忆候选（memory candidate）：从用户原话里挑出「值得长期记住」的句子。
 *
 * 只是一层候选过滤，不落库；调用方（`memory_write` 工具）仍受权限门约束。
 * 规则保守：显式触发词开头的短句，最多 3 条，超长剪到 200 字。
 */
export interface MemoryCandidate {
  readonly text: string
  readonly tags: readonly string[]
}

const TRIGGERS = /^(记住|记下|记一下|以后都|以后要|remember(?: that)?|keep in mind)\s*[:：]?\s*/iu
const MAX_CANDIDATES = 3
const MAX_CHARS = 200

/** Extract candidates from one user message, de-duplicated. */
export function extractMemoryCandidates(text: string, max = MAX_CANDIDATES): MemoryCandidate[] {
  const out: MemoryCandidate[] = []
  const seen = new Set<string>()
  for (const rawLine of text.split(/[\n。；;]+/u)) {
    const line = rawLine.trim()
    if (line === '' || !TRIGGERS.test(line)) continue
    const body = line.replace(TRIGGERS, '').trim().replace(/^["'“”‘’]/u, '').replace(/["'“”‘’]$/u, '')
    if (body === '') continue
    const clipped = [...body].slice(0, MAX_CHARS).join('')
    const key = clipped.replaceAll(/\s+/gu, ' ').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ text: clipped, tags: tagsOf(body) })
    if (out.length >= max) break
  }
  return out
}

/** Very small tagger: work/project words become tags the search can use. */
function tagsOf(text: string): string[] {
  const tags: string[] = []
  if (/(项目|仓库|repo|代码|ci|构建)/iu.test(text)) tags.push('项目')
  if (/(偏好|喜欢|不要|习惯|风格)/iu.test(text)) tags.push('偏好')
  if (/(环境|机器|路径|安装|版本)/iu.test(text)) tags.push('环境')
  return tags
}
