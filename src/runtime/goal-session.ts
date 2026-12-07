/**
 * One session's goal lifecycle and background round driver.
 *
 * The state machine (`goal.ts`) and the round loop (`goal-runner.ts`) are pure;
 * this class binds them to one session: it owns the current goal, the process-
 * local `armed` flag, persistence and the abort handle of a running round.
 *
 * A goal is created only by an explicit `/goal` command. Plan approval never
 * creates one, so an approved plan cannot silently start spending rounds.
 *
 * @throws {RuntimeError} `CONFIG` for invalid user commands (missing goal,
 *         editing a complete goal, resuming an exhausted one); storage and
 *         provider failures propagate from the injected ports.
 */
import {
  createGoal,
  editGoal,
  pauseGoal,
  resumeGoal,
  type GoalConfig,
  type GoalState,
  type GoalView,
  type GoalWarnings,
} from './goal.ts'
import { formatGoalStatus, type GoalCommand } from './goal-command.ts'
import { driveGoal, type GoalEvent, type GoalRoundResult } from './goal-runner.ts'
import { RuntimeError } from './errors.ts'
import type { TodoItem } from './types.ts'

/** Frames emitted by a session; goal-state carries null after `/goal clear`. */
export type GoalSessionEvent =
  | { type: 'goal-start'; goal: GoalView }
  | { type: 'goal-state'; goal: GoalView | null }
  | { type: 'goal-round'; goal: GoalView; round: number }
  | { type: 'goal-warning'; goal: GoalView; kind: keyof GoalWarnings; message: string }
  | { type: 'goal-end'; goal: GoalView }

export interface GoalSessionPorts {
  config: GoalConfig
  /** False before the first session exists; goal rows need a session file. */
  hasSession(): boolean
  /** Lazily allocate the first session (RPC keeps an untouched conversation blank). */
  ensureSession?(): Promise<void>
  now?(): number
  persist(goal: GoalState | null): Promise<void>
  /** Sink for desktop/TUI frames; the session adds `armed` to every view. */
  emit(event: GoalSessionEvent): void
  todos(): readonly TodoItem[]
  isBusy(): boolean
  tryEnter(): AbortController | null
  leave(controller: AbortController): void
  runRound(input: string, signal: AbortSignal, onAdmit: () => Promise<void>): Promise<GoalRoundResult>
}

export interface GoalCommandResult {
  goal: GoalView | null
  text: string
}

export class GoalSession {
  private readonly ports: GoalSessionPorts
  private goal: GoalState | null = null
  private armed = false
  private running = false
  /** Bumped by every lifecycle command; a stale driver must not save. */
  private epoch = 0
  private current: AbortController | null = null

  constructor(ports: GoalSessionPorts) {
    this.ports = ports
  }

  /** Restore a persisted goal, always disarmed (DSH resume/fork rule). */
  load(goal: GoalState | null): void {
    this.goal = goal
    this.armed = false
    this.epoch += 1
    this.emitState()
  }

  /** Drop in-memory state for `session.new`; persistence is the caller's job. */
  reset(): void {
    this.current?.abort(new RuntimeError('CANCELED', 'goal reset'))
    this.current = null
    this.goal = null
    this.armed = false
    this.running = false
    this.epoch += 1
    this.emitState()
  }

  view(): GoalView | null {
    return this.goal === null ? null : { ...this.goal, armed: this.armed }
  }

  status(now = this.now()): string {
    return formatGoalStatus(this.view(), now)
  }

  isRunning(): boolean {
    return this.running
  }

  /** Apply one parsed `/goal` command. */
  async command(command: GoalCommand): Promise<GoalCommandResult> {
    switch (command.action) {
      case 'show':
        return { goal: this.view(), text: this.status() }
      case 'create':
        return { goal: await this.create(command.objective), text: this.status() }
      case 'edit':
        return { goal: await this.edit(command.objective), text: this.status() }
      case 'pause':
        return { goal: await this.pause(), text: this.status() }
      case 'resume':
        return { goal: await this.resume(), text: this.status() }
      case 'clear':
        return { goal: await this.clear(), text: this.status() }
    }
  }

  /** Explicit creation is the only way a goal starts. */
  async create(objective: string): Promise<GoalView> {
    this.requireEnabled()
    await this.ensureSession()
    this.requireSession()
    if (this.running) throw new RuntimeError('CONFIG', 'a goal round is running; pause it before creating another goal')
    if (this.goal !== null && this.goal.phase !== 'complete') {
      throw new RuntimeError('CONFIG', 'an unfinished goal already exists; use /goal edit, /goal pause or /goal clear')
    }
    const next = createGoal({
      objective,
      maxRounds: this.ports.config.maxRounds,
      maxTokens: this.ports.config.maxTokens,
      now: this.now(),
    })
    await this.ports.persist(next)
    this.goal = next
    this.armed = this.ports.config.autoContinue
    this.epoch += 1
    this.ports.emit({ type: 'goal-start', goal: { ...next, armed: this.armed } })
    this.emitState()
    if (this.armed) this.kick()
    return this.view() as GoalView
  }

  async edit(objective: string): Promise<GoalView> {
    this.requireEnabled()
    const goal = this.requireGoal()
    if (this.running) throw new RuntimeError('CONFIG', 'a goal round is running; pause it before editing the objective')
    const next = editGoal(goal, objective, this.now())
    await this.ports.persist(next)
    this.goal = next
    this.epoch += 1
    this.emitState()
    return this.view() as GoalView
  }

