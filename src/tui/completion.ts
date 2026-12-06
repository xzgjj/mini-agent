/**
 * Pure completion helpers for the TUI and desktop: a trailing `@path` token
 * and a leading `/command` token. Candidate listing never escapes the cwd.
 */
import { readdir, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

export interface CompletionToken {
  /** Index of the token start, including the `@` or `/`. */
  start: number
  /** Cursor index; the caller replaces `[start, end)`. */
  end: number
  query: string
  quoted: boolean
}

export interface CompletionItem {
  label: string
  value: string
  directory?: boolean
}

/** Commands shown by the `/` panel; descriptions are UI-only. */
const SLASH_COMMANDS: readonly { value: string; label: string }[] = [
  { value: '/model', label: '/model — 切换模型' },
  { value: '/config', label: '/config — 查看配置' },
  { value: '/tools', label: '/tools — 工具源与健康状态' },
  { value: '/context', label: '/context — 上下文用量、set/reset' },
  { value: '/compact', label: '/compact — 压缩上下文（可带关注点）' },
  { value: '/permission', label: '/permission — 权限模式' },
  { value: '/goal', label: '/goal — 目标：查看/创建/暂停/恢复/清除' },
  { value: '/new', label: '/new — 新会话' },
  { value: '/session', label: '/session — 当前会话' },
  { value: '/clear', label: '/clear — 清屏' },
  { value: '/help', label: '/help — 帮助' },
  { value: '/exit', label: '/exit — 退出' },
]

/** Find the `@` token ending at the cursor; quoted paths may contain spaces. */
export function atToken(text: string, cursor: number): CompletionToken | null {
  const prefix = text.slice(0, cursor)
  const at = prefix.lastIndexOf('@')
  if (at < 0) return null
  if (at > 0 && !/\s/u.test(prefix[at - 1] ?? '')) return null
  const raw = prefix.slice(at + 1)
  if (raw.startsWith('"')) return { start: at, end: cursor, query: raw.slice(1), quoted: true }
  if (/\s/u.test(raw)) return null
  return { start: at, end: cursor, query: raw, quoted: false }
}

/** Find a leading slash command; a space ends the command token. */
export function slashToken(text: string, cursor: number): CompletionToken | null {
  const prefix = text.slice(0, cursor)
  if (!prefix.startsWith('/') || /\s/u.test(prefix)) return null
  return { start: 0, end: cursor, query: prefix.slice(1), quoted: false }
}

export function slashItems(query: string): CompletionItem[] {
  const lower = query.toLowerCase()
  return SLASH_COMMANDS
    .filter(item => item.value.slice(1).toLowerCase().startsWith(lower))
    .map(item => ({ label: item.label, value: item.value }))
}

/**
 * List direct children of the token's directory. Absolute paths and `..`
 * escapes are refused, so the panel only reveals files under `cwd`.
 */
export async function fileItems(cwd: string, query: string, limit = 20): Promise<CompletionItem[]> {
  const normalized = query.replace(/\\/gu, '/')
  const slash = normalized.lastIndexOf('/')
  const dirPart = slash < 0 ? '' : normalized.slice(0, slash + 1)
  const prefix = slash < 0 ? normalized : normalized.slice(slash + 1)
  if (isAbsolute(dirPart)) return []
  const target = resolve(cwd, dirPart === '' ? '.' : dirPart)
  if (!within(cwd, target)) return []
  let realTarget
  let realCwd
  try {
    realTarget = await realpath(target)
    realCwd = await realpath(cwd)
  } catch {
    return []
  }
  if (!within(realCwd, realTarget)) return []
  let entries
  try {
    entries = await readdir(realTarget, { withFileTypes: true })
  } catch {
    return []
  }
  const lower = prefix.toLowerCase()
  const allowHidden = prefix.startsWith('.')
  return entries
    .filter(entry => (allowHidden || !entry.name.startsWith('.')) && entry.name.toLowerCase().startsWith(lower))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map(entry => {
      const path = `${dirPart}${entry.name}${entry.isDirectory() ? '/' : ''}`.split(sep).join('/')
      return { label: `${entry.isDirectory() ? '📁' : '📄'} ${path}`, value: path, directory: entry.isDirectory() }
    })
}

/** Replace the token with a safely quoted `@path` (or leave a directory open). */
export function applyFileToken(_token: CompletionToken, item: CompletionItem): { text: string; cursor: number; keepOpen: boolean } {
  const quoted = item.value.includes(' ')
  const inserted = `@${quoted ? `"${item.value}"` : item.value}`
  return { text: inserted, cursor: inserted.length, keepOpen: item.directory === true }
}

/** Replace the slash token; argument-taking commands get one trailing space. */
export function applySlashToken(item: CompletionItem): string {
  const needsSpace = item.value === '/model' || item.value === '/context' || item.value === '/permission' || item.value === '/goal' || item.value === '/compact' || item.value === '/session'
  return needsSpace ? `${item.value} ` : item.value
}

function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}
