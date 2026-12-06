/**
 * Runtime limits shared by the loop, the provider and the bridge contract.
 *
 * Kept in `runtime/` so the kernel owns its own numbers: `contract.ts` is the
 * Harness-facing surface and re-exports these for compatibility, but nothing
 * under `runtime/` imports the bridge any more (see docs/ARCHITECTURE.md §依赖方向).
 */

/** Per-turn output budget, same as the workbench. */
export const MAX_TOKENS = 4096

/**
 * Turn watchdog. Kept for the Harness-facing `Agent` SDK, which waits for a
 * turn boundary rather than running the loop itself. The CLI loop no longer
 * uses it: a total elapsed cap would kill a productive long turn, so `loop.ts`
 * uses the stalling pair below instead.
 */
export const TURN_TIMEOUT_MS = 20 * 60 * 1000

/**
 * No loop frame for this long: warn once, but keep running.
 *
 * Time here means "a single point stopped moving", not "the turn has run too
 * long". Every frame (step, token, tool start/end, todo, usage) resets it.
 */
export const TURN_STALL_WARN_MS = 60 * 60 * 1000

/**
 * No loop frame for this long: abort the turn with `TIMEOUT`.
 *
 * Provider streaming has its own 5-minute idle watchdog; bash/web/MCP have
 * per-tool deadlines. This is the backstop for a tool with no deadline of its
 * own (file IO, a stuck subagent call).
 */
export const TURN_STALL_ABORT_MS = 120 * 60 * 1000
