/**
 * Configuration resolution: defaults < config.json < environment < flags.
 *
 * `$DSH_MIN_HOME` (default `~/.dsh-min`) holds `config.json`. Secrets never
 * live here; P3 reads them from the credentials file. Environment variables
 * are the only secret source in P1, which keeps `doctor` honest.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { RuntimeError } from '../runtime/errors.ts'
import { aliasPermission, permissionHelp } from '../runtime/permissions.ts'
import type { PermissionMode } from '../runtime/types.ts'
import { credentialRef, resolveCredential } from './credentials.ts'
import { resolveWebConfig } from './web.ts'
import type { ResolvedWebConfig, WebFileConfig } from './web.ts'

export interface ModelConfig {
  provider: string
  baseUrl: string
  model: string
}

/** Reasoning modes exposed by the current DeepSeek V4.1 route. */
export type ReasoningEffort = 'off' | 'high' | 'max'

/** One stdio MCP server; names are the model-facing namespace. */
export interface McpServerConfig {
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string
  toolCallTimeoutMs: number
}

/** One configured CLI program exposed as a model tool (no shell). */
export interface CliToolConfig {
  command: string
  args: string[]
  description: string
  readOnly: boolean
  cwd?: string
}

interface FileConfig {
  model?: Partial<ModelConfig>
  permission?: PermissionMode
  theme?: string
  /** Upper bound for the context budget; the model's own limit still wins. */
  contextWindow?: number
  /** Per-request output cap; the model's own cap still wins. */
  maxTokens?: number
  reasoningEffort?: ReasoningEffort
  /** Web search/fetch providers and tool limits (DSH `web.*` schema). */
  web?: WebFileConfig
  mcpServers?: Record<string, Partial<McpServerConfig>>
  cliTools?: Record<string, Partial<CliToolConfig>>
}

export interface ResolvedConfig {
  home: string
  model: ModelConfig
  /** Human label for the selected catalog row, e.g. DeepSeek-V4.1-Flash. */
  modelLabel: string
  permission: PermissionMode
  apiKey: string
  theme: string
  /** Configured cap before the model limit is applied (default 1M). */
  contextWindowLimit: number
  /** Effective budget: min(config, model max). */
  contextWindow: number
  /** Configured output cap before the model limit is applied. */
  maxTokensLimit: number
  /** Effective output cap: min(config, model max). */
  maxTokens: number
  reasoningEffort: ReasoningEffort
  /** Web providers and tool limits after defaults and validation. */
  web: ResolvedWebConfig
  mcpServers: Readonly<Record<string, McpServerConfig>>
  cliTools: Readonly<Record<string, CliToolConfig>>
}

/** One model preset with the vendor's context and output ceiling. */
interface ModelPreset {
  name: string
  label: string
  contextWindow: number
  maxTokens: number
}

