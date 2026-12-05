/**
 * DeepSeek Search / Fetch API providers (new-style web API).
 *
 * Wire format follows the official guide
 * https://api-docs.deepseek.com/zh-cn/guides/search/ and DSH's
 * `dsh-web-deepseek-api`: `POST {baseURL}/search` with `{query, count,
 * need_content, ori_question?}` returns `{results: [{url, title, snippet}]}`,
 * `POST {baseURL}/fetch` with `{url}` returns `{content}`.
 *
 * Credentials come from the shared DSH credential layers; the key never
 * travels through argv or logs.
 */
import { RuntimeError } from '../runtime/errors.ts'
import { resolveCredential } from '../settings/credentials.ts'
import { WebError } from './seam.ts'
import type { ProviderSearchResult, WebFetchResult, WebFetchProvider, WebSearchProvider } from './seam.ts'

const DEEPSEEK_SEARCH_API_PROVIDER_ID = 'deepseek-search-api'
const DEEPSEEK_FETCH_API_PROVIDER_ID = 'deepseek-fetch-api'
/** DSH's default endpoint base; `/search` and `/fetch` are appended. */
export const DEEPSEEK_WEB_API_BASE_URL = 'https://api.deepseek.com/v1/tools'
/** DSH's default credential ref for the web API. */
export const DEEPSEEK_WEB_API_KEY_ENV = 'DEEPSEEK_API_KEY'
/** DSH's default result count (1-50, upstream default 10). */
export const DEEPSEEK_DEFAULT_COUNT = 10
/** Per-request ceiling used by the official guide examples. */
const DEEPSEEK_WEB_TIMEOUT_MS = 20_000

interface DeepSeekApiConfig {
  apiKey?: string
  apiKeyEnv: string
  baseURL: string
  count: number
  cwd?: string
}

interface RemoteResult {
  status: number
  data: unknown
}

/** Shared transport: one POST, JSON in, JSON (or text) out, bounded. */
async function postJson(url: string, body: unknown, apiKey: string, signal?: AbortSignal): Promise<RemoteResult> {
  const controller = new AbortController()
  const abort = (reason: unknown): void => controller.abort(reason)
  signal?.addEventListener('abort', () => abort(signal.reason), { once: true })
  const timer = setTimeout(() => controller.abort(new DOMException('web api timed out', 'TimeoutError')), DEEPSEEK_WEB_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const text = await response.text()
    if (!response.ok) {
      throw new WebError(
        'WEB_PROVIDER_ERROR',
        `${url} returned HTTP ${String(response.status)}${describeBody(text, response.status)}`,
      )
    }
    try {
      return { status: response.status, data: JSON.parse(text) as unknown }
    } catch {
      throw new WebError('WEB_PROVIDER_ERROR', `${url} returned a non-JSON response (HTTP ${String(response.status)})`)
    }
  } catch (error) {
    if (error instanceof WebError || error instanceof RuntimeError) throw error
    if (isAbort(error)) throw new WebError('WEB_ABORTED', `web api request aborted: ${url}`, error)
    throw new WebError('WEB_PROVIDER_ERROR', `web api request failed: ${url}`, error)
  } finally {
    clearTimeout(timer)
  }
}

