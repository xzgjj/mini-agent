/**
 * Assemble the web seam from configuration.
 *
 * Registration order and defaults mirror DSH's `dsh-base`: server-side search
 * (`deepseek-official`) plus the local fetcher (`http`) are always present; the
 * Search/Fetch API providers are registered but stay unselected until
 * `web.searchProvider` / `web.fetchProvider` point at them.
 */
import type { ResolvedWebConfig } from '../settings/web.ts'
import { DeepSeekFetchApiProvider, DeepSeekSearchApiProvider } from './deepseek-api.ts'
import { HttpFetchProvider } from './http.ts'
import { DeepSeekOfficialProvider } from './search.ts'
import { WebRuntime } from './seam.ts'
import { WebToolSource } from './tools.ts'

interface WebRuntimeOptions {
  /** Chat route key; server-side search reuses it when present. */
  chatApiKey?: string
  cwd?: string
  /** Injectable for tests; defaults to global fetch. */
  fetcher?: typeof fetch
}

/** Build one runtime; callers keep it for the process lifetime. */
export function createWebRuntime(config: ResolvedWebConfig, options: WebRuntimeOptions = {}): WebRuntime {
  const runtime = new WebRuntime(() => ({ searchProvider: config.searchProvider, fetchProvider: config.fetchProvider }))
  runtime.registerSearch(new DeepSeekOfficialProvider({
    apiKey: options.chatApiKey ?? '',
    baseUrl: config.official.baseURL,
    model: config.official.model,
    maxUses: config.official.maxUses,
    ...(options.fetcher === undefined ? {} : { fetch: options.fetcher }),
  }))
  runtime.registerSearch(new DeepSeekSearchApiProvider({
    apiKeyEnv: config.deepseekApi.apiKeyEnv,
    baseURL: config.deepseekApi.baseURL,
    count: config.deepseekApi.count,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  }))
  runtime.registerFetch(new DeepSeekFetchApiProvider({
    apiKeyEnv: config.deepseekApi.apiKeyEnv,
    baseURL: config.deepseekApi.baseURL,
    count: config.deepseekApi.count,
  }))
  runtime.registerFetch(new HttpFetchProvider())
  return runtime
}

/** Compose the model-facing `web` tool source from the same configuration. */
export function createWebToolSource(config: ResolvedWebConfig, options: WebRuntimeOptions = {}): WebToolSource {
  return new WebToolSource(createWebRuntime(config, options), {
    searchMaxResults: config.searchMaxResults,
    searchMaxQueries: config.searchMaxQueries,
    searchTimeoutMs: config.searchTimeoutMs,
    fetchTimeoutMs: config.fetchTimeoutMs,
    fetchMaxOutputChars: config.fetchMaxOutputChars,
  })
}