  /** Host-initiated pause: quiesce the running round first, then persist. */
  async pause(): Promise<GoalView> {
    this.requireEnabled()
    const goal = this.requireGoal()
    if (goal.phase === 'complete') throw new RuntimeError('CONFIG', 'goal is already complete')
    const next = pauseGoal(goal, { code: 'canceled', message: 'paused by user' }, this.now())
    // Bump the epoch and abort before awaiting disk so an in-flight round cannot
    // save an `active` state after the pause is acknowledged.
    this.epoch += 1
    this.armed = false
    this.goal = next
    const current = this.current
    this.current = null
    current?.abort(new RuntimeError('CANCELED', 'goal paused by user'))
    await this.ports.persist(next)
    this.emitState()
    return this.view() as GoalView
  }

  async resume(): Promise<GoalView> {
    this.requireEnabled()
    await this.ensureSession()
    this.requireSession()
    const goal = this.requireGoal()
    if (this.running) throw new RuntimeError('CONFIG', 'a goal round is already running')
    const next = resumeGoal(goal, { now: this.now() })
    await this.ports.persist(next)
    this.goal = next
    this.armed = true
    this.epoch += 1
    this.emitState()
    this.kick()
    return this.view() as GoalView
  }

  async clear(): Promise<null> {
    if (this.goal === null) {
      throw new RuntimeError('CONFIG', 'no goal to clear')
    }
    // Tombstone ordering matters: stop the old driver before the null row lands,
    // otherwise a round that saves during the await would resurrect the goal.
    this.epoch += 1
    this.armed = false
    const current = this.current
    this.current = null
    current?.abort(new RuntimeError('CANCELED', 'goal cleared'))
    await this.ports.persist(null)
    this.goal = null
    this.emitState()
    return null
  }

  /**
   * Stop auto-continuation without changing the persisted phase.
   *
   * DSH uses this for a cancel unrelated to the goal: the active goal stays
   * addressable but will not start another round until `/goal resume`.
   */
  disarm(): void {
    if (!this.armed) return
    this.armed = false
    this.current?.abort(new RuntimeError('CANCELED', 'goal continuation disarmed'))
    this.current = null
    this.emitState()
  }

  /**
   * Start the driver if a goal is active, armed, idle and current.
   *
   * The driver itself loops rounds. When a human prompt takes the gate it
   * returns; the caller (RPC/TUI) calls `kick()` again after that turn.
   */
  kick(): void {
    if (!this.ports.config.enabled || !this.armed || this.goal === null) return
    if (this.goal.phase !== 'active' || this.running || this.ports.isBusy()) return
    const epoch = this.epoch
    const goal = this.goal
    this.running = true
    void driveGoal({
      goal,
      stalledRoundsLimit: this.ports.config.stalledRounds,
      now: () => this.now(),
      isArmed: () => this.armed,
      isCurrent: () => this.epoch === epoch && this.goal !== null,
      isBusy: () => this.ports.isBusy(),
      tryEnter: () => {
        const controller = this.ports.tryEnter()
        if (controller !== null) this.current = controller
        return controller
      },
      leave: controller => {
        if (this.current === controller) this.current = null
        this.ports.leave(controller)
      },
      todos: () => this.ports.todos(),
      save: async next => {
        if (this.epoch !== epoch || this.goal === null) return
        this.goal = next
        await this.ports.persist(next)
      },
      emit: event => this.forward(event),
      runRound: (input, signal, onAdmit) => this.ports.runRound(input, signal, onAdmit),
    }).catch(async error => {
      // The driver only throws on a port failure (disk/provider). Keep the goal
      // addressable and disarmed; never retry automatically.
      if (this.epoch !== epoch || this.goal === null) return
      const next = pauseGoal(this.goal, {
        code: 'error',
        message: error instanceof Error ? error.message : String(error),
      }, this.now())
      this.goal = next
      this.armed = false
      await this.ports.persist(next).catch(() => { /* the original error is the report */ })
      this.emitState()
    }).finally(() => {
      this.running = false
      if (this.epoch === epoch && this.goal !== null && this.goal.phase === 'active' && this.armed) {
        // A human turn may have taken the gate between rounds. Do not spin: the
        // next prompt's exit calls `kick()` again.
        this.emitState()
      }
    })
  }

  private forward(event: GoalEvent): void {
    const view = (): GoalView | null => this.view()
    if (event.type === 'goal-state') {
      this.ports.emit({ type: 'goal-state', goal: view() })
      return
    }
    const goal = view()
    if (goal === null) return
    if (event.type === 'goal-start') this.ports.emit({ type: 'goal-start', goal })
    else if (event.type === 'goal-round') this.ports.emit({ type: 'goal-round', goal, round: event.round })
    else if (event.type === 'goal-warning') this.ports.emit({ type: 'goal-warning', goal, kind: event.kind, message: event.message })
    else this.ports.emit({ type: 'goal-end', goal })
  }

  private emitState(): void {
    this.ports.emit({ type: 'goal-state', goal: this.view() })
  }

  private now(): number {
    return this.ports.now?.() ?? Date.now()
  }

  private requireGoal(): GoalState {
    if (this.goal === null) throw new RuntimeError('CONFIG', 'no goal; use /goal <objective> to create one')
    return this.goal
  }

  private requireEnabled(): void {
    if (!this.ports.config.enabled) throw new RuntimeError('CONFIG', 'goal is disabled (goal.enabled=false)')
  }

  private requireSession(): void {
    if (!this.ports.hasSession()) throw new RuntimeError('CONFIG', 'open a session before creating a goal')
  }

  private async ensureSession(): Promise<void> {
    if (this.ports.hasSession()) return
    if (this.ports.ensureSession !== undefined) await this.ports.ensureSession()
  }
}
