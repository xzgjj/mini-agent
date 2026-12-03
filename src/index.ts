/**
 * Public surface of the minimal agent bridge.
 *
 * Import from here; never from a sibling module directly, so the internal
 * module layout can move without breaking consumers.
 */

export {
  cancelTurn,
  disposeSessions,
  runTurn,
  MinAgentError,
  type MinAgentErrorCode,
} from './agent.ts'
export type {
  AgentErrorPayload,
  AgentFactoryLike,
  AgentHandleLike,
  AgentLike,
  AgentMessageLike,
  AgentSetupContext,
  RunInput,
  RunOutput,
  RunUsage,
} from './contract.ts'
export { MAX_TOKENS, SYSTEM_PROMPT, TURN_TIMEOUT_MS } from './contract.ts'
export {
  KNOWN_EVENT_TYPES,
  REQUIRED_EVENT_TYPES,
  decodeEvent,
  type DecodedEvent,
  type TurnReason,
  type TurnReasonKind,
  type UsageDelta,
} from './events.ts'
export { CONTEXT_WINDOW_FALLBACK, TurnAccumulator, type TokenUsage } from './projection.ts'
export {
  DEFAULT_RETRY_POLICY,
  RETRYABLE_CODES,
  backoffDelay,
  isRetryableFailure,
  resolveRetryPolicy,
  withRetry,
  type RetryPolicy,
} from './retry.ts'
export { isMissingSession } from './session.ts'
export { MIN_AGENT_ERROR_CODES, isMinAgentError, toMinAgentError } from './errors.ts'
export {
  QUESTION_ERROR_CODES,
  QuestionError,
  QuestionService,
  isQuestionError,
  parseRecommendedLabel,
  renderAnswer,
  validateAnswerBatch,
  type AskUserQuestionAnswer,
  type AskUserQuestionAnswerItem,
  type AskUserQuestionIntent,
  type AskUserQuestionItem,
  type AskUserQuestionOption,
  type AskUserQuestionRequest,
  type QuestionErrorCode,
  type UserQuestionProvider,
} from './questions.ts'
export {
  QuestionBroker,
  type QuestionBrokerOptions,
  type QuestionFrame,
  type QuestionOutcome,
  type QuestionReceipt,
  type QuestionResponse,
} from './question-broker.ts'
export {
  ASK_USER_DESCRIPTION,
  ASK_USER_OUTPUT_SCHEMA,
  ASK_USER_PARAMETERS,
  ASK_USER_TOOL_NAME,
  createAskUserTool,
  executeAskUser,
  parseAskUserArgs,
  type AskUserExecution,
  type AskUserToolDefinition,
  type AskUserToolResult,
} from './ask-user.ts'
export {
  GenericAgent,
  AgentError,
  DEFAULT_SETTINGS,
  DEFAULT_TIMEOUT_MS,
  MAX_OUTPUT_TOKENS,
  type AgentErrorCode,
  type AgentSettings,
  type GenericMessage,
  type ModelReply,
  type ModelRequest,
  type ModelRoute,
  type ModelUsage,
  type TurnResult,
} from './generic.ts'
