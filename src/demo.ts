/**
 * Dependency-free demo: a fake Harness session streams two deltas, one
 * assistant message with usage, and closes with a durable `turn/end`.
 *
 * The fake emits the same event shapes the real service does, so the demo
 * exercises decoding, projection, accounting and turn-boundary completion.
 *
 * Run with `npm run demo`.
 */

import { fileURLToPath } from 'node:url'

import { runTurn, type AgentFactoryLike, type AgentHandleLike, type AgentSetupContext } from './legacy.ts'

const reply = '最小 Agent 已连通：本回合验证 create / followup / turn 边界 / 用量投影。'

interface Wire {
  listener: ((session: unknown, event: unknown) => void) | null
  failure: ((payload: { error?: unknown }) => void) | null
}

const wire: Wire = { listener: null, failure: null }

export const factory: AgentFactoryLike = {
  async create(options) {
    options.setup?.(setupFor(wire))
    return handle(wire)
  },
  async resume() {
    throw new Error('session not found: demo')
  },
}

/** Fake setup context; only the two subscriptions the bridge uses. */
function setupFor(target: Wire): AgentSetupContext {
  const context = {
    systemPrompt: { section: () => () => {} },
    on: (event: string, listener: (first: unknown, second: unknown) => void) => {
      if (event === 'session/event') target.listener = listener
      else target.failure = listener as unknown as Wire['failure']
      return () => {
        if (event === 'session/event') target.listener = null
        else target.failure = null
      }
    },
  }
  return context as unknown as AgentSetupContext
}

/** Fake live agent that emits one complete turn synchronously. */
function handle(target: Wire): AgentHandleLike {
  const emit = (event: unknown): void => target.listener?.(null, event)
  return {
    agent: {
      followup() {
        emit({ type: 'turn/start', data: { turn: 1 } })
        emit({ type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'text-delta', text: '最小 Agent ' } } })
        emit({ type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'text-delta', text: '已连通。' } } })
        emit({
          type: 'assistant/message',
          data: {
            message: { content: [{ type: 'text', text: reply }] },
            usage: { inputTokens: 120, outputTokens: 18, cacheReadTokens: 0 },
          },
        })
        emit({ type: 'request/context', data: { contextWindow: 128_000 } })
        emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      },
      inject() {},
      cancel() {},
      async whenIdle() {},
      status: 'idle',
    },
    async dispose() {},
  }
}

const self = process.argv[1] === undefined ? null : fileURLToPath(import.meta.url) === process.argv[1]
if (self) {
  const output = await runTurn(factory, {
    conversationId: 'demo',
    message: '演示一次最小 Agent 回合',
    onDelta: text => process.stdout.write(text),
  })
  process.stdout.write(`\n${JSON.stringify(output, null, 2)}\n`)
}
