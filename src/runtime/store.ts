/**
 * Session persistence: one JSONL file per session under `$DSH_MIN_HOME/sessions`.
 *
 * The store is deliberately dumb: append-only messages plus a header. Replay is
 * a linear scan, which keeps crash recovery trivial (a torn last line is ignored).
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { appendFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { RuntimeError } from './errors.ts'
import type { ChatMessage } from './types.ts'
import { isTurnStats, type TurnStats } from './turn-stats.ts'

interface SessionMeta {
  id: string
  createdAt: string
  cwd: string
  model: string
  title: string
}

/** A committed compaction: the summary plus where the pre-summary history ends. */
export interface CompactionCheckpoint {
  summary: string
  focus: string
  upto: number
  at: string
}

interface Session {
  meta: SessionMeta
  messages: ChatMessage[]
  /** Last committed `compact` line, or null for a never-compacted session. */
  checkpoint: CompactionCheckpoint | null
  /** Per-turn stats, oldest first; turns summarized by a checkpoint are dropped. */
  turnStats: TurnStats[]
}

interface HeaderLine extends SessionMeta {
  type: 'header'
  v: 1
}

type StoredLine =
  | HeaderLine
  | { type: 'message'; message: ChatMessage }
  | { type: 'title'; title: string }
  | (CompactionCheckpoint & { type: 'compact' })
  | { type: 'turn-error'; turnId: string; code: string; message: string; at: string }
  | (TurnStats & { type: 'turn-stats' })

/** Append-only JSONL session store. */
export class SessionStore {
  readonly root: string

  constructor(root = join(process.env['DSH_MIN_HOME'] ?? join(homedir(), '.dsh-min'), 'sessions')) {
    this.root = root
  }

  /** Allocate a session file and write its header. */
  async create(input: { cwd: string; model: string }): Promise<SessionMeta> {
    await mkdir(this.root, { recursive: true })
    const id = randomUUID().slice(0, 8)
    const meta: SessionMeta = {
      id,
      createdAt: new Date().toISOString(),
      cwd: input.cwd,
      model: input.model,
      title: '',
    }
    await appendFile(this.path(id), `${JSON.stringify({ type: 'header', v: 1, ...meta })}\n`, 'utf8')
    return meta
  }

  /** Append messages after a completed turn. */
  async append(id: string, messages: readonly ChatMessage[]): Promise<void> {
    const file = this.path(id)
    const lines = messages.map(message => `${JSON.stringify({ type: 'message', message })}\n`).join('')
    await appendFile(file, lines, 'utf8').catch(error => {
      throw new RuntimeError('CONFIG', `cannot append session ${id}: ${errorMessage(error)}`)
    })
  }

  /**
   * Record a failed turn next to the transcript.
   *
   * Record a failed turn alongside the transcript, so a session always shows
   * where it stopped instead of vanishing on error — the original incident
   * left no trace at all.
   */
  async appendError(id: string, input: { turnId: string; code: string; message: string }): Promise<void> {
    const resolved = await this.resolve(id)
    const line = { type: 'turn-error', ...input, at: new Date().toISOString() }
    await appendFile(this.path(resolved), `${JSON.stringify(line)}\n`, 'utf8').catch(error => {
      throw new RuntimeError('CONFIG', `cannot append session ${id}: ${errorMessage(error)}`)
    })
  }

  /** Persist one finished turn's stats next to the transcript. */
  async appendTurnStats(id: string, stats: TurnStats): Promise<void> {
    const resolved = await this.resolve(id)
    const line = { type: 'turn-stats', ...stats, final: true }
    await appendFile(this.path(resolved), `${JSON.stringify(line)}\n`, 'utf8').catch(error => {
      throw new RuntimeError('CONFIG', `cannot append session ${id}: ${errorMessage(error)}`)
    })
  }

  /** Persist a derived title (first user line). */
  async retitle(id: string, title: string): Promise<void> {
    const resolved = await this.resolve(id)
    await appendFile(this.path(resolved), `${JSON.stringify({ type: 'title', title })}\n`, 'utf8').catch(() => undefined)
  }

  /**
   * Commit a compaction as its own log line. `upto` is the number of `message`
   * lines already on disk, so replay can drop the summarized prefix and keep
   * every turn written after the checkpoint.
   *
   * The line is additive: readers that predate checkpoints skip it by type, and
   * `load()` still returns the raw transcript for inspection.
   */
  async appendCompaction(id: string, input: { summary: string; focus?: string }): Promise<CompactionCheckpoint> {
    const summary = input.summary.trim()
    if (summary === '') throw new RuntimeError('CONFIG', 'compaction summary is empty')
    const resolved = await this.resolve(id)
    const file = this.path(resolved)
    let upto: number
    try {
      upto = countMessageLines(await readFile(file, 'utf8'))
    } catch (error) {
      throw new RuntimeError('CONFIG', `cannot read session ${id}: ${errorMessage(error)}`)
    }
    const checkpoint: CompactionCheckpoint = {
      summary,
      focus: (input.focus ?? '').trim(),
      upto,
      at: new Date().toISOString(),
    }
    await appendFile(file, `${JSON.stringify({ type: 'compact', ...checkpoint })}\n`, 'utf8').catch(error => {
      throw new RuntimeError('CONFIG', `cannot append compaction ${id}: ${errorMessage(error)}`)
    })
    return checkpoint
  }

