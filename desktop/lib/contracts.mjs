/**
 * Desktop IPC contract: the only channels and CLI verbs the renderer may use.
 *
 * Keep this file dependency-free so the security tests can import it without
 * Electron. Any new channel is a deliberate contract change and needs both a
 * test and a SPEC-D0 update.
 */

export const CHANNELS = Object.freeze({
  ptySpawn: 'desktop:pty:spawn',
  ptyWrite: 'desktop:pty:write',
  ptyResize: 'desktop:pty:resize',
  ptyKill: 'desktop:pty:kill',
  ptyData: 'desktop:pty:data',
  ptyExit: 'desktop:pty:exit',
  agentStart: 'desktop:agent:start',
  agentPrompt: 'desktop:agent:prompt',
  agentCancel: 'desktop:agent:cancel',
  agentRespond: 'desktop:agent:respond',
  agentCompact: 'desktop:agent:compact',
  agentGoal: 'desktop:agent:goal',
  agentPermissionSet: 'desktop:agent:permission',
  agentModelSet: 'desktop:agent:model',
  agentSessionNew: 'desktop:agent:session:new',
  agentSessionLoad: 'desktop:agent:session:load',
  agentSessionDelete: 'desktop:agent:session:delete',
  agentSessionRename: 'desktop:agent:session:rename',
  agentTrace: 'desktop:agent:trace',
  agentSubagents: 'desktop:agent:subagents',
  agentSubagentInterrupt: 'desktop:agent:subagents:interrupt',
  agentEvent: 'desktop:agent:event',
  fsComplete: 'desktop:fs:complete',
  clipboardWrite: 'desktop:clipboard:write',
  attachmentsAccept: 'desktop:attachments:accept',
  attachmentsRead: 'desktop:attachments:read',
  viewerRead: 'desktop:viewer:read',
  viewerMediaUrl: 'desktop:viewer:media-url',
  viewerOpenExternal: 'desktop:viewer:open-external',
  cliRun: 'desktop:cli:run',
  cliLogin: 'desktop:cli:login',
  appState: 'desktop:app:state',
  appWorkspace: 'desktop:app:workspace',
  appWorkspaceList: 'desktop:workspace:list',
  appWorkspaceAdd: 'desktop:workspace:add',
  appWorkspaceRename: 'desktop:workspace:rename',
  appWorkspaceRemove: 'desktop:workspace:remove',
  appWorkspaceActivate: 'desktop:workspace:activate',
  appWorkspaceReveal: 'desktop:workspace:reveal',
  appSettings: 'desktop:app:settings',
  appSettingsSet: 'desktop:app:settings:set',
  appSessions: 'desktop:app:sessions',
  appBalance: 'desktop:app:balance',
  appSetModel: 'desktop:app:model',
  appTheme: 'desktop:app:theme',
  appTrace: 'desktop:app:trace',
  appQuit: 'desktop:app:quit',
  appUpdate: 'desktop:app:update',
  appUpdateOpen: 'desktop:app:update:open',
  speechState: 'desktop:speech:state',
  speechSetEnabled: 'desktop:speech:enabled',
  speechDownload: 'desktop:speech:download',
  speechReload: 'desktop:speech:reload',
  speechChooseDir: 'desktop:speech:dir',
  speechEvent: 'desktop:speech:event',
  voiceTranscribe: 'desktop:voice:transcribe',
  windowMinimize: 'desktop:window:minimize',
  windowToggle: 'desktop:window:toggle',
  windowClose: 'desktop:window:close'
})

export const SESSION_ID = /^[a-f0-9]{4,32}$/i

const PERMISSION_MODES = Object.freeze(['ask', 'acceptEdits', 'plan', 'allow'])

/** Approval frames are only meaningful for ids the agent issued. */
export function assertApproval(payload) {
  if (typeof payload?.requestId !== 'string' || payload.requestId.trim() === '' || payload.requestId.length > 80) {
    throw new TypeError('requestId must be a short string')
  }
  return { requestId: payload.requestId, allow: payload.allow === true, feedback: typeof payload.feedback === 'string' ? payload.feedback.slice(0, 2000) : '' }
}

