/**
 * Public surface of the standalone runtime.
 *
 * One import path, one turn model: everything exported here belongs to the
 * zero-dependency terminal agent (`runtime/`). The DeepSeek Harness bridge —
 * `runTurn`/`GenericAgent`/question cards — lives in `legacy.ts`; keeping it
 * out of this file is what makes "there is exactly one agent loop" true.
 *
 * Import from here or from a sibling module directly; never re-export these
 * names through `legacy.ts`, so the two turn failure models stay separate.
 */

export { TURN_TIMEOUT_MS, MAX_TOKENS } from './runtime/limits.ts'
export { RuntimeError, describeError, errorExitCode, isRuntimeError, toRuntimeError, type RuntimeErrorCode } from './runtime/errors.ts'
export { runLoop, type LoopEvent } from './runtime/loop.ts'
export {
  compactTranscript,
  createTurn,
  runTurn,
  type Turn,
  type TurnSession,
} from './runtime/turn.ts'
export { enforceTurnInvariants, findTranscriptViolations } from './runtime/transcript.ts'
export { SessionStore } from './runtime/store.ts'
export type {
  CompactionCheckpoint,
  SessionMeta,
  SessionRecord,
  SessionRepository,
  TurnPersistence,
} from './runtime/repository.ts'
export { CliToolSource, type CliToolSpec } from './runtime/cli-source.ts'
export { createTurnRecorder, type TurnRecorder, type TurnStats } from './runtime/turn-stats.ts'
export {
  COMPACT_RATIO,
  buildCompactionMessages,
  compactedMessages,
  estimateMessagesTokens,
  estimateTokens,
  formatTokens,
  shouldCompact,
} from './runtime/compact.ts'
export { resumeFromCheckpoint } from './runtime/checkpoint.ts'
export {
  aliasPermission,
  isReadOnly,
  nextPermission,
  permissionHelp,
  permissionLabel,
} from './runtime/permissions.ts'
export type {
  ChatMessage,
  ChatRole,
  PermissionMode,
  PermissionRequest,
  PlanApproval,
  ProviderConfig,
  ProviderResult,
  StreamEvent,
  ToolCall,
  ToolContext,
  ToolExecution,
  ToolSchema,
  Usage,
} from './runtime/types.ts'
