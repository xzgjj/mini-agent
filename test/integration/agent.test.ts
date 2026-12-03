/**
 * Contract tests for the minimal agent bridge.
 *
 * The fake Host is synchronous on purpose: it proves create/resume, live
 * session reuse, boundary-based completion, quarantine, watchdog, retry and
 * accounting without a model or a real Harness.
 */

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import {
  cancelTurn,
  disposeSessions,
  runTurn,
  MinAgentError,
} from '../../src/agent.ts'
import type { AgentFactoryLike, AgentHandleLike, AgentSetupContext } from '../../src/contract.ts'
import { resolveRetryPolicy } from '../../src/retry.ts'

afterEach(async () => {
  await disposeSessions()
})

interface FakeOptions {
  /** null → no assistant message (empty reply). */
  reply?: string | null
  chunks?: string[]
  steps?: number
  tools?: number
  /** Emit this many `ask_user_question` calls on top of `tools`. */
  asks?: number
  retries?: number
  unknown?: number
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number } | null
  contextWindow?: number
  /** false → no `turn/end`, so only idle/watchdog can close the turn. */
  boundary?: boolean
  boundaryReason?: 'completed' | 'error' | 'blocked' | 'aborted'
  boundaryError?: Error
  /** Emit an `assistant/message` without `content`. */
  malformedMessage?: boolean
  /** Never settle `whenIdle()`. */
  deferIdle?: boolean
  resume?: 'ok' | 'missing' | 'auth' | 'transient'
  /** How many transient failures before `transient` succeeds (default 2). */
  transientFailures?: number
  status?: string
  /** Record the `meta.cwd` handed to `create`. */
  onCwd?: (cwd: string | undefined) => void
}

interface FakeController {
  factory: AgentFactoryLike
  creates: number
  resumes: number
  disposed: number
  cancelled: number
  turns: string[]
}

/** Build one fake Host with observable counters. */
function fakeHost(options: FakeOptions = {}): FakeController {
  const counters = { creates: 0, resumes: 0, disposed: 0, cancelled: 0, turns: [] as string[] }
  let transientLeft = options.transientFailures ?? 2
  let listener: ((session: unknown, event: unknown) => void) | null = null
  let failure: ((payload: { error?: unknown }) => void) | null = null

  const capture = (setup: ((ctx: AgentSetupContext) => void) | undefined): void => {
    setup?.({
      systemPrompt: { section: () => () => {} },
      on: (event: 'session/event' | 'agent/error', next: (first: never, second: never) => void) => {
        if (event === 'session/event') listener = next as unknown as typeof listener
        else failure = next as unknown as typeof failure
        return () => {
          listener = null
          failure = null
        }
      },
    } as unknown as AgentSetupContext)
  }
  const emit = (event: unknown): void => listener?.(null, event)

  const handle = (): AgentHandleLike => ({
    agent: {
      followup(message) {
        counters.turns.push(message.content[0]?.text ?? '')
        emit({ type: 'turn/start', data: { turn: 1 } })
        for (const text of options.chunks ?? []) {
          emit({ type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'text-delta', text } } })
        }
        for (let index = 0; index < (options.steps ?? 0); index += 1) {
          emit({ type: 'step/start', data: { turn: 1, step: index + 1 } })
        }
        for (let index = 0; index < (options.tools ?? 0); index += 1) {
          emit({ type: 'tool/call', data: { turn: 1, step: 1, callId: `call-${index}`, name: 'read', arguments: '{}' } })
        }
        for (let index = 0; index < (options.asks ?? 0); index += 1) {
          emit({ type: 'tool/call', data: { turn: 1, step: 1, callId: `ask-${index}`, name: 'ask_user_question', arguments: '{"questions":[]}' } })
        }
        for (let index = 0; index < (options.retries ?? 0); index += 1) {
          emit({ type: 'llm/retry', data: { turn: 1, step: 1, retry: index + 1, delayMs: 500, provider: 'deepseek' } })
        }
        for (let index = 0; index < (options.unknown ?? 0); index += 1) {
          emit({ type: 'compaction/start', data: { turn: 1 } })
        }
        if (options.reply !== null) {
          emit({
            type: 'assistant/message',
            data: options.malformedMessage === true
              ? { message: {} }
              : {
                message: { content: [{ type: 'text', text: options.reply ?? 'done' }] },
                ...(options.usage === null || options.usage === undefined ? {} : { usage: options.usage }),
              },
          })
        }
        if (options.contextWindow !== undefined) {
          emit({ type: 'request/context', data: { contextWindow: options.contextWindow } })
        }
        if (options.boundary !== false) {
          emit({
            type: 'turn/end',
            data: {
              turn: 1,
              reason: options.boundaryReason === undefined || options.boundaryReason === 'completed'
                ? { kind: 'completed' }
                : { kind: options.boundaryReason, ...(options.boundaryError === undefined ? {} : { error: options.boundaryError }) },
            },
          })
        }
      },
      inject() {},
      cancel() {
        counters.cancelled += 1
        failure?.({ error: new Error('cancelled by user') })
      },
      whenIdle() {
        if (options.deferIdle === true) return new Promise<void>(() => { /* never settles */ })
        return Promise.resolve()
      },
      status: options.status ?? 'idle',
    },
    async dispose() {
      counters.disposed += 1
    },
  })

  const factory: AgentFactoryLike = {
    async create(createOptions) {
      counters.creates += 1
      options.onCwd?.(createOptions.meta?.cwd)
      capture(createOptions.setup)
      return handle()
    },
    async resume(resumeOptions) {
      counters.resumes += 1
      switch (options.resume ?? 'missing') {
        case 'ok':
          capture(resumeOptions.setup)
          return handle()
        case 'auth':
          throw Object.assign(new Error('invalid api key'), { status: 401 })
        case 'transient':
          if (transientLeft > 0) {
            transientLeft -= 1
            throw Object.assign(new Error('HTTP 503 upstream'), { status: 503 })
          }
          capture(resumeOptions.setup)
          return handle()
        default:
          throw new Error(`session not found: ${resumeOptions.resumeSessionId}`)
      }
    },
  }

  return {
    factory,
    get creates() { return counters.creates },
    get resumes() { return counters.resumes },
    get disposed() { return counters.disposed },
    get cancelled() { return counters.cancelled },
    get turns() { return counters.turns },
  }
}

