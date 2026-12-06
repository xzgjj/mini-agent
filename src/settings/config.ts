/**
 * Configuration resolution: defaults < config.json < environment < flags.
 *
 * `$DSH_MIN_HOME` (default `~/.dsh-min`) holds `config.json`. Secrets never
 * live here; P3 reads them from the credentials file. Environment variables
 * are the only secret source in P1, which keeps `doctor` honest.
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { RuntimeError } from '../runtime/errors.ts'
import { aliasPermission, permissionHelp } from '../runtime/permissions.ts'
import type { PermissionMode } from '../runtime/types.ts'
import { credentialRef, describeCredential, resolveCredential } from './credentials.ts'
import type { CredentialStatus } from './credentials.ts'
import { BUILTIN_PROVIDERS, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, PINNED_PROVIDER, customProvider, isBuiltin, mergeProviders } from './catalog.ts'
import type { CustomProviderConfig, ModelPreset, ProviderApi, ProviderPreset } from './catalog.ts'
import { resolveWebConfig } from './web.ts'
import type { ResolvedWebConfig, WebFileConfig } from './web.ts'
import { resolveSubagentSettings, type SubagentSettings } from './subagent.ts'
import { resolveGoalConfig, type GoalConfig } from './goal.ts'
import { resolveSubagentConfig, resolveUiSettings, type SubagentConfig, type UiSettings } from './ui.ts'

export { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS }

export interface ModelConfig {
  provider: string
  baseUrl: string
  model: string
  /** Declared input modalities; only `image` changes the request shape. */
  inputModalities?: readonly string[]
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
  /** Desktop workbench preferences (DSH `ui.*`). */
  ui?: Partial<UiSettings> & { subagent?: Partial<SubagentSettings> }
  /** Delegation switchboard (DSH `subagent.*`). */
  subagent?: Partial<SubagentConfig>
  /** Goal budget: rounds are the outer limit, steps are unbounded (DSH `goal.*`). */
  goal?: unknown
  /** Custom model providers, DSH's "自定义模型 API" equivalent. */
  providers?: Record<string, CustomProviderConfig>
  mcpServers?: Record<string, Partial<McpServerConfig>>
  cliTools?: Record<string, Partial<CliToolConfig>>
}

export interface ResolvedConfig {
  home: string
  model: ModelConfig
  /** Wire protocol of the selected provider (`openai-completions` / `anthropic-messages`). */
  api: ProviderApi
  /** Human label for the selected catalog row, e.g. DeepSeek-V4.1-Flash. */
  modelLabel: string
  /** Declared input modalities (`text` always implied). */
  inputModalities: readonly string[]
  /**
   * Whether the route takes pixels. `unknown` means neither the user nor the
   * catalogue said: the runtime tries an image request instead of silently
   * degrading, because "not declared" is not "text-only".
   */
  imageCapability: ImageCapability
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
  /** Merged catalogue: built-ins plus `providers.<id>` from config.json. */
  providers: Providers
  /** Web providers and tool limits after defaults and validation. */
  web: ResolvedWebConfig
  /** Resolved `ui.*` block; every field is validated on load. */
  ui: UiSettings & { subagent: SubagentSettings }
  /** Resolved `subagent.*` switchboard. */
  subagent: SubagentConfig
  /** Resolved `goal.*` budget; validated on load. */
  goal: GoalConfig
  mcpServers: Readonly<Record<string, McpServerConfig>>
  cliTools: Readonly<Record<string, CliToolConfig>>
}

/** Whether a route accepts pixels; `unknown` is a real third state. */
export type ImageCapability = 'yes' | 'no' | 'unknown'

/**
 * Image capability in priority order: the user's declaration (`model
 * modalities`), then the model catalogue, then "unknown".
 *
 * The old code collapsed the third case into text-only, which is why a vision
 * model shipped with no declaration looked like a model that could not see.
 */
export function resolveImageCapability(
  declared: readonly string[],
  preset: readonly ('text' | 'image')[] | undefined,
): ImageCapability {
  if (declared.length > 0) return declared.includes('image') ? 'yes' : 'no'
  if (preset === undefined) return 'unknown'
  return preset.includes('image') ? 'yes' : 'no'
}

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
export function modelWindow(provider: string, model: string, providers: Providers = BUILTIN_PROVIDERS): number | null {
  return presetFor(provider, model, providers)?.contextWindow ?? null
}

