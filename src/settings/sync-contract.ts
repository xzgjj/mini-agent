/**
 * 设置同步契约（sync contract）。
 *
 * 只有可跨机器复用的字段能离开本机：模型路由、权限、主题、预算、联网与
 * `ui.subagent`。MCP/CLI 工具与任何密钥一律留在本机。冲突用 `updatedAt`
 * 的 ISO 时间裁决，时间戳相等时保留本地，保证同一时刻不会来回翻转。
 */
import { RuntimeError } from '../runtime/errors.ts'

/** Top-level config keys that may travel. */
export const SYNCABLE_KEYS = Object.freeze([
  'model',
  'permission',
  'theme',
  'contextWindow',
  'maxTokens',
  'reasoningEffort',
  'web',
  'providers',
  'ui',
])

const SECRET_KEY = /^(apiKey|api_key|key|accessToken|refreshToken|token|secret|password|authorization|bearer)$/iu

/** Config minus machine-local keys, secrets and unknown fields. */
export function stripNonSyncableConfig(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new RuntimeError('CONFIG', 'sync payload must be an object')
  }
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!SYNCABLE_KEYS.includes(key) || SECRET_KEY.test(key)) continue
    out[key] = stripSecrets(value)
  }
  return out
}

/** Fail loudly when a payload would leak a machine-local field. */
export function assertSyncableConfig(input: unknown): void {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new RuntimeError('CONFIG', 'sync payload must be an object')
  }
  for (const key of Object.keys(input as Record<string, unknown>)) {
    if (!SYNCABLE_KEYS.includes(key)) throw new RuntimeError('CONFIG', `config.${key} is machine-local and cannot sync`)
    if (SECRET_KEY.test(key)) throw new RuntimeError('CONFIG', `config.${key} is a secret and cannot sync`)
  }
}

export interface SyncStamp {
  updatedAt: string
}

export interface SyncResolution {
  readonly direction: 'local' | 'remote' | 'equal'
  readonly config: Record<string, unknown>
}

/** Newer ISO timestamp wins; equal or missing prefers local. */
export function resolveConflict(
  local: Record<string, unknown> & SyncStamp,
  remote: Record<string, unknown> & SyncStamp,
): SyncResolution {
  const localAt = timestampOf(local.updatedAt, 'local.updatedAt')
  const remoteAt = timestampOf(remote.updatedAt, 'remote.updatedAt')
  if (remoteAt > localAt) return { direction: 'remote', config: stripNonSyncableConfig(remote) }
  if (localAt > remoteAt) return { direction: 'local', config: stripNonSyncableConfig(local) }
  return { direction: 'equal', config: stripNonSyncableConfig(local) }
}

function timestampOf(value: unknown, name: string): number {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new RuntimeError('CONFIG', `${name} must be an ISO timestamp`)
  }
  return Date.parse(value)
}

function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets)
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY.test(key)) continue
    out[key] = stripSecrets(entry)
  }
  return out
}
