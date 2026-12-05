/**
 * 子代理运行时注册表（subagent manager）。
 *
 * 一处管三件事：并发闸门（默认 1）、可被列表/终止的句柄、以及转发给 RPC 的
 * `started` / `finished` 事件。列表永远只给快照，不会激活或恢复子会话。
 */
import { randomUUID } from 'node:crypto'

import type { SubagentDriverDeps } from './in-process-driver.ts'
import { startSubagent } from './in-process-driver.ts'
import type { SubagentEvent, SubagentHandle, SubagentRequest, SubagentResult, SubagentSnapshot } from './types.ts'

export interface SubagentManagerOptions {
  maxConcurrent?: number
  now?: () => number
  onEvent?: (event: SubagentEvent) => void
}

interface Entry {
  readonly id: string
  readonly label: string
  readonly depth: number
  readonly createdAt: number
  status: 'waiting' | 'running' | 'settled'
  handle: SubagentHandle | null
  abortBeforeStart: boolean
  stopReason: SubagentSnapshot['stopReason']
  usage: SubagentSnapshot['usage']
  steps: number
}

/** FIFO semaphore; a cancelled waiter never consumes a slot. */
class Semaphore {
  #free: number
  readonly #waiters: Array<() => void> = []

  constructor(size: number) {
    this.#free = Math.max(1, size)
  }

  async acquire(): Promise<() => void> {
    if (this.#free > 0) {
      this.#free -= 1
      return () => this.#release()
    }
    await new Promise<void>(resolve => this.#waiters.push(resolve))
    return () => this.#release()
  }

  #release(): void {
    const next = this.#waiters.shift()
    if (next !== undefined) next()
    else this.#free += 1
  }
}

export class SubagentManager {
  readonly #semaphore: Semaphore
  readonly #entries = new Map<string, Entry>()
  readonly #now: () => number
  readonly #onEvent: (event: SubagentEvent) => void

  constructor(options: SubagentManagerOptions = {}) {
    this.#semaphore = new Semaphore(options.maxConcurrent ?? 1)
    this.#now = options.now ?? (() => Date.now())
    this.#onEvent = options.onEvent ?? (() => {})
  }

  /** Start (or queue) one child; the returned handle is always interruptible. */
  run(request: SubagentRequest, deps: SubagentDriverDeps): SubagentHandle {
    const id = `sub-${randomUUID()}`
    let status: Entry['status'] = 'waiting'
    let handle: SubagentHandle | null = null
    let release: (() => void) | null = null
    const entry: Entry = {
      id,
      label: request.label,
      depth: request.parentDepth + 1,
      createdAt: this.#now(),
      status,
      handle,
      abortBeforeStart: false,
      stopReason: null,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      steps: 0,
    }
    this.#entries.set(id, entry)

    const result = (async (): Promise<SubagentResult> => {
      try {
        release = await this.#semaphore.acquire()
        if (entry.abortBeforeStart) {
          entry.status = 'settled'
          entry.stopReason = 'aborted'
          return { output: '', stopReason: 'aborted', usage: entry.usage, sessionId: null, steps: 0 }
        }
        status = 'running'
        entry.status = 'running'
        const started = startSubagent(request, { ...deps, idFactory: () => id })
        handle = started
        entry.handle = started
        this.#emit({ type: 'started', snapshot: this.#snapshot(entry) })
        const outcome = await started.result
        status = 'settled'
        entry.status = 'settled'
        entry.stopReason = outcome.stopReason
        entry.usage = outcome.usage
        entry.steps = outcome.steps
        this.#emit({ type: 'finished', snapshot: this.#snapshot(entry), text: outcome.output })
        return outcome
      } finally {
        release?.()
        release = null
      }
    })()

    return {
      id,
      get sessionId() { return handle?.sessionId ?? null },
      get status() { return status },
      label: request.label,
      result,
      async interrupt() {
        entry.abortBeforeStart = true
        await handle?.interrupt()
      },
      async dispose() {
        entry.abortBeforeStart = true
        await handle?.dispose()
      },
    }
  }

  /** Newest first; safe to serialize over RPC. */
  list(): SubagentSnapshot[] {
    return [...this.#entries.values()]
      .sort((left, right) => right.createdAt - left.createdAt)
      .map(entry => this.#snapshot(entry))
  }

  /** Unknown ids are accepted as a no-op (the child may have settled already). */
  async interrupt(id: string): Promise<boolean> {
    const entry = this.#entries.get(id)
    if (entry === undefined) return false
    entry.abortBeforeStart = true
    await entry.handle?.interrupt()
    return true
  }

  #snapshot(entry: Entry): SubagentSnapshot {
    return {
      id: entry.id,
      label: entry.label,
      status: entry.status === 'running' ? 'running' : entry.status === 'waiting' ? 'waiting' : 'settled',
      depth: entry.depth,
      sessionId: entry.handle?.sessionId ?? null,
      createdAt: new Date(entry.createdAt).toISOString(),
      stopReason: entry.stopReason,
      steps: entry.steps,
      usage: entry.usage,
    }
  }

  #emit(event: SubagentEvent): void {
    this.#onEvent(event)
  }
}
