/**
 * Per-invocation context assembly: config + provider + store + system prompt.
 * Every mode (print/json/rpc/interactive) builds the same context, so they
 * cannot drift on model resolution or tool wiring.
 */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { RuntimeError } from '../runtime/errors.ts'
import { resumeFromCheckpoint } from '../runtime/checkpoint.ts'
import { aliasPermission, isReadOnly, permissionHelp } from '../runtime/permissions.ts'
import { OpenAIProvider } from '../runtime/provider.ts'
import { DEFAULT_TOOLS, READ_MAX_BYTES } from '../runtime/tools.ts'
import { SessionStore } from '../runtime/store.ts'
import { loadConfig, type ResolvedConfig } from '../settings/config.ts'
import type { ChatMessage, PermissionMode, ToolSchema } from '../runtime/types.ts'
import type { ParsedArgs } from './args.ts'
import { textFlag as readText } from './args.ts'

export interface CliContext {
  config: ResolvedConfig
  provider: OpenAIProvider
  store: SessionStore
  cwd: string
  tools: readonly ToolSchema[]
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
  const config = await loadConfig({
    ...(model === undefined ? {} : { model }),
    ...(provider === undefined ? {} : { provider }),
    ...(readText(parsed, 'base-url') === null ? {} : { baseUrl: readText(parsed, 'base-url')! }),
    ...(permission === null ? {} : { permission }),
  })
  if (config.apiKey === '') {
    throw new RuntimeError('AUTH', 'no API key: set DEEPSEEK_API_KEY / DSH_MIN_API_KEY, or run `dsh-min login`')
  }
  const cwd = resolve(readText(parsed, 'cwd') ?? process.cwd())
  const system = await buildSystemPrompt(cwd, permission ?? config.permission)
  return {
    config,
    provider: new OpenAIProvider({ ...config.model, apiKey: config.apiKey }),
    store: new SessionStore(),
    cwd,
    tools: DEFAULT_TOOLS,
    system,
  }
}

/** `ask|acceptEdits|plan|allow|deny` plus aliases; null means "use config". */
function parsePermission(raw: string | null): PermissionMode | null {
  if (raw === null) return null
  const mode = aliasPermission(raw)
  if (mode === null) throw new RuntimeError('CONFIG', `--permission must be ${permissionHelp()}; got ${raw}`)
  return mode
}

/** System prompt; rebuilt when the TUI switches permission mode mid-session. */
export async function buildSystemPrompt(cwd: string, permission: PermissionMode): Promise<ChatMessage> {
  const modeRules = isReadOnly(permission)
    ? [
        'You are in plan mode (read-only). Only the read tool is available.',
        'Investigate, then reply with a numbered, verifiable plan and ask the user to approve it.',
        'Do not claim to have changed files: no write, edit or bash call is possible.',
      ]
    : permission === 'acceptEdits'
      ? ['File writes/edits are pre-approved for this session; shell commands still ask the user.']
      : ['Edits and shell commands are gated by the approval mode; never assume an approval you did not receive.']
  const lines = [
    'You are dsh-min, a terminal coding agent.',
    `Workspace: ${cwd}`,
    `Permission mode: ${permission}.`,
    `Tools: ${isReadOnly(permission) ? 'read' : 'read, write, edit, bash'}.`,
    'Read before editing; keep changes minimal and explain them.',
    ...modeRules,
    'Answer in the language the user writes in. Do not invent file contents or command output.',
  ]
  try {
    const agents = await readFile(resolve(cwd, 'AGENTS.md'), 'utf8')
    const clipped = agents.length > READ_MAX_BYTES ? agents.slice(0, READ_MAX_BYTES) : agents
    lines.push('', '<project-instructions path="AGENTS.md">', clipped.trimEnd(), '</project-instructions>')
  } catch {
    // No AGENTS.md is the normal case.
  }
  return { role: 'system', content: lines.join('\n') }
}

/** Load or create a session and return its starting message list. */
export async function startMessages(context: CliContext, sessionId: string | null): Promise<{ id: string | null; messages: ChatMessage[] }> {
  if (sessionId === null) return { id: null, messages: [context.system] }
  const session = await context.store.load(sessionId)
  return { id: session.meta.id, messages: resumeFromCheckpoint(context.system, session.messages, session.checkpoint) }
}
