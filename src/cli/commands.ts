/**
 * Non-interactive subcommands: sessions, model, doctor, update.
 * Each returns a process exit code; none of them prompts.
 */
import { spawnSync } from 'node:child_process'
import { access } from 'node:fs/promises'

import { RuntimeError } from '../runtime/errors.ts'
import { SessionStore } from '../runtime/store.ts'
import { createWebRuntime, createWebToolSource } from '../web/runtime.ts'
import { buildToolRuntime } from './tool-wiring.ts'
import {
  clearContextWindow,
  configPath,
  describeApiKey,
  enableProvider,
  homeDir,
  loadConfig,
  modelChoices,
  removeProvider,
  saveContextWindow,
  saveGeneration,
  saveModel,
  saveProvider,
  saveWebConfig,
} from '../settings/config.ts'
import { mergeProviders } from '../settings/catalog.ts'
import { collectBalances, formatBalanceText } from '../settings/balance.ts'
import { describeModelState } from '../settings/model-state.ts'
import type { ReasoningEffort } from '../settings/config.ts'
import { resolveWebConfig } from '../settings/web.ts'
import type { WebFileConfig } from '../settings/web.ts'
import type { ParsedArgs } from './args.ts'
import { textFlag } from './args.ts'
import { VERSION } from '../version.ts'

/** `sessions [list|show|rm|new]` */
export async function sessionsCommand(parsed: ParsedArgs): Promise<number> {
  const store = new SessionStore()
  const action = parsed.positionals[0] ?? 'list'
  if (action === 'list') {
    const metas = await store.list()
    if (parsed.flags.has('json')) {
      process.stdout.write(`${JSON.stringify(metas, null, 2)}\n`)
      return 0
    }
    if (metas.length === 0) {
      process.stdout.write('没有会话。用 dsh-min -p "..." --save 或交互模式创建。\n')
      return 0
    }
    for (const meta of metas) {
      process.stdout.write(`${meta.id}  ${meta.createdAt.slice(0, 16)}  ${meta.model.padEnd(22)}  ${meta.title || '(无标题)'}\n`)
    }
    return 0
  }
  if (action === 'show') {
    const id = parsed.positionals[1]
    if (id === undefined) throw new RuntimeError('CONFIG', 'sessions show needs a session id')
    const session = await store.load(id)
    process.stdout.write(`# ${session.meta.id} ${session.meta.title}\n# ${session.meta.cwd} · ${session.meta.model}\n`)
    if (session.checkpoint !== null) {
      process.stdout.write(`# 压缩检查点：前 ${String(session.checkpoint.upto)} 条已摘要（${session.checkpoint.at}）\n`)
    }
    process.stdout.write('\n')
    for (const message of session.messages) {
      const content = message.content ?? ''
      process.stdout.write(`[${message.role}] ${content.slice(0, 500)}${content.length > 500 ? '…' : ''}\n`)
    }
    return 0
  }
  if (action === 'rm') {
    const id = parsed.positionals[1]
    if (id === undefined) throw new RuntimeError('CONFIG', 'sessions rm needs a session id')
    await store.remove(id)
    process.stdout.write(`已删除 ${id}\n`)
    return 0
  }
  if (action === 'new') {
    const meta = await store.create({ cwd: process.cwd(), model: (await loadConfig()).model.model })
    process.stdout.write(`${meta.id}\n`)
    return 0
  }
  throw new RuntimeError('CONFIG', `unknown sessions action: ${action} (list|show|rm|new)`)
}

