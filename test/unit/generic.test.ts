/**
 * 通用 Agent 的行为测试：多轮、预算裁剪、错误出口、流式与中止。
 *
 * 用脚本化的假端口，不依赖任何真实模型。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  AgentError,
  DEFAULT_SETTINGS,
  GenericAgent,
  type ModelReply,
  type ModelRequest,
  type ModelPort,
} from '../../src/generic.ts'

interface Call {
  request: ModelRequest
  onDelta?: (text: string) => void
}

/** Scripted port: replies in order and records every request. */
function makePort(
  replies: Array<ModelReply | Error>,
  hooks: { onRequest?: (request: ModelRequest, call: Call) => void } = {},
): { port: ModelPort; calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    port: {
      async complete(request, onDelta) {
        const call: Call = { request, ...(onDelta === undefined ? {} : { onDelta }) }
        calls.push(call)
        hooks.onRequest?.(request, call)
        const next = replies.shift()
        if (next === undefined) throw new Error('no reply scripted')
        if (next instanceof Error) throw next
        if (onDelta !== undefined) onDelta(next.text)
        return next
      },
    },
  }
}

test('runs one turn and keeps the pair in history', async () => {
  const { port, calls } = makePort([{ text: ' 答案 ' , usage: { inputTokens: 3, outputTokens: 2 } }])
  const agent = new GenericAgent(port, { system: 'S' })
  const result = await agent.send('  问题  ')
  assert.equal(result.text, '答案')
  assert.equal(result.contextChars, 'S'.length + '问题'.length)
  assert.equal(result.droppedMessages, 0)
  assert.deepEqual(agent.messages(), [
    { role: 'user', content: '问题' },
    { role: 'assistant', content: '答案' },
  ])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]?.request.messages, [{ role: 'user', content: '问题' }])
  assert.equal(calls[0]?.request.maxOutputTokens, DEFAULT_SETTINGS.maxOutputTokens)
})

test('sends history on the next turn', async () => {
  const { port, calls } = makePort([{ text: '第一次回答' }, { text: '第二次回答' }])
  const agent = new GenericAgent(port, { system: 'S' })
  await agent.send('第一问')
  await agent.send('第二问')
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1]?.request.messages, [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一次回答' },
    { role: 'user', content: '第二问' },
  ])
})

test('trims old history to the character budget, keeping the newest pair', async () => {
  const { port, calls } = makePort([{ text: 'A'.repeat(120) }, { text: 'B'.repeat(120) }, { text: 'C' }])
  const agent = new GenericAgent(port, { system: 'S', maxContextChars: 600, historyChars: 220, maxTurns: 8 })
  await agent.send('Q1'.repeat(40))
  await agent.send('Q2'.repeat(40))
  const result = await agent.send('Q3')
  assert.ok(result.droppedMessages > 0)
  const sent = calls[2]?.request.messages ?? []
  assert.deepEqual(sent.at(-1), { role: 'user', content: 'Q3' })
  assert.ok(sent.some(message => message.content === 'Q2'.repeat(40)))
  assert.ok(sent.every(message => !message.content.includes('Q1')))
})

test('caps retained history at maxTurns', async () => {
  const { port } = makePort([{ text: 'a' }, { text: 'b' }, { text: 'c' }])
  const agent = new GenericAgent(port, { system: 'S', maxTurns: 2 })
  await agent.send('q1')
  await agent.send('q2')
  await agent.send('q3')
  assert.equal(agent.messages().length, 2)
})

test('rejects empty input, overflow and bad settings', async () => {
  const { port } = makePort([])
  assert.throws(() => new GenericAgent(port, { maxContextChars: 0 }), (error: unknown) => {
    return error instanceof AgentError && error.code === 'INVALID_REQUEST'
  })
  assert.throws(() => new GenericAgent(port, { maxContextChars: 10, historyChars: 20 }), (error: unknown) => {
    return error instanceof AgentError && error.code === 'INVALID_REQUEST'
  })
  const agent = new GenericAgent(port, { system: 'S'.repeat(50), maxContextChars: 60, historyChars: 60 })
  await assert.rejects(agent.send('   '), (error: unknown) => {
    return error instanceof AgentError && error.code === 'INVALID_REQUEST'
  })
  await assert.rejects(agent.send('L'.repeat(20)), (error: unknown) => {
    return error instanceof AgentError && error.code === 'CONTEXT_OVERFLOW'
  })
})

