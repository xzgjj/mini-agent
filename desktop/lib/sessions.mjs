/**
 * Pure session/status shaping for the rail and settings drawer.
 * No Electron, no filesystem: renderer-adjacent logic stays unit-testable.
 */

const SESSION_ID = /^[a-f0-9]{4,32}$/i

/** Accept only the header shape the store emits; drop malformed rows. */
export function normalizeSessions(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(item => item !== null && typeof item === 'object')
    .filter(item => SESSION_ID.test(String(item.id ?? '')))
    .map(item => ({
      id: String(item.id),
      title: displayTitle(item.title),
      model: String(item.model ?? ''),
      cwd: String(item.cwd ?? ''),
      createdAt: validDate(item.createdAt)
    }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export function displayTitle(title) {
  const text = String(title ?? '').trim().replaceAll(/\s+/g, ' ')
  return text === '' ? '(新会话)' : text.slice(0, 40)
}

function validDate(value) {
  const date = new Date(String(value ?? ''))
  return Number.isNaN(date.getTime()) ? '1970-01-01T00:00:00.000Z' : date.toISOString()
}

/** Short relative label for the rail; deterministic when `now` is injected. */
export function relativeTime(iso, now = new Date()) {
  const date = new Date(iso)
  const diff = now.getTime() - date.getTime()
  if (Number.isNaN(date.getTime()) || diff < 0) return '刚刚'
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${String(Math.floor(diff / 60_000))} 分钟前`
  if (diff < 86_400_000) return `${String(Math.floor(diff / 3_600_000))} 小时前`
  if (diff < 7 * 86_400_000) return `${String(Math.floor(diff / 86_400_000))} 天前`
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** Turn `doctor --json` into display-safe fields; never expose key values. */
export function normalizeDoctor(payload) {
  const data = payload !== null && typeof payload === 'object' ? payload : {}
  const credential = credentialParts(text(data.credential))
  return {
    version: text(data.version),
    provider: text(data.provider),
    model: text(data.model),
    baseUrl: text(data.baseUrl),
    apiKey: data.apiKey === 'configured' ? 'configured' : 'missing',
    credentialRef: credential.ref,
    credentialSource: credential.source,
    permission: text(data.permission, 'ask'),
    home: text(data.home)
  }
}

function credentialParts(value) {
  const match = /^([A-Z0-9_]+)\s*\(([^)]+)\)/.exec(value)
  return { ref: match?.[1] ?? '', source: match?.[2] ?? '' }
}

function text(value, fallback = '') {
  return value === undefined || value === null ? fallback : String(value)
}

/** Parse `model list` lines into stable choices (provider, model, baseUrl). */
export function parseModelList(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .map(line => line.trim().split(/\s+/))
    .filter(parts => parts.length === 3 && parts[0] !== '')
    .map(parts => ({ provider: parts[0], model: parts[1], baseUrl: parts[2] }))
}
