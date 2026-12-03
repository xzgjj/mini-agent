/**
 * Projection tests: one accumulator, one turn, every counter observable.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { CONTEXT_WINDOW_FALLBACK, TurnAccumulator } from '../../src/projection.ts'
import { MinAgentError } from '../../src/errors.ts'

test('streams deltas, keeps the assembled reply, and settles on turn/end', async () => {
  const deltas: string[] = []
  const accumulator = new TurnAccumulator(text => deltas.push(text))
  accumulator.observe({ type: 'turn/start', data: { turn: 1 } })
  accumulator.observe({ type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: '草' } } })
  accumulator.observe({ type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: '稿' } } })
  accumulator.observe({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '最终回答' }] } } })
  accumulator.observe({ type: 'turn/end', data: { reason: { kind: 'completed' } } })

  assert.deepEqual(deltas, ['草', '稿'])
  assert.equal(accumulator.text, '草稿')
  assert.equal(accumulator.reply(), '最终回答')
  assert.equal(accumulator.started, true)
  assert.equal(accumulator.endedAlready, true)
  assert.deepEqual(await accumulator.ended, { kind: 'completed' })
})

test('falls back to streamed text when no message arrives', async () => {
  const accumulator = new TurnAccumulator()
  accumulator.observe({ type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: '只有增量' } } })
  assert.equal(accumulator.reply(), '只有增量')
})

test('counts steps, tool calls and provider retries', () => {
  const accumulator = new TurnAccumulator()
  accumulator.observe({ type: 'step/start', data: { turn: 1, step: 1 } })
  accumulator.observe({ type: 'step/start', data: { turn: 1, step: 2 } })
  accumulator.observe({ type: 'tool/call', data: { name: 'read', callId: 'c1' } })
  accumulator.observe({ type: 'tool/call', data: { name: 'grep', callId: 'c2' } })
  accumulator.observe({ type: 'llm/retry', data: { retry: 1, delayMs: 500, provider: 'deepseek' } })
  accumulator.observe({ type: 'llm/retry-started', data: { retry: 1 } })

  assert.equal(accumulator.steps, 2)
  assert.equal(accumulator.toolCalls, 2)
  assert.equal(accumulator.retries, 1)
})

test('counts ask_user_question calls separately from other tools', () => {
  const accumulator = new TurnAccumulator()
  accumulator.observe({ type: 'tool/call', data: { name: 'ask_user_question', callId: 'q1' } })
  accumulator.observe({ type: 'tool/call', data: { name: 'read', callId: 'c1' } })
  accumulator.observe({ type: 'tool/call', data: { name: 'ask_user_question', callId: 'q2' } })

  assert.equal(accumulator.questionsAsked, 2)
  assert.equal(accumulator.toolCalls, 3)
})

test('accumulates usage and reports prompt pressure against the window', () => {
  const accumulator = new TurnAccumulator()
  accumulator.observe({
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'a' }] }, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 } },
  })
  accumulator.observe({ type: 'request/context', data: { contextWindow: 1000 } })

  const usage = accumulator.usage()
  assert.deepEqual(usage, {
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 50,
    totalTokens: 170,
    contextWindow: 1000,
    contextPercent: 15,
  })
})

test('falls back to the documented window and clamps the percentage', () => {
  const accumulator = new TurnAccumulator()
  accumulator.observe({
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'a' }] }, usage: { inputTokens: 5000, outputTokens: 1, cacheReadTokens: 5000 } },
  })
  const usage = accumulator.usage()
  assert.equal(usage.contextWindow, CONTEXT_WINDOW_FALLBACK)
  assert.equal(usage.contextPercent, 8)

  const tight = new TurnAccumulator()
  tight.observe({
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'a' }] }, usage: { inputTokens: 2000, outputTokens: 1, cacheReadTokens: 0 } },
  })
  tight.observe({ type: 'request/context', data: { contextWindow: 1000 } })
  assert.equal(tight.usage().contextPercent, 100)
})

test('reports tokens per second without dividing by zero', () => {
  const accumulator = new TurnAccumulator()
  accumulator.observe({
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'a' }] }, usage: { inputTokens: 0, outputTokens: 300, cacheReadTokens: 0 } },
  })
  assert.equal(accumulator.tokensPerSecond(1000), 300)
  assert.equal(accumulator.tokensPerSecond(0), Number(300 / (1 / 1000)))
})

test('counts unknown and malformed events; only required ones become PROTOCOL', () => {
  const accumulator = new TurnAccumulator()
  accumulator.observe({ type: 'compaction/start', data: {} })
  accumulator.observe({ type: 'llm/retry', data: { retry: 'x' } })
  assert.equal(accumulator.unknownEvents, 1)
  assert.equal(accumulator.malformedEvents, 1)
  assert.equal(accumulator.protocolError(), null)

  accumulator.observe({ type: 'assistant/message', data: { message: {} } })
  const error = accumulator.protocolError()
  assert.ok(error instanceof MinAgentError)
  assert.equal(error.code, 'PROTOCOL')
})

test('a malformed non-required event stays non-fatal', () => {
  const accumulator = new TurnAccumulator()
  accumulator.observe({ type: 'request/context', data: { contextWindow: -1 } })
  assert.equal(accumulator.malformedEvents, 1)
  assert.equal(accumulator.protocolError(), null)
  assert.equal(accumulator.usage().contextWindow, CONTEXT_WINDOW_FALLBACK)
})

test('later turn/end events are ignored after the first settle', async () => {
  const accumulator = new TurnAccumulator()
  accumulator.observe({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  accumulator.observe({ type: 'turn/end', data: { reason: { kind: 'error', error: new Error('late') } } })
  assert.deepEqual(await accumulator.ended, { kind: 'completed' })
})