/** `model [show|list|set <provider/model|model>|provider set|rm]` */
export async function modelCommand(parsed: ParsedArgs): Promise<number> {
  const action = parsed.positionals[0] ?? 'show'
  if (action === 'list') {
    const config = await loadConfig()
    const state = await describeModelState(config)
    if (parsed.flags.has('json')) {
      process.stdout.write(`${JSON.stringify(state, null, 2)}\n`)
      return 0
    }
    for (const choice of modelChoices(config.providers)) {
      const window = choice.contextWindow === null ? 'unknown' : String(choice.contextWindow)
      const output = choice.maxTokens === null ? 'unknown' : String(choice.maxTokens)
      const current = choice.provider === config.model.provider && choice.model === config.model.model ? '*' : ' '
      process.stdout.write(
        `${current} ${choice.provider.padEnd(10)} ${choice.model.padEnd(20)} ${window.padEnd(9)} ${output.padEnd(9)} ${choice.modelLabel}\n`,
      )
    }
    return 0
  }
  if (action === 'provider') {
    return await modelProviderCommand(parsed)
  }
  if (action === 'modalities') {
    return await modelModalitiesCommand(parsed)
  }
  if (action === 'show') {
    return await modelShow(parsed)
  }
  if (action === 'set') {
    const value = parsed.positionals[1]
    if (value === undefined) throw new RuntimeError('CONFIG', 'model set needs <provider/model> or <model>')
    const flags = readGenerationFlags(parsed)
    if (value.includes('/')) {
      const [provider, ...rest] = value.split('/')
      const model = rest.join('/')
      if (!provider || !model) throw new RuntimeError('CONFIG', 'model set needs provider/model')
      const config = await loadConfig()
      await saveModel({ provider, model, baseUrl: config.providers[provider]?.baseURL ?? config.model.baseUrl })
      process.stdout.write(`已切换到 ${provider}/${model}\n`)
    } else {
      await saveModel({ model: value })
      process.stdout.write(`已切换到模型 ${value}\n`)
    }
    await applyGenerationFlags(flags)
    return 0
  }
  throw new RuntimeError('CONFIG', `unknown model action: ${action} (show|list|set|provider)`)
}

/** `model show` — the effective route plus provider readiness. */
async function modelShow(parsed: ParsedArgs): Promise<number> {
  const config = await loadConfig()
  const state = await describeModelState(config)
  const payload = {
    provider: config.model.provider,
    model: config.model.model,
    modelLabel: config.modelLabel,
    baseUrl: config.model.baseUrl,
    inputModalities: config.inputModalities,
    permission: config.permission,
    apiKey: config.apiKey === '' ? 'missing' : 'configured',
    contextWindowLimit: config.contextWindowLimit,
    contextWindow: config.contextWindow,
    maxTokens: config.maxTokens,
    reasoningEffort: config.reasoningEffort,
    configPath: configPath(),
    providers: state.providers.map(provider => ({
      id: provider.id,
      configured: provider.configured,
      apiKeyEnv: provider.apiKeyEnv,
      custom: provider.custom,
      current: provider.current,
    })),
  }
  if (parsed.flags.has('json')) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  else for (const [key, value] of Object.entries(payload)) process.stdout.write(`${key.padEnd(18)} ${typeof value === 'string' ? value : JSON.stringify(value)}\n`)
  return 0
}

/** `model modalities text,image`: the route's image capability is a declaration. */
async function modelModalitiesCommand(parsed: ParsedArgs): Promise<number> {
  const value = parsed.positionals[1] ?? ''
  const list = value.split(',').map(item => item.trim()).filter(item => item !== '')
  if (list.length === 0) throw new RuntimeError('CONFIG', 'model modalities needs <text|image>[,image]')
  await saveModel({ inputModalities: list })
  process.stdout.write(`已声明输入模态：${list.join(',')}（重开会话生效）\n`)
  return 0
}

/** `model provider set|rm` — the custom-provider half of DSH's models page. */
async function modelProviderCommand(parsed: ParsedArgs): Promise<number> {
  const action = parsed.positionals[1]
  if (action === 'set') {
    const id = textFlag(parsed, 'id')
    const baseURL = textFlag(parsed, 'base-url')
    if (id === null || baseURL === null) throw new RuntimeError('CONFIG', 'model provider set needs --id and --base-url')
    const models = (textFlag(parsed, 'models') ?? textFlag(parsed, 'model') ?? '')
      .split(',')
      .map(item => item.trim())
      .filter(item => item !== '')
    const label = textFlag(parsed, 'label')
    const apiKeyEnv = textFlag(parsed, 'api-key-env')
    const api = textFlag(parsed, 'api')
    if (models.length === 0) throw new RuntimeError('CONFIG', 'model provider set needs --model <id>[,<id>]')
    const entry = {
      id,
      baseURL,
      defaultModel: models[0],
      models: models.map(model => ({ id: model })),
      ...(label === null ? {} : { label }),
      ...(apiKeyEnv === null ? {} : { apiKeyEnv }),
      ...(api === null ? {} : { api }),
    }
    mergeProviders({ [id]: entry })
    await saveProvider(entry)
    process.stdout.write(`已保存提供方 ${id} (${baseURL})\n`)
    return 0
  }
  if (action === 'rm') {
    const id = textFlag(parsed, 'id')
    if (id === null) throw new RuntimeError('CONFIG', 'model provider rm needs --id')
    await removeProvider(id)
    process.stdout.write(`已从模型页移除 ${id}（仍可在「添加模型提供商」里重新加回）\n`)
    return 0
  }
  if (action === 'enable') {
    const id = textFlag(parsed, 'id')
    if (id === null) throw new RuntimeError('CONFIG', 'model provider enable needs --id')
    await enableProvider(id)
    process.stdout.write(`已恢复 ${id}\n`)
    return 0
  }
  throw new RuntimeError('CONFIG', `unknown model provider action: ${action} (set|rm|enable)`)
}

