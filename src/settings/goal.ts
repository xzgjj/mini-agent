/**
 * `goal.*` configuration: the budget that replaced the 64-step ceiling.
 *
 * The values are part of the product contract (200 rounds, 1B soft tokens,
 * 60/120-minute stall guard), so malformed input is a `CONFIG` failure instead
 * of a silent fallback: a typo that turned the round cap into `1` would
 * otherwise look like an agent that gives up immediately.
 *
 * Time here is *stall* time, not goal runtime: 60 minutes without a single loop
 * frame warns, 120 minutes aborts that turn. A productive goal may run for days.
 * Environment overrides follow the existing `DSH_MIN_*` convention. A
 * non-numeric value is ignored (same as the other numeric env inputs); a
 * numeric value outside its range still fails loudly.
 *
 * @throws {RuntimeError} `CONFIG` for a non-object block, a wrong type, an
 *         out-of-range integer, or `stallAbortMinutes <= stallWarnMinutes`.
 */
import { RuntimeError } from '../runtime/errors.ts'
import { DEFAULT_GOAL_TOKENS, DEFAULT_MAX_ROUNDS, DEFAULT_STALLED_ROUNDS, type GoalConfig } from '../runtime/goal.ts'

export type { GoalConfig }

export const DEFAULT_GOAL_CONFIG: GoalConfig = Object.freeze({
  enabled: true,
  maxRounds: DEFAULT_MAX_ROUNDS,
  maxTokens: DEFAULT_GOAL_TOKENS,
  autoContinue: true,
  stallWarnMinutes: 60,
  stallAbortMinutes: 120,
  stalledRounds: DEFAULT_STALLED_ROUNDS,
})

/** Resolve `goal` (config.json) with env overrides applied last. */
export function resolveGoalConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): GoalConfig {
  const source = asRecord(raw, 'goal')
  const config: GoalConfig = {
    enabled: boolOf(source['enabled'], DEFAULT_GOAL_CONFIG.enabled, 'goal.enabled'),
    maxRounds: intIn(source['maxRounds'], DEFAULT_GOAL_CONFIG.maxRounds, 1, 10_000, 'goal.maxRounds'),
    maxTokens: intIn(source['maxTokens'], DEFAULT_GOAL_CONFIG.maxTokens, 1_000_000, 2_000_000_000, 'goal.maxTokens'),
    autoContinue: boolOf(source['autoContinue'], DEFAULT_GOAL_CONFIG.autoContinue, 'goal.autoContinue'),
    stallWarnMinutes: intIn(source['stallWarnMinutes'], DEFAULT_GOAL_CONFIG.stallWarnMinutes, 1, 600, 'goal.stallWarnMinutes'),
    stallAbortMinutes: intIn(source['stallAbortMinutes'], DEFAULT_GOAL_CONFIG.stallAbortMinutes, 2, 1_440, 'goal.stallAbortMinutes'),
    stalledRounds: intIn(source['stalledRounds'], DEFAULT_GOAL_CONFIG.stalledRounds, 1, 100, 'goal.stalledRounds'),
  }
  const withEnv: GoalConfig = {
    ...config,
    maxRounds: envInt(env['DSH_MIN_GOAL_ROUNDS'], config.maxRounds, 1, 10_000, 'DSH_MIN_GOAL_ROUNDS'),
    maxTokens: envInt(env['DSH_MIN_GOAL_TOKENS'], config.maxTokens, 1_000_000, 2_000_000_000, 'DSH_MIN_GOAL_TOKENS'),
    stallWarnMinutes: envInt(env['DSH_MIN_GOAL_STALL_WARN_MIN'], config.stallWarnMinutes, 1, 600, 'DSH_MIN_GOAL_STALL_WARN_MIN'),
    stallAbortMinutes: envInt(env['DSH_MIN_GOAL_STALL_ABORT_MIN'], config.stallAbortMinutes, 2, 1_440, 'DSH_MIN_GOAL_STALL_ABORT_MIN'),
    stalledRounds: envInt(env['DSH_MIN_GOAL_STALLED_ROUNDS'], config.stalledRounds, 1, 100, 'DSH_MIN_GOAL_STALLED_ROUNDS'),
  }
  if (withEnv.stallAbortMinutes <= withEnv.stallWarnMinutes) {
    throw new RuntimeError('CONFIG', 'goal.stallAbortMinutes must be greater than goal.stallWarnMinutes')
  }
  return withEnv
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RuntimeError('CONFIG', `${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function boolOf(value: unknown, fallback: boolean, label: string): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new RuntimeError('CONFIG', `${label} must be a boolean`)
  return value
}

function intIn(value: unknown, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RuntimeError('CONFIG', `${label} must be an integer ${String(min)}-${String(max)}`)
  }
  return value
}

/** Env is a string layer; unparsable text means "not set", a bad range still fails. */
function envInt(value: string | undefined, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined || value.trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return fallback
  return intIn(parsed, fallback, min, max, label)
}