export function assertSessionId(value) {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) throw new TypeError('invalid session id')
  return value
}

export function assertWorkspaceId(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}$/i.test(value)) throw new TypeError('invalid workspace id')
  return value
}

export function assertPermissionMode(value) {
  if (!PERMISSION_MODES.includes(value)) throw new TypeError(`invalid permission: ${String(value)}`)
  return value
}

/**
 * One prompt may inline text attachments up to the 512 KB attachment budget
 * plus the user's own words; the runtime compresses the rest. A 20 k cap here
 * rejected ordinary notes (`AI 提示词.md`, 52 k chars) before the runtime ever
 * saw them, which read as "image/attachment cannot be sent".
 */
const MAX_PROMPT_CHARS = 1_000_000

export function assertPrompt(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError('prompt must be a non-empty string')
  if (value.length > MAX_PROMPT_CHARS) throw new TypeError(`prompt too long (max ${String(MAX_PROMPT_CHARS)} chars)`)
  return value
}

export function assertModelValue(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]+\/[a-z0-9._-]{1,60}$/i.test(value)) {
    throw new TypeError('model must be provider/model')
  }
  return value
}

export function assertTitle(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 80) throw new TypeError('invalid title')
  return value.trim()
}

/** Completion query is a short relative path fragment; NUL/control chars are refused. */
export function assertCompletionQuery(value) {
  if (typeof value !== 'string') throw new TypeError('completion query must be a string')
  if (value.length > 200) throw new TypeError('completion query must be <= 200 chars')
  if ([...value].some(char => { const code = char.codePointAt(0) ?? 0; return code < 32 || code === 127 })) throw new TypeError('completion query has control characters')
  return value
}

/** Clipboard writes carry transcript text: non-empty, bounded, no NUL bytes. */
export function assertClipboardText(value) {
  if (typeof value !== 'string') throw new TypeError('clipboard text must be a string')
  if (value.trim() === '') throw new TypeError('clipboard text must not be empty')
  if (value.length > 200_000) throw new TypeError('clipboard text too large')
  if (value.includes('\u0000')) throw new TypeError('clipboard text has NUL')
  return value
}

/** Dropped files arrive as absolute paths: 1..40 strings, no NUL, bounded length. */
export function assertAttachmentPaths(value) {
  if (!Array.isArray(value)) throw new TypeError('attachment paths must be an array')
  if (value.length === 0) throw new TypeError('attachment paths must not be empty')
  if (value.length > 40) throw new TypeError('too many attachment paths')
  for (const path of value) {
    if (typeof path !== 'string' || path.trim() === '') throw new TypeError('attachment path must be a non-empty string')
    if (path.includes('\u0000')) throw new TypeError('attachment path has NUL')
    if (path.length > 4096) throw new TypeError('attachment path too long')
  }
  return value
}

/** 提示附件可空：普通文本回合没有图片，空数组是合法输入。 */
export function assertOptionalAttachmentPaths(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new TypeError('attachment paths must be an array')
  if (value.length === 0) return []
  assertAttachmentPaths(value)
  return value
}

/** Reading one text attachment: same shape as a single path. */
export function assertAttachmentPath(value) {
  assertAttachmentPaths([value])
  return value
}

/**
 * 资源视图路径（workspace-relative）。
 *
 * 渲染层只准递相对路径：绝对路径、`..` 段、NUL 与超长路径在契约层就拒绝；
 * 主进程仍会再做 realpath + allowedRoots 复核，两层都不可省。
 */
export function assertViewerPath(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError('viewer path must be a non-empty string')
  if (value.includes('\u0000')) throw new TypeError('viewer path has NUL')
  if (value.length > 4096) throw new TypeError('viewer path too long')
  if (/^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('/') || value.startsWith('\\')) {
    throw new TypeError('viewer path must be workspace-relative')
  }
  if (value.split(/[\\/]/u).includes('..')) throw new TypeError('viewer path must not escape the workspace')
  return value
}