/** `context [show|set <tokens>|reset]` — one manual context ceiling. */
export async function contextCommand(parsed: ParsedArgs): Promise<number> {
  const action = parsed.positionals[0] ?? 'show'
  if (action === 'set') {
    const raw = parsed.positionals[1]
    if (raw === undefined) throw new RuntimeError('CONFIG', 'context set needs <tokens>')
    const value = positiveInt(raw, 'context set')
    if (value < 8_000) throw new RuntimeError('CONFIG', 'context set needs at least 8000 tokens')
    await saveContextWindow(value)
    process.stdout.write(`上下文上限 → ${String(value)}\n`)
    return 0
  }
  if (action === 'reset') {
    await clearManualContext()
    process.stdout.write('上下文上限已恢复默认 1M\n')
    return 0
  }
  if (action === 'show') {
    const config = await loadConfig()
    const payload = {
      model: config.model.model,
      modelLabel: config.modelLabel,
      contextWindowLimit: config.contextWindowLimit,
      contextWindow: config.contextWindow,
      maxTokens: config.maxTokens,
      reasoningEffort: config.reasoningEffort,
      configPath: configPath(),
    }
    if (parsed.flags.has('json')) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    else for (const [key, value] of Object.entries(payload)) process.stdout.write(`${key.padEnd(18)} ${value}\n`)
    return 0
  }
  throw new RuntimeError('CONFIG', `unknown context action: ${action} (show|set|reset)`)
}

async function clearManualContext(): Promise<void> {
  await clearContextWindow()
}

/** `dsh-min tools`: registered sources, health and permission-visible names. */
export async function toolsCommand(parsed: ParsedArgs): Promise<number> {
  const config = await loadConfig()
  const runtime = await buildToolRuntime(config, process.cwd())
  const payload = {
    sources: runtime.describe(),
    visible: {
      plan: runtime.schemas('plan').map(tool => tool.function.name),
      ask: runtime.schemas('ask').map(tool => tool.function.name),
      allow: runtime.schemas('allow').map(tool => tool.function.name),
      deny: runtime.schemas('deny').map(tool => tool.function.name),
    },
  }
  try {
    if (parsed.flags.has('json')) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    else {
      for (const source of payload.sources) {
        process.stdout.write(`${source.id.padEnd(10)} ${source.kind.padEnd(8)} ${String(source.tools).padStart(2)} 个 · ${source.state}${source.detail === undefined ? '' : ` · ${source.detail}`}\n`)
      }
      process.stdout.write(`\nplan  ${payload.visible.plan.join(', ')}\nask   ${payload.visible.ask.join(', ')}\ndeny  ${payload.visible.deny.join(', ')}\n`)
    }
    return 0
  } finally {
    await runtime.dispose()
  }
}

interface GenerationFlags {
  context: number | null
  maxTokens: number | null
  reasoning: ReasoningEffort | null
}

function readGenerationFlags(parsed: ParsedArgs): GenerationFlags {
  const maxRaw = textFlagValue(parsed, 'max-tokens')
  const reasoningRaw = textFlagValue(parsed, 'reasoning')
  const contextRaw = textFlagValue(parsed, 'context-window')
  const context = contextRaw === null ? null : positiveInt(contextRaw, '--context-window')
  const maxTokensValue = maxRaw === null ? null : positiveInt(maxRaw, '--max-tokens')
  const reasoning = reasoningRaw === null ? null : parseReasoning(reasoningRaw)
  if (context !== null && context < 8_000) throw new RuntimeError('CONFIG', '--context-window needs at least 8000 tokens')
  if (maxTokensValue !== null && maxTokensValue < 256) throw new RuntimeError('CONFIG', '--max-tokens needs at least 256 tokens')
  return { context, maxTokens: maxTokensValue, reasoning }
}

async function applyGenerationFlags(flags: GenerationFlags): Promise<void> {
  if (flags.context !== null) await saveContextWindow(flags.context)
  if (flags.maxTokens !== null || flags.reasoning !== null) {
    await saveGeneration({
      ...(flags.maxTokens === null ? {} : { maxTokens: flags.maxTokens }),
      ...(flags.reasoning === null ? {} : { reasoningEffort: flags.reasoning }),
    })
  }
}

