/**
 * Tool-approval policy — pure functions shared by the runtime and the TUI.
 *
 * The four modes mirror Claude Code (`permission mode`):
 * - `ask`           Manual: every mutating tool needs an explicit yes.
 * - `acceptEdits`   File edits are auto-approved; shell commands still ask.
 * - `plan`          Read-only: writes and commands are refused until approval.
 * - `allow`         bypassPermissions: nothing asks (containers only).
 *
 * `deny` is a separate read-only mode, not an alias: it also withholds
 * `exit_plan_mode`, so a plan turn can escalate and a deny turn cannot. It is
 * deprecated in favour of `plan` and disappears in 0.6; see
 * `permissionDeprecation`. Keeping the policy here (instead of inside
 * `tools.ts`) makes the matrix unit-testable without a terminal.
 */
import type { PermissionMode } from './types.ts'

/** Tool names that can change state. `read` never asks. */
type ToolAction = 'read' | 'write' | 'edit' | 'bash'

type PermissionDecision = 'allow' | 'ask' | 'block'

/** Shift+Tab order: manual → accept edits → plan → manual. */
export const PERMISSION_CYCLE: readonly PermissionMode[] = ['ask', 'acceptEdits', 'plan']

/** Next mode in the Shift+Tab cycle; off-cycle modes (allow/deny) fall back to manual. */
export function nextPermission(mode: PermissionMode): PermissionMode {
  const index = PERMISSION_CYCLE.indexOf(mode)
  return PERMISSION_CYCLE[(index + 1) % PERMISSION_CYCLE.length] ?? 'ask'
}

/** What this mode does with one tool, before asking the user. */
export function decidePermission(mode: PermissionMode, action: ToolAction): PermissionDecision {
  if (action === 'read') return 'allow'
  switch (mode) {
    case 'allow':
      return 'allow'
    case 'deny':
    case 'plan':
      return 'block'
    case 'acceptEdits':
      return action === 'bash' ? 'ask' : 'allow'
    case 'ask':
      return 'ask'
  }
}

/** True when the mode must not receive mutating tools at all. */
export function isReadOnly(mode: PermissionMode): boolean {
  return mode === 'plan' || mode === 'deny'
}

/** Status-bar label, short enough for one line next to the model name. */
export function permissionLabel(mode: PermissionMode): string {
  switch (mode) {
    case 'ask':
      return 'manual'
    case 'acceptEdits':
      return 'accept edits'
    case 'plan':
      return 'plan'
    case 'allow':
      return 'bypass'
    case 'deny':
      return 'deny'
  }
}

/** Accept Claude Code spellings plus the 0.4 CLI aliases; null means unknown. */
export function aliasPermission(value: string): PermissionMode | null {
  switch (value) {
    case 'ask':
    case 'default':
    case 'manual':
      return 'ask'
    case 'acceptEdits':
    case 'accept-edits':
    case 'edits':
      return 'acceptEdits'
    case 'plan':
      return 'plan'
    case 'allow':
    case 'bypass':
    case 'bypassPermissions':
    case 'yolo':
      return 'allow'
    case 'deny':
    case 'dontAsk':
      return 'deny'
    default:
      return null
  }
}

/** Human list used in usage errors, so the message cannot drift from the aliases. */
export function permissionHelp(): string {
  return 'ask(default/manual) | acceptEdits | plan | allow(bypassPermissions) | deny'
}

/**
 * One-line hint for a mode that still works but is on its way out, or `null`.
 *
 * Pure on purpose: the CLI and the RPC server decide where the line goes
 * (`stderr`), so the policy stays testable without capturing a stream.
 */
export function permissionDeprecation(mode: PermissionMode): string | null {
  return mode === 'deny' ? 'deny 模式已弃用，将在 0.6 移除；请改用 plan（只读，且可申请退出只读）' : null
}
