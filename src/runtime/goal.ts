/**
 * Goal state: the outer budget that replaces the old per-turn step ceiling.
 *
 * DSH keeps the turn loop unbounded and puts the real limit in the goal layer:
 * a goal owns `roundsStarted` / `maxRounds`, and a round is only charged once
 * its message actually enters a step. This module is the pure state machine for
 * that ledger — no timers, no I/O, no RPC frames — so every transition can be
 * tested without a turn.
 *
 * Round charging is deliberately split into two calls:
 * - the driver picks `roundsStarted + 1` before starting a turn;
 * - `admitRound` persists the charge only from `runLoop`'s first-step hook.
 *
 * A turn that dies during preparation (config, image preprocessing) therefore
 * never burns a round, which is the same rule as DSH's stale reservation.
 *
 * Time is not a goal budget. `activeMs` is display-only telemetry; the only
 * time-based stop is the turn stall watchdog, which lives in `loop.ts` and
 * resets on every loop frame. DSH's goal layer likewise budgets rounds only.
 *
 * @throws {RuntimeError} `INTERNAL` when a transition is illegal (admit on a
 *         paused goal, resume a complete goal). Callers are expected to check
 *         `phase` first; the throw is a programming-error exit, not a user path.
 */
import { randomUUID } from 'node:crypto'

import { RuntimeError } from './errors.ts'
import type { TodoItem, Usage } from './types.ts'

export type GoalPhase = 'active' | 'paused' | 'blocked' | 'complete'

/**
 * Stable codes the desktop can switch on without parsing prose.
 *
 * `time-limit` is retained only to decode sessions written before the stall
 * watchdog replaced the goal-level active-time budget; new transitions never
 * produce it.
 */
export type GoalBlockerCode =
  | 'round-limit'
  | 'stalled'
  | 'canceled'
  | 'timeout'
  | 'error'
  | 'time-limit'

export interface GoalBlocker {
  code: GoalBlockerCode
  message: string
}

/** One-shot budget notices; each flag is flipped once and never reset mid-goal. */
export interface GoalWarnings {
  tokens80: boolean
  tokens100: boolean
}

export interface GoalState {
  id: string
  /** Monotonic snapshot version; every persisted transition increments it. */
  revision: number
  /** Plan text, clipped to 2000 characters when the goal is created. */
  objective: string
  phase: GoalPhase
  blocker?: GoalBlocker
  /** Charged rounds. A reserved round that never enters a step is not counted. */
  roundsStarted: number
  maxRounds: number
  /** Cumulative provider tokens reported by finished rounds. */
  tokensUsed: number
  /** Soft ceiling: crossing it emits warnings, never aborts a round. */
  maxTokens: number
  /** Active wall-clock time before `activeSince`; display only. */
  activeMs: number
  /** Start of the current active stretch, or null while paused/blocked/complete. */
  activeSince: number | null
  /** Rounds in a row that produced no tool call and no todo change. */
  stalledRounds: number
  warned: GoalWarnings
  createdAt: number
  updatedAt: number
}

/** View sent to the desktop: persisted state plus whether auto-rounds are armed. */
export interface GoalView extends GoalState {
  armed: boolean
}

export const DEFAULT_MAX_ROUNDS = 200
export const DEFAULT_GOAL_TOKENS = 1_000_000_000
export const DEFAULT_STALLED_ROUNDS = 3
export const GOAL_OBJECTIVE_CHARS = 2000

/** Runtime-facing goal budget; `settings/goal.ts` validates config into this shape. */
export interface GoalConfig {
  enabled: boolean
  maxRounds: number
  /** Soft token ceiling: warnings only, never an abort. */
  maxTokens: number
  /** Start the next round automatically when an explicitly created goal goes idle. */
  autoContinue: boolean
  /** No loop frame for this long emits one warning; the round keeps running. */
  stallWarnMinutes: number
  /** No loop frame for this long aborts the turn; the goal pauses with `timeout`. */
  stallAbortMinutes: number
  /** Consecutive no-progress rounds before the goal is blocked as `stalled`. */
  stalledRounds: number
}

/** Create an active goal; `now` and `id` are injectable for deterministic tests. */
export function createGoal(input: {
  objective: string
  maxRounds?: number
  maxTokens?: number
  now?: number
  id?: string
}): GoalState {
  const now = input.now ?? Date.now()
  const objective = input.objective.trim().slice(0, GOAL_OBJECTIVE_CHARS)
  if (objective === '') throw new RuntimeError('CONFIG', 'goal objective is empty')
  return {
    id: input.id ?? `goal-${randomUUID().slice(0, 8)}`,
    revision: 1,
    objective,
    phase: 'active',
    roundsStarted: 0,
    maxRounds: input.maxRounds ?? DEFAULT_MAX_ROUNDS,
    tokensUsed: 0,
    maxTokens: input.maxTokens ?? DEFAULT_GOAL_TOKENS,
    activeMs: 0,
    activeSince: now,
    stalledRounds: 0,
    warned: { tokens80: false, tokens100: false },
    createdAt: now,
    updatedAt: now,
  }
}

