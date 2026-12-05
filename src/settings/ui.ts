/**
 * 桌面界面偏好与子代理开关（P23-4 的七项设置）。
 *
 * 这七项都是 config.json 里的用户可见字段；运行时需要的 `ui.subagent`
 * 细节（模型、步数、工具白名单）是内部调参，不和这七项混为一谈。
 * 非法值以 `CONFIG` 失败，不静默夹到边界。
 */
import { RuntimeError } from '../runtime/errors.ts'

export interface UiSettings {
  fontSize: number
  locale: 'zh-CN' | 'en-US'
  density: 'compact' | 'normal' | 'comfortable'
}

export type SubagentSwitchPermission = 'read-only' | 'ask' | 'write'

export interface SubagentConfig {
  enabled: boolean
  permission: SubagentSwitchPermission
  maxDepth: number
  maxConcurrent: number
}

export const DEFAULT_UI_SETTINGS: UiSettings = Object.freeze({ fontSize: 14, locale: 'zh-CN', density: 'normal' })

export const DEFAULT_SUBAGENT_CONFIG: SubagentConfig = Object.freeze({
  enabled: false,
  permission: 'ask',
  maxDepth: 3,
  maxConcurrent: 1,
})

const LOCALES = ['zh-CN', 'en-US'] as const
const DENSITIES = ['compact', 'normal', 'comfortable'] as const
const SWITCH_PERMISSIONS = ['read-only', 'ask', 'write'] as const

export function resolveUiSettings(raw: unknown): UiSettings {
  const source = sourceOf(raw, 'ui')
  const fontSize = source['fontSize'] ?? DEFAULT_UI_SETTINGS.fontSize
  if (typeof fontSize !== 'number' || !Number.isInteger(fontSize) || fontSize < 12 || fontSize > 20) {
    throw new RuntimeError('CONFIG', 'ui.fontSize must be an integer in [12, 20]')
  }
  return {
    fontSize,
    locale: pick(source['locale'], LOCALES, DEFAULT_UI_SETTINGS.locale, 'ui.locale'),
    density: pick(source['density'], DENSITIES, DEFAULT_UI_SETTINGS.density, 'ui.density'),
  }
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T, name: string): T {
  const next = value ?? fallback
  if (!allowed.includes(next as T)) throw new RuntimeError('CONFIG', `${name} must be ${allowed.join('|')}`)
  return next as T
}

export function resolveSubagentConfig(raw: unknown): SubagentConfig {
  const source = sourceOf(raw, 'subagent')
  const enabled = source['enabled'] ?? DEFAULT_SUBAGENT_CONFIG.enabled
  if (typeof enabled !== 'boolean') throw new RuntimeError('CONFIG', 'subagent.enabled must be a boolean')
  const permission = source['permission'] ?? DEFAULT_SUBAGENT_CONFIG.permission
  if (!SWITCH_PERMISSIONS.includes(permission as SubagentSwitchPermission)) {
    throw new RuntimeError('CONFIG', `subagent.permission must be ${SWITCH_PERMISSIONS.join('|')}`)
  }
  const maxDepth = intIn(source['maxDepth'], DEFAULT_SUBAGENT_CONFIG.maxDepth, 0, 8, 'subagent.maxDepth')
  const maxConcurrent = intIn(source['maxConcurrent'], DEFAULT_SUBAGENT_CONFIG.maxConcurrent, 1, 16, 'subagent.maxConcurrent')
  return { enabled, permission: permission as SubagentSwitchPermission, maxDepth, maxConcurrent }
}

function sourceOf(raw: unknown, name: string): Record<string, unknown> {
  if (raw === undefined) return {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new RuntimeError('CONFIG', `${name} must be an object`)
  return raw as Record<string, unknown>
}

function intIn(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RuntimeError('CONFIG', `${name} must be an integer in [${String(min)}, ${String(max)}]`)
  }
  return value
}
