/**
 * Credential reuse with DSH (`$DSH_HOME/.credentials.yaml`).
 *
 * Format: flat `REF: value` map, comments preserved on write, 0600. Resolution
 * order is DSH's: process env (read-only, always wins) > credentials file >
 * project `.env` > `$DSH_HOME/.env`. `describe()` never returns the value.
 */
import { chmod, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { RuntimeError } from '../runtime/errors.ts'

/** Write lock acquisition deadline. Source: DSH credential store (2_000 ms). */
const LOCK_TIMEOUT_MS = 2000

type CredentialSource = 'env' | 'file' | 'project-env' | 'user-env' | 'missing'

export interface CredentialStatus {
  ref: string
  configured: boolean
  source: CredentialSource
  writable: boolean
}

/** `$DSH_HOME`, defaulting to `~/.dsh`. */
function dshHome(): string {
  return process.env['DSH_HOME'] ?? join(homedir(), '.dsh')
}

/** Path of the shared DSH credentials file. */
export function credentialsPath(home = dshHome()): string {
  return join(home, '.credentials.yaml')
}

/** Env var name derived from a provider route. */
export function credentialRef(provider: string): string {
  return `${provider.replaceAll(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_API_KEY`
}

/** Parse a flat YAML map; values may be single/double quoted. */
export function parseCredentials(text: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line)
    if (match === null) continue
    const key = match[1]!
    let value = match[2]!.trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (value !== '') map.set(key, value)
  }
  return map
}

/** Parse a dotenv file (`KEY=value`, optional export, quotes). */
export function parseDotEnv(text: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line)
    if (match === null) continue
    let value = match[2]!.trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    map.set(match[1]!, value)
  }
  return map
}

/** Read env > credentials > project .env > user .env. */
export async function resolveCredential(ref: string, cwd = process.cwd(), home = dshHome()): Promise<{ value: string; source: CredentialSource }> {
  const fromEnv = process.env[ref]
  if (fromEnv !== undefined && fromEnv !== '') return { value: fromEnv, source: 'env' }

  const file = await readMap(credentialsPath(home))
  const fromFile = file.get(ref)
  if (fromFile !== undefined) return { value: fromFile, source: 'file' }

  const project = await readMap(join(cwd, '.env'), parseDotEnv)
  const fromProject = project.get(ref)
  if (fromProject !== undefined) return { value: fromProject, source: 'project-env' }

  const user = await readMap(join(home, '.env'), parseDotEnv)
  const fromUser = user.get(ref)
  if (fromUser !== undefined) return { value: fromUser, source: 'user-env' }

  return { value: '', source: 'missing' }
}

/** Redacted status for `whoami` / `doctor`. */
export async function describeCredential(ref: string, cwd = process.cwd(), home = dshHome()): Promise<CredentialStatus> {
  const resolved = await resolveCredential(ref, cwd, home)
  return { ref, configured: resolved.value !== '', source: resolved.source, writable: resolved.source !== 'env' }
}

/** Upsert one key, preserving unrelated lines and comments. */
export async function setCredential(ref: string, value: string, home = dshHome()): Promise<void> {
  if (!/^[A-Za-z0-9_.-]+$/.test(ref)) throw new RuntimeError('CONFIG', `invalid credential ref: ${ref}`)
  if (value.trim() === '') throw new RuntimeError('CONFIG', 'credential value is empty')
  await withLock(credentialsPath(home), async () => {
    const path = credentialsPath(home)
    const text = await readFile(path, 'utf8').catch(() => '')
    const lines = text.split(/\r?\n/)
    const next = `${ref}: ${value}`
    let replaced = false
    for (let index = 0; index < lines.length; index += 1) {
      if (new RegExp(`^\\s*${ref}\\s*:`).test(lines[index]!)) {
        lines[index] = next
        replaced = true
        break
      }
    }
    if (!replaced) {
      while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
      lines.push(next, '')
    }
    await writeSecret(path, lines.join('\n'))
  })
}

/** Remove one key; missing keys are a no-op. */
export async function unsetCredential(ref: string, home = dshHome()): Promise<boolean> {
  return await withLock(credentialsPath(home), async () => {
    const path = credentialsPath(home)
    const text = await readFile(path, 'utf8').catch(() => '')
    if (text === '') return false
    const lines = text.split(/\r?\n/)
    const kept = lines.filter(line => !new RegExp(`^\\s*${ref}\\s*:`).test(line))
    if (kept.length === lines.length) return false
    await writeSecret(path, kept.join('\n'))
    return true
  })
}

/** Read a map file; missing/unreadable files are empty maps. */
async function readMap(path: string, parser: (text: string) => Map<string, string> = parseCredentials): Promise<Map<string, string>> {
  try {
    return parser(await readFile(path, 'utf8'))
  } catch {
    return new Map()
  }
}

/** Atomic 0600 write. */
async function writeSecret(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(`${path}.tmp`, text, { encoding: 'utf8', mode: 0o600 })
  await chmod(`${path}.tmp`, 0o600).catch(() => undefined)
  await rename(`${path}.tmp`, path)
}

/** Cross-process lock via O_EXCL; bounded wait, never silent corruption. */
async function withLock<T>(path: string, run: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`
  await mkdir(dirname(path), { recursive: true })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (;;) {
    try {
      const handle = await open(lock, 'wx', 0o600)
      try {
        return await run()
      } finally {
        await handle.close()
        await unlink(lock).catch(() => undefined)
      }
    } catch (error) {
      if (!isExists(error)) throw error
      if (Date.now() >= deadline) throw new RuntimeError('CONFIG', `credential file is locked: ${lock}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
}

function isExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === 'EEXIST'
}
