/**
 * Event vocabulary and decoding tests.
 *
 * The golden samples are the contract: if the Harness renames a field, these
 * fail before the projection silently degrades.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { KNOWN_EVENT_TYPES, REQUIRED_EVENT_TYPES, decodeEvent } from '../../src/events.ts'

test('vocabulary lists every interpreted event type', () => {
  assert.equal(KNOWN_EVENT_TYPES.size, 11)
  for (const type of [
    'turn/start', 'turn/end', 'step/start', 'step/end', 'assistant/chunk', 'assistant/message',
    'tool/call', 'tool/result', 'request/context', 'llm/retry', 'llm/retry-started',
  ]) {
    assert.ok(KNOWN_EVENT_TYPES.has(type), type)
  }
  assert.equal(REQUIRED_EVENT_TYPES.size, 3)
})

test('golden samples decode to the documented shapes', () => {
  assert.deepEqual(decodeEvent({ type: 'turn/start', data: { turn: 1 } }), { type: 'turn/start', turn: 1 })
  assert.deepEqual(decodeEvent({ type: 'step/start', data: { turn: 1, step: 1 } }), { type: 'step/start', turn: 1, step: 1 })

  assert.deepEqual(
    decodeEvent({ type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'text-delta', text: '你' } } }),
    { type: 'text-delta', turn: 1, step: 1, text: '你' },
  )
  assert.deepEqual(
    decodeEvent({ type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'reasoning-delta', text: '想' } } }),
    { type: 'reasoning-delta', turn: 1, step: 1, text: '想' },
  )
  assert.deepEqual(
    decodeEvent({ type: 'assistant/chunk', data: { chunk: { type: 'image-delta' } } }),
    { type: 'ignored', event: 'assistant/chunk:image-delta' },
  )

  assert.deepEqual(
    decodeEvent({
      type: 'assistant/message',
      data: {
        message: { content: [{ type: 'text', text: '你好' }, { type: 'reasoning', text: '内部推理' }] },
        usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 },
      },
    }),
    { type: 'assistant/message', text: '你好', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 } },
  )
  assert.deepEqual(
    decodeEvent({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '无用量' }] } } }),
    { type: 'assistant/message', text: '无用量', usage: null },
  )

  assert.deepEqual(
    decodeEvent({ type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '{}' } }),
    { type: 'tool/call', turn: null, step: null, callId: 'c1', name: 'read', arguments: '{}' },
  )
  assert.deepEqual(
    decodeEvent({
      type: 'tool/result',
      data: { message: { content: [{ type: 'tool-result', toolCallId: 'c1', isError: false, text: 'ok' }] } },
    }),
    { type: 'tool/result', callId: 'c1', ok: true, result: 'ok' },
  )
  assert.deepEqual(
    decodeEvent({
      type: 'tool/result',
      data: { message: { content: [{ type: 'tool-result', toolCallId: 'c2', isError: true, text: 'boom' }] } },
    }),
    { type: 'tool/result', callId: 'c2', ok: false, result: 'boom' },
  )

  assert.deepEqual(
    decodeEvent({ type: 'request/context', data: { contextWindow: 131_072 } }),
    { type: 'request/context', contextWindow: 131_072 },
  )

  assert.deepEqual(
    decodeEvent({ type: 'llm/retry', data: { retry: 1, delayMs: 500, mode: 'normal', provider: 'deepseek' } }),
    { type: 'llm/retry', turn: null, step: null, retry: 1, delayMs: 500, mode: 'normal', provider: 'deepseek' },
  )
  assert.deepEqual(
    decodeEvent({ type: 'llm/retry-started', data: { retry: 1 } }),
    { type: 'llm/retry-started', turn: null, step: null, retry: 1 },
  )

  assert.deepEqual(
    decodeEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
    { type: 'turn/end', turn: 1, reason: { kind: 'completed' } },
  )
})

test('turn/end keeps each documented reason kind', () => {
  const boom = new Error('provider down')
  assert.deepEqual(decodeEvent({ type: 'turn/end', data: { reason: { kind: 'max-tokens' } } }).type, 'turn/end')
  assert.deepEqual(
    decodeEvent({ type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: boom } } }),
    { type: 'turn/end', turn: 2, reason: { kind: 'error', error: boom } },
  )
  assert.deepEqual(decodeEvent({ type: 'turn/end', data: { reason: { kind: 'blocked' } } }), { type: 'turn/end', turn: 0, reason: { kind: 'blocked' } })
  assert.deepEqual(decodeEvent({ type: 'turn/end', data: { reason: { kind: 'aborted' } } }).type, 'turn/end')
  assert.deepEqual(decodeEvent({ type: 'turn/end', data: { reason: { kind: 'elsewhere' } } }), { type: 'turn/end', turn: 0, reason: { kind: 'completed' } })
})

test('unknown event types are reported, never thrown', () => {
  assert.deepEqual(decodeEvent({ type: 'compaction/start', data: {} }), { type: 'unknown', event: 'compaction/start' })
})

test('malformed shapes are data, so the caller decides the policy', () => {
  assert.deepEqual(decodeEvent(null), { type: 'malformed', event: 'envelope', detail: 'missing type' })
  assert.deepEqual(decodeEvent({ data: {} }), { type: 'malformed', event: 'envelope', detail: 'missing type' })
  assert.deepEqual(decodeEvent({ type: 'turn/end' }), { type: 'malformed', event: 'turn/end', detail: 'missing data' })
  assert.deepEqual(
    decodeEvent({ type: 'assistant/message', data: { message: {} } }),
    { type: 'malformed', event: 'assistant/message', detail: 'message.content is not an array' },
  )
  assert.deepEqual(
    decodeEvent({ type: 'assistant/chunk', data: { chunk: { type: 'text-delta' } } }),
    { type: 'malformed', event: 'assistant/chunk:text-delta', detail: 'missing text' },
  )
  assert.deepEqual(
    decodeEvent({ type: 'request/context', data: { contextWindow: 0 } }),
    { type: 'malformed', event: 'request/context', detail: 'contextWindow must be positive' },
  )
  assert.deepEqual(
    decodeEvent({ type: 'llm/retry', data: { retry: 1 } }),
    { type: 'malformed', event: 'llm/retry', detail: 'retry/delayMs must be numbers' },
  )
})
