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

interface SessionMeta {
  id: string
  createdAt: string
  cwd: string
  model: string
  title: string
}

interface Session {
  meta: SessionMeta
  messages: ChatMessage[]
}

interface HeaderLine extends SessionMeta {
  type: 'header'
  v: 1
}

type StoredLine = HeaderLine | { type: 'message'; message: ChatMessage } | { type: 'title'; title: string }

/** Append-only JSONL session store. */
export class SessionStore {
  readonly root: string

  constructor(root = join(homedir(), '.dsh-min', 'sessions')) {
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

  /** Persist a derived title (first user line). */
  async retitle(id: string, title: string): Promise<void> {
    await appendFile(this.path(id), `${JSON.stringify({ type: 'title', title })}\n`, 'utf8').catch(() => undefined)
  }

  /** Load a session by full id or unique prefix. */
  async load(id: string): Promise<Session> {
    const resolved = await this.resolve(id)
    const raw = await readFile(this.path(resolved), 'utf8')
    const lines = raw.split('\n').filter(line => line.trim() !== '')
    let header: HeaderLine | null = null
    const messages: ChatMessage[] = []
    let title = ''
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
    }
    if (header === null) throw new RuntimeError('CONFIG', `session ${id} has no header`)
    return { meta: { ...header, title: title === '' ? deriveTitle(messages) : title }, messages }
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
        const first = raw.split('\n', 1)[0] ?? ''
        const parsed = JSON.parse(first) as HeaderLine
        if (parsed.type === 'header') metas.push(parsed)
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