/** 外开只接受文件级动作；目录另走工作区 reveal。 */
export function assertViewerOpenExternal(value) {
  return assertViewerPath(value)
}

const READ_COMMANDS = Object.freeze([
  ['sessions', 'list', '--json'],
  ['whoami', '--json'],
  ['doctor', '--json'],
  ['contract', '--json'],
  ['tools'],
  ['update', '--check'],
  ['model', 'list', '--json'],
  ['web', 'status', '--json'],
  ['balance', '--json'],
  ['settings', 'show', '--json']
])

const PROVIDER = /^[a-z][a-z0-9-]{1,30}$/

/** Reject anything outside the documented read-only CLI surface. */
export function assertCliRun(command, args) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    throw new TypeError('cli args must be string[]')
  }
  if (hasSecretFlag(args)) throw new TypeError('secrets must not travel through argv')
  if (isReadCommand(command, args)) return
  if (assertSessionCommand(command, args)) return
  if (assertModelCommand(command, args)) return
  if (isSettingsSetCommand(command, args)) return
  if (assertWebCommand(command, args)) return
  if (isLogoutCommand(command, args)) return
  throw new TypeError(`cli command not allowed: ${command} ${args.join(' ')}`.trim())
}

const SETTINGS_KEYS = new Set(['fontSize', 'locale', 'density', 'enabled', 'permission', 'maxDepth', 'maxConcurrent'])

/** `settings set <key> <value>`: only the seven documented keys, no flags. */
function isSettingsSetCommand(command, args) {
  if (command !== 'settings' || args[0] !== 'set' || args.length !== 3) return false
  const key = args[1]
  const value = args[2]
  return SETTINGS_KEYS.has(key)
    && typeof value === 'string'
    && value.trim() !== ''
    && value.length <= 32
    && !value.includes('\u0000')
    && !value.startsWith('--')
}

/** `logout` 可整体退出（当前厂商），也可显式指定厂商，但没有第三个参数。 */
function isLogoutCommand(command, args) {
  if (command !== 'logout') return false
  if (args.length === 0) return true
  return args.length === 2 && args[0] === '--provider' && PROVIDER.test(args[1])
}

function hasSecretFlag(args) {
  return args.some(arg => arg === '--key' || arg.startsWith('--key=') || arg.startsWith('sk-'))
}

function isReadCommand(command, args) {
  return READ_COMMANDS.some(row => row[0] === command && row.slice(1).every((arg, index) => args[index] === arg) && args.length === row.length - 1)
}

function assertSessionCommand(command, args) {
  if (command !== 'sessions') return false
  if (args[0] === 'show' && args.length === 2 && SESSION_ID.test(args[1])) return true
  if (args[0] === 'rm' && args.length === 2 && SESSION_ID.test(args[1])) return true
  if (args[0] === 'new' && args.length === 1) return true
  return false
}

const MODEL_REF = /^[a-z][a-z0-9-]+\/[a-z0-9._-]{1,60}$/i
const MODEL_LIST = /^[a-z0-9._-]{1,60}(,[a-z0-9._-]{1,60})*$/i

function assertModelCommand(command, args) {
  if (command !== 'model') return false
  if ((args[0] === 'list' || args[0] === 'show') && args.length === 1) return true
  if (args[0] === 'provider') return assertModelProviderCommand(command, args.slice(1))
  return args[0] === 'set' && args.length === 2 && MODEL_REF.test(args[1])
}

function assertModelProviderCommand(command, [action, ...rest]) {
  if (action === 'rm' || action === 'enable') {
    const flags = parseFlags(rest, ALLOWED_PROVIDER_FLAGS, `model provider ${action}`)
    requireMatch(flags, '--id', PROVIDER, `model provider ${action} needs --id <provider>`)
    return true
  }
  if (action !== 'set') throw new TypeError(`${command} provider ${String(action)} not allowed (set|rm|enable)`)
  return assertProviderSet(rest)
}

