/**
 * Fold a turn's loop events into the numbers the desktop shows.
 *
 * One recorder per turn, fed the same `LoopEvent`s the UI receives. The result
 * is persisted with the session so stats and the trajectory ledger survive a
 * reload — the UI never re-derives token counts from text.
 *
 * Steps are model calls; tool records hang off the step that requested them
 * (the loop closes a step before it executes that step's tools).
 */
import type { LoopEvent } from './loop.ts'
import type { Usage } from './types.ts'
import { addUsage, emptyUsage } from './usage.ts'

interface TurnToolStat {
  id: string
  name: string
  /** Wall-clock when the tool started, or null if the event never arrived. */
  callAt: number | null
  resultAt: number | null
  isError: boolean
}

export interface TurnStepStat {
  index: number
  startedAt: number
  firstTokenAt: number | null
  endedAt: number
  /** Usage of this model call alone. */
  usage: Usage
  toolCalls: TurnToolStat[]
}

export interface TurnStats {
  turnId: string
  model: string
  /** 1-based ordinal of this turn inside its session (survives checkpoints). */
  turnIndex: number
  startedAt: number
  endedAt: number
  steps: TurnStepStat[]
  usage: Usage
  /** False while the turn is still running (partial snapshot). */
  final: boolean
}

interface TurnRecorderOptions {
  turnId: string
  model?: string
  turnIndex: number
  /** Injectable clock; tests pass a counter instead of sleeping. */
  now?: () => number
}

export interface TurnRecorder {
  observe(event: LoopEvent): void
  /** Current partial (final=false) or closed (final=true) snapshot. */
  snapshot(final?: boolean): TurnStats
  finish(): TurnStats
}

export function createTurnRecorder(options: TurnRecorderOptions): TurnRecorder {
  const now = options.now ?? Date.now
  const startedAt = now()
  const steps: TurnStepStat[] = []

  const closeOpen = (at: number): void => {
    const open = steps.find(step => step.endedAt === 0)
    if (open !== undefined) open.endedAt = at
  }

  const lastStep = (): TurnStepStat | undefined => steps.at(-1)

  const observe = (event: LoopEvent): void => {
    if (event.type === 'step') {
      closeOpen(event.at)
      steps.push({
        index: event.step,
        startedAt: event.at,
        firstTokenAt: null,
        endedAt: 0,
        usage: emptyUsage(),
        toolCalls: [],
      })
      return
    }
    if (event.type === 'step-end') {
      const step = steps.find(item => item.index === event.step) ?? lastStep()
      if (step === undefined) return
      step.firstTokenAt = event.firstTokenAt
      step.endedAt = event.at
      step.usage = normalizeUsage(event.usage)
      return
    }
    if (event.type === 'tool-start') {
      // The step that asked for the tool has already closed; the tool owns the
      // next segment of time. Keep it on that step so the ledger can nest it.
      const step = lastStep()
      if (step === undefined) return
      step.toolCalls.push({ id: event.call.id, name: event.call.name, callAt: now(), resultAt: null, isError: false })
      return
    }
    if (event.type === 'tool-end') {
      for (let index = steps.length - 1; index >= 0; index -= 1) {
        const tool = steps[index]?.toolCalls.find(item => item.id === event.call.id)
        if (tool !== undefined) {
          tool.resultAt = now()
          tool.isError = event.isError === true
          return
        }
      }
    }
  }

  const snapshot = (final = false): TurnStats => {
    const at = now()
    const lastEnded = steps.at(-1)?.endedAt ?? 0
    // A partial snapshot is taken right after a step closed, so the last known
    // step end is the honest "as of" time; only a finished turn stamps `now`.
    const endedAt = final || lastEnded === 0 ? at : lastEnded
    const closed = steps.map(step => ({
      ...step,
      endedAt: step.endedAt === 0 ? endedAt : step.endedAt,
      usage: { ...step.usage },
      toolCalls: step.toolCalls.map(tool => ({ ...tool })),
    }))
    return {
      turnId: options.turnId,
      model: options.model ?? '',
      turnIndex: options.turnIndex,
      startedAt,
      endedAt,
      steps: closed,
      usage: closed.reduce<Usage>((total, step) => addUsage(total, step.usage), emptyUsage()),
      final,
    }
  }

  return { observe, snapshot, finish: () => snapshot(true) }
}

/** Provider payloads are untrusted: clamp to non-negative integers. */
function normalizeUsage(usage: Usage): Usage {
  const promptTokens = Math.max(0, Math.trunc(usage.promptTokens))
  const completionTokens = Math.max(0, Math.trunc(usage.completionTokens))
  const normalized: Usage = {
    promptTokens,
    completionTokens,
    totalTokens: Math.max(0, Math.trunc(usage.totalTokens)) || promptTokens + completionTokens,
  }
  if (usage.cacheReadTokens !== undefined) normalized.cacheReadTokens = Math.max(0, Math.trunc(usage.cacheReadTokens))
  if (usage.cacheWriteTokens !== undefined) normalized.cacheWriteTokens = Math.max(0, Math.trunc(usage.cacheWriteTokens))
  if (usage.reasoningTokens !== undefined) normalized.reasoningTokens = Math.max(0, Math.trunc(usage.reasoningTokens))
  return normalized
}

/** Structural check used when reading session JSONL back from disk. */
export function isTurnStats(value: unknown): value is TurnStats {
  if (typeof value !== 'object' || value === null) return false
  const stats = value as Partial<TurnStats>
  return (
    typeof stats.turnId === 'string' &&
    typeof stats.startedAt === 'number' &&
    typeof stats.endedAt === 'number' &&
    typeof stats.turnIndex === 'number' &&
    Array.isArray(stats.steps) &&
    typeof stats.usage === 'object' &&
    stats.usage !== null
  )
}
