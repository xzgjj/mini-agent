/**
 * Local spill backend: one private directory per session under
 * `$DSH_MIN_HOME/spill`.
 *
 * Layout: `<root>/session-<sha256(sessionId)[0..16]>/<uuid>-<safe tool>.txt`.
 * The session directory is addressable from the session id alone, so deleting a
 * session can remove its spill files without reading the JSONL. Files are
 * created with `wx` (fail if the name exists) and 0600; the root and session
 * directories are 0700. Windows ignores the mode bits, which is expected.
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { SpillSaveInput, SpillSaveResult, SpillStore } from './spill.ts'

interface LocalSpillOptions {
  /** Defaults to `$DSH_MIN_HOME/spill` (or `~/.dsh-min/spill`). */
  root?: string
  /** Files older than this are removed by `cleanupExpired`; 0 disables. */
  cleanupDays?: number
}

export class LocalSpillStore implements SpillStore {
  readonly root: string
  readonly readRoots: readonly string[]
  private readonly cleanupDays: number

  constructor(options: LocalSpillOptions = {}) {
    this.root = options.root ?? join(process.env['DSH_MIN_HOME'] ?? join(homedir(), '.dsh-min'), 'spill')
    this.readRoots = [this.root]
    this.cleanupDays = options.cleanupDays ?? 30
  }

  /**
   * Write one tool body and return its absolute path.
   *
   * @throws Node filesystem errors (`EACCES`, `ENOSPC`, …) to the policy layer,
   *         which keeps the original inline body instead of failing the tool.
   */
  async saveText(input: SpillSaveInput): Promise<SpillSaveResult> {
    const directory = join(this.root, sessionDirectory(input.sessionId))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await bestEffortChmod(this.root, 0o700)
    await bestEffortChmod(directory, 0o700)
    const file = join(directory, `${randomUUID().slice(0, 8)}-${safeName(input.toolName)}.txt`)
    const handle = await open(file, 'wx', 0o600)
    try {
      await handle.writeFile(input.content, 'utf8')
    } finally {
      await handle.close()
    }
    return { locator: file, bytes: Buffer.byteLength(input.content, 'utf8') }
  }

  /** Delete this session's spill directory; a missing directory is fine. */
  async removeSession(sessionId: string | null | undefined): Promise<void> {
    await rm(join(this.root, sessionDirectory(sessionId)), { recursive: true, force: true })
  }

  /** Startup sweep: remove old files, then empty session directories. */
  async cleanupExpired(now = Date.now()): Promise<number> {
    if (this.cleanupDays <= 0) return 0
    const cutoff = now - this.cleanupDays * 24 * 60 * 60 * 1_000
    let removed = 0
    for (const entry of await readdir(this.root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.startsWith('session-')) continue
      removed += await cleanupDirectory(join(this.root, entry.name), cutoff)
    }
    return removed
  }
}

/** Delete files older than `cutoff`, then the directory if it became empty. */
async function cleanupDirectory(directory: string, cutoff: number): Promise<number> {
  const children = await readdir(directory, { withFileTypes: true }).catch(() => null)
  if (children === null) return 0
  let removed = 0
  let empty = true
  for (const child of children) {
    if (!child.isFile() || child.isSymbolicLink()) {
      empty = false
      continue
    }
    const file = join(directory, child.name)
    const info = await stat(file).catch(() => null)
    if (info !== null && info.mtimeMs < cutoff) {
      await rm(file, { force: true }).catch(() => undefined)
      removed += 1
    } else {
      empty = false
    }
  }
  if (empty) await rm(directory, { recursive: true, force: true }).catch(() => undefined)
  return removed
}

/** Stable directory name for one session; also used by `SessionStore.remove`. */
export function sessionDirectory(sessionId: string | null | undefined): string {
  const id = sessionId === null || sessionId === undefined || sessionId === '' ? 'ephemeral' : sessionId
  return `session-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`
}

/** Keep one path segment, drop separators and control characters. */
export function safeName(value: string): string {
  const clean = value.replace(/[^A-Za-z0-9._-]/gu, '_').replace(/^\.+/u, '').slice(0, 40)
  return clean === '' ? 'tool' : clean
}

async function bestEffortChmod(path: string, mode: number): Promise<void> {
  await chmod(path, mode).catch(() => undefined)
}
