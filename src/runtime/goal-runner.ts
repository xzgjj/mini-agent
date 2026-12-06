/**
 * Goal round driver — the DSH-compatible outer loop.
 *
 * The turn loop itself is unbounded. This driver is the only place that decides
 * whether another round may start, and it follows DSH's goal-round rules:
 *
 * - only run when the agent is idle (`tryEnter` is the same gate a prompt uses);
 * - reserve `roundsStarted + 1`, but charge it only from the first-step hook;
 * - human input wins: a prompt that takes the gate between rounds stops us;
 * - cancel pauses and never auto-restarts;
 * - errors pause and wait for an explicit resume;
 * - exhausting rounds is a blocker, not an exception;
 * - a goal that stops being current (cleared/replaced) is never written back.
 *
 * There is no wall-clock goal budget. The only time-based stop is the turn stall
 * watchdog in `loop.ts`, which resets on every frame; a slow but productive goal
 * may run for days, matching DSH's "rounds only" budget.
 *
 * The driver owns no timers and no storage: `now`, `save`, `emit` and `runRound`
 * are ports, so the whole state machine can be exercised with a fake round.
 *
 * @throws {RuntimeError} from `save` / `runRound` only; a provider or disk
 *         failure is surfaced to the caller, which is responsible for the
 *         "explicit resume" UX. Goal state transitions themselves do not throw
 *         on user paths (illegal transitions are programming errors).
 */
import {
  addTokens,
  admitRound,
  allTodosDone,
  blockGoal,
  completeGoal,
  goalRoundPrompt,
  markWarning,
  pauseGoal,
  recordRound,
  type GoalState,
  type GoalWarnings,
} from './goal.ts'
import type { TodoItem, Usage } from './types.ts'

export interface GoalRoundResult {
  ok: boolean
  code?: string
  message?: string
  usage: Usage
  /** Authoritative todo snapshot after the round; null when the turn never started. */
  todos: readonly TodoItem[] | null
  /** Tool calls made by the round; zero for a round that only talked. */
  toolCalls: number
  started: boolean
}

/** Frames the desktop folds into its goal bar. */
export type GoalEvent =
  | { type: 'goal-start'; goal: GoalState }
  | { type: 'goal-state'; goal: GoalState }
  | { type: 'goal-round'; goal: GoalState; round: number }
  | { type: 'goal-warning'; goal: GoalState; kind: keyof GoalWarnings; message: string }
  | { type: 'goal-end'; goal: GoalState }

export interface GoalRunnerPorts {
  goal: GoalState
  /** Consecutive no-progress rounds that block the goal. */
  stalledRoundsLimit: number
  now(): number
  /** False after a user cancel/pause or while the goal is disarmed. */
  isArmed(): boolean
  /** False after the goal was cleared or replaced; the driver must not save. */
  isCurrent(): boolean
  /** True when a prompt owns the turn gate. */
  isBusy(): boolean
  /** Same gate as `prompt`; null means a human took it first. */
  tryEnter(): AbortController | null
  leave(controller: AbortController): void
  /** Current todo list, used to detect "already done" before another round. */
  todos(): readonly TodoItem[]
  save(goal: GoalState): Promise<void>
  emit(event: GoalEvent): void
  runRound(
    input: string,
    signal: AbortSignal,
    onAdmit: () => Promise<void>,
  ): Promise<GoalRoundResult>
}

