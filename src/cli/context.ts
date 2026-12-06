/**
 * Per-invocation context assembly: config + provider + store + system prompt.
 * Every mode (print/json/rpc/interactive) builds the same context, so they
 * cannot drift on model resolution or tool wiring.
 */
import { resolve } from 'node:path'

import { RuntimeError } from '../runtime/errors.ts'
import { resumeFromCheckpoint } from '../runtime/checkpoint.ts'
import { aliasPermission, permissionDeprecation, permissionHelp } from '../runtime/permissions.ts'
import { createProvider, type ChatProvider } from '../runtime/factory.ts'
import type { ToolRuntime } from '../runtime/tool-runtime.ts'
import { SessionStore } from '../runtime/store.ts'
import type { SessionRepository } from '../runtime/repository.ts'
import { buildSystemPrompt } from '../runtime/system-prompt.ts'
import { LocalSpillStore } from '../runtime/spill-local.ts'
import type { SpillStore } from '../runtime/spill.ts'
import { loadConfig, type ResolvedConfig } from '../settings/config.ts'
import type { ChatMessage, PermissionMode } from '../runtime/types.ts'
import type { ParsedArgs } from './args.ts'
import { textFlag as readText } from './args.ts'
import { buildToolRuntime } from './tool-wiring.ts'

export { buildSystemPrompt }

export interface CliContext {
  config: ResolvedConfig
  provider: ChatProvider
  store: SessionRepository
  /** Local output-spill backend, shared by every turn in this process. */
  spill: SpillStore
  cwd: string
  toolRuntime: ToolRuntime
  system: ChatMessage
}

/** Build everything a mode needs; throws RuntimeError on misconfiguration. */
export async function createContext(parsed: ParsedArgs): Promise<CliContext> {
  const modelFlag = readText(parsed, 'model')
  const providerFlag = readText(parsed, 'provider')
  let provider = providerFlag ?? undefined
  let model = modelFlag ?? undefined
  if (modelFlag !== null && modelFlag.includes('/')) {
    const slash = modelFlag.indexOf('/')
    provider = modelFlag.slice(0, slash)
    model = modelFlag.slice(slash + 1)
  }
  const permission = parsePermission(readText(parsed, 'permission') ?? (parsed.flags.has('yolo') ? 'allow' : null))
  const contextWindow = numberFlag(parsed, 'context-window')
  const maxTokens = numberFlag(parsed, 'max-tokens')
  const reasoningFlag = readText(parsed, 'reasoning')
  const reasoning = reasoningFlag === null ? undefined : parseReasoning(reasoningFlag)
  const config = await loadConfig({
    ...(model === undefined ? {} : { model }),
    ...(provider === undefined ? {} : { provider }),
    ...(readText(parsed, 'base-url') === null ? {} : { baseUrl: readText(parsed, 'base-url')! }),
    ...(permission === null ? {} : { permission }),
    ...(contextWindow === null ? {} : { contextWindow }),
    ...(maxTokens === null ? {} : { maxTokens }),
    ...(reasoning === undefined ? {} : { reasoningEffort: reasoning }),
  })
  if (config.apiKey === '') {
    throw new RuntimeError('AUTH', 'no API key: set DEEPSEEK_API_KEY / DSH_MIN_API_KEY, or run `dsh-min login`')
  }
  const cwd = resolve(readText(parsed, 'cwd') ?? process.cwd())
  const system = await buildSystemPrompt(cwd, permission ?? config.permission)
  const toolRuntime = await buildToolRuntime(config, cwd)
  const spill = new LocalSpillStore()
  await spill.cleanupExpired().catch(() => 0)
  return {
    config,
    provider: createProvider({
      provider: config.model.provider,
      api: config.api,
      baseUrl: config.model.baseUrl,
      model: config.model.model,
      apiKey: config.apiKey,
      maxTokens: config.maxTokens,
      reasoningEffort: config.reasoningEffort,
    }),
    store: new SessionStore(),
    spill,
    cwd,
    toolRuntime,
    system,
  }
}

function numberFlag(parsed: ParsedArgs, name: string): number | null {
  const raw = readText(parsed, name)
  if (raw === null) return null
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) throw new RuntimeError('CONFIG', `--${name} must be a positive integer`)
  return value
}

function parseReasoning(raw: string): 'off' | 'high' | 'max' {
  if (raw === 'off' || raw === 'high' || raw === 'max') return raw
  throw new RuntimeError('CONFIG', '--reasoning must be off|high|max')
}

/** `ask|acceptEdits|plan|allow|deny` plus aliases; null means "use config". */
function parsePermission(raw: string | null): PermissionMode | null {
  if (raw === null) return null
  const mode = aliasPermission(raw)
  if (mode === null) throw new RuntimeError('CONFIG', `--permission must be ${permissionHelp()}; got ${raw}`)
  const deprecation = permissionDeprecation(mode)
  if (deprecation !== null) process.stderr.write(`${deprecation}\n`)
  return mode
}

/** Load or create a session and return its starting message list. */
export async function startMessages(context: CliContext, sessionId: string | null): Promise<{ id: string | null; messages: ChatMessage[] }> {
  if (sessionId === null) return { id: null, messages: [context.system] }
  const session = await context.store.load(sessionId)
  return { id: session.meta.id, messages: resumeFromCheckpoint(context.system, session.messages, session.checkpoint) }
}
