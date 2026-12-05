/**
 * SSRF-safe page fetch: http(s) only, every redirect hop re-resolved and
 * re-checked, bounded bytes/chars, HTML reduced to readable text.
 *
 * The address policy follows REA (`dsh-rea/src/host/web-tools.ts`): reject
 * loopback, private, link-local, multicast and IPv4-mapped private addresses.
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

import { RuntimeError } from '../runtime/errors.ts'
import { VERSION } from '../runtime/version.ts'

const MAX_BYTES = 300_000
const MAX_CHARS = 20_000
const MAX_REDIRECTS = 5
const FETCH_TIMEOUT_MS = 30_000

interface WebFetchResult {
  url: string
  status: number
  contentType: string
  text: string
  truncated: boolean
}

/** True for addresses that must never be reached by a model-initiated fetch. */
export function isPrivateAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase()
  const family = isIP(normalized)
  if (family === 4) return isPrivateIPv4(normalized)
  if (family === 6) return isPrivateIPv6(normalized)
  return true
}

function isPrivateIPv4(address: string): boolean {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true
  const [a, b] = parts as [number, number, number, number]
  if (a === 10 || a === 127 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

function isPrivateIPv6(address: string): boolean {
  const normalized = address.split('%')[0] ?? address
  if (normalized === '::' || normalized === '::1') return true
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(normalized)
  if (mapped !== null) return isPrivateIPv4(mapped[1] ?? '')
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(normalized)
  if (mappedHex !== null) {
    const high = Number.parseInt(mappedHex[1] ?? '0', 16)
    const low = Number.parseInt(mappedHex[2] ?? '0', 16)
    return isPrivateIPv4(`${String(high >> 8)}.${String(high & 0xff)}.${String(low >> 8)}.${String(low & 0xff)}`)
  }
  return /^f[cd]/u.test(normalized) || /^fe[89ab]/u.test(normalized)
}

/** Reject non-http(s), credentials in URL and private hosts before any connection. */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new RuntimeError('TOOL', `web_fetch needs an absolute URL, got "${raw}"`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RuntimeError('TOOL', `web_fetch only supports http/https, got ${url.protocol}`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new RuntimeError('TOOL', 'web_fetch refuses credentials embedded in the URL')
  }
  const host = url.hostname.replace(/^\[/u, '').replace(/\]$/u, '')
  if (isIP(host) !== 0) {
    if (isPrivateAddress(host)) throw new RuntimeError('TOOL', `web_fetch refuses private address ${host}`)
    return url
  }
  if (host === 'localhost' || host.endsWith('.localhost')) throw new RuntimeError('TOOL', 'web_fetch refuses localhost')
  let addresses: { address: string }[]
  try {
    addresses = await lookup(host, { all: true })
  } catch (error) {
    throw new RuntimeError('PROVIDER', `web_fetch cannot resolve ${host}: ${String(error)}`)
  }
  if (addresses.length === 0 || addresses.some(entry => isPrivateAddress(entry.address))) {
    throw new RuntimeError('TOOL', `web_fetch refuses private host ${host}`)
  }
  return url
}

/** Fetch with manual redirects, re-validating every hop, and bounded output. */
export async function fetchPage(raw: string, signal?: AbortSignal): Promise<WebFetchResult> {
  if (signal?.aborted === true) throw new RuntimeError('CANCELED', 'web_fetch canceled before start')
  const controller = new AbortController()
  const timeout = setTimeout(() => { controller.abort(new RuntimeError('TIMEOUT', 'web_fetch timed out')) }, FETCH_TIMEOUT_MS)
  const onAbort = (): void => { controller.abort(new RuntimeError('CANCELED', 'web_fetch canceled')) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    let url = await assertPublicUrl(raw)
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await request(url, controller.signal)
      if (isRedirect(response.status)) {
        const location = response.headers.get('location')
        await response.body?.cancel()
        if (location === null || location === '') throw new RuntimeError('PROVIDER', `redirect ${String(response.status)} without Location`)
        if (hop === MAX_REDIRECTS) throw new RuntimeError('PROVIDER', `web_fetch exceeded ${String(MAX_REDIRECTS)} redirects`)
        url = await assertPublicUrl(new URL(location, url).toString())
        continue
      }
      return await readBody(url, response)
    }
    throw new RuntimeError('PROVIDER', 'web_fetch redirect loop')
  } catch (error) {
    if (controller.signal.aborted) {
      const reason = controller.signal.reason
      throw reason instanceof RuntimeError ? reason : new RuntimeError('CANCELED', 'web_fetch canceled')
    }
    if (error instanceof RuntimeError) throw error
    throw new RuntimeError('PROVIDER', `web_fetch failed: ${String(error)}`)
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', onAbort)
  }
}

async function request(url: URL, signal: AbortSignal): Promise<Response> {
  try {
    return await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: {
        accept: 'text/html, text/plain, application/json, application/xml;q=0.9, */*;q=0.5',
        'user-agent': `mini-agent/${VERSION}`,
      },
    })
  } catch (error) {
    if (signal.aborted) {
      const reason = signal.reason
      throw reason instanceof RuntimeError ? reason : new RuntimeError('CANCELED', 'web_fetch canceled')
    }
    throw new RuntimeError('PROVIDER', `web_fetch request failed: ${String(error)}`)
  }
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

async function readBody(url: URL, response: Response): Promise<WebFetchResult> {
  if (!response.ok) {
    await response.body?.cancel()
    throw new RuntimeError('PROVIDER', `web_fetch HTTP ${String(response.status)} for ${url.toString()}`)
  }
  const contentType = response.headers.get('content-type') ?? ''
  if (!isTextual(contentType)) {
    await response.body?.cancel()
    throw new RuntimeError('TOOL', `web_fetch refuses non-text content: ${contentType}`)
  }
  const bytes = await readLimited(response)
  const raw = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  const text = contentType.includes('html') ? htmlToText(raw) : raw.trim()
  const truncated = bytes.length >= MAX_BYTES || text.length > MAX_CHARS
  return {
    url: url.toString(),
    status: response.status,
    contentType,
    text: text.slice(0, MAX_CHARS),
    truncated,
  }
}

async function readLimited(response: Response): Promise<Uint8Array> {
  if (response.body === null) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      chunks.push(value)
      total += value.length
      if (total >= MAX_BYTES) break
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  const out = new Uint8Array(Math.min(total, MAX_BYTES))
  let offset = 0
  for (const chunk of chunks) {
    const room = out.length - offset
    if (room <= 0) break
    out.set(chunk.subarray(0, room), offset)
    offset += Math.min(chunk.length, room)
  }
  return out
}

function isTextual(contentType: string): boolean {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  return type === '' || type.startsWith('text/') || type === 'application/json' || type === 'application/xml' || type === 'application/xhtml+xml'
}

/** Strip scripts/styles/tags and decode the handful of entities that matter. */
export function htmlToText(html: string): string {
  const withoutHidden = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, ' ')
    .replace(/<!--[\s\S]*?-->/gu, ' ')
  const text = withoutHidden
    .replace(/<br\b[^>]*>/giu, '\n')
    .replace(/<\/?(p|div|li|tr|h[1-6]|section|article)\b[^>]*>/giu, '\n')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'")
    .replace(/&amp;/giu, '&')
  return text
    .split('\n')
    .map(line => line.replace(/\s+/gu, ' ').trim())
    .filter((line, index, lines) => line !== '' || (index > 0 && lines[index - 1] !== ''))
    .join('\n')
    .trim()
}