/** Run rounds until the goal stops, the gate is taken, or a budget is hit. */
export async function driveGoal(ports: GoalRunnerPorts): Promise<GoalState> {
  let goal = ports.goal
  if (goal.phase !== 'active') return goal

  const commit = async (next: GoalState): Promise<GoalState> => {
    goal = next
    await ports.save(goal)
    ports.emit({ type: 'goal-state', goal })
    return goal
  }

  const finish = async (next: GoalState): Promise<GoalState> => {
    goal = next
    await commit(goal)
    ports.emit({ type: 'goal-end', goal })
    return goal
  }

  for (;;) {
    if (!ports.isCurrent()) return goal
    if (!ports.isArmed() || goal.phase !== 'active') break

    // Work can finish during the previous round (or the plan turn); do not start
    // a pointless round just because the goal was still active.
    if (allTodosDone(ports.todos())) {
      return await finish(completeGoal(goal, ports.now()))
    }

    if (goal.roundsStarted >= goal.maxRounds) {
      return await finish(blockGoal(goal, {
        code: 'round-limit',
        message: `goal reached ${String(goal.maxRounds)} rounds; clear it and create a new goal to continue`,
      }, ports.now()))
    }

    goal = await applyWarnings(goal, ports, commit)
    if (!ports.isCurrent()) return goal
    if (!ports.isArmed() || goal.phase !== 'active') break
    if (ports.isBusy()) break
    const controller = ports.tryEnter()
    if (controller === null) break

    const round = goal.roundsStarted + 1
    const todosBefore = todosFingerprint(ports.todos())
    ports.emit({ type: 'goal-round', goal, round })
    let outcome: Awaited<ReturnType<typeof runOneRound>>
    try {
      outcome = await runOneRound(ports, controller, goal, round)
    } finally {
      ports.leave(controller)
    }
    goal = outcome.goal
    const result = outcome.result

    // A clear/replace while the round was in flight owns the state now.
    if (!ports.isCurrent()) return goal

    goal = addTokens(goal, result.usage, ports.now())
    const todosAfter = result.todos ?? ports.todos()
    const progressed = result.toolCalls > 0 || todosFingerprint(todosAfter) !== todosBefore
    goal = recordRound(goal, progressed, ports.now())
    goal = await applyWarnings(goal, ports, commit)

    if (!ports.isArmed() && goal.phase === 'active') {
      // Cancel landed after the final step; the round is over but the user
      // asked to stop, so do not report completion as if nothing happened.
      return await finish(pauseGoal(goal, { code: 'canceled', message: 'canceled by user' }, ports.now()))
    }

    if (result.ok && isDone(todosAfter)) {
      return await finish(completeGoal(goal, ports.now()))
    }

    if (goal.stalledRounds >= ports.stalledRoundsLimit) {
      return await finish(blockGoal(goal, {
        code: 'stalled',
        message: `no progress for ${String(goal.stalledRounds)} consecutive rounds; resume after checking the workspace`,
      }, ports.now()))
    }

    if (result.ok) continue
    return await finish(pauseForFailure(goal, result, ports.now()))
  }
  return goal
}

/** A completed round finishes the goal only when there is a non-empty all-done todo list. */
function isDone(todos: readonly TodoItem[] | null): boolean {
  if (todos === null || todos.length === 0) return false
  return allTodosDone(todos)
}

/** Stable todo identity for the progress guard; status changes count as progress. */
function todosFingerprint(todos: readonly TodoItem[]): string {
  return todos.map(item => `${item.status}:${item.content}`).join('\n')
}

function pauseForFailure(goal: GoalState, result: GoalRoundResult, now: number): GoalState {
  if (result.code === 'CANCELED') {
    return pauseGoal(goal, { code: 'canceled', message: result.message ?? 'canceled' }, now)
  }
  if (result.code === 'TIMEOUT') {
    return pauseGoal(goal, { code: 'timeout', message: result.message ?? 'timed out' }, now)
  }
  return pauseGoal(goal, { code: 'error', message: result.message ?? 'goal round failed' }, now)
}

/**
 * One round with the admission hook.
 *
 * `goal` is captured by the hook, so a save failure rejects the first model
 * request instead of silently running an uncharged round. `admitted` makes the
 * hook idempotent: a loop that somehow calls it twice still charges once.
 */
async function runOneRound(
  ports: GoalRunnerPorts,
  controller: AbortController,
  goal: GoalState,
  round: number,
): Promise<{ result: GoalRoundResult; goal: GoalState }> {
  let admitted = false
  const onAdmit = async (): Promise<void> => {
    if (admitted) return
    admitted = true
    goal = admitRound(goal, ports.now())
    if (!ports.isCurrent()) return
    await ports.save(goal)
    ports.emit({ type: 'goal-state', goal })
  }
  const result = await ports.runRound(
    goalRoundPrompt(goal, round, ports.now()),
    controller.signal,
    onAdmit,
  )
  return { result, goal }
}

/** Emit each soft token notice once, at its crossing point. */
async function applyWarnings(
  goal: GoalState,
  ports: GoalRunnerPorts,
  commit: (goal: GoalState) => Promise<GoalState>,
): Promise<GoalState> {
  const due: { kind: keyof GoalWarnings; message: string }[] = []
  if (!goal.warned.tokens80 && goal.tokensUsed >= goal.maxTokens * 0.8) {
    due.push({ kind: 'tokens80', message: 'goal token budget is 80% used; this is a reminder only' })
  }
  if (!goal.warned.tokens100 && goal.tokensUsed >= goal.maxTokens) {
    due.push({ kind: 'tokens100', message: 'goal token budget is exhausted; the goal continues' })
  }
  if (due.length === 0) return goal
  let next = goal
  for (const item of due) next = markWarning(next, item.kind, ports.now())
  await commit(next)
  for (const item of due) ports.emit({ type: 'goal-warning', goal: next, kind: item.kind, message: item.message })
  return next
}
