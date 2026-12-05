// Anthropic Messages 协议：SSE 折叠、错误词汇、请求体映射。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { applyAnthropicEvent, createAnthropicState, finalizeAnthropic, mapStopReason, parseSseLine } from '../../src/runtime/anthropic-sse.ts'
import { AnthropicProvider } from '../../src/runtime/anthropic.ts'
import { RuntimeError } from '../../src/runtime/errors.ts'

const event = (payload: unknown): Parameters<typeof applyAnthropicEvent>[1] => payload as Parameters<typeof applyAnthropicEvent>[1]

test('SSE 行解析：只认 event / data，空白返回 null', () => {
  assert.deepEqual(parseSseLine('event: message_start'), { field: 'event', value: 'message_start' })
  assert.deepEqual(parseSseLine('data: {"a":1}'), { field: 'data', value: '{"a":1}' })
  assert.equal(parseSseLine(''), null)
  assert.equal(parseSseLine(': keep-alive'), null)
})

test('停止原因映射到既有词汇', () => {
  assert.equal(mapStopReason('tool_use'), 'tool_calls')
  assert.equal(mapStopReason('max_tokens'), 'length')
  assert.equal(mapStopReason('end_turn'), 'stop')
  assert.equal(mapStopReason('stop_sequence'), 'stop')
  assert.equal(mapStopReason(null), null)
})

test('文本、思考、工具参数按块累积并抛出增量事件', () => {
  const state = createAnthropicState()
  const events = []
  for (const payload of [
    { type: 'message_start', message: { usage: { input_tokens: 12 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: '想一想' } },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"a.txt"}' } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } },
  ]) {
    const applied = applyAnthropicEvent(state, event(payload))
    assert.equal(applied.error, null)
    events.push(...applied.events)
  }
  const result = finalizeAnthropic(state)
  assert.equal(result.content, '你好')
  assert.equal(result.reasoning, '想一想')
  assert.deepEqual(result.toolCalls, [{ id: 'toolu_1', name: 'read_file', arguments: '{"path":"a.txt"}' }])
  assert.deepEqual(result.usage, { promptTokens: 12, completionTokens: 7, totalTokens: 19 })
  assert.equal(result.finishReason, 'tool_calls')
  assert.deepEqual(events.map(item => item.type), ['text-delta', 'text-delta', 'reasoning-delta'])
})

test('上游 error 事件变成可读错误', () => {
  const state = createAnthropicState()
  const applied = applyAnthropicEvent(state, event({ type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } }))
  assert.equal(applied.error, 'overloaded')
})

/** 把若干 SSE 帧拼成 fetch 响应。 */
function sseResponse(frames: string[]): Response {
  const body = frames.map(frame => `event: x\ndata: ${frame}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

test('请求体：system 上提、工具调用与工具结果变成块', async () => {
  let seenUrl = ''
  let seenInit: RequestInit | undefined
  const provider = new AnthropicProvider(
    { api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', apiKey: 'k', model: 'claude-sonnet-4-5', maxTokens: 1024 },
    {
      fetchImpl: (async (url: string, init?: RequestInit) => {
        seenUrl = url
        seenInit = init
        return sseResponse(['{"type":"message_start","message":{"usage":{"input_tokens":3}}}', '{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}'])
      }) as typeof fetch,
    },
  )
  const result = await provider.stream(
    [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '读 a.txt' },
      { role: 'assistant', content: null, toolCalls: [{ id: 't1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
      { role: 'tool', content: '内容', toolCallId: 't1' },
    ],
    [{ type: 'function', function: { name: 'read_file', description: '读文件', parameters: { type: 'object' } } }],
  )
  assert.equal(seenUrl, 'https://api.anthropic.com/v1/messages')
  const headers = seenInit?.headers as Record<string, string>
  assert.equal(headers['x-api-key'], 'k')
  assert.equal(headers['anthropic-version'], '2023-06-01')
  const body = JSON.parse(String(seenInit?.body)) as { system: string; messages: { role: string; content: { type: string }[] }[]; tools: { input_schema: unknown }[] }
  assert.equal(body.system, '你是助手')
  assert.deepEqual(body.messages[1]?.content.map(block => block.type), ['tool_use'])
  assert.deepEqual(body.messages[2]?.content.map(block => block.type), ['tool_result'])
  assert.deepEqual(body.tools[0]?.input_schema, { type: 'object' })
  assert.equal(result.content, '')
  assert.equal(result.finishReason, 'stop')
})

test('401 归一成 AUTH，坏帧归一成 PROVIDER', async () => {
  const auth = new AnthropicProvider(
    { baseUrl: 'https://api.anthropic.com', apiKey: 'k', model: 'm' },
    { fetchImpl: (async () => new Response('bad key', { status: 401 })) as typeof fetch },
  )
  await assert.rejects(() => auth.stream([], []), (error: unknown) => error instanceof RuntimeError && error.code === 'AUTH')

  const broken = new AnthropicProvider(
    { baseUrl: 'https://api.anthropic.com', apiKey: 'k', model: 'm' },
    { fetchImpl: (async () => sseResponse(['{not json'])) as typeof fetch },
  )
  await assert.rejects(() => broken.stream([], []), (error: unknown) => error instanceof RuntimeError && error.code === 'PROVIDER')
})

test('baseUrl 带 /v1 时不再重复拼 /v1', async () => {
  let url = ''
  const provider = new AnthropicProvider(
    { baseUrl: 'https://proxy.test/v1/', apiKey: 'k', model: 'm' },
    {
      fetchImpl: (async (input: string) => {
        url = input
        return sseResponse(['{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}'])
      }) as typeof fetch,
    },
  )
  await provider.stream([], [])
  assert.equal(url, 'https://proxy.test/v1/messages')
})

test('最后一帧没有换行也不能丢', async () => {
  const provider = new AnthropicProvider(
    { baseUrl: 'https://api.anthropic.com', apiKey: 'k', model: 'm' },
    {
      fetchImpl: (async () => new Response(
        'data: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n'
        + 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"尾巴"}}\n\n'
        + 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )) as typeof fetch,
    },
  )
  const result = await provider.stream([], [])
  assert.equal(result.content, '尾巴')
  assert.equal(result.finishReason, 'stop')
  assert.equal(result.usage.totalTokens, 5)
})