test('maps abort and model failures to one error exit', async () => {
  const { port, calls } = makePort([new Error('provider down')])
  const agent = new GenericAgent(port, { system: 'S' })
  await assert.rejects(agent.send('q'), (error: unknown) => {
    return error instanceof AgentError && error.code === 'MODEL_ERROR' && error.cause instanceof Error
  })
  assert.equal(agent.messages().length, 0)
  assert.equal(calls.length, 1)

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(agent.send('q', { signal: controller.signal }), (error: unknown) => {
    return error instanceof AgentError && error.code === 'ABORTED'
  })
  assert.equal(calls.length, 1)
})

test('aborts while the port is running without touching history', async () => {
  const controller = new AbortController()
  const { port } = makePort([{ text: 'never used' }], {
    onRequest: () => {
      controller.abort()
    },
  })
  const agent = new GenericAgent(port, { system: 'S' })
  await assert.rejects(agent.send('q', { signal: controller.signal }), (error: unknown) => {
    return error instanceof AgentError && error.code === 'ABORTED'
  })
  assert.equal(agent.messages().length, 0)
})

test('streams text only and rejects an empty answer', async () => {
  const { port, calls } = makePort([{ text: '流式回答' }, { text: '   ' }])
  const agent = new GenericAgent(port, { system: 'S' })
  const chunks: string[] = []
  const result = await agent.send('q', { onDelta: text => chunks.push(text) })
  assert.deepEqual(chunks, ['流式回答'])
  assert.equal(result.text, '流式回答')
  assert.equal(typeof calls[0]?.onDelta, 'function')
  await assert.rejects(agent.send('q2'), (error: unknown) => {
    return error instanceof AgentError && error.code === 'MODEL_ERROR'
  })
})

test('reset drops history', async () => {
  const { port } = makePort([{ text: 'a' }])
  const agent = new GenericAgent(port, { system: 'S' })
  await agent.send('q')
  agent.reset()
  assert.deepEqual(agent.messages(), [])
})

test('aligns model defaults with the bridge contract', async () => {
  assert.equal(DEFAULT_SETTINGS.maxOutputTokens, 4096)
  assert.equal(DEFAULT_SETTINGS.timeoutMs, 20 * 60 * 1000)
  assert.match(DEFAULT_SETTINGS.system, /简体中文/)
  assert.equal('model' in DEFAULT_SETTINGS, false)
})

test('passes the provider route through to the port', async () => {
  const { port, calls } = makePort([{ text: 'a' }])
  const agent = new GenericAgent(port, {
    system: 'S',
    model: { provider: ' deepseek ', model: ' deepseek-v4 ' },
  })
  await agent.send('q')
  assert.deepEqual(calls[0]?.request.model, { provider: 'deepseek', model: 'deepseek-v4' })
})

test('rejects invalid model settings', () => {
  const { port } = makePort([])
  assert.throws(
    () => new GenericAgent(port, { system: 'S', model: { provider: '', model: 'x' } }),
    (error: unknown) => error instanceof AgentError && error.code === 'INVALID_REQUEST',
  )
  assert.throws(
    () => new GenericAgent(port, { system: 'S', maxOutputTokens: 0 }),
    (error: unknown) => error instanceof AgentError && error.code === 'INVALID_REQUEST',
  )
  assert.throws(
    () => new GenericAgent(port, { system: 'S', timeoutMs: -1 }),
    (error: unknown) => error instanceof AgentError && error.code === 'INVALID_REQUEST',
  )
})

test('times out a stalled model call without touching history', async () => {
  let seen: AbortSignal | undefined
  const port: ModelPort = {
    complete(request) {
      seen = request.signal
      return new Promise<ModelReply>(() => {
        // Deliberately never settles: only the watchdog can end this turn.
      })
    },
  }
  const agent = new GenericAgent(port, { system: 'S', timeoutMs: 20 })
  await assert.rejects(agent.send('q'), (error: unknown) => {
    return error instanceof AgentError && error.code === 'TIMEOUT'
  })
  assert.equal(seen?.aborted, true)
  assert.deepEqual(agent.messages(), [])
})

test('aborts a stalled model call without waiting for the watchdog', async () => {
  const controller = new AbortController()
  let seen: AbortSignal | undefined
  const port: ModelPort = {
    complete(request) {
      seen = request.signal
      return new Promise<ModelReply>(() => {
        // The port ignores the signal: the caller signal must still win the race.
      })
    },
  }
  const agent = new GenericAgent(port, { system: 'S', timeoutMs: 5000 })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(agent.send('q', { signal: controller.signal }), (error: unknown) => {
    return error instanceof AgentError && error.code === 'ABORTED'
  })
  assert.equal(seen?.aborted, true)
  assert.deepEqual(agent.messages(), [])
})
