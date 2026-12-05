// Transcript 不变量：中断回合补齐 tool 消息、null toolCalls 修复。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { closeOpenToolCalls, repairTranscript, sanitizeMessages } from '../../src/runtime/transcript.ts'
import type { ChatMessage } from '../../src/runtime/types.ts'

const calls = [
  { id: 'c1', name: 'read', arguments: '{"path":"a"}' },
  { id: 'c2', name: 'read', arguments: '{"path":"b"}' },
]

test('未回填的 tool_call 全部补 ERROR 工具消息，顺序与 id 一致', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: 'x' },
    { role: 'assistant', content: null, toolCalls: calls },
  ]
  const appended = closeOpenToolCalls(messages, 'PROVIDER', 'HTTP 500')
  assert.equal(appended, 2)
  assert.deepEqual(messages.slice(2).map(message => message.toolCallId), ['c1', 'c2'])
  assert.match(messages[2]?.content ?? '', /^ERROR PROVIDER: HTTP 500$/u)
})

test('部分回填时只补缺的那一个', () => {
  const messages: ChatMessage[] = [
    { role: 'assistant', content: null, toolCalls: calls },
    { role: 'tool', content: 'ok', toolCallId: 'c2' },
  ]
  assert.equal(closeOpenToolCalls(messages), 1)
  assert.equal(messages.at(-1)?.toolCallId, 'c1')
})

test('completeness 已满足时不做改动（幂等）', () => {
  const messages: ChatMessage[] = [
    { role: 'assistant', content: null, toolCalls: calls },
    { role: 'tool', content: 'a', toolCallId: 'c1' },
    { role: 'tool', content: 'b', toolCallId: 'c2' },
  ]
  assert.equal(closeOpenToolCalls(messages), 0)
  assert.equal(messages.length, 3)
})

test('尾部不是 assistant（纯文本回合）时不做改动', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: 'x' },
    { role: 'assistant', content: 'plain' },
  ]
  assert.equal(closeOpenToolCalls(messages), 0)
  assert.equal(messages.length, 2)
})

test('历史中段有孤儿 tool_call 时按位置补在 assistant 之后', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: '成都今天的天气' },
    { role: 'assistant', content: null, toolCalls: calls },
    { role: 'user', content: '你好吗' },
  ]
  const repaired = repairTranscript(messages, 'INTERNAL', 'boom')
  assert.equal(repaired.length, 5)
  assert.equal(repaired[2]?.role, 'tool')
  assert.equal(repaired[2]?.toolCallId, 'c1')
  assert.equal(repaired[3]?.toolCallId, 'c2')
  assert.equal(repaired[4]?.content, '你好吗')
  // 原数组不被改写，避免调用方复用旧引用时出现双重修复。
  assert.equal(messages.length, 3)
})

test('历史中段已有完整回填时保持不变', () => {
  const messages: ChatMessage[] = [
    { role: 'assistant', content: null, toolCalls: calls },
    { role: 'tool', content: 'a', toolCallId: 'c1' },
    { role: 'tool', content: 'b', toolCallId: 'c2' },
    { role: 'user', content: 'next' },
  ]
  assert.deepEqual(repairTranscript(messages), messages)
})

test('sanitizeMessages 去掉 toolCalls: null，保留正常消息', () => {
  const messages = [
    { role: 'assistant', content: null, toolCalls: null },
    { role: 'assistant', content: null, toolCalls: calls },
    { role: 'user', content: 'x' },
  ] as unknown as ChatMessage[]
  const cleaned = sanitizeMessages(messages)
  assert.equal('toolCalls' in cleaned[0]!, false)
  assert.deepEqual(cleaned[1]?.toolCalls?.map(call => call.id), ['c1', 'c2'])
  assert.equal(cleaned[2]?.content, 'x')
})