/** Per-request output ceiling for one model, or null for unknown models. */
export function modelMaxTokens(provider: string, model: string, providers: Providers = BUILTIN_PROVIDERS): number | null {
  return presetFor(provider, model, providers)?.maxTokens ?? null
}

/** Display label for one catalog row; custom ids are shown as-is. */
export function modelLabel(provider: string, model: string, providers: Providers = BUILTIN_PROVIDERS): string {
  return presetFor(provider, model, providers)?.label ?? model
}

/** The merged catalogue (built-ins + `providers.<id>`). */
export type Providers = Readonly<Record<string, ProviderPreset>>

function presetFor(provider: string, model: string, providers: Providers): ModelPreset | undefined {
  return providers[provider]?.models.find(entry => entry.id === model)
}

/** One row of the `/model` picker; ordered provider-major like `model list`. */
export interface ModelChoice {
  provider: string
  model: string
  modelLabel: string
  baseUrl: string
  api: ProviderApi
  contextWindow: number | null
  maxTokens: number | null
  label: string
}

/** Preset catalogue for the TUI picker and `model list`; custom providers included. */
export function modelChoices(providers: Providers = BUILTIN_PROVIDERS): ModelChoice[] {
  const rows: ModelChoice[] = []
  for (const [provider, preset] of Object.entries(providers)) {
    if (preset.disabled === true) continue
    const models = preset.models.length > 0 ? preset.models : [{ id: preset.defaultModel, label: preset.defaultModel, contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS }]
    for (const model of models) {
      rows.push({
        provider,
        model: model.id,
        modelLabel: model.label,
        baseUrl: preset.baseURL,
        api: preset.api,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        label: `${provider}/${model.id}`,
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

/** Path of the one-generation backup kept beside the config. */
export function configBackupPath(home = homeDir()): string {
  return `${configPath(home)}.bak`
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
  const providers = mergeProviders(file.providers)
  const requested = pickDefined(overrides.provider, file.model?.provider, process.env['DSH_MIN_PROVIDER'], PINNED_PROVIDER) ?? PINNED_PROVIDER
  // 被移除的提供商会留在目录里（可再添加），但当前选择必须回落到置顶的默认厂商。
  const provider = providers[requested]?.disabled === true ? PINNED_PROVIDER : requested
  const preset = providers[provider]
  const model = pickDefined(overrides.model, file.model?.model, process.env['DSH_MIN_MODEL'], preset?.defaultModel)
  const baseUrl = pickDefined(overrides.baseUrl, file.model?.baseUrl, process.env['DSH_MIN_BASE_URL'], preset?.baseURL)
  if (model === undefined) throw new RuntimeError('CONFIG', `unknown provider "${provider}": pass --model or set model in config`)
  if (baseUrl === undefined) throw new RuntimeError('CONFIG', `unknown provider "${provider}": pass --base-url`)
  const permission = normalizePermission(
    pickDefined(overrides.permission, file.permission, process.env['DSH_MIN_PERMISSION']),
  )
  const contextRaw = pickDefined(overrides.contextWindow, numberFromEnv('DSH_MIN_CONTEXT_WINDOW'), file.contextWindow, DEFAULT_CONTEXT_WINDOW)
  const contextWindowLimit = validPositive(contextRaw, DEFAULT_CONTEXT_WINDOW, 8_000)
  const maxRaw = pickDefined(overrides.maxTokens, numberFromEnv('DSH_MIN_MAX_TOKENS'), file.maxTokens, DEFAULT_MAX_TOKENS)
  const maxTokensLimit = validPositive(maxRaw, DEFAULT_MAX_TOKENS, 256)
  const reasoningEffort = normalizeReasoning(
    pickDefined(overrides.reasoningEffort, file.reasoningEffort, process.env['DSH_MIN_REASONING']),
    provider,
  )
  const declared = normalizeModalities(file.model?.inputModalities)
  const presetModel = preset?.models.find(item => item.id === model)
  const imageCapability = resolveImageCapability(declared, presetModel?.inputModalities)
  const inputModalities = declared.length > 0 ? declared : (presetModel?.inputModalities ?? [])
  return {
    home: homeDir(),
    model: { provider, baseUrl, model },
    api: preset?.api ?? 'openai-completions',
    modelLabel: modelLabel(provider, model, providers),
    inputModalities,
    imageCapability,
    permission,
    apiKey: await resolveApiKey(provider, providers),
    theme: file.theme ?? 'dsh',
    contextWindowLimit,
    contextWindow: effectiveContextWindow(contextWindowLimit, modelWindow(provider, model, providers)),
    maxTokensLimit,
    maxTokens: effectiveMaxTokens(maxTokensLimit, modelMaxTokens(provider, model, providers)),
    reasoningEffort,
    providers,
    web: resolveWebConfig(file.web),
    ui: { ...resolveUiSettings(file.ui), subagent: resolveSubagentSettings(file.ui?.subagent) },
    subagent: resolveSubagentConfig(file.subagent),
    goal: resolveGoalConfig(file.goal),
    mcpServers: parseMcpServers(file.mcpServers),
    cliTools: parseCliTools(file.cliTools),
  }
}

/**
 * First value that is actually defined, in precedence order.
 *
 * The settings chain (flag → config.json → environment → default) is a chain of
 * `??`; spelling it once keeps `loadConfig` readable and its branch count low.
 */
function pickDefined<T>(...values: readonly [...(T | undefined)[], T]): T
function pickDefined<T>(...values: readonly (T | undefined)[]): T | undefined
function pickDefined<T>(...values: readonly (T | undefined)[]): T | undefined {
  for (const value of values) {
    if (value !== undefined) return value
  }
  return undefined
}

/** `DSH_MIN_*` numeric overrides; absent or unparsable both mean "not set". */
function numberFromEnv(name: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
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
 * The ref is the provider's own env name (`HF_TOKEN`, `XAI_API_KEY`, …) so the
 * same key works for `dsh-min` and DSH without duplication.
 */
export async function resolveApiKey(provider: string, providers: Providers = BUILTIN_PROVIDERS, cwd = process.cwd()): Promise<string> {
  const generic = process.env['DSH_MIN_API_KEY']
  if (generic !== undefined && generic !== '') return generic
  const ref = providers[provider]?.apiKeyEnv ?? credentialRef(provider)
  return (await resolveCredential(ref, cwd)).value
}

/** Public credential lookup for a `/model` switch to another provider. */
export async function apiKeyFor(provider: string, providers: Providers = BUILTIN_PROVIDERS, cwd = process.cwd()): Promise<string> {
  return await resolveApiKey(provider, providers, cwd)
}

/**
 * Provider-scoped credential, ignoring the generic `DSH_MIN_API_KEY`.
 *
 * The generic override belongs to the active route only; a bridge call to a
 * *different* provider must prove that provider has its own key, otherwise one
 * `DSH_MIN_API_KEY` would silently enable every catalogue route.
 */
export async function resolveProviderKey(provider: string, providers: Providers = BUILTIN_PROVIDERS, cwd = process.cwd()): Promise<string> {
  const ref = providers[provider]?.apiKeyEnv ?? credentialRef(provider)
  return (await resolveCredential(ref, cwd)).value
}

/**
 * Redacted counterpart of `resolveApiKey`, so `doctor` reports the ref that
 * actually won instead of always blaming the provider env var.
 */
export async function describeApiKey(
  provider: string,
  providers: Providers = BUILTIN_PROVIDERS,
  cwd = process.cwd(),
): Promise<CredentialStatus> {
  const generic = process.env['DSH_MIN_API_KEY']
  if (generic !== undefined && generic !== '') {
    return { ref: 'DSH_MIN_API_KEY', configured: true, source: 'env', writable: false }
  }
  return await describeCredential(providers[provider]?.apiKeyEnv ?? credentialRef(provider), cwd)
}

/**
 * Persist the approval mode.
 *
 * DSH treats "always allow" as a setting rather than a per-session flag; the
 * desktop picker used to be process-local, so every restart fell back to `ask`
 * and asked again for the same read-only command.
 */
export async function savePermission(permission: PermissionMode, home = homeDir()): Promise<void> {
  const current = await readFileConfig(home)
  await writeConfig(home, { ...current, permission })
}

/** Only `text` and `image` are meaningful today; unknown values are rejected. */
function normalizeModalities(raw: unknown): readonly string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.some(item => typeof item !== 'string')) {
    throw new RuntimeError('CONFIG', 'model.inputModalities must be a string[]')
  }
  for (const item of raw) {
    if (item !== 'text' && item !== 'image') throw new RuntimeError('CONFIG', `model.inputModalities has unknown value: ${item}`)
  }
  return [...new Set(['text', ...raw])]
}

/** Persist UI preferences; the merged block is validated before it reaches disk. */
export async function saveUiSettings(patch: Partial<UiSettings>, home = homeDir()): Promise<void> {
  const current = await readFileConfig(home)
  const ui = { ...current.ui, ...patch }
  resolveUiSettings(ui)
  await writeConfig(home, { ...current, ui })
}

/** Persist the delegation switchboard, preserving unrelated keys. */
export async function saveSubagentConfig(patch: Partial<SubagentConfig>, home = homeDir()): Promise<void> {
  const current = await readFileConfig(home)
  const subagent = { ...current.subagent, ...patch }
  resolveSubagentConfig(subagent)
  await writeConfig(home, { ...current, subagent })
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

/** Persist one custom provider (DSH's "自定义模型 API"); built-ins stay code. */
export async function saveProvider(entry: CustomProviderConfig & { id: string }, home = homeDir()): Promise<void> {
  // config.json 永远不存密钥：误把 key 写进 provider 条目要当场拒绝，而不是落盘。
  const secretKey = Object.keys(entry).find(name => /^(apiKey|api_key|key|accessToken|refreshToken|token|secret|password|authorization|bearer)$/iu.test(name))
  if (secretKey !== undefined) {
    throw new RuntimeError('CONFIG', `providers.${entry.id}.${secretKey} is a secret: run \`dsh-min login --provider ${entry.id}\` instead`)
  }
  customProvider(entry.id, entry)
  const current = await readFileConfig(home)
  const providers = { ...current.providers }
  const { id, ...rest } = entry
  providers[id] = { ...providers[id], ...rest }
  await writeConfig(home, { ...current, providers })
}

/**
 * Remove a provider from the model page.
 *
 * `deepseek` is the pinned fallback and never removable. Other built-ins stay in
 * the code catalogue, so removal writes `{ disabled: true }`; custom rows are
 * deleted outright. Both remain one click away in the add-provider catalogue.
 */
export async function removeProvider(id: string, home = homeDir()): Promise<void> {
  if (id === PINNED_PROVIDER) throw new RuntimeError('CONFIG', `provider "${id}" is pinned and cannot be removed`)
  const current = await readFileConfig(home)
  const providers = { ...current.providers }
  if (isBuiltin(id)) providers[id] = { disabled: true }
  else {
    if (providers[id] === undefined) throw new RuntimeError('CONFIG', `provider "${id}" is not configured`)
    delete providers[id]
  }
  const next = { ...current, providers }
  if (current.model?.provider === id) next.model = { ...current.model, provider: PINNED_PROVIDER, model: undefined, baseUrl: undefined }
  await writeConfig(home, next)
}

/** Re-add a built-in that was removed from the model page. */
export async function enableProvider(id: string, home = homeDir()): Promise<void> {
  if (!isBuiltin(id)) throw new RuntimeError('CONFIG', `provider "${id}" is not built in; use "provider set"`)
  const current = await readFileConfig(home)
  if (current.providers?.[id] === undefined) return
  const providers = { ...current.providers }
  delete providers[id]
  await writeConfig(home, { ...current, providers })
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

/**
 * Persist the resolved file, keeping the previous version beside it.
 *
 * The desktop and the CLI can both save settings, and a lost `providers` block
 * is not something a user can retype from memory. One generation of backup
 * (`config.json.bak`) makes a bad write recoverable without a version store;
 * the copy is skipped when the content is unchanged so idle saves stay cheap.
 */
async function writeConfig(home: string, config: FileConfig): Promise<void> {
  const next = `${JSON.stringify(config, null, 2)}\n`
  const path = configPath(home)
  const previous = await readFile(path, 'utf8').catch(() => null)
  if (previous !== null && previous !== next) await writeAtomic(configBackupPath(home), previous)
  await writeAtomic(path, next)
}

/** Write via temp+rename so a crash cannot leave half a config. */
async function writeAtomic(path: string, content: string, mode = 0o600): Promise<void> {
  const dir = dirname(path)
  // 只收紧本次新建的目录：DSH_MIN_HOME 可能指到用户已有目录（甚至仓库），
  // 对既有目录改权限属于越权副作用。
  const created = await mkdir(dir, { recursive: true })
  if (created !== undefined) await chmod(dir, 0o700).catch(() => undefined)
  await writeFile(`${path}.tmp`, content, { encoding: 'utf8', mode })
  await chmod(`${path}.tmp`, mode).catch(() => undefined)
  await rename(`${path}.tmp`, path)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