describe('runTurn', () => {
  it('reports UNAVAILABLE without the Harness service', async () => {
    await assert.rejects(runTurn(undefined, { conversationId: 'c-unavailable', message: 'hi' }), (error: unknown) => {
      return error instanceof MinAgentError && error.code === 'UNAVAILABLE'
    })
  })

  it('creates a fresh session, projects text, usage and the working directory', async () => {
    const cwds: Array<string | undefined> = []
    const host = fakeHost({
      reply: 'final',
      chunks: ['a', 'b'],
      steps: 2,
      tools: 1,
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 },
      contextWindow: 1000,
      onCwd: cwd => cwds.push(cwd),
    })
    const deltas: string[] = []

    const output = await runTurn(host.factory, {
      conversationId: 'c-create',
      message: 'hi',
      cwd: 'D:\\samples',
      onDelta: text => deltas.push(text),
    })

    assert.equal(host.resumes, 1)
    assert.equal(host.creates, 1)
    assert.equal(output.reply, 'final')
    assert.deepEqual(deltas, ['a', 'b'])
    assert.equal(output.steps, 2)
    assert.equal(output.toolCalls, 1)
    assert.equal(output.completion, 'turn-end')
    assert.deepEqual(cwds, ['D:\\samples'])
    assert.deepEqual(output.usage, {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      totalTokens: 120,
      contextWindow: 1000,
      contextPercent: 10,
    })
  })

  it('resumes an existing session once and reuses it for the next turn', async () => {
    const host = fakeHost({ resume: 'ok', reply: 'again', steps: 1 })
    const first = await runTurn(host.factory, { conversationId: 'c-reuse', message: 'one' })
    const second = await runTurn(host.factory, { conversationId: 'c-reuse', message: 'two' })

    assert.equal(host.resumes, 1)
    assert.equal(host.creates, 0)
    assert.deepEqual(host.turns, ['one', 'two'])
    assert.equal(first.steps, 1)
    assert.equal(second.steps, 1, 'counters reset per turn')
  })

  it('rejects a second concurrent turn for the same conversation', async () => {
    const host = fakeHost({ boundary: false, deferIdle: true })
    const first = runTurn(host.factory, { conversationId: 'c-busy', message: 'one', turnTimeoutMs: 30 })
    await new Promise<void>(resolve => setImmediate(resolve))
    await assert.rejects(
      runTurn(host.factory, { conversationId: 'c-busy', message: 'two' }),
      (error: unknown) => error instanceof MinAgentError && error.code === 'BUSY',
    )
    await assert.rejects(first, (error: unknown) => {
      return error instanceof MinAgentError && error.code === 'TIMEOUT'
    })
  })

  it('reports EMPTY_REPLY when the boundary arrives without assistant text', async () => {
    const host = fakeHost({ reply: null })
    await assert.rejects(runTurn(host.factory, { conversationId: 'c-empty', message: 'hi' }), (error: unknown) => {
      return error instanceof MinAgentError && error.code === 'EMPTY_REPLY'
    })
    assert.equal(host.disposed, 1, 'a failed turn quarantines the handle')
  })

  it('rejects an already-aborted caller before opening a session', async () => {
    const host = fakeHost()
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      runTurn(host.factory, { conversationId: 'c-pre-abort', message: 'hi', signal: controller.signal }),
      (error: unknown) => error instanceof MinAgentError && error.code === 'CANCELED',
    )
    assert.equal(host.resumes, 0)
    assert.equal(host.creates, 0)
  })

  it('disposes a disposed handle before opening a fresh one', async () => {
    const host = fakeHost({ resume: 'missing', status: 'disposed', reply: 'ok' })
    await runTurn(host.factory, { conversationId: 'c-reopen', message: 'one' })
    await runTurn(host.factory, { conversationId: 'c-reopen', message: 'two' })

    assert.equal(host.disposed, 1, 'the old handle must be released, not overwritten')
    assert.equal(host.creates, 2)
    assert.equal(host.resumes, 2)
  })

  it('does not degrade a real resume failure into a new session', async () => {
    const host = fakeHost({ resume: 'auth' })
    await assert.rejects(runTurn(host.factory, { conversationId: 'c-auth', message: 'hi' }), (error: unknown) => {
      return error instanceof MinAgentError && error.code === 'PROVIDER_ERROR'
    })
    assert.equal(host.creates, 0, 'auth failure must not create a new session')
    assert.equal(host.resumes, 1, 'auth failure is not retryable')
  })

  it('retries a transient resume failure, then succeeds', async () => {
    const host = fakeHost({ resume: 'transient', transientFailures: 2 })
    const output = await runTurn(host.factory, {
      conversationId: 'c-retry',
      message: 'hi',
      retryPolicy: resolveRetryPolicy({ initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }),
    })
    assert.equal(output.reply, 'done')
    assert.equal(host.resumes, 3, 'one initial attempt plus two retries')
    assert.equal(host.creates, 0)
  })

  it('times out when no boundary ever arrives, and quarantines the handle', async () => {
    const host = fakeHost({ boundary: false, deferIdle: true })
    await assert.rejects(
      runTurn(host.factory, { conversationId: 'c-timeout', message: 'hi', turnTimeoutMs: 25 }),
      (error: unknown) => error instanceof MinAgentError && error.code === 'TIMEOUT' && /within/.test(error.message),
    )
    assert.equal(host.cancelled, 1, 'the watchdog cancels the agent')
    assert.equal(host.disposed, 1, 'the timed-out handle is quarantined')
  })

  it('falls back to whenIdle only when a host never emits a boundary', async () => {
    const host = fakeHost({ boundary: false, reply: 'idle answer' })
    const output = await runTurn(host.factory, { conversationId: 'c-idle', message: 'hi', turnTimeoutMs: 5000 })
    assert.equal(output.reply, 'idle answer')
    assert.equal(output.completion, 'idle')
  })

  it('cancels a running turn and reports CANCELED', async () => {
    const host = fakeHost({ boundary: false, deferIdle: true })
    const controller = new AbortController()
    const running = runTurn(host.factory, {
      conversationId: 'c-cancel',
      message: 'hi',
      signal: controller.signal,
      turnTimeoutMs: 5000,
    })
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    controller.abort()
    await assert.rejects(running, (error: unknown) => {
      return error instanceof MinAgentError && error.code === 'CANCELED'
    })
    assert.equal(host.cancelled, 1)
    assert.equal(host.disposed, 1)
    assert.equal(cancelTurn('c-cancel'), false, 'no turn left to cancel')
  })

  it('maps a malformed required event to PROTOCOL', async () => {
    const host = fakeHost({ malformedMessage: true })
    await assert.rejects(runTurn(host.factory, { conversationId: 'c-protocol', message: 'hi' }), (error: unknown) => {
      return error instanceof MinAgentError && error.code === 'PROTOCOL'
    })
    assert.equal(host.disposed, 1)
  })

  it('maps an error turn boundary to PROVIDER_ERROR', async () => {
    const host = fakeHost({ boundaryReason: 'error', boundaryError: new Error('provider down') })
    await assert.rejects(runTurn(host.factory, { conversationId: 'c-error', message: 'hi' }), (error: unknown) => {
      return error instanceof MinAgentError && error.code === 'PROVIDER_ERROR' && /provider down/.test(error.message)
    })
  })

  it('counts unknown events and provider retries without failing the turn', async () => {
    const host = fakeHost({ unknown: 2, retries: 1, reply: 'ok' })
    const output = await runTurn(host.factory, { conversationId: 'c-observe', message: 'hi' })
    assert.equal(output.unknownEvents, 2)
    assert.equal(output.retries, 1)
    assert.equal(output.reply, 'ok')
    assert.equal(output.questionsAsked, 0)
  })

  it('reports how many questions the turn asked', async () => {
    const host = fakeHost({ asks: 1, tools: 1, reply: 'ok' })
    const output = await runTurn(host.factory, { conversationId: 'c-ask', message: 'hi' })
    assert.equal(output.questionsAsked, 1)
    assert.equal(output.toolCalls, 2, 'ask_user_question still counts as a tool call')
  })
})