function textFlagValue(parsed: ParsedArgs, name: string): string | null {
  const value = parsed.flags.get(name)
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function positiveInt(raw: string, label: string): number {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) throw new RuntimeError('CONFIG', `${label} must be a positive integer`)
  return value
}

function parseReasoning(raw: string): ReasoningEffort {
  if (raw === 'off' || raw === 'high' || raw === 'max') return raw
  throw new RuntimeError('CONFIG', '--reasoning must be off|high|max')
}

/** `doctor` — environment report; never prints secret values. */
export async function doctorCommand(parsed: ParsedArgs): Promise<number> {
  const config = await loadConfig()
  const store = new SessionStore()
  const sessions = await store.list()
  const git = spawnSync('git', ['--version'], { encoding: 'utf8' })
  const configExists = await access(configPath()).then(() => true, () => false)
  const credential = await describeApiKey(config.model.provider, config.providers)
  const rows: [string, string][] = [
    ['version', VERSION],
    ['node', process.version],
    ['home', homeDir()],
    ['config', configExists ? configPath() : `${configPath()} (missing, defaults in use)`],
    ['provider', config.model.provider],
    ['model', config.model.model],
    ['modelLabel', config.modelLabel],
    ['baseUrl', config.model.baseUrl],
    ['apiKey', config.apiKey === '' ? 'missing' : 'configured'],
    ['contextWindow', `${String(config.contextWindow)} (limit ${String(config.contextWindowLimit)})`],
    ['maxTokens', String(config.maxTokens)],
    ['reasoning', config.reasoningEffort],
    ['webSearch', `${config.web.searchProvider} (sources ${String(config.web.searchMaxResults)})`],
    ['webFetch', config.web.fetchProvider],
    ['webApi', `${config.web.deepseekApi.baseURL} (${config.web.deepseekApi.apiKeyEnv})`],
    ['credential', `${credential.ref} (${credential.source})`],
    ['permission', config.permission],
    ['sessions', `${String(sessions.length)} in ${store.root}`],
    ['git', git.status === 0 ? git.stdout.trim() : 'not available'],
  ]
  if (parsed.flags.has('json')) {
    process.stdout.write(`${JSON.stringify(Object.fromEntries(rows), null, 2)}\n`)
  } else {
    for (const [key, value] of rows) process.stdout.write(`${key.padEnd(12)} ${value}\n`)
  }
  return 0
}

/** `update` — installation-aware guidance, no self-modifying magic. */
export async function updateCommand(parsed: ParsedArgs): Promise<number> {
  if (parsed.flags.has('check')) {
    process.stdout.write(`当前版本 ${VERSION}；检查最新版本请运行: npm view mini-agent version\n`)
    return 0
  }
  process.stdout.write(
    `升级方式（按安装渠道选一个）:\n` +
    `  npm 安装:   npm install -g mini-agent@latest\n` +
    `  源码安装:   git -C <repo> pull && npm install && npm run build\n` +
    `安装脚本:   powershell -File scripts/install.ps1  或  sh scripts/install.sh\n`,
  )
  return 0
}