/** Provider presets; DeepSeek V4.1 Flash is the current default. */
export const PROVIDERS: Readonly<Record<string, { baseUrl: string; model: string; models: readonly ModelPreset[] }>> = {
  deepseek: {
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    models: [
      { name: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash', contextWindow: 1_000_000, maxTokens: 256_000 },
      { name: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro', contextWindow: 1_000_000, maxTokens: 256_000 },
    ],
  },
  openai: {
    baseUrl: 'https://api.openai.com',
    model: 'gpt-4o-mini',
    models: [
      { name: 'gpt-4o-mini', label: 'GPT-4o mini', contextWindow: 128_000, maxTokens: 16_384 },
      { name: 'gpt-4o', label: 'GPT-4o', contextWindow: 128_000, maxTokens: 16_384 },
    ],
  },
}

/** Default cap the user asked for; a smaller model limit overrides it. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000

/** Output budget aligned with the DSH DeepSeek adapter default. */
export const DEFAULT_MAX_TOKENS = 256_000

/** DSH's current desktop default; `off` and `high` remain selectable. */
const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'max'

/** min(configured, model max); unknown model keeps the configured cap. */
export function effectiveContextWindow(configured: number, modelMax: number | null): number {
  if (modelMax === null || modelMax <= 0) return configured
  return Math.min(configured, modelMax)
}

/** min(configured, model max); unknown model keeps the configured cap. */
export function effectiveMaxTokens(configured: number, modelMax: number | null): number {
  if (modelMax === null || modelMax <= 0) return configured
  return Math.min(configured, modelMax)
}

/** Vendor ceiling for one model, or null for custom/unknown models. */
export function modelWindow(provider: string, model: string): number | null {
  return presetFor(provider, model)?.contextWindow ?? null
}

/** Per-request output ceiling for one model, or null for unknown models. */
export function modelMaxTokens(provider: string, model: string): number | null {
  return presetFor(provider, model)?.maxTokens ?? null
}

/** Display label for one catalog row; custom ids are shown as-is. */
export function modelLabel(provider: string, model: string): string {
  return presetFor(provider, model)?.label ?? model
}

function presetFor(provider: string, model: string): ModelPreset | undefined {
  return PROVIDERS[provider]?.models.find(entry => entry.name === model)
}

/** One row of the `/model` picker; ordered provider-major like `model list`. */
export interface ModelChoice {
  provider: string
  model: string
  modelLabel: string
  baseUrl: string
  contextWindow: number | null
  maxTokens: number | null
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
        modelLabel: model.label,
        baseUrl: preset.baseUrl,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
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
export async function loadConfig(overrides: {
  model?: string
  baseUrl?: string
  provider?: string
  permission?: PermissionMode
  contextWindow?: number
  maxTokens?: number
  reasoningEffort?: ReasoningEffort
} = {}): Promise<ResolvedConfig> {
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
  const contextRaw = overrides.contextWindow ?? numberFromEnv('DSH_MIN_CONTEXT_WINDOW') ?? file.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  const contextWindowLimit = validPositive(contextRaw, DEFAULT_CONTEXT_WINDOW, 8_000)
  const maxRaw = overrides.maxTokens ?? numberFromEnv('DSH_MIN_MAX_TOKENS') ?? file.maxTokens ?? DEFAULT_MAX_TOKENS
  const maxTokensLimit = validPositive(maxRaw, DEFAULT_MAX_TOKENS, 256)
  const reasoningEffort = normalizeReasoning(
    overrides.reasoningEffort ?? file.reasoningEffort ?? process.env['DSH_MIN_REASONING'],
    provider,
  )
  return {
    home: homeDir(),
    model: { provider, baseUrl, model },
    modelLabel: modelLabel(provider, model),
    permission,
    apiKey: await resolveApiKey(provider),
    theme: file.theme ?? 'dsh',
    contextWindowLimit,
    contextWindow: effectiveContextWindow(contextWindowLimit, modelWindow(provider, model)),
    maxTokensLimit,
    maxTokens: effectiveMaxTokens(maxTokensLimit, modelMaxTokens(provider, model)),
    reasoningEffort,
    web: resolveWebConfig(file.web),
    mcpServers: parseMcpServers(file.mcpServers),
    cliTools: parseCliTools(file.cliTools),
  }
}

function numberFromEnv(name: string): number | null {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

/** Guard config values once; invalid input falls back instead of shipping nonsense. */
function validPositive(value: number, fallback: number, min: number): number {
  return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback
}

/** One normalization point for reasoning modes. */
function normalizeReasoning(raw: string | undefined, provider: string): ReasoningEffort {
  if (provider !== 'deepseek') return 'off'
  if (raw === 'off' || raw === 'high' || raw === 'max') return raw
  if (raw === undefined || raw === '') return DEFAULT_REASONING_EFFORT
  throw new RuntimeError('CONFIG', `invalid reasoning "${raw}" (off|high|max)`)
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
  await writeConfig(home, { ...current, model: { ...current.model, ...model } })
}

/** Persist a manual context ceiling; omitted values stay untouched. */
export async function saveContextWindow(contextWindow: number, home = homeDir()): Promise<void> {
  const current = await readFileConfig(home)
  await writeConfig(home, { ...current, contextWindow: Math.floor(contextWindow) })
}

/** Forget a manual context ceiling so the 1M default applies again. */
export async function clearContextWindow(home = homeDir()): Promise<void> {
  const current = await readFileConfig(home)
  const rest = { ...current }
  delete rest.contextWindow
  await writeConfig(home, rest)
}

/** Persist output and reasoning defaults; `reasoningEffort` is validated by loadConfig. */
export async function saveGeneration(
  values: { maxTokens?: number; reasoningEffort?: ReasoningEffort },
  home = homeDir(),
): Promise<void> {
  const current = await readFileConfig(home)
  await writeConfig(home, { ...current, ...values })
}

/** Persist one web setting patch; nested `deepseekApi` merges, never replaces. */
export async function saveWebConfig(patch: WebFileConfig, home = homeDir()): Promise<void> {
  const current = await readFileConfig(home)
  const merged: WebFileConfig = { ...current.web, ...patch }
  if (patch.deepseekApi !== undefined) merged.deepseekApi = { ...current.web?.deepseekApi, ...patch.deepseekApi }
  if (patch.official !== undefined) merged.official = { ...current.web?.official, ...patch.official }
  await writeConfig(home, { ...current, web: merged })
}

/** Parse and validate MCP entries; malformed config fails loudly, never half-works. */
function parseMcpServers(raw: FileConfig['mcpServers']): Record<string, McpServerConfig> {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new RuntimeError('CONFIG', 'mcpServers must be an object keyed by server name')
  const out: Record<string, McpServerConfig> = {}
  for (const [name, value] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9_-]{1,32}$/u.test(name)) throw new RuntimeError('CONFIG', `invalid MCP server name "${name}" (use 1-32 letters/digits/_/-)`)
    if (!isRecord(value)) throw new RuntimeError('CONFIG', `mcpServers.${name} must be an object`)
    const command = stringField(value['command'], `mcpServers.${name}.command`)
    const timeout = optionalPositive(value['toolCallTimeoutMs'], 60_000, 100, 600_000, `mcpServers.${name}.toolCallTimeoutMs`)
    out[name] = {
      command,
      args: stringList(value['args'], `mcpServers.${name}.args`),
      env: stringMap(value['env'], `mcpServers.${name}.env`),
      ...(value['cwd'] === undefined ? {} : { cwd: stringField(value['cwd'], `mcpServers.${name}.cwd`) }),
      toolCallTimeoutMs: timeout,
    }
  }
  return out
}

/** Parse named CLI tools; execution never goes through a shell. */
function parseCliTools(raw: FileConfig['cliTools']): Record<string, CliToolConfig> {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new RuntimeError('CONFIG', 'cliTools must be an object keyed by tool name')
  const out: Record<string, CliToolConfig> = {}
  for (const [name, value] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9_-]{1,32}$/u.test(name)) throw new RuntimeError('CONFIG', `invalid CLI tool name "${name}"`)
    if (!isRecord(value)) throw new RuntimeError('CONFIG', `cliTools.${name} must be an object`)
    out[name] = {
      command: stringField(value['command'], `cliTools.${name}.command`),
      args: stringList(value['args'], `cliTools.${name}.args`),
      description: value['description'] === undefined ? name : stringField(value['description'], `cliTools.${name}.description`),
      readOnly: value['readOnly'] === true,
      ...(value['cwd'] === undefined ? {} : { cwd: stringField(value['cwd'], `cliTools.${name}.cwd`) }),
    }
  }
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringField(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new RuntimeError('CONFIG', `${label} must be a non-empty string`)
  return value
}

function stringList(value: unknown, label: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new RuntimeError('CONFIG', `${label} must be an array of strings`)
  }
  return value as string[]
}

function stringMap(value: unknown, label: string): Record<string, string> {
  if (value === undefined) return {}
  if (!isRecord(value) || Object.values(value).some(item => typeof item !== 'string')) {
    throw new RuntimeError('CONFIG', `${label} must be an object of string values`)
  }
  return value as Record<string, string>
}

function optionalPositive(value: unknown, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RuntimeError('CONFIG', `${label} must be an integer ${String(min)}-${String(max)}`)
  }
  return value
}

async function writeConfig(home: string, config: FileConfig): Promise<void> {
  await writeAtomic(configPath(home), `${JSON.stringify(config, null, 2)}\n`)
}

/** Write via temp+rename so a crash cannot leave half a config. */
async function writeAtomic(path: string, content: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(`${path}.tmp`, content, { encoding: 'utf8', mode })
  await rename(`${path}.tmp`, path)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

