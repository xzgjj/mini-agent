/**
 * Session persistence: one JSONL file per session under `$DSH_MIN_HOME/sessions`.
 *
 * The store is deliberately dumb: append-only messages plus a header. Replay is
 * a linear scan, which keeps crash recovery trivial (a torn last line is ignored).
 */
import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { appendFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { RuntimeError } from './errors.ts'
import { isGoalState, type GoalState } from './goal.ts'
import type { CompactionCheckpoint, SessionMeta, SessionRecord, SessionRepository } from './repository.ts'
import { sessionDirectory } from './spill-local.ts'
import type { ChatMessage, MessageContent, TodoItem } from './types.ts'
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
  | { type: 'goal'; goal: GoalState | null; at: string }
  | { type: 'turn-error'; turnId: string; code: string; message: string; at: string }
  | (TurnStats & { type: 'turn-stats' })

/** Session ids are file names: eight lowercase hex characters, nothing else. */
const SESSION_ID = /^[a-f0-9]{8}$/u

/** Append-only JSONL implementation of `SessionRepository`. */
export class SessionStore implements SessionRepository {
  readonly root: string
  private readonly spillRoot: string
  /** Header cache keyed by file name; invalidated by size+mtime. */
  private readonly listCache = new Map<string, { mtimeMs: number; size: number; meta: SessionMeta | null }>()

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

  /** Persist a full goal snapshot; `null` writes a clear tombstone. */
  async appendGoal(id: string, goal: GoalState | null): Promise<void> {
    if (goal !== null && !isGoalState(goal)) throw new RuntimeError('CONFIG', 'refusing to persist a malformed goal')
    const resolved = await this.resolve(id)
    const line = { type: 'goal', goal, at: new Date().toISOString() }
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
    const state: LoadState = { header: null, messages: [], turnStats: [], title: '', checkpoint: null, todos: [], goal: null }
    for (const line of lines) {
      try {
        applyStoredLine(JSON.parse(line), state)
      } catch {
        continue // torn write: ignore the last partial line
      }
    }
    if (state.header === null) throw new RuntimeError('CONFIG', `session ${id} has no header`)
    return {
      // The file name is the identity. A header that disagrees (tampered or
      // copied) must not become the id every later append builds a path from.
      meta: { ...state.header, id: resolved, title: state.title === '' ? deriveTitle(state.messages) : state.title },
      messages: state.messages,
      checkpoint: state.checkpoint,
      todos: state.todos,
      goal: state.goal,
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

  /** Scan the log for the last valid goal snapshot. */
  async loadGoal(id: string): Promise<GoalState | null> {
    const resolved = await this.resolve(id)
    const raw = await readFile(this.path(resolved), 'utf8').catch(error => {
      throw new RuntimeError('CONFIG', `cannot read session ${id}: ${errorMessage(error)}`)
    })
    let goal: GoalState | null = null
    for (const line of raw.split('\n')) {
      if (!line.includes('"type":"goal"')) continue
      try {
        const parsed = JSON.parse(line) as StoredLine
        if (parsed.type === 'goal') {
          if (parsed.goal === null) goal = null
          else if (isGoalState(parsed.goal)) goal = parsed.goal
        }
      } catch {
        // torn write: keep the previous snapshot
      }
    }
    return goal
  }

  /** Newest sessions first; unreadable files are skipped. */
  async list(): Promise<SessionMeta[]> {
    let names: string[]
    try {
      names = await readdir(this.root)
    } catch {
      return []
    }
    const metas: Array<{ meta: SessionMeta; at: number }> = []
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      const file = join(this.root, name)
      try {
        const info = await stat(file)
        const meta = await this.#metaOf(name, file, info)
        if (meta !== null) metas.push({ meta, at: info.mtimeMs })
      } catch {
        this.listCache.delete(name)
      }
    }
    return metas.sort((a, b) => b.at - a.at).map(item => item.meta)
  }

  /**
   * Parse a session header once per file version.
   *
   * `sessions list` used to read every session's bytes on every call; the panel
   * refreshes after each turn, so the cost grew with the whole history. Size and
   * mtime change on any append, which makes them a sufficient cache key.
   */
  async #metaOf(name: string, file: string, info: Stats): Promise<SessionMeta | null> {
    const cached = this.listCache.get(name)
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.meta
    const raw = await readFile(file, 'utf8')
    const state: ListState = { header: null, title: '', first: [] }
    const fileId = name.slice(0, -'.jsonl'.length)
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      try {
        applyListRow(JSON.parse(line), fileId, state)
      } catch {
        continue // torn write: ignore the last partial line
      }
    }
    const meta = state.header === null ? null : { ...state.header, title: state.title === '' ? deriveTitle(state.first) : state.title }
    this.listCache.set(name, { mtimeMs: info.mtimeMs, size: info.size, meta })
    return meta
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
    // One choke point for every read and write: a prefix, a tampered header or a
    // hand-edited log can never turn into a path outside the session directory.
    if (!SESSION_ID.test(id)) throw new RuntimeError('CONFIG', `invalid session id: ${id}`)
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
  goal: GoalState | null
}

/** What `list` needs from one log: header, derived title and the first user line. */
interface ListState {
  header: HeaderLine | null
  title: string
  first: ChatMessage[]
}

/** Fold one raw line into the list view; the file name always wins over the header. */
function applyListRow(value: unknown, fileId: string, state: ListState): void {
  if (value === null || typeof value !== 'object') return
  const row = value as Record<string, unknown>
  switch (row['type']) {
    case 'header':
      if (isHeader(value)) state.header = { ...value, id: fileId }
      return
    case 'title':
      if (typeof row['title'] === 'string') state.title = row['title']
      return
    case 'message':
      rememberFirstUser(row['message'], state)
      return
    default:
      return
  }
}

/** `list` only needs the first user line; later ones are already represented by the title. */
function rememberFirstUser(message: unknown, state: ListState): void {
  if (isMessage(message) && message.role === 'user' && state.first.length === 0) state.first.push(message)
}

/** One handler per stored row type; each touches only the field it owns. */
type RowHandler = (value: unknown, state: LoadState) => void

const STORED_ROWS: Readonly<Record<string, RowHandler>> = {
  header: (value, state) => {
    if (isHeader(value)) state.header = value
  },
  message: (value, state) => {
    const message = (value as { message?: unknown }).message
    if (isMessage(message)) state.messages.push(message)
  },
  title: (value, state) => {
    const title = (value as { title?: unknown }).title
    if (typeof title === 'string') state.title = title
  },
  todo: (value, state) => {
    const items = (value as { items?: unknown }).items
    if (isTodoList(items)) state.todos = items
  },
  goal: (value, state) => {
    const goal = (value as { goal?: unknown }).goal
    if (goal === null) state.goal = null
    else if (isGoalState(goal)) state.goal = goal
  },
  'turn-stats': (value, state) => {
    if (isTurnStats(value)) state.turnStats.push({ ...value, final: true })
  },
  compact: (value, state) => {
    if (isCheckpoint(value)) state.checkpoint = toCheckpoint(value)
  },
}

/** Fold one valid JSONL line into the in-memory session view; anything else is torn. */
function applyStoredLine(value: unknown, state: LoadState): void {
  if (value === null || typeof value !== 'object') return
  const handler = STORED_ROWS[String((value as { type?: unknown }).type)]
  handler?.(value, state)
}

/** A header only needs its identity and timestamp; the rest is optional metadata. */
function isHeader(value: unknown): value is HeaderLine {
  if (value === null || typeof value !== 'object') return false
  const row = value as Partial<HeaderLine>
  return typeof row.id === 'string' && typeof row.createdAt === 'string'
}

/** Roles the provider accepts; a row outside this set would poison the next request. */
const ROLES: readonly string[] = ['system', 'user', 'assistant', 'tool']

/**
 * Reject a malformed transcript row instead of forwarding it to the provider.
 *
 * Only the fields the request cares about are checked: role, the three legal
 * content shapes (text, blocks, `null` for tool-call turns) and the presence
 * shape of `toolCalls`/`toolCallId`.
 */
function isMessage(value: unknown): value is ChatMessage {
  if (value === null || typeof value !== 'object') return false
  const row = value as Partial<ChatMessage>
  if (typeof row.role !== 'string' || !ROLES.includes(row.role)) return false
  if (!isMessageContent(row.content)) return false
  if (row.toolCalls !== undefined && !Array.isArray(row.toolCalls)) return false
  return row.toolCallId === undefined || typeof row.toolCallId === 'string'
}

/** Legacy rows are strings; image turns are block arrays; tool-call turns are `null`. */
function isMessageContent(value: unknown): value is MessageContent {
  return value === null || typeof value === 'string' || Array.isArray(value)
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