/** 401/403 gets the shared "create or check a key" hint, like DSH. */
function describeBody(text: string, status: number): string {
  const trimmed = text.trim()
  const message = trimmed === '' ? '' : `: ${trimmed.slice(0, 300)}`
  if (status === 401 || status === 403) {
    return `${message}${message === '' ? ': ' : ' '}Create or check a DeepSeek API key, then save it as DEEPSEEK_API_KEY`
  }
  return message
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

/** Map the documented search payload; invalid items are skipped, not guessed. */
export function mapSearchResponse(payload: unknown, count: number): ProviderSearchResult {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new WebError('WEB_PROVIDER_ERROR', 'DeepSeek search returned an invalid payload: expected an object')
  }
  const results = (payload as { results?: unknown }).results
  if (!Array.isArray(results)) {
    throw new WebError('WEB_PROVIDER_ERROR', 'DeepSeek search returned an invalid payload: "results" must be an array')
  }
  const sources: ProviderSearchResult['sources'] = []
  for (const item of results) {
    if (item === null || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const url = typeof row['url'] === 'string' ? row['url'].trim() : ''
    const snippet = typeof row['snippet'] === 'string' ? row['snippet'].trim() : ''
    const title = typeof row['title'] === 'string' ? row['title'].trim() : ''
    if (url === '' || snippet === '') continue
    const publishedAt = typeof row['datePublished'] === 'string' ? row['datePublished'].trim() : ''
    sources.push({
      url,
      title,
      snippet,
      ...(publishedAt === '' ? {} : { publishedAt }),
    })
    if (sources.length >= count) break
  }
  return { sources }
}

/** Map the documented fetch payload; only HTTP 200 carries usable text. */
export function mapFetchResponse(payload: unknown): WebFetchResult {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new WebError('WEB_PROVIDER_ERROR', 'DeepSeek fetch returned an invalid payload: expected an object')
  }
  const row = payload as Record<string, unknown>
  const content = typeof row['content'] === 'string' ? row['content'] : ''
  if (content === '') {
    throw new WebError('WEB_PROVIDER_ERROR', 'DeepSeek fetch returned an invalid payload: "content" must be a string')
  }
  const statusCode = typeof row['statusCode'] === 'number' ? row['statusCode'] : 0
  if (statusCode !== 200) {
    throw new WebError('WEB_PROVIDER_ERROR', `DeepSeek fetch returned HTTP ${String(statusCode)}: ${content.slice(0, 300)}`)
  }
  return { url: typeof row['url'] === 'string' ? row['url'] : '', statusCode, body: { kind: 'html', content }, truncated: false }
}

/** Resolve the key through the shared credential layers; empty means missing. */
async function resolveApiKey(config: DeepSeekApiConfig, providerId: string): Promise<string> {
  if (config.apiKey !== undefined && config.apiKey !== '') return config.apiKey
  const resolved = await resolveCredential(config.apiKeyEnv, config.cwd ?? process.cwd())
  if (resolved.value === '') {
    throw new WebError('WEB_PROVIDER_CREDENTIAL_MISSING', `web provider "${providerId}" requires an API key (${config.apiKeyEnv})`)
  }
  return resolved.value
}

/** `deepseek-search-api`: official `/search` provider. */
export class DeepSeekSearchApiProvider implements WebSearchProvider {
  readonly id = DEEPSEEK_SEARCH_API_PROVIDER_ID
  private readonly config: DeepSeekApiConfig

  constructor(config: DeepSeekApiConfig) {
    this.config = config
  }

  available(): boolean {
    return URL.canParse(this.config.baseURL) && Number.isInteger(this.config.count) && this.config.count >= 1 && this.config.count <= 50
  }

  unavailableReason(): string {
    if (!URL.canParse(this.config.baseURL)) return `invalid baseURL "${this.config.baseURL}"`
    return `count must be an integer 1-50, got ${String(this.config.count)}`
  }

  async search(request: { query: string; signal?: AbortSignal }): Promise<ProviderSearchResult> {
    const apiKey = await resolveApiKey(this.config, this.id)
    const body = { query: request.query, count: this.config.count, need_content: false }
    const remote = await postJson(`${this.config.baseURL}/search`, body, apiKey, request.signal)
    return mapSearchResponse(remote.data, this.config.count)
  }
}

/** `deepseek-fetch-api`: official `/fetch` provider. */
export class DeepSeekFetchApiProvider implements WebFetchProvider {
  readonly id = DEEPSEEK_FETCH_API_PROVIDER_ID
  private readonly config: DeepSeekApiConfig

  constructor(config: DeepSeekApiConfig) {
    this.config = config
  }

  available(): boolean {
    return URL.canParse(this.config.baseURL)
  }

  unavailableReason(): string {
    return `invalid baseURL "${this.config.baseURL}"`
  }

  async fetch(request: { url: string; signal?: AbortSignal }): Promise<WebFetchResult> {
    const apiKey = await resolveApiKey(this.config, this.id)
    const remote = await postJson(`${this.config.baseURL}/fetch`, { url: request.url }, apiKey, request.signal)
    return mapFetchResponse(remote.data)
  }
}






