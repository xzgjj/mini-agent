/**
 * Model detection state, mirroring DSH's settings page data.
 *
 * DSH's models page reads three seams: the adapter catalogue (`ctx.llm`), the
 * credential store (`ctx.credentials.describe`, never the value) and the
 * default-model selection. This module composes the same view from the local
 * catalogue + credential layers so the CLI and the desktop page cannot drift.
 */
import type { ResolvedConfig } from './config.ts'
import type { ProviderPreset } from './catalog.ts'
import { describeCredential } from './credentials.ts'

interface ProviderModelState {
  id: string
  label: string
  contextWindow: number
  maxTokens: number
  current: boolean
}

interface ProviderState {
  id: string
  label: string
  apiKeyEnv: string
  api: string
  baseURL: string
  /** Credential resolved from env / DSH credentials / .env layers. */
  configured: boolean
  source: string
  writable: boolean
  custom: boolean
  disabled: boolean
  current: boolean
  models: ProviderModelState[]
}

interface ModelState {
  current: {
    provider: string
    model: string
    modelLabel: string
    baseUrl: string
    contextWindow: number
    contextWindowLimit: number
    maxTokens: number
    reasoning: string
  }
  providers: ProviderState[]
}

/** One read-only snapshot; every provider is described, selected or not. */
export async function describeModelState(config: ResolvedConfig): Promise<ModelState> {
  const providers: ProviderState[] = []
  for (const preset of Object.values(config.providers)) {
    const credential = await describeCredential(preset.apiKeyEnv)
    providers.push({
      id: preset.id,
      label: preset.label,
      apiKeyEnv: preset.apiKeyEnv,
      api: preset.api,
      baseURL: preset.baseURL,
      configured: credential.configured,
      source: credential.source,
      writable: credential.writable,
      custom: preset.custom,
      disabled: preset.disabled === true,
      current: preset.id === config.model.provider,
      models: modelRows(preset, config),
    })
  }
  return {
    current: {
      provider: config.model.provider,
      model: config.model.model,
      modelLabel: config.modelLabel,
      baseUrl: config.model.baseUrl,
      contextWindow: config.contextWindow,
      contextWindowLimit: config.contextWindowLimit,
      maxTokens: config.maxTokens,
      reasoning: config.reasoningEffort,
    },
    providers,
  }
}

function modelRows(preset: ProviderPreset, config: ResolvedConfig): ProviderModelState[] {
  return preset.models.map(model => ({
    id: model.id,
    label: model.label,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    current: preset.id === config.model.provider && model.id === config.model.model,
  }))
}

