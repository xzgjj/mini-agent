/**
 * Web configuration, mirroring DSH's `dsh-web` schema.
 *
 * Same names, same defaults, same validation bounds:
 * `web.searchProvider` / `web.fetchProvider` select a registered provider
 * (empty = automatic), `searchMaxResults` caps the sources handed to the model,
 * and each backend keeps its own block (`deepseekApi`, `official`).
 */
import { RuntimeError } from '../runtime/errors.ts'

/**
 * DeepSeek web API defaults.
 *
 * These used to live in `web/deepseek-api.ts`, which made settings import the
 * web layer *and* the web layer import settings — a cycle the import-boundary
 * gate now forbids. Defaults for a backend belong to the config module that
 * validates them; the provider reads them from here.
 */
const DEEPSEEK_WEB_API_BASE_URL = 'https://api.deepseek.com/v1/tools'
const DEEPSEEK_WEB_API_KEY_ENV = 'DEEPSEEK_API_KEY'
const DEEPSEEK_DEFAULT_COUNT = 10


export interface WebFileConfig {
  searchProvider?: string
  fetchProvider?: string
  searchMaxResults?: number
  searchMaxQueries?: number
  searchTimeoutMs?: number
  fetchTimeoutMs?: number
  fetchMaxOutputChars?: number
  deepseekApi?: {
    apiKeyEnv?: string
    baseURL?: string
    count?: number
  }
  official?: {
    baseURL?: string
    model?: string
    maxUses?: number
  }
}

export interface ResolvedWebConfig {
  searchProvider: string
  fetchProvider: string
  searchMaxResults: number
  searchMaxQueries: number
  searchTimeoutMs: number
  fetchTimeoutMs: number
  fetchMaxOutputChars: number
  deepseekApi: { apiKeyEnv: string; baseURL: string; count: number }
  official: { baseURL: string; model: string; maxUses: number }
}

/** DSH defaults: server-side search + local fetch; the API providers opt-in. */
export const WEB_DEFAULTS = {
  searchProvider: 'deepseek-official',
  fetchProvider: 'http',
  searchMaxResults: 8,
  searchMaxQueries: 4,
  searchTimeoutMs: 30_000,
  fetchTimeoutMs: 30_000,
  fetchMaxOutputChars: 200_000,
} as const

const DEEPSEEK_OFFICIAL_BASE_URL = 'https://api.deepseek.com/anthropic/v1'

/** Resolve one layer; every bad value fails loudly instead of half-working. */
export function resolveWebConfig(raw: WebFileConfig | undefined): ResolvedWebConfig {
  const searchProvider = optionalName(raw?.searchProvider, 'web.searchProvider', WEB_DEFAULTS.searchProvider)
  const fetchProvider = optionalName(raw?.fetchProvider, 'web.fetchProvider', WEB_DEFAULTS.fetchProvider)
  const searchMaxResults = optionalInt(raw?.searchMaxResults, 'web.searchMaxResults', WEB_DEFAULTS.searchMaxResults, 1, 10_000)
  const searchMaxQueries = optionalInt(raw?.searchMaxQueries, 'web.searchMaxQueries', WEB_DEFAULTS.searchMaxQueries, 1, 10)
  const searchTimeoutMs = optionalInt(raw?.searchTimeoutMs, 'web.searchTimeoutMs', WEB_DEFAULTS.searchTimeoutMs, 1_000, 600_000)
  const fetchTimeoutMs = optionalInt(raw?.fetchTimeoutMs, 'web.fetchTimeoutMs', WEB_DEFAULTS.fetchTimeoutMs, 1_000, 600_000)
  const fetchMaxOutputChars = optionalInt(raw?.fetchMaxOutputChars, 'web.fetchMaxOutputChars', WEB_DEFAULTS.fetchMaxOutputChars, 1_000, 1_000_000)
  const deepseekApi = raw?.deepseekApi ?? {}
  const official = raw?.official ?? {}
  return {
    searchProvider,
    fetchProvider,
    searchMaxResults,
    searchMaxQueries,
    searchTimeoutMs,
    fetchTimeoutMs,
    fetchMaxOutputChars,
    deepseekApi: {
      apiKeyEnv: optionalEnvName(deepseekApi.apiKeyEnv, 'web.deepseekApi.apiKeyEnv', DEEPSEEK_WEB_API_KEY_ENV),
      baseURL: optionalUrl(deepseekApi.baseURL, 'web.deepseekApi.baseURL', DEEPSEEK_WEB_API_BASE_URL),
      count: optionalInt(deepseekApi.count, 'web.deepseekApi.count', DEEPSEEK_DEFAULT_COUNT, 1, 50),
    },
    official: {
      baseURL: optionalUrl(official.baseURL, 'web.official.baseURL', DEEPSEEK_OFFICIAL_BASE_URL),
      model: optionalName(official.model, 'web.official.model', 'deepseek-v4-flash'),
      maxUses: optionalInt(official.maxUses, 'web.official.maxUses', 5, 1, 20),
    },
  }
}

function optionalName(value: unknown, label: string, fallback: string): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string') throw new RuntimeError('CONFIG', `${label} must be a string`)
  const trimmed = value.trim()
  if (trimmed === '') return fallback
  if (!/^[a-z][a-z0-9-]{1,40}$/u.test(trimmed)) throw new RuntimeError('CONFIG', `${label} must be a provider name (a-z, 0-9, -)`)
  return trimmed
}

/** Credential refs are env-var shaped: upper-case letters, digits, underscores. */
function optionalEnvName(value: unknown, label: string, fallback: string): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !/^[A-Z][A-Z0-9_]{1,64}$/u.test(value.trim())) {
    throw new RuntimeError('CONFIG', `${label} must be an env var name (A-Z, 0-9, _)`)
  }
  return value.trim()
}

function optionalUrl(value: unknown, label: string, fallback: string): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !URL.canParse(value)) throw new RuntimeError('CONFIG', `${label} must be an absolute URL`)
  return value.replace(/\/+$/u, '')
}

function optionalInt(value: unknown, label: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RuntimeError('CONFIG', `${label} must be an integer ${String(min)}-${String(max)}`)
  }
  return value
}

