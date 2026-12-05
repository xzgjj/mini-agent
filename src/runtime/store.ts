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
import type { CompactionCheckpoint, SessionMeta, SessionRecord, SessionRepository } from './repository.ts'
import { sessionDirectory } from './spill-local.ts'
import type { ChatMessage, TodoItem } from './types.ts'
import { textOf } from './types.ts'
import { isTurnStats, type TurnStats } from './turn-stats.ts'


interface HeaderLine extends SessionMeta {
  type: 'header'
  v: 1
}

type StoredLine =
  | HeaderLine
  | { type: 'message'; message: ChatMessage }
  | { type: 'title'; title: string }
  | (CompactionCheckpoint & { type: 'compact' })
  | { type: 'todo'; items: TodoItem[]; at: string }
  | { type: 'turn-error'; turnId: string; code: string; message: string; at: string }
  | (TurnStats & { type: 'turn-stats' })

/** Append-only JSONL implementation of `SessionRepository`. */
export class SessionStore implements SessionRepository {
  readonly root: string
  private readonly spillRoot: string

  constructor(root = join(process.env['DSH_MIN_HOME'] ?? join(homedir(), '.dsh-min'), 'sessions')) {
    this.root = root
    this.spillRoot = join(root, '..', 'spill')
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

  /** Persist the whole task list; readers take the last valid row. */
  async appendTodos(id: string, items: readonly TodoItem[]): Promise<void> {
    const resolved = await this.resolve(id)
    const line = { type: 'todo', items: [...items], at: new Date().toISOString() }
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
  async appendCompaction(id: string, input: { summary: string; focus?: string; retained?: readonly ChatMessage[] }): Promise<CompactionCheckpoint> {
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
      ...(input.retained === undefined ? {} : { retained: [...input.retained] }),
    }
    await appendFile(file, `${JSON.stringify({ type: 'compact', ...checkpoint })}\n`, 'utf8').catch(error => {
      throw new RuntimeError('CONFIG', `cannot append compaction ${id}: ${errorMessage(error)}`)
    })
    return checkpoint
  }

  /** Load a session by full id or unique prefix. */
  async load(id: string): Promise<SessionRecord> {
    const resolved = await this.resolve(id)
    const raw = await readFile(this.path(resolved), 'utf8')
    const lines = raw.split('\n').filter(line => line.trim() !== '')
    const state: LoadState = { header: null, messages: [], turnStats: [], title: '', checkpoint: null, todos: [] }
    for (const line of lines) {
      let parsed: StoredLine
      try {
        parsed = JSON.parse(line) as StoredLine
      } catch {
        continue // torn write: ignore the last partial line
      }
      applyStoredLine(parsed, state)
    }
    if (state.header === null) throw new RuntimeError('CONFIG', `session ${id} has no header`)
    return {
      meta: { ...state.header, title: state.title === '' ? deriveTitle(state.messages) : state.title },
      messages: state.messages,
      checkpoint: state.checkpoint,
      todos: state.todos,
      // Keep every turn: the trajectory is a ledger of the whole session, and
      // the raw transcript is still stored even when a checkpoint summarizes it.
      turnStats: state.turnStats,
    }
  }

  /** Scan the log for the last valid task list. */
  async loadTodos(id: string): Promise<TodoItem[]> {
    const resolved = await this.resolve(id)
    const raw = await readFile(this.path(resolved), 'utf8').catch(error => {
      throw new RuntimeError('CONFIG', `cannot read session ${id}: ${errorMessage(error)}`)
    })
    let items: TodoItem[] = []
    for (const line of raw.split('\n')) {
      if (!line.includes('"type":"todo"')) continue
      try {
        const parsed = JSON.parse(line) as StoredLine
        if (parsed.type === 'todo' && isTodoList(parsed.items)) items = parsed.items
      } catch {
        // torn write: keep the previous list
      }
    }
    return items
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

  /** Delete one session and its spill directory. */
  async remove(id: string): Promise<void> {
    const resolved = await this.resolve(id)
    await rm(this.path(resolved), { force: true })
    await rm(join(this.spillRoot, sessionDirectory(resolved)), { recursive: true, force: true }).catch(() => undefined)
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
  const first = messages.find(message => message.role === 'user' && textOf(message.content).trim() !== '')
  const text = textOf(first?.content ?? '').trim().replaceAll(/\s+/g, ' ')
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

interface LoadState {
  header: HeaderLine | null
  messages: ChatMessage[]
  turnStats: TurnStats[]
  title: string
  checkpoint: CompactionCheckpoint | null
  todos: TodoItem[]
}

/** Fold one valid (or torn) JSONL line into the in-memory session view. */
function applyStoredLine(parsed: StoredLine, state: LoadState): void {
  if (parsed.type === 'header') state.header = parsed
  else if (parsed.type === 'message') state.messages.push(parsed.message)
  else if (parsed.type === 'title') state.title = parsed.title
  else if (parsed.type === 'todo' && isTodoList(parsed.items)) state.todos = parsed.items
  else if (parsed.type === 'turn-stats' && isTurnStats(parsed)) state.turnStats.push({ ...parsed, final: true })
  else if (parsed.type === 'compact' && isCheckpoint(parsed)) state.checkpoint = toCheckpoint(parsed)
}

function toCheckpoint(parsed: CompactionCheckpoint): CompactionCheckpoint {
  return {
    summary: parsed.summary,
    focus: typeof parsed.focus === 'string' ? parsed.focus : '',
    upto: parsed.upto,
    at: parsed.at,
    ...(Array.isArray(parsed.retained) ? { retained: parsed.retained } : {}),
  }
}

function isTodoList(value: unknown): value is TodoItem[] {
  if (!Array.isArray(value)) return false
  return value.every(item => {
    if (item === null || typeof item !== 'object') return false
    const row = item as Partial<TodoItem>
    return typeof row.content === 'string'
      && row.content.trim() !== ''
      && (row.status === 'pending' || row.status === 'in_progress' || row.status === 'completed')
  })
}

/** Number of message rows; the checkpoint boundary is a count, not a byte offset. */
function countMessageLines(raw: string): number {
  let count = 0
  for (const line of raw.split('\n')) {
    if (line.includes('"type":"message"')) count += 1
  }
  return count
}
