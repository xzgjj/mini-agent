/**
 * Session repository: the storage contract a turn and the CLI speak to.
 *
 * `SessionStore` used to be both the repository and the JSONL implementation, so
 * every caller imported the file format as a side effect: swapping to SQLite or
 * a remote store would have meant editing `cli/context.ts`, the TUI and the RPC
 * server. The split is deliberately narrow — the interface below is exactly what
 * callers already use, no speculative `find`/`query` surface.
 *
 * Contract:
 * - Append-only. Nothing here rewrites or truncates history.
 * - Failures are `RuntimeError('CONFIG', …)` (the `@throws` note on each
 *   method); a torn last line is ignored on read, never on write.
 * - Ids are prefixes: a 4–32 hex prefix resolves to one session or throws.
 */
import type { TurnStats } from './turn-stats.ts'
import type { GoalState } from './goal.ts'
import type { ChatMessage, TodoItem } from './types.ts'

export interface SessionMeta {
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
  /** Number of `message` rows already on disk when the checkpoint was written. */
  upto: number
  at: string
  /** Verbatim recent tail kept after the summary; absent on pre-0.5 checkpoints. */
  retained?: ChatMessage[]
}

/** One session as read back: replayable history plus its ledger. */
export interface SessionRecord {
  meta: SessionMeta
  messages: ChatMessage[]
  /** Last committed `compact` line, or null for a never-compacted session. */
  checkpoint: CompactionCheckpoint | null
  /** Last committed task list; empty for a session that never used `todo_write`. */
  todos: TodoItem[]
  /** Last committed goal snapshot, or null for a session without a goal. */
  goal: GoalState | null
  /** Per-turn stats, oldest first. */
  turnStats: TurnStats[]
}

/** The durability surface one turn needs; smaller than the repository on purpose. */
export interface TurnPersistence {
  append(id: string, messages: readonly ChatMessage[]): Promise<void>
  appendTurnStats(id: string, stats: TurnStats): Promise<void>
  appendError(id: string, input: { turnId: string; code: string; message: string }): Promise<void>
  appendTodos(id: string, items: readonly TodoItem[]): Promise<void>
}

/** Storage port for sessions: append-only, prefix-addressed. */
export interface SessionRepository extends TurnPersistence {
  /** @throws {RuntimeError} `CONFIG` when the directory cannot be created or written. */
  create(input: { cwd: string; model: string }): Promise<SessionMeta>
  /** @throws {RuntimeError} `CONFIG` on an empty summary or an unreadable/unwritable file. */
  appendCompaction(id: string, input: { summary: string; focus?: string; retained?: readonly ChatMessage[] }): Promise<CompactionCheckpoint>
  /** Best-effort derived title; a write failure is swallowed by implementations. */
  retitle(id: string, title: string): Promise<void>
  /** Current task list, or [] when the session never used `todo_write`. */
  loadTodos(id: string): Promise<TodoItem[]>
  /** Persist a goal snapshot; `null` writes a tombstone for `/goal clear`. */
  appendGoal(id: string, goal: GoalState | null): Promise<void>
  /** Last valid goal row, or null for an old/never-goal/cleared session. */
  loadGoal(id: string): Promise<GoalState | null>
  /** @throws {RuntimeError} `CONFIG` when the id is unknown, ambiguous or malformed. */
  load(id: string): Promise<SessionRecord>
  list(): Promise<SessionMeta[]>
  /** @throws {RuntimeError} `CONFIG` when the id is malformed. */
  remove(id: string): Promise<void>
}
