/**
 * One-shot child agent contract.
 *
 * The child runs in the parent process: no second RPC process, no scheduler.
 * Its result is a domain outcome — failures ride `stopReason`, the promise
 * never rejects — so a delegation can always be answered as one tool message.
 */
import type { Usage } from '../types.ts'

export type SubagentPermission = 'plan' | 'ask' | 'acceptEdits'

export type SubagentStopReason = 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'

/** Delegation request: task + budget + permission snapshot + lineage. */
export interface SubagentRequest {
  label: string
  prompt: string
  parentDepth: number
  maxSteps: number
  maxTokens: number
  permission: SubagentPermission
  toolFilter?: readonly string[]
  runInBackground: boolean
  cwd: string
}

/** Child outcome; a non-`completed` reason may still carry partial output. */
export interface SubagentResult {
  output: string
  stopReason: SubagentStopReason
  usage: Usage
  sessionId: string | null
  /** Model/tool steps the child consumed; surfaced in the parent list. */
  steps: number
}

/** one-shot handle; no steer / resume. */
export interface SubagentHandle {
  readonly id: string
  readonly sessionId: string | null
  readonly status: 'running' | 'waiting' | 'settled'
  readonly label: string
  readonly result: Promise<SubagentResult>
  interrupt(): Promise<void>
  dispose(): Promise<void>
}

/** Wire-safe snapshot used by the parent list; never activates the child. */
export interface SubagentSnapshot {
  readonly id: string
  readonly label: string
  readonly status: 'running' | 'waiting' | 'settled'
  readonly depth: number
  readonly sessionId: string | null
  readonly createdAt: string
  readonly stopReason: SubagentStopReason | null
  readonly steps: number
  readonly usage: Usage
}

/** Events the RPC layer forwards as `subagent.*` frames. */
export type SubagentEvent =
  | { readonly type: 'started'; readonly snapshot: SubagentSnapshot }
  | { readonly type: 'finished'; readonly snapshot: SubagentSnapshot; readonly text: string }
