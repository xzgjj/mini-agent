// 三种 provider 装配形态：OpenAI 的 data: URL、Anthropic 的裸 base64 与 file 块。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AnthropicProvider } from '../../src/runtime/anthropic.ts'
import { OpenAIProvider } from '../../src/runtime/provider.ts'
import type { ChatMessage } from '../../src/runtime/types.ts'

const messages: ChatMessage[] = [{
  role: 'user',
  content: [
    { type: 'text', text: 'look' },
    { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } },
  ],
}]

function sse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

test('OpenAI 兼容：image block → image_url，data: 前缀只在 url 里', async () => {
  let captured: Record<string, unknown> = {}
  const provider = new OpenAIProvider({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k',
    model: 'm',
  }, {
    fetchImpl: async (_input, init) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>
      return sse('data: [DONE]\n\n')
    },
  })
  await provider.stream(messages, [])
  const wire = captured['messages'] as Array<{ content: Array<Record<string, unknown>> }>
  const image = wire[0]?.content[1] as { type: string; image_url: { url: string } }
  assert.equal(image.type, 'image_url')
  assert.equal(image.image_url.url, 'data:image/png;base64,AAAA')
})

test('Anthropic：image block → 裸 base64 source，无 data: 前缀', async () => {
  let captured: Record<string, unknown> = {}
  const provider = new AnthropicProvider({
    baseUrl: 'https://api.example.com',
    apiKey: 'k',
    model: 'm',
    api: 'anthropic-messages',
  }, {
    fetchImpl: async (_input, init) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>
      return sse('')
    },
  })
  await provider.stream(messages, [])
  const wire = captured['messages'] as Array<{ content: Array<Record<string, unknown>> }>
  const image = wire[0]?.content[1] as { type: string; source: { type: string; media_type: string; data: string } }
  assert.equal(image.type, 'image')
  assert.deepEqual(image.source, { type: 'base64', media_type: 'image/png', data: 'AAAA' })
})

test('Anthropic：file 形态只发 file_id；旧纯文本消息仍按文本发', async () => {
  let captured: Record<string, unknown> = {}
  const provider = new AnthropicProvider({
    baseUrl: 'https://api.example.com',
    apiKey: 'k',
    model: 'm',
    api: 'anthropic-messages',
  }, {
    fetchImpl: async (_input, init) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>
      return sse('')
    },
  })
  await provider.stream([
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'image', source: { type: 'file', fileId: 'file-abc' } }] },
    { role: 'user', content: 'legacy text' },
  ], [])
  const wire = captured['messages'] as Array<{ content: Array<Record<string, unknown>> }>
  assert.deepEqual((wire[0]?.content[0] as { source: unknown }).source, { type: 'file', file_id: 'file-abc' })
  assert.deepEqual(wire[0]?.content[1], { type: 'text', text: 'legacy text' })
  assert.equal(captured['system'], 'sys')
})