  /** Load a session by full id or unique prefix. */
  async load(id: string): Promise<Session> {
    const resolved = await this.resolve(id)
    const raw = await readFile(this.path(resolved), 'utf8')
    const lines = raw.split('\n').filter(line => line.trim() !== '')
    let header: HeaderLine | null = null
    const messages: ChatMessage[] = []
    const turnStats: TurnStats[] = []
    let title = ''
    let checkpoint: CompactionCheckpoint | null = null
    for (const line of lines) {
      let parsed: StoredLine
      try {
        parsed = JSON.parse(line) as StoredLine
      } catch {
        continue // torn write: ignore the last partial line
      }
      if (parsed.type === 'header') header = parsed
      else if (parsed.type === 'message') messages.push(parsed.message)
      else if (parsed.type === 'title') title = parsed.title
      else if (parsed.type === 'turn-stats' && isTurnStats(parsed)) {
        turnStats.push({ ...parsed, final: true })
      } else if (parsed.type === 'compact' && isCheckpoint(parsed)) {
        checkpoint = {
          summary: parsed.summary,
          focus: typeof parsed.focus === 'string' ? parsed.focus : '',
          upto: parsed.upto,
          at: parsed.at,
        }
      }
    }
    if (header === null) throw new RuntimeError('CONFIG', `session ${id} has no header`)
    return {
      meta: { ...header, title: title === '' ? deriveTitle(messages) : title },
      messages,
      checkpoint,
      // Keep every turn: the trajectory is a ledger of the whole session, and
      // the raw transcript is still stored even when a checkpoint summarizes it.
      turnStats,
    }
  }

  /** Newest sessions first; unreadable files are skipped. */
  async list(): Promise<SessionMeta[]> {
    let names: string[]
    try {
      names = await readdir(this.root)
    } catch {
      return []
    }
    const metas: SessionMeta[] = []
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      try {
        const raw = await readFile(join(this.root, name), 'utf8')
        const lines = raw.split('\n').filter(line => line.trim() !== '')
        let header: HeaderLine | null = null
        let title = ''
        const firstMessages: ChatMessage[] = []
        for (const line of lines) {
          let parsed: StoredLine
          try {
            parsed = JSON.parse(line) as StoredLine
          } catch {
            continue // torn write: ignore the last partial line
          }
          if (parsed.type === 'header') header = parsed
          else if (parsed.type === 'title') title = parsed.title
          else if (parsed.type === 'message' && parsed.message.role === 'user' && firstMessages.length === 0) firstMessages.push(parsed.message)
        }
        if (header !== null) metas.push({ ...header, title: title === '' ? deriveTitle(firstMessages) : title })
      } catch {
        continue
      }
    }
    const withTime = await Promise.all(
      metas.map(async meta => {
        try {
          const info = await stat(join(this.root, `${meta.id}.jsonl`))
          return { meta, at: info.mtimeMs }
        } catch {
          return { meta, at: 0 }
        }
      }),
    )
    return withTime.sort((a, b) => b.at - a.at).map(item => item.meta)
  }

  /** Delete one session. */
  async remove(id: string): Promise<void> {
    const resolved = await this.resolve(id)
    await rm(this.path(resolved), { force: true })
  }

  /** Resolve a prefix, refusing ambiguity and path-looking ids. */
  private async resolve(candidate: string): Promise<string> {
    if (!/^[a-f0-9]{4,32}$/i.test(candidate)) throw new RuntimeError('CONFIG', `invalid session id: ${candidate}`)
    if (/^[a-f0-9]{8}$/i.test(candidate)) {
      await stat(this.path(candidate)).catch(() => {
        throw new RuntimeError('CONFIG', `no session ${candidate}`)
      })
      return candidate
    }
    let names: string[]
    try {
      names = await readdir(this.root)
    } catch {
      throw new RuntimeError('CONFIG', `no sessions under ${this.root}`)
    }
    const matches = names.filter(name => name.startsWith(candidate.toLowerCase()) && name.endsWith('.jsonl'))
    if (matches.length === 0) throw new RuntimeError('CONFIG', `no session matches ${candidate}`)
    if (matches.length > 1) throw new RuntimeError('CONFIG', `ambiguous session prefix ${candidate}: ${matches.join(', ')}`)
    return matches[0]!.replace(/\.jsonl$/, '')
  }

  private path(id: string): string {
    return join(this.root, `${id}.jsonl`)
  }
}

/** First user line, clipped for list output. */
export function deriveTitle(messages: readonly ChatMessage[]): string {
  const first = messages.find(message => message.role === 'user' && message.content !== null)
  const text = first?.content?.trim().replaceAll(/\s+/g, ' ') ?? ''
  return text.length > 40 ? `${text.slice(0, 37)}...` : text
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Reject malformed/legacy compact rows instead of trusting the file. */
function isCheckpoint(value: unknown): value is CompactionCheckpoint {
  if (value === null || typeof value !== 'object') return false
  const row = value as Partial<CompactionCheckpoint>
  return typeof row.summary === 'string'
    && row.summary.trim() !== ''
    && Number.isInteger(row.upto)
    && (row.upto ?? -1) >= 0
    && typeof row.at === 'string'
}

/** Number of message rows; the checkpoint boundary is a count, not a byte offset. */
function countMessageLines(raw: string): number {
  let count = 0
  for (const line of raw.split('\n')) {
    if (line.includes('"type":"message"')) count += 1
  }
  return count
}
