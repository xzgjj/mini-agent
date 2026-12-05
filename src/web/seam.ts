/**
 * Web capability seam, aligned with DSH's `dsh-web`.
 *
 * Vocabulary (search / fetch / sources / truncated), provider registry,
 * selection rules and error codes are copied from `dsh-web` so the same
 * configuration and the same failure messages mean the same thing here.
 * Providers are registered, never imported directly: a caller only sees
 * `WebRuntime`.
 */
import { RuntimeError } from '../runtime/errors.ts'
import type { RuntimeErrorCode } from '../runtime/errors.ts'

/** DSH web error vocabulary; every code maps onto one runtime exit code. */
type WebErrorCode =
  | 'WEB_PROVIDER_CONFIGURED_MISSING'
  | 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE'
  | 'WEB_PROVIDER_UNAVAILABLE'
  | 'WEB_PROVIDER_AMBIGUOUS'
  | 'WEB_PROVIDER_CREDENTIAL_MISSING'
  | 'WEB_PROVIDER_ERROR'
  | 'WEB_ABORTED'

const RUNTIME_CODE: Readonly<Record<WebErrorCode, RuntimeErrorCode>> = {
  WEB_PROVIDER_CONFIGURED_MISSING: 'CONFIG',
  WEB_PROVIDER_CONFIGURED_UNAVAILABLE: 'CONFIG',
  WEB_PROVIDER_UNAVAILABLE: 'CONFIG',
  WEB_PROVIDER_AMBIGUOUS: 'CONFIG',
  WEB_PROVIDER_CREDENTIAL_MISSING: 'AUTH',
  WEB_PROVIDER_ERROR: 'PROVIDER',
  WEB_ABORTED: 'CANCELED',
}

/** One web failure: a runtime error that still carries the DSH code. */
export class WebError extends RuntimeError {
  readonly webCode: WebErrorCode

  constructor(webCode: WebErrorCode, message: string, cause?: unknown) {
    super(RUNTIME_CODE[webCode], message, cause)
    this.name = 'WebError'
    this.webCode = webCode
  }
}

/** Narrowing helper for callers that re-map provider failures. */
function isWebError(value: unknown): value is WebError {
  return value instanceof WebError
}

/** One search hit; only `url` is guaranteed. */
export interface WebSource {
  url: string
  title?: string
  snippet?: string
  publishedAt?: string
}

/** Provider-shaped search result; `truncated` is optional so providers stay dumb. */
export interface ProviderSearchResult {
  sources: WebSource[]
  truncated?: boolean
}

/** Search result after the seam applied `maxResults`. */
export interface WebSearchResult {
  sources: WebSource[]
  truncated: boolean
}

/** Fetched page; `kind` says how `content` was produced. */
export interface WebFetchResult {
  url: string
  statusCode: number
  body: { kind: 'html' | 'text'; content: string }
  truncated: boolean
}

export interface WebSearchRequest {
  query: string
  signal?: AbortSignal
}

export interface WebFetchRequest {
  url: string
  signal?: AbortSignal
}

/** A search backend. `available()` must be cheap and side-effect free. */
export interface WebSearchProvider {
  readonly id: string
  available(): boolean
  /** Human-readable reason for `available() === false`. */
  unavailableReason?(): string
  search(request: WebSearchRequest): Promise<ProviderSearchResult>
}

/** A fetch backend. */
export interface WebFetchProvider {
  readonly id: string
  available(): boolean
  unavailableReason?(): string
  fetch(request: WebFetchRequest): Promise<WebFetchResult>
}

/** Configured provider ids; an empty string means "automatic". */
interface WebSelection {
  searchProvider?: string
  fetchProvider?: string
}

interface ProviderInfo {
  id: string
  available: boolean
  detail?: string
}

/** Cap a provider result set; never mutates the provider's array. */
export function capSources(sources: readonly WebSource[], maxResults: number): WebSearchResult {
  if (!Array.isArray(sources)) {
    throw new WebError('WEB_PROVIDER_ERROR', 'web search provider returned no source list')
  }
  const limit = Math.max(1, Math.floor(maxResults))
  if (sources.length <= limit) return { sources: [...sources], truncated: false }
  return { sources: sources.slice(0, limit), truncated: true }
}

/**
 * The single web entry point. Mirrors DSH's selection table:
 * configured+available wins, configured+missing/unavailable is an error,
 * exactly one available wins, none or several are errors.
 */
