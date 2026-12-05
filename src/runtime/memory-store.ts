/**
 * 长期记忆存储（memory store）：项目层 + 私有层两本 JSONL。
 *
 * - 项目层：`<cwd>/.dsh-min/memory/facts.jsonl`，可提交、可评审。
 * - 私有层：`$DSH_MIN_HOME/memory/facts.jsonl`，永不进仓库。
 *
 * 写入是「锁文件 → 读重 → append → 放锁」；同一文本（去空白后）在同层只存
 * 一次，重复写入是幂等成功。锁超过 5 秒视为陈旧并回收，避免崩溃留下死锁。
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, open, readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { RuntimeError } from './errors.ts'
import { buildIndex, searchIndex } from './memory-index.ts'

export type MemoryScope = 'project' | 'private'

export interface MemoryEntry {
  readonly id: string
  readonly text: string
  readonly tags: readonly string[]
  readonly at: string
  readonly scope: MemoryScope
}

export interface MemoryStoreOptions {
  /** Project root; defaults to `process.cwd()`. */
  projectRoot?: string
  /** DSH home; defaults to `$DSH_MIN_HOME` or `~/.dsh-min`. */
  home?: string
}

const MAX_TEXT = 500
const MAX_TAGS = 8
const LOCK_STALE_MS = 5_000

export class MemoryStore {
  readonly projectRoot: string
  readonly home: string

  constructor(options: MemoryStoreOptions = {}) {
    this.projectRoot = options.projectRoot ?? process.cwd()
    this.home = options.home ?? process.env['DSH_MIN_HOME'] ?? join(homedir(), '.dsh-min')
  }

  pathOf(scope: MemoryScope): string {
    return scope === 'project'
      ? join(this.projectRoot, '.dsh-min', 'memory', 'facts.jsonl')
      : join(this.home, 'memory', 'facts.jsonl')
  }

  /** Append one fact; identical text in the same scope is a no-op. */
  async add(scope: MemoryScope, text: string, tags: readonly string[] = []): Promise<MemoryEntry> {
    const clean = text.trim()
    if (clean === '' || clean.length > MAX_TEXT) throw new RuntimeError('CONFIG', `memory text must be 1..${String(MAX_TEXT)} chars`)
    const cleanTags = [...new Set(tags.map(tag => tag.trim()).filter(tag => tag !== ''))].slice(0, MAX_TAGS)
    const entry: MemoryEntry = {
      id: createHash('sha256').update(`${scope}\u0000${normalize(clean)}`).digest('hex').slice(0, 16),
      text: clean,
      tags: cleanTags,
      at: new Date().toISOString(),
      scope,
    }
    let saved = entry
    await this.#withLock(scope, async () => {
      // Dedupe inside the lock: two concurrent writers must not both append.
      const duplicate = (await this.list(scope)).find(item => normalize(item.text) === normalize(clean))
      if (duplicate !== undefined) {
        saved = duplicate
        return
      }
      await mkdir(dirname(this.pathOf(scope)), { recursive: true })
      await appendFile(this.pathOf(scope), `${JSON.stringify(entry)}\n`, 'utf8')
    })
    return saved
  }

  /** Read one scope; a torn last line is ignored, never fatal. */
  async list(scope: MemoryScope): Promise<MemoryEntry[]> {
    let raw = ''
    try {
      raw = await readFile(this.pathOf(scope), 'utf8')
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return []
      throw error
    }
    const entries: MemoryEntry[] = []
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      const entry = parseEntry(line)
      if (entry !== null) entries.push({ ...entry, scope })
    }
    return entries
  }

  /** Project first, private second; newest first inside each scope. */
  async all(): Promise<MemoryEntry[]> {
    const [project, priv] = await Promise.all([this.list('project'), this.list('private')])
    return [...project.reverse(), ...priv.reverse()]
  }

  /** Top-N for the system prompt, bounded by characters as well as count. */
  async promptEntries(max = 5, maxChars = 4_000): Promise<MemoryEntry[]> {
    const all = await this.all()
    const picked: MemoryEntry[] = []
    let chars = 0
    for (const entry of all) {
      if (picked.length >= max || chars + entry.text.length > maxChars) break
      picked.push(entry)
      chars += entry.text.length
    }
    return picked
  }

  /** Search one/both scopes; large corpora go through the inverted index. */
  async search(query: string, options: { scope?: MemoryScope; limit?: number } = {}): Promise<MemoryEntry[]> {
    const entries = options.scope === undefined
      ? [...await this.list('project'), ...await this.list('private')]
      : await this.list(options.scope)
    const limit = options.limit ?? 8
    if (entries.length >= 200) {
      const index = buildIndex(entries)
      return searchIndex(index, entries, query, limit)
    }
    return rank(entries, query).slice(0, limit)
  }

  async #withLock(scope: MemoryScope, work: () => Promise<void>): Promise<void> {
    const lock = `${this.pathOf(scope)}.lock`
    await mkdir(dirname(this.pathOf(scope)), { recursive: true })
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        const handle = await open(lock, 'wx')
        try {
          await work()
        } finally {
          await handle.close()
          await rm(lock, { force: true })
        }
        return
      } catch (error) {
        if (codeOf(error) !== 'EEXIST') throw error
        // Only a stale lock is reclaimed; a live writer must keep its turn.
        const info = await stat(lock).catch(() => null)
        if (info !== null && Date.now() - info.mtimeMs > LOCK_STALE_MS) await rm(lock, { force: true })
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    }
    throw new RuntimeError('CONFIG', `memory lock is busy: ${lock}`)
  }
}

function parseEntry(line: string): Omit<MemoryEntry, 'scope'> | null {
  try {
    const parsed: unknown = JSON.parse(line)
    if (parsed === null || typeof parsed !== 'object') return null
    const record = parsed as Record<string, unknown>
    if (typeof record['text'] !== 'string' || record['text'].trim() === '') return null
    return {
      id: typeof record['id'] === 'string' ? record['id'] : randomUUID().slice(0, 16),
      text: record['text'],
      tags: Array.isArray(record['tags']) ? record['tags'].filter((tag): tag is string => typeof tag === 'string') : [],
      at: typeof record['at'] === 'string' ? record['at'] : new Date(0).toISOString(),
    }
  } catch {
    return null
  }
}

function normalize(text: string): string {
  return text.replaceAll(/\s+/gu, ' ').trim().toLowerCase()
}

function codeOf(error: unknown): string | null {
  return error !== null && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : null
}

function rank(entries: readonly MemoryEntry[], query: string): MemoryEntry[] {
  const tokens = query.toLowerCase().split(/\s+/u).filter(token => token !== '')
  if (tokens.length === 0) return [...entries].reverse()
  return entries
    .map(entry => ({ entry, score: tokens.filter(token => entry.text.toLowerCase().includes(token)).length }))
    .filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score)
    .map(item => item.entry)
}