/** `web [status|search|fetch|set]` — the web seam, aliased to DSH's config. */
export async function webCommand(parsed: ParsedArgs): Promise<number> {
  const action = parsed.positionals[0] ?? 'status'
  const config = await loadConfig()
  if (action === 'status') {
    const runtime = createWebRuntime(config.web, { chatApiKey: config.apiKey, cwd: process.cwd() })
    const payload = {
      selection: { searchProvider: config.web.searchProvider, fetchProvider: config.web.fetchProvider },
      providers: runtime.describe(),
      limits: {
        searchMaxResults: config.web.searchMaxResults,
        searchMaxQueries: config.web.searchMaxQueries,
        searchTimeoutMs: config.web.searchTimeoutMs,
        fetchTimeoutMs: config.web.fetchTimeoutMs,
        fetchMaxOutputChars: config.web.fetchMaxOutputChars,
      },
      deepseekApi: { apiKeyEnv: config.web.deepseekApi.apiKeyEnv, baseURL: config.web.deepseekApi.baseURL, count: config.web.deepseekApi.count },
      configPath: configPath(),
    }
    if (parsed.flags.has('json')) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      return 0
    }
    process.stdout.write(`search   ${config.web.searchProvider}\nfetch    ${config.web.fetchProvider}\n`)
    for (const provider of payload.providers.search) {
      process.stdout.write(`  search-provider ${provider.id.padEnd(22)} ${provider.available ? 'ready' : `unavailable${provider.detail === undefined ? '' : ` (${provider.detail})`}`}\n`)
    }
    for (const provider of payload.providers.fetch) {
      process.stdout.write(`  fetch-provider  ${provider.id.padEnd(22)} ${provider.available ? 'ready' : `unavailable${provider.detail === undefined ? '' : ` (${provider.detail})`}`}\n`)
    }
    process.stdout.write(`limits   sources=${String(config.web.searchMaxResults)} queries=${String(config.web.searchMaxQueries)} timeout=${String(config.web.fetchTimeoutMs)}ms\n`)
    process.stdout.write(`api      ${config.web.deepseekApi.baseURL} (${config.web.deepseekApi.apiKeyEnv})\n`)
    return 0
  }
  if (action === 'search' || action === 'fetch') {
    const input = parsed.positionals.slice(1).join(' ').trim()
    if (input === '') throw new RuntimeError('CONFIG', `web ${action} needs a ${action === 'search' ? 'query' : 'url'}`)
    const source = createWebToolSource(config.web, { chatApiKey: config.apiKey, cwd: process.cwd() })
    const args = action === 'search' ? { queries: [input] } : { url: input }
    const result = await source.execute(action === 'search' ? 'web_search' : 'web_fetch', JSON.stringify(args), {
      cwd: process.cwd(),
      permission: 'allow',
    })
    if (parsed.flags.has('json')) {
      process.stdout.write(`${JSON.stringify({ ok: !result.isError, output: result.content }, null, 2)}\n`)
    } else {
      process.stdout.write(`${result.content}\n`)
    }
    return result.isError ? 1 : 0
  }
  if (action === 'set') {
    const patch = readWebPatch(parsed)
    if (Object.keys(patch).length === 0) throw new RuntimeError('CONFIG', 'web set needs at least one of --search-provider, --fetch-provider, --count, --base-url, --search-max-results')
    resolveWebConfig({ ...config.web, ...patch, deepseekApi: { ...config.web.deepseekApi, ...patch.deepseekApi } })
    await saveWebConfig(patch)
    const next = await loadConfig()
    process.stdout.write(`search=${next.web.searchProvider} fetch=${next.web.fetchProvider} sources=${String(next.web.searchMaxResults)}\n`)
    return 0
  }
  throw new RuntimeError('CONFIG', `unknown web action: ${action} (status|search|fetch|set)`)
}

/** Translate `web set` flags into one validated patch. */
function readWebPatch(parsed: ParsedArgs): WebFileConfig {
  const patch: WebFileConfig = {}
  const searchProvider = textFlag(parsed, 'search-provider')
  const fetchProvider = textFlag(parsed, 'fetch-provider')
  if (searchProvider !== null) patch.searchProvider = searchProvider
  if (fetchProvider !== null) patch.fetchProvider = fetchProvider
  const maxResults = textFlag(parsed, 'search-max-results')
  if (maxResults !== null) patch.searchMaxResults = positiveInt(maxResults, '--search-max-results')
  const count = textFlag(parsed, 'count')
  const baseUrl = textFlag(parsed, 'base-url')
  if (count !== null || baseUrl !== null) {
    patch.deepseekApi = {
      ...(count === null ? {} : { count: positiveInt(count, '--count') }),
      ...(baseUrl === null ? {} : { baseURL: baseUrl }),
    }
  }
  return patch
}

/** Convenience for `whoami` before P3 owns the credential store. */
export async function whoamiCommand(parsed: ParsedArgs): Promise<number> {
  const config = await loadConfig()
  const payload = { provider: config.model.provider, model: config.model.model, apiKey: config.apiKey === '' ? 'missing' : 'configured' }
  if (parsed.flags.has('json')) process.stdout.write(`${JSON.stringify(payload)}\n`)
  else process.stdout.write(`${payload.provider}/${payload.model} (key ${payload.apiKey})\n`)
  return 0
}

/**
 * `balance [--json] [--provider <id>]` — 按 API 凭据查厂商余额。
 * 单家失败只体现在该行，不让整次查询非零退出（设置页要一次画完所有行）。
 */
export async function balanceCommand(parsed: ParsedArgs): Promise<number> {
  const config = await loadConfig()
  const providerId = textFlag(parsed, 'provider')
  const snapshot = await collectBalances(config, { providerId })
  if (parsed.flags.has('json')) {
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`)
    return 0
  }
  process.stdout.write(`${formatBalanceText(snapshot)}\n`)
  return 0
}
