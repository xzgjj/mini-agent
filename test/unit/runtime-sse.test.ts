// SSE 累积器的纯函数测试：不需要 socket。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { applyChunk, createStreamState, finalizeStream, parseDataLine } from '../../src/runtime/sse.ts'

test('parseDataLine 只认 data:，忽略注释与空行', () => {
  assert.equal(parseDataLine(': keep-alive'), null)
  assert.equal(parseDataLine('event: message'), null)
  assert.equal(parseDataLine('data: [DONE]'), '[DONE]')
  assert.equal(parseDataLine('data:{"a":1}'), '{"a":1}')
})

test('文本与推理增量分别累积', () => {
  const state = createStreamState()
  applyChunk(state, { choices: [{ delta: { content: '你' } }] })
  applyChunk(state, { choices: [{ delta: { content: '好', reasoning_content: '想' } }] })
  const result = finalizeStream(state)
  assert.equal(result.content, '你好')
  assert.equal(result.reasoning, '想')
})

test('工具参数按 index 拼接，残缺 id 有兜底', () => {
  const state = createStreamState()
  applyChunk(state, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{"pa' } }] } }] })
  applyChunk(state, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] } }], })
  const result = finalizeStream(state)
  assert.equal(result.toolCalls.length, 1)
  assert.equal(result.toolCalls[0]!.name, 'read')
  assert.equal(result.toolCalls[0]!.arguments, '{"path":"a"}')
  assert.equal(result.toolCalls[0]!.id, 'call_1')
})

test('usage 只在末尾块出现时也被记录', () => {
  const state = createStreamState()
  applyChunk(state, { choices: [{ delta: { content: 'x' } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })
  assert.deepEqual(finalizeStream(state).usage, { promptTokens: 3, completionTokens: 2, totalTokens: 5 })
})

test('finish_reason 与空工具槽被丢弃', () => {
  const state = createStreamState()
  applyChunk(state, { choices: [{ delta: { tool_calls: [{ index: 1 }] } }], })
  applyChunk(state, { choices: [{ finish_reason: 'stop' }] })
  assert.equal(finalizeStream(state).toolCalls.length, 0)
  assert.equal(finalizeStream(state).finishReason, 'stop')
})

test('DeepSeek usage：缓存命中与推理 token 一起记录', () => {
  const state = createStreamState()
  applyChunk(state, {
    choices: [],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_cache_hit_tokens: 90,
      prompt_cache_miss_tokens: 10,
      completion_tokens_details: { reasoning_tokens: 6 },
    },
  })
  const usage = finalizeStream(state).usage
  assert.equal(usage.promptTokens, 100)
  assert.equal(usage.cacheReadTokens, 90)
  assert.equal(usage.reasoningTokens, 6)
  assert.equal(usage.cacheWriteTokens, undefined)
})

test('OpenAI 风格 usage：cached_tokens 落在 details 里', () => {
  const state = createStreamState()
  applyChunk(state, {
    choices: [],
    usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55, prompt_tokens_details: { cached_tokens: 30 } },
  })
  assert.equal(finalizeStream(state).usage.cacheReadTokens, 30)
})

test('Anthropic 风格 usage：input 不含缓存，读/写分列且要加回 prompt', () => {
  const state = createStreamState()
  applyChunk(state, {
    choices: [],
    usage: { input_tokens: 20, completion_tokens: 8, cache_read_input_tokens: 70, cache_creation_input_tokens: 10 },
  })
  const usage = finalizeStream(state).usage
  assert.equal(usage.promptTokens, 100)
  assert.equal(usage.totalTokens, 108)
  assert.equal(usage.cacheReadTokens, 70)
  assert.equal(usage.cacheWriteTokens, 10)
})
