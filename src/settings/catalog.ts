/**
 * Provider catalogue, shaped like DSH's `llm` adapters + settings namespaces.
 *
 * Vendor rows live in `providers.ts` (one file, pure data); this module owns the
 * merge/validation rules: built-ins are code constants, custom providers come
 * from `config.json` (`providers.<id>`), and both merge into one resolved map
 * that the CLI, the TUI and the desktop settings page read.
 */
import { RuntimeError } from '../runtime/errors.ts'
import { BUILTIN_PROVIDERS } from './providers.ts'
import type { ModelPreset, ProviderApi, ProviderPreset } from './providers.ts'

export { BUILTIN_PROVIDERS }
export type { ModelPreset, ProviderApi, ProviderPreset }

/** One `config.json` provider entry (custom route). */
export interface CustomProviderConfig {
  label?: string
  baseURL?: string
  apiKeyEnv?: string
  api?: string
  defaultModel?: string
  models?: { id: string; label?: string; contextWindow?: number; maxTokens?: number }[]
}

/** Unknown/custom models keep the configured cap until a preset says otherwise. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000
export const DEFAULT_MAX_TOKENS = 256_000

const APIS: readonly ProviderApi[] = ['openai-completions', 'anthropic-messages']

/** Merge built-ins with `providers.<id>` entries; bad shapes fail loudly. */
export function mergeProviders(custom: Record<string, CustomProviderConfig> | undefined): Record<string, ProviderPreset> {
  const merged: Record<string, ProviderPreset> = { ...BUILTIN_PROVIDERS }
  for (const [id, entry] of Object.entries(custom ?? {})) merged[id] = customProvider(id, entry)
  return merged
}

/** Validate and normalize one `providers.<id>` entry; also the write-path guard. */
export function customProvider(id: string, entry: CustomProviderConfig): ProviderPreset {
  if (!/^[a-z][a-z0-9-]{1,30}$/u.test(id)) throw new RuntimeError('CONFIG', `invalid provider id "${id}" (a-z, 0-9, -)`)
  if (isBuiltin(id)) throw new RuntimeError('CONFIG', `provider "${id}" is built in and cannot be redefined`)
  const baseURL = entry.baseURL ?? ''
  if (!URL.canParse(baseURL)) throw new RuntimeError('CONFIG', `providers.${id}.baseURL must be an absolute URL`)
  const models = (entry.models ?? []).map(model => ({
    id: model.id,
    label: model.label ?? model.id,
    contextWindow: positive(model.contextWindow, DEFAULT_CONTEXT_WINDOW),
    maxTokens: positive(model.maxTokens, DEFAULT_MAX_TOKENS),
  }))
  if (models.length === 0) throw new RuntimeError('CONFIG', `providers.${id} needs models[] with at least one id`)
  const defaultModel = entry.defaultModel ?? models[0]?.id ?? ''
  if (!models.some(model => model.id === defaultModel)) {
    throw new RuntimeError('CONFIG', `providers.${id}.defaultModel "${defaultModel}" is not in models[]`)
  }
  return {
    id,
    label: entry.label ?? id,
    api: apiOf(entry.api, `providers.${id}.api`),
    apiKeyEnv: entry.apiKeyEnv ?? `${id.replaceAll(/[^A-Za-z0-9]+/gu, '_').toUpperCase()}_API_KEY`,
    baseURL,
    defaultModel,
    models,
    custom: true,
  }
}

/** One normalization point for the wire protocol, shared by config and CLI. */
function apiOf(value: string | undefined, label = 'api'): ProviderApi {
  if (value === undefined || value === '') return 'openai-completions'
  const api = APIS.find(item => item === value)
  if (api === undefined) throw new RuntimeError('CONFIG', `${label} must be one of ${APIS.join(' | ')}`)
  return api
}

export function isBuiltin(id: string): boolean {
  return BUILTIN_PROVIDERS[id] !== undefined
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback
}