/** Active time including the open stretch, clamped at zero for a moved clock. */
export function activeMsAt(goal: GoalState, now: number): number {
  if (goal.activeSince === null) return goal.activeMs
  return goal.activeMs + Math.max(0, now - goal.activeSince)
}

/** Charge the reserved round; called only when the first step is admitted. */
export function admitRound(goal: GoalState, now: number): GoalState {
  requirePhase(goal, 'active', 'admit a round')
  return bump(goal, now, { roundsStarted: goal.roundsStarted + 1 })
}

/** Accumulate provider usage; a negative/missing total is ignored upstream. */
export function addTokens(goal: GoalState, usage: Pick<Usage, 'totalTokens'>, now: number): GoalState {
  if (usage.totalTokens <= 0) return goal
  return bump(goal, now, { tokensUsed: goal.tokensUsed + usage.totalTokens })
}

/** Flip one warning flag exactly once. */
export function markWarning(goal: GoalState, kind: keyof GoalWarnings, now: number): GoalState {
  if (goal.warned[kind]) return goal
  return bump(goal, now, { warned: { ...goal.warned, [kind]: true } })
}

/** Edit the objective without changing phase, rounds or activation. */
export function editGoal(goal: GoalState, objective: string, now: number): GoalState {
  if (goal.phase === 'complete') throw new RuntimeError('CONFIG', 'cannot edit a complete goal')
  const next = objective.trim().slice(0, GOAL_OBJECTIVE_CHARS)
  if (next === '') throw new RuntimeError('CONFIG', 'goal objective is empty')
  return bump(goal, now, { objective: next })
}

/**
 * Record one finished round for the progress guard.
 *
 * DSH blocks a goal after `blockedAfterConsecutiveRounds` (default 3) model
 * reports with the same condition. Mini-agent keeps the threshold but makes the
 * signal mechanical: a round with no tool call and no todo change counts as no
 * progress. A read-only research round still calls tools, so it is progress.
 */
export function recordRound(goal: GoalState, progressed: boolean, now: number): GoalState {
  return bump(goal, now, { stalledRounds: progressed ? 0 : goal.stalledRounds + 1 })
}

/** Stop automatic rounds but keep the goal addressable for an explicit resume. */
export function pauseGoal(goal: GoalState, blocker: GoalBlocker, now: number): GoalState {
  if (goal.phase === 'complete' || goal.phase === 'paused') return goal
  return bump(goal, now, { ...closeClock(goal, now), phase: 'paused', blocker })
}

/** Terminal-for-now failure: rounds cannot continue until the cause is cleared. */
export function blockGoal(goal: GoalState, blocker: GoalBlocker, now: number): GoalState {
  if (goal.phase === 'complete' || goal.phase === 'blocked') return goal
  return bump(goal, now, { ...closeClock(goal, now), phase: 'blocked', blocker })
}

export function completeGoal(goal: GoalState, now: number): GoalState {
  if (goal.phase === 'complete') return goal
  return bump(goal, now, { ...closeClock(goal, now), phase: 'complete', blocker: undefined })
}

/**
 * Explicit resume after a pause/block/session restore.
 *
 * The round cap is part of the goal definition, so resume does not raise it:
 * DSH's `/goal` has no per-command round argument either. A goal that exhausted
 * its cap must be cleared and recreated with a larger `goal.maxRounds`.
 */
export function resumeGoal(goal: GoalState, input: { now: number }): GoalState {
  if (goal.phase === 'complete') throw new RuntimeError('CONFIG', 'cannot resume a complete goal')
  if (goal.roundsStarted >= goal.maxRounds) {
    throw new RuntimeError('CONFIG', `goal has no rounds left (${String(goal.roundsStarted)}/${String(goal.maxRounds)}); clear it and create a new goal`)
  }
  return bump(goal, input.now, {
    phase: 'active',
    blocker: undefined,
    activeSince: input.now,
    activeMs: activeMsAt(goal, input.now),
    stalledRounds: 0,
  })
}

/** All todos completed; an empty list is *not* "done" (see runner completion rule). */
export function allTodosDone(items: readonly TodoItem[]): boolean {
  return items.length > 0 && items.every(item => item.status === 'completed')
}

