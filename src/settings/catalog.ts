/**
 * Provider catalogue, shaped like DSH's `llm` adapters + settings namespaces.
 *
 * A provider owns its native auth env var, its base URL and its models; a model
 * owns context window and output ceiling. Built-ins are code constants, custom
 * providers come from `config.json` (`providers.<id>`), and both merge into one
 * resolved map that the CLI, the TUI and the desktop settings page read.
 */
import { RuntimeError } from '../runtime/errors.ts'

export interface ModelPreset {
  id: string
  label: string
  contextWindow: number
  maxTokens: number
}

export interface ProviderPreset {
  id: string
  label: string
  /** Native auth ref, identical to DSH's env name for that vendor. */
  apiKeyEnv: string
  baseURL: string
  defaultModel: string
  models: ModelPreset[]
  /** Custom providers can be removed; built-ins cannot. */
  custom: boolean
}

/** One `config.json` provider entry (custom route). */
export interface CustomProviderConfig {
  label?: string
  baseURL?: string
  apiKeyEnv?: string
  defaultModel?: string
  models?: { id: string; label?: string; contextWindow?: number; maxTokens?: number }[]
}

/** Built-ins; values are DSH's DeepSeek/OpenAI adapter ceilings. */
export const BUILTIN_PROVIDERS: Readonly<Record<string, ProviderPreset>> = {
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    baseURL: 'https://api.deepseek.com',
    defaultModel: 'deepseek-flash',
    custom: false,
    models: [
      { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash', contextWindow: 1_000_000, maxTokens: 256_000 },
      { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro', contextWindow: 1_000_000, maxTokens: 256_000 },
    ],
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseURL: 'https://api.openai.com',
    defaultModel: 'gpt-4o-mini',
    custom: false,
    models: [
      { id: 'gpt-4o-mini', label: 'GPT-4o mini', contextWindow: 128_000, maxTokens: 16_384 },
      { id: 'gpt-4o', label: 'GPT-4o', contextWindow: 128_000, maxTokens: 16_384 },
    ],
  },
}

/** Unknown/custom models keep the configured cap until a preset says otherwise. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000
export const DEFAULT_MAX_TOKENS = 256_000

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
    apiKeyEnv: entry.apiKeyEnv ?? `${id.replaceAll(/[^A-Za-z0-9]+/gu, '_').toUpperCase()}_API_KEY`,
    baseURL,
    defaultModel,
    models,
    custom: true,
  }
}

export function isBuiltin(id: string): boolean {
  return BUILTIN_PROVIDERS[id] !== undefined
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback
}
