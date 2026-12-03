/**
 * Configuration resolution: defaults < config.json < environment < flags.
 *
 * `$DSH_MIN_HOME` (default `~/.dsh-min`) holds `config.json`. Secrets never
 * live here; P3 reads them from the credentials file. Environment variables
 * are the only secret source in P1, which keeps `doctor` honest.
 */
import { readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { RuntimeError } from '../runtime/errors.ts'
import { aliasPermission, permissionHelp } from '../runtime/permissions.ts'
import type { PermissionMode } from '../runtime/types.ts'
import { credentialRef, resolveCredential } from './credentials.ts'

export interface ModelConfig {
  provider: string
  baseUrl: string
  model: string
}

interface FileConfig {
  model?: Partial<ModelConfig>
  permission?: PermissionMode
  theme?: string
  /** Upper bound for the context budget; the model's own limit still wins. */
  contextWindow?: number
}

export interface ResolvedConfig {
  home: string
  model: ModelConfig
  permission: PermissionMode
  apiKey: string
  theme: string
  /** Configured cap before the model limit is applied (default 1M). */
  contextWindowLimit: number
  /** Effective budget: min(config, model max). */
  contextWindow: number
}

/** One model preset with the vendor's context ceiling. */
interface ModelPreset {
  name: string
  contextWindow: number
}

/** Provider presets; DeepSeek is the default because this project grew out of DSH. */
export const PROVIDERS: Readonly<Record<string, { baseUrl: string; model: string; models: readonly ModelPreset[] }>> = {
  deepseek: {
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    models: [
      { name: 'deepseek-chat', contextWindow: 128_000 },
      { name: 'deepseek-reasoner', contextWindow: 128_000 },
    ],
  },
  openai: {
    baseUrl: 'https://api.openai.com',
    model: 'gpt-4o-mini',
    models: [
      { name: 'gpt-4o-mini', contextWindow: 128_000 },
      { name: 'gpt-4o', contextWindow: 128_000 },
    ],
  },
}

/** Default cap the user asked for; a smaller model limit overrides it. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000

/** min(configured, model max); unknown model keeps the configured cap. */
export function effectiveContextWindow(configured: number, modelMax: number | null): number {
  if (modelMax === null || modelMax <= 0) return configured
  return Math.min(configured, modelMax)
}

/** Vendor ceiling for one model, or null for custom/unknown models. */
export function modelWindow(provider: string, model: string): number | null {
  const preset = PROVIDERS[provider]?.models.find(entry => entry.name === model)
  return preset?.contextWindow ?? null
}

/** One row of the `/model` picker; ordered provider-major like `model list`. */
export interface ModelChoice {
  provider: string
  model: string
  baseUrl: string
  contextWindow: number | null
  label: string
}

/** Preset catalogue for the TUI picker and `model list`. */
export function modelChoices(): ModelChoice[] {
  const rows: ModelChoice[] = []
  for (const [provider, preset] of Object.entries(PROVIDERS)) {
    for (const model of preset.models) {
      rows.push({
        provider,
        model: model.name,
        baseUrl: preset.baseUrl,
        contextWindow: model.contextWindow,
        label: `${provider}/${model.name}`,
      })
    }
  }
  return rows
}

/** Resolve the home directory once. */
export function homeDir(): string {
  return process.env['DSH_MIN_HOME'] ?? join(homedir(), '.dsh-min')
}

/** Path of the non-secret config file. */
export function configPath(home = homeDir()): string {
  return join(home, 'config.json')
}

/** Read config.json; a missing file means "all defaults". */
async function readFileConfig(home = homeDir()): Promise<FileConfig> {
  let raw: string
  try {
    raw = await readFile(configPath(home), 'utf8')
  } catch {
    return {}
  }
  try {
    return JSON.parse(raw) as FileConfig
  } catch (error) {
    throw new RuntimeError('CONFIG', `${configPath(home)} is not valid JSON: ${errorMessage(error)}`)
  }
}

/** Merge all layers into one resolved view. */
export async function loadConfig(overrides: { model?: string; baseUrl?: string; provider?: string; permission?: PermissionMode } = {}): Promise<ResolvedConfig> {
  const file = await readFileConfig()
  const provider = overrides.provider ?? file.model?.provider ?? process.env['DSH_MIN_PROVIDER'] ?? 'deepseek'
  const preset = PROVIDERS[provider]
  const model = overrides.model ?? file.model?.model ?? process.env['DSH_MIN_MODEL'] ?? preset?.model
  const baseUrl = overrides.baseUrl ?? file.model?.baseUrl ?? process.env['DSH_MIN_BASE_URL'] ?? preset?.baseUrl
  if (model === undefined) throw new RuntimeError('CONFIG', `unknown provider "${provider}": pass --model or set model in config`)
  if (baseUrl === undefined) throw new RuntimeError('CONFIG', `unknown provider "${provider}": pass --base-url`)
  const permission = normalizePermission(
    overrides.permission ?? file.permission ?? process.env['DSH_MIN_PERMISSION'],
  )
  const limitRaw = Number(process.env['DSH_MIN_CONTEXT_WINDOW'] ?? file.contextWindow ?? DEFAULT_CONTEXT_WINDOW)
  const contextWindowLimit = Number.isFinite(limitRaw) && limitRaw >= 8_000 ? Math.floor(limitRaw) : DEFAULT_CONTEXT_WINDOW
  return {
    home: homeDir(),
    model: { provider, baseUrl, model },
    permission,
    apiKey: await resolveApiKey(provider),
    theme: file.theme ?? 'dsh',
    contextWindowLimit,
    contextWindow: effectiveContextWindow(contextWindowLimit, modelWindow(provider, model)),
  }
}

/** One normalization point for CLI flags, config.json and environment. */
function normalizePermission(raw: string | undefined): PermissionMode {
  if (raw === undefined || raw === '') return 'ask'
  const mode = aliasPermission(raw)
  if (mode === null) throw new RuntimeError('CONFIG', `invalid permission "${raw}" (${permissionHelp()})`)
  return mode
}

/**
 * Secret lookup: generic override, then the DSH-compatible credential layers.
 * `DEEPSEEK_API_KEY` is both the env name and the credentials-file ref, so the
 * same key works for `dsh-min` and DSH without duplication.
 */
async function resolveApiKey(provider: string, cwd = process.cwd()): Promise<string> {
  const generic = process.env['DSH_MIN_API_KEY']
  if (generic !== undefined && generic !== '') return generic
  return (await resolveCredential(credentialRef(provider), cwd)).value
}

/** Public credential lookup for a `/model` switch to another provider. */
export async function apiKeyFor(provider: string, cwd = process.cwd()): Promise<string> {
  return await resolveApiKey(provider, cwd)
}

/** Persist a model selection, preserving unrelated keys. */
export async function saveModel(model: Partial<ModelConfig>, home = homeDir()): Promise<void> {
  const current = await readFileConfig(home)
  const next: FileConfig = { ...current, model: { ...current.model, ...model } }
  await writeAtomic(configPath(home), `${JSON.stringify(next, null, 2)}\n`)
}

/** Write via temp+rename so a crash cannot leave half a config. */
async function writeAtomic(path: string, content: string, mode = 0o600): Promise<void> {
  await writeFile(`${path}.tmp`, content, { encoding: 'utf8', mode })
  await rename(`${path}.tmp`, path)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
