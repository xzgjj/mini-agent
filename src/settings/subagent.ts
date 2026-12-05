/**
 * 子代理设置（`ui.subagent`）的 schema 与默认值。
 *
 * 七项就是 SPEC-P23 §8 的验收清单；未知键不进入解析结果，越界值以 `CONFIG`
 * 失败而不是悄悄夹到边界。模型为空表示继承父会话模型。
 */
import { RuntimeError } from '../runtime/errors.ts'
import type { SubagentPermission } from '../runtime/subagent/types.ts'

export interface SubagentSettings {
  /** 同时运行的子代理数。 */
  concurrency: number
  /** 子代理模型；空串表示继承父模型。 */
  model: string
  /** 单个子代理的步数上限。 */
  maxSteps: number
  /** 子代理权限快照。 */
  permission: SubagentPermission
  /** 空数组表示继承父工具集。 */
  toolFilter: string[]
  /** 后台任务保留数（父会话列表口径）。 */
  maxBackground: number
  /** 子代理记录保留天数。 */
  retentionDays: number
}

export const DEFAULT_SUBAGENT_SETTINGS: SubagentSettings = Object.freeze({
  concurrency: 2,
  model: '',
  maxSteps: 16,
  permission: 'ask',
  toolFilter: [],
  maxBackground: 4,
  retentionDays: 7,
})

const PERMISSIONS: readonly SubagentPermission[] = ['plan', 'ask', 'acceptEdits']

/** Validate one `ui.subagent` object; absent fields take defaults. */
export function resolveSubagentSettings(raw: unknown): SubagentSettings {
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
    throw new RuntimeError('CONFIG', 'ui.subagent must be an object')
  }
  const source = (raw ?? {}) as Record<string, unknown>
  const concurrency = intIn(source['concurrency'], DEFAULT_SUBAGENT_SETTINGS.concurrency, 1, 8, 'ui.subagent.concurrency')
  const model = stringOf(source['model'], DEFAULT_SUBAGENT_SETTINGS.model, 'ui.subagent.model')
  const maxSteps = intIn(source['maxSteps'], DEFAULT_SUBAGENT_SETTINGS.maxSteps, 1, 64, 'ui.subagent.maxSteps')
  const permission = permissionOf(source['permission'])
  const toolFilter = filterOf(source['toolFilter'])
  const maxBackground = intIn(source['maxBackground'], DEFAULT_SUBAGENT_SETTINGS.maxBackground, 0, 32, 'ui.subagent.maxBackground')
  const retentionDays = intIn(source['retentionDays'], DEFAULT_SUBAGENT_SETTINGS.retentionDays, 1, 90, 'ui.subagent.retentionDays')
  return {
    concurrency,
    model,
    maxSteps,
    permission,
    toolFilter,
    maxBackground,
    retentionDays,
  }
}

function permissionOf(raw: unknown): SubagentPermission {
  const value = raw ?? DEFAULT_SUBAGENT_SETTINGS.permission
  if (typeof value !== 'string' || !PERMISSIONS.includes(value as SubagentPermission)) {
    throw new RuntimeError('CONFIG', `ui.subagent.permission must be ${PERMISSIONS.join('|')}`)
  }
  return value as SubagentPermission
}

function filterOf(raw: unknown): string[] {
  const value = raw ?? DEFAULT_SUBAGENT_SETTINGS.toolFilter
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item.trim() === '')) {
    throw new RuntimeError('CONFIG', 'ui.subagent.toolFilter must be a string[]')
  }
  return [...value] as string[]
}

function intIn(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RuntimeError('CONFIG', `${name} must be an integer in [${String(min)}, ${String(max)}]`)
  }
  return value
}

function stringOf(value: unknown, fallback: string, name: string): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string') throw new RuntimeError('CONFIG', `${name} must be a string`)
  return value.trim()
}
