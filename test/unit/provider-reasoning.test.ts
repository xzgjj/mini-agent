// DeepSeek V4.1 请求体契约：输出上限、推理开关与 reasoning_content 回传。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { OpenAIProvider } from '../../src/runtime/provider.ts'
import type { ChatMessage } from '../../src/runtime/types.ts'

interface Captured {
  body: Record<string, unknown>
}

const captureFetch = (seen: Captured): typeof fetch =>
  (async (_input: string | URL | Request, init?: RequestInit) => {
    seen.body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    const chunks = [
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
      'data: [DONE]\n\n',
    ].join('')
    return new Response(chunks, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch

const provider = (reasoningEffort: 'off' | 'max'): OpenAIProvider =>
  new OpenAIProvider({
    provider: 'deepseek',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'test',
    maxTokens: 256_000,
    reasoningEffort,
  })

const run = async (effort: 'off' | 'max', messages: ChatMessage[] = [{ role: 'user', content: 'hi' }]): Promise<Captured> => {
  const seen: Captured = { body: {} }
  const original = globalThis.fetch
  globalThis.fetch = captureFetch(seen)
  try {
    await provider(effort).stream(messages, [], {}, undefined)
  } finally {
    globalThis.fetch = original
  }
  return seen
}

test('请求体使用模型输出上限，关闭推理时发 thinking.disabled', async () => {
  const seen = await run('off')
  assert.equal(seen.body['model'], 'deepseek-flash')
  assert.equal(seen.body['max_tokens'], 256_000)
  assert.deepEqual(seen.body['thinking'], { type: 'disabled' })
  assert.equal('reasoning_effort' in seen.body, false)
})

test('max 推理映射为 reasoning_effort，不发送 thinking', async () => {
  const seen = await run('max')
  assert.equal(seen.body['reasoning_effort'], 'max')
  assert.equal('thinking' in seen.body, false)
})

test('已取消的信号在发请求前返回 CANCELED，且不调用 fetch', async () => {
  let called = false
  const client = new OpenAIProvider({
    provider: 'deepseek',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'test',
    maxTokens: 256_000,
    reasoningEffort: 'max',
  }, {
    fetchImpl: (async () => { called = true; return new Response('') }) as typeof fetch,
  })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(client.stream([{ role: 'user', content: 'hi' }], [], {}, controller.signal), /canceled before request/)
  assert.equal(called, false)
})

test('工具调用的 assistant 消息回传 reasoning_content', async () => {
  const seen = await run('max', [
    { role: 'user', content: 'read a' },
    {
      role: 'assistant',
      content: '',
      reasoningContent: 'I should read a',
      toolCalls: [{ id: 'c1', name: 'read', arguments: '{"path":"a"}' }],
    },
    { role: 'tool', toolCallId: 'c1', content: 'A' },
  ])
  const messages = seen.body['messages'] as Record<string, unknown>[]
  assert.equal(messages[1]?.['reasoning_content'], 'I should read a')
  assert.equal(messages[0]?.['reasoning_content'], undefined)
})
