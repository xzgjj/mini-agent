/**
 * `/goal` parsing and status text shared by RPC, TUI and the line REPL.
 *
 * The grammar is DSH's `dsh-command-goal`: `clear`, `pause`, `resume` and
 * `edit` are control words only when they occupy the whole argument. Everything
 * else is the objective, so `/goal pause after verification` creates that
 * literal objective instead of pausing.
 *
 * Unlike DSH's compare-and-set service API, the human command carries no
 * `{id, revision}`: there is exactly one current goal per session, and the
 * command acts on it. The persisted revision still advances, so a stale UI
 * frame cannot overwrite a newer one.
 */
import { RuntimeError } from './errors.ts'
import { activeMsAt, type GoalView } from './goal.ts'

export type GoalCommand =
  | { action: 'show' }
  | { action: 'create'; objective: string }
  | { action: 'edit'; objective: string }
  | { action: 'pause' }
  | { action: 'resume' }
  | { action: 'clear' }

export const GOAL_USAGE = [
  '/goal                     显示当前目标',
  '/goal <objective>         创建目标并启用自动续行',
  '/goal edit <objective>    修改目标（不改 phase/续行）',
  '/goal pause               暂停并停用续行',
  '/goal resume              恢复暂停/阻塞的目标，或会话恢复后重新启用',
  '/goal clear               清除当前目标（历史保留）',
].join('\n')

const CONTROL = new Set(['clear', 'pause', 'resume', 'edit'])

/**
 * Parse the text after `/goal`.
 *
 * @throws {RuntimeError} `CONFIG` when `edit` has no objective.
 */
export function parseGoalCommand(input: string): GoalCommand {
  const text = input.trim()
  if (text === '') return { action: 'show' }
  const head = text.split(/\s+/u)[0] ?? ''
  if (head === 'pause' && text === 'pause') return { action: 'pause' }
  if (head === 'resume' && text === 'resume') return { action: 'resume' }
  if (head === 'clear' && text === 'clear') return { action: 'clear' }
  if (head === 'edit') {
    const objective = text.slice('edit'.length).trim()
    if (objective === '') throw new RuntimeError('CONFIG', '用法：/goal edit <objective>')
    return { action: 'edit', objective }
  }
  // A control word followed by text is an objective, not a command.
  if (CONTROL.has(head) && text !== head) return { action: 'create', objective: text }
  return { action: 'create', objective: text }
}

/** Render one goal, or the usage block when the session has none. */
export function formatGoalStatus(goal: GoalView | null, now = Date.now()): string {
  if (goal === null) return `没有目标。\n${GOAL_USAGE}`
  const activeMinutes = Math.floor(activeMsAt(goal, now) / 60_000)
  const lines = [
    `目标 ${goal.id} · ${goal.phase} · 续行${goal.armed ? '已启用' : '已停用'}`,
    `目标：${goal.objective}`,
    `轮次 ${String(goal.roundsStarted)}/${String(goal.maxRounds)} · token ${formatCount(goal.tokensUsed)}/${formatCount(goal.maxTokens)}（软限） · 活跃 ${String(activeMinutes)}m`,
  ]
  if (goal.blocker !== undefined) lines.push(`阻塞：${goal.blocker.code} — ${goal.blocker.message}`)
  lines.push(`下一步：${nextSteps(goal)}`)
  return lines.join('\n')
}

function nextSteps(goal: GoalView): string {
  if (goal.phase === 'complete') return '/goal <objective> 创建新目标 · /goal clear'
  if (goal.phase === 'blocked') {
    return goal.blocker?.code === 'round-limit'
      ? '/goal clear 后创建新目标（轮次已耗尽） · /goal resume 仅在有剩余轮次时可用'
      : '/goal resume 检查后继续 · /goal edit <objective> · /goal clear'
  }
  if (goal.phase === 'paused') return '/goal resume · /goal edit <objective> · /goal clear'
  return goal.armed
    ? '/goal pause · /goal edit <objective> · /goal clear'
    : '/goal resume · /goal edit <objective> · /goal clear'
}

function formatCount(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`
  return String(value)
}
