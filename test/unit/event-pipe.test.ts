// 事件管道：拦截阶段可改写/丢弃帧，且不得影响回合本身。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createEventPipe, redactSecrets } from '../../src/runtime/event-pipe.ts'
import { runLoop, type LoopEvent } from '../../src/runtime/loop.ts'
import type { OpenAIProvider } from '../../src/runtime/provider.ts'
import type { ChatMessage, ProviderResult } from '../../src/runtime/types.ts'

function result(partial: Partial<ProviderResult>): ProviderResult {
  return {
    content: '',
    reasoning: '',
    toolCalls: [],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    finishReason: 'stop',
    ...partial,
  }
}

function fakeProvider(steps: ProviderResult[]): OpenAIProvider {
  let index = 0
  const provider: Pick<OpenAIProvider, 'stream'> = {
    stream: async (_messages, _tools, callbacks) => {
      const step = steps[index]
      index += 1
      if (step === undefined) throw new Error('fake provider ran out of steps')
      callbacks?.onEvent?.({ type: 'text-delta', text: step.content })
      return step
    },
  }
  return provider as unknown as OpenAIProvider
}

test('createEventPipe 按顺序应用阶段', () => {
  const pipe = createEventPipe([
    event => (event.type === 'text-delta' ? { ...event, text: `${event.text}a` } : event),
    event => (event.type === 'text-delta' ? { ...event, text: `${event.text}b` } : event),
  ])
  assert.deepEqual(pipe({ type: 'text-delta', text: 'x' }), { type: 'text-delta', text: 'xab' })
})

test('阶段返回 null 即丢弃，后续阶段不再执行', () => {
  let reached = false
  const pipe = createEventPipe([
    () => null,
    event => { reached = true; return event },
  ])
  assert.equal(pipe({ type: 'usage', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }), null)
  assert.equal(reached, false)
})

test('空管道原样透传（同一引用，不复制帧）', () => {
  const frame: LoopEvent = { type: 'step', step: 1, at: 0 }
  assert.equal(createEventPipe([])(frame), frame)
})

test('redactSecrets 只改文本载荷，其它字段保留', () => {
  const stage = redactSecrets()
  const masked = stage({ type: 'text-delta', text: `key ${'sk-'}${'abcdefghijklmnop1234'} done` })
  assert.deepEqual(masked, { type: 'text-delta', text: 'key [REDACTED] done' })
  assert.equal(stage({ type: 'step', step: 2, at: 9 })?.type, 'step')
})

test('redactSecrets 覆盖工具参数与工具输出', () => {
  const stage = redactSecrets()
  const call = { id: 'c1', name: 'bash', arguments: '{"token":"Bearer abcdefgh12345678"}' }
  const start = stage({ type: 'tool-start', call })
  assert.match(JSON.stringify(start), /\[REDACTED\]/u)
  assert.match(JSON.stringify(start), /"name":"bash"/u)
  const end = stage({ type: 'tool-end', call, content: `${'sk-'}${'zzzzzzzzzzzzzzzz9999'}`, isError: false })
  assert.match(JSON.stringify(end), /\[REDACTED\]/u)
})

test('runLoop 的 onEvent 只看到拦截后的帧；文本与用量不受影响', async () => {
  const messages: ChatMessage[] = [{ role: 'user', content: 'hi' }]
  const seen: LoopEvent[] = []
  const secret = `${'sk-'}${'abcdefghijklmnop1234'}`
  const out = await runLoop({
    provider: fakeProvider([result({ content: secret })]),
    messages,
    toolContext: { cwd: process.cwd(), permission: 'allow' },
    intercept: createEventPipe([redactSecrets()]),
    onEvent: event => { seen.push(event) },
  })
  assert.equal(out.text, secret)
  const frames = JSON.stringify(seen)
  assert.equal(frames.includes(secret), false)
  assert.equal(seen.some(event => event.type === 'done'), true)
})