/**
 * The fixed round message. It is deliberately small: the objective and budget
 * facts, one instruction to continue from the workspace, and nothing the model
 * could mistake for a new user request.
 */
export function goalRoundPrompt(goal: GoalState, round: number, now = Date.now()): string {
  const facts = JSON.stringify({
    id: goal.id,
    revision: goal.revision,
    objective: goal.objective,
    round,
    maxRounds: goal.maxRounds,
    tokens: goal.tokensUsed,
    maxTokens: goal.maxTokens,
    activeMinutes: Math.floor(activeMsAt(goal, now) / 60_000),
  })
  return [
    '<goal_round>',
    facts,
    '继续推进目标：先读待办，从未完成的一项接着做；不要重复上一轮已经完成的工作。',
    '所有待办完成后，用 todo_write 把它们标记为 completed。',
    '</goal_round>',
  ].join('\n')
}

/** True when `value` is a complete, well-formed goal snapshot. */
export function isGoalState(value: unknown): value is GoalState {
  return parseGoalState(value) !== null
}

/**
 * Decode a persisted goal, tolerating rows written before the stall guard.
 *
 * The goal row is part of the session log, so a tolerant decoder is the cheap
 * migration: missing `stalledRounds` means zero, and a legacy `time60` warning
 * flag is ignored. Everything that could change an admission decision is still
 * validated strictly.
 */
export function parseGoalState(value: unknown): GoalState | null {
  if (value === null || typeof value !== 'object') return null
  const row = value as Partial<GoalState>
  if (typeof row.id !== 'string' || !row.id.startsWith('goal-')) return null
  if (!isPositiveInteger(row.revision)) return null
  if (typeof row.objective !== 'string' || row.objective.trim() === '') return null
  if (!isPhase(row.phase)) return null
  if (row.blocker !== undefined && !isBlocker(row.blocker)) return null
  if (!isNonNegativeInteger(row.roundsStarted)) return null
  if (!isPositiveInteger(row.maxRounds)) return null
  if (!isNonNegativeNumber(row.tokensUsed) || !isNonNegativeNumber(row.maxTokens)) return null
  if (!isNonNegativeNumber(row.activeMs)) return null
  if (row.activeSince !== null && !isNonNegativeNumber(row.activeSince)) return null
  if (row.stalledRounds !== undefined && !isNonNegativeInteger(row.stalledRounds)) return null
  if (!isWarnings(row.warned)) return null
  if (!isNonNegativeNumber(row.createdAt) || !isNonNegativeNumber(row.updatedAt)) return null
  return {
    ...row,
    id: row.id,
    revision: row.revision,
    objective: row.objective,
    phase: row.phase,
    roundsStarted: row.roundsStarted,
    maxRounds: row.maxRounds,
    tokensUsed: row.tokensUsed,
    maxTokens: row.maxTokens,
    activeMs: row.activeMs,
    activeSince: row.activeSince ?? null,
    stalledRounds: row.stalledRounds ?? 0,
    warned: { tokens80: row.warned.tokens80, tokens100: row.warned.tokens100 },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.blocker === undefined ? {} : { blocker: row.blocker }),
  }
}

function bump(goal: GoalState, now: number, patch: Partial<GoalState>): GoalState {
  return { ...goal, ...patch, revision: goal.revision + 1, updatedAt: now }
}

function closeClock(goal: GoalState, now: number): Pick<GoalState, 'activeMs' | 'activeSince'> {
  return { activeMs: activeMsAt(goal, now), activeSince: null }
}

function requirePhase(goal: GoalState, phase: GoalPhase, action: string): void {
  if (goal.phase !== phase) throw new RuntimeError('INTERNAL', `cannot ${action} while goal is ${goal.phase}`)
}

function isPhase(value: unknown): value is GoalPhase {
  return value === 'active' || value === 'paused' || value === 'blocked' || value === 'complete'
}

function isBlocker(value: unknown): value is GoalBlocker {
  if (value === null || typeof value !== 'object') return false
  const row = value as Partial<GoalBlocker>
  return isBlockerCode(row.code) && typeof row.message === 'string'
}

function isBlockerCode(value: unknown): value is GoalBlockerCode {
  return value === 'round-limit'
    || value === 'stalled'
    || value === 'canceled'
    || value === 'timeout'
    || value === 'error'
    || value === 'time-limit'
}

function isWarnings(value: unknown): value is GoalWarnings {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return typeof row['tokens80'] === 'boolean' && typeof row['tokens100'] === 'boolean'
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}
