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
 * Turn watchdog. Copied from `dsh-rea` (`TURN_TIMEOUT_MS`): a silent tool must
 * not pin a conversation for longer than a real long analysis can take.
 */
export const TURN_TIMEOUT_MS = 20 * 60 * 1000