/** `model provider set --id <p> --base-url <url> --model <a,b>`; no key here. */
function assertProviderSet(rest) {
  const flags = parseFlags(rest, ALLOWED_PROVIDER_FLAGS, 'model provider set')
  requireMatch(flags, '--id', PROVIDER, 'model provider set needs --id <provider>')
  requireMatch(flags, '--base-url', HTTP_URL, 'model provider set needs --base-url <http(s) url>')
  requireMatch(flags, '--model', MODEL_LIST, 'model provider set needs --model <id>[,<id>]')
  assertOptional(flags, '--api', /^(?:openai-completions|anthropic-messages)$/u, 'invalid --api protocol')
  return true
}

const ALLOWED_PROVIDER_FLAGS = new Set(['--id', '--base-url', '--model', '--label', '--api-key-env', '--api'])

/** `web status --json` (read) and `web set` with a fixed flag set; no secrets. */
function assertWebCommand(command, args) {
  if (command !== 'web') return false
  if (args[0] === 'status' && args.length === 2 && args[1] === '--json') return true
  if (args[0] !== 'set') return false
  const flags = parseFlags(args.slice(1), ALLOWED_WEB_FLAGS, 'web set')
  assertOptional(flags, '--search-provider', PROVIDER, 'invalid provider')
  assertOptional(flags, '--fetch-provider', PROVIDER, 'invalid provider')
  assertOptional(flags, '--search-max-results', INTEGER, '--search-max-results must be a positive integer')
  assertOptional(flags, '--count', INTEGER, '--count must be a positive integer')
  assertOptional(flags, '--base-url', HTTP_URL, '--base-url must be an http(s) URL')
  return true
}

const ALLOWED_WEB_FLAGS = new Set(['--search-provider', '--fetch-provider', '--search-max-results', '--count', '--base-url'])
const INTEGER = /^\d{1,4}$/

/** Flag/value pairs -> Map; rejects unknown flags and odd tails. */
function parseFlags(rest, allowed, label) {
  if (rest.length === 0 || rest.length % 2 !== 0) throw new TypeError(`${label} needs flag/value pairs`)
  const flags = new Map()
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index]
    const value = rest[index + 1]
    if (typeof name !== 'string' || typeof value !== 'string' || !allowed.has(name)) {
      throw new TypeError(`${label} flag not allowed: ${String(name)}`)
    }
    flags.set(name, value)
  }
  return flags
}

function requireMatch(flags, name, pattern, message) {
  const value = flags.get(name)
  if (typeof value !== 'string' || !pattern.test(value)) throw new TypeError(message)
  return value
}

function assertOptional(flags, name, pattern, message) {
  const value = flags.get(name)
  if (value !== undefined && !pattern.test(value)) throw new TypeError(`${message}: ${value}`)
}

const HTTP_URL = /^https?:\/\/[^\s]+$/i

/** Login status is read-only; the key itself goes through stdin, never argv. */
export function assertLoginStatus(provider) {
  if (!PROVIDER.test(provider)) throw new TypeError(`invalid provider: ${provider}`)
  return ['login', '--status', '--provider', provider]
}

/** Bounds shared by main and the renderer's fit loop. */
export function assertSize(cols, rows) {
  if (!Number.isInteger(cols) || !Number.isInteger(rows)) throw new TypeError('cols/rows must be integers')
  if (cols < 1 || cols > 1000 || rows < 1 || rows > 1000) throw new TypeError('cols/rows out of range')
}

/** A PTY write is only a string payload; no shell interpolation anywhere. */
export function assertWriteData(data) {
  if (typeof data !== 'string') throw new TypeError('pty data must be a string')
  if (data.length > 64_000) throw new TypeError('pty data too large')
  return data
}
