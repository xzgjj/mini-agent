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

/** One `config.json` provider entry (custom route, or a disabled built-in). */
export interface CustomProviderConfig {
  label?: string
  baseURL?: string
  apiKeyEnv?: string
  api?: string
  defaultModel?: string
  models?: {
    id: string
    label?: string
    contextWindow?: number
    maxTokens?: number
    /** Same vocabulary as built-in presets, so a custom route can declare vision too. */
    inputModalities?: ('text' | 'image')[]
  }[]
  /** Built-in rows can be removed from the model page without touching the code catalogue. */
  disabled?: boolean
}

/** Unknown/custom models keep the configured cap until a preset says otherwise. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000
export const DEFAULT_MAX_TOKENS = 256_000

const APIS: readonly ProviderApi[] = ['openai-completions', 'anthropic-messages']

/** Merge built-ins with `providers.<id>` entries; bad shapes fail loudly. */
export function mergeProviders(custom: Record<string, CustomProviderConfig> | undefined): Record<string, ProviderPreset> {
  const merged: Record<string, ProviderPreset> = { ...BUILTIN_PROVIDERS }
  for (const [id, entry] of Object.entries(custom ?? {})) {
    // 内置厂商只允许一个开关：从模型页移除（deepseek 是置顶行，不能移除）。
    if (isBuiltin(id)) {
      if (entry.disabled !== true) {
        const extra = Object.keys(entry).filter(key => key !== 'disabled')
        if (extra.length > 0) throw new RuntimeError('CONFIG', `providers.${id} is built in; only "disabled" is allowed (got ${extra.join(', ')})`)
        continue
      }
      if (id === PINNED_PROVIDER) throw new RuntimeError('CONFIG', `provider "${id}" is pinned and cannot be removed`)
      merged[id] = { ...BUILTIN_PROVIDERS[id]!, disabled: true }
      continue
    }
    merged[id] = customProvider(id, entry)
  }
  return merged
}

/** 置顶的默认厂商：唯一不可删除的一条。 */
export const PINNED_PROVIDER = 'deepseek'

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
    ...(model.inputModalities === undefined ? {} : { inputModalities: modalitiesOf(model.inputModalities, `providers.${id}.models[${model.id}].inputModalities`) }),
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

const MODALITIES: readonly ('text' | 'image')[] = ['text', 'image']

/** Custom routes may declare vision; anything outside the vocabulary is rejected. */
function modalitiesOf(value: readonly string[], label: string): ('text' | 'image')[] {
  const picked = value.filter((item): item is 'text' | 'image' => MODALITIES.includes(item as 'text' | 'image'))
  if (picked.length !== value.length || picked.length === 0) {
    throw new RuntimeError('CONFIG', `${label} must be a non-empty subset of ${MODALITIES.join(' | ')}`)
  }
  return [...new Set(picked)]
}

export function isBuiltin(id: string): boolean {
  return BUILTIN_PROVIDERS[id] !== undefined
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback
}