export class WebRuntime {
  private readonly searchProviders = new Map<string, WebSearchProvider>()
  private readonly fetchProviders = new Map<string, WebFetchProvider>()
  private readonly selection: () => WebSelection

  constructor(selection: () => WebSelection = () => ({})) {
    this.selection = selection
  }

  registerSearch(provider: WebSearchProvider): () => void {
    this.searchProviders.set(provider.id, provider)
    return () => this.searchProviders.delete(provider.id)
  }

  registerFetch(provider: WebFetchProvider): () => void {
    this.fetchProviders.set(provider.id, provider)
    return () => this.fetchProviders.delete(provider.id)
  }

  /** Search through the selected provider; failures are WebError. */
  async search(query: string, options: { maxResults: number; signal?: AbortSignal }): Promise<WebSearchResult> {
    const provider = this.pickSearch()
    const { signal } = options
    try {
      const result = await provider.search({ query, ...(signal === undefined ? {} : { signal }) })
      return capSources(result.sources, options.maxResults)
    } catch (error) {
      throw this.providerFailure('search', provider.id, error)
    }
  }

  /** Fetch through the selected provider; failures are WebError. */
  async fetch(url: string, options: { signal?: AbortSignal } = {}): Promise<WebFetchResult> {
    const provider = this.pickFetch()
    const { signal } = options
    try {
      return await provider.fetch({ url, ...(signal === undefined ? {} : { signal }) })
    } catch (error) {
      throw this.providerFailure('fetch', provider.id, error)
    }
  }

  /** Registry snapshot for `web status` and `/tools`. */
  describe(): { search: ProviderInfo[]; fetch: ProviderInfo[]; selection: WebSelection } {
    return {
      search: [...this.searchProviders.values()].map(describeProvider),
      fetch: [...this.fetchProviders.values()].map(describeProvider),
      selection: this.selection(),
    }
  }

  private pickSearch(): WebSearchProvider {
    const id = this.selection().searchProvider ?? ''
    const providers = [...this.searchProviders.values()]
    return pickProvider('web search', id, providers)
  }

  private pickFetch(): WebFetchProvider {
    const id = this.selection().fetchProvider ?? ''
    const providers = [...this.fetchProviders.values()]
    return pickProvider('web fetch', id, providers)
  }

  private providerFailure(kind: 'search' | 'fetch', id: string, error: unknown): WebError {
    if (isWebError(error)) return error
    const aborted = isAbort(error)
    const detail = error instanceof Error ? error.message : String(error)
    return new WebError(
      aborted ? 'WEB_ABORTED' : 'WEB_PROVIDER_ERROR',
      `${String(kind)} through "${id}" failed: ${detail}`,
      error,
    )
  }
}

/** Shared selection rule for both provider kinds. */
function pickProvider<T extends { id: string; available(): boolean; unavailableReason?(): string }>(
  label: string,
  configured: string,
  providers: readonly T[],
): T {
  if (configured !== '') {
    const match = providers.find(provider => provider.id === configured)
    if (match === undefined) {
      throw new WebError('WEB_PROVIDER_CONFIGURED_MISSING', `configured ${label} provider "${configured}" is not registered`)
    }
    if (!match.available()) {
      throw new WebError(
        'WEB_PROVIDER_CONFIGURED_UNAVAILABLE',
        `configured ${label} provider "${configured}" is not available${suffix(match)}`,
      )
    }
    return match
  }
  const available = providers.filter(provider => provider.available())
  if (available.length === 1) return available[0]!
  if (available.length === 0) throw new WebError('WEB_PROVIDER_UNAVAILABLE', `no ${label} provider is available`)
  throw new WebError(
    'WEB_PROVIDER_AMBIGUOUS',
    `multiple ${label} providers are available; configure web.${label.startsWith('web fetch') ? 'fetchProvider' : 'searchProvider'}`,
  )
}

function suffix(provider: { unavailableReason?(): string }): string {
  const reason = provider.unavailableReason?.()
  return reason === undefined || reason === '' ? '' : `: ${reason}`
}

function describeProvider(provider: WebSearchProvider | WebFetchProvider): ProviderInfo {
  const available = provider.available()
  const reason = provider.unavailableReason?.()
  return {
    id: provider.id,
    available,
    ...(available || reason === undefined || reason === '' ? {} : { detail: reason }),
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}




