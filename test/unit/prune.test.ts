// 无模型修剪：只改请求副本，超阈值才裁中段，代理对不拆。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { PRUNE_MARKER, pruneToolResults, takeEnd, takeStart } from '../../src/runtime/prune.ts'
import type { ChatMessage } from '../../src/runtime/types.ts'
import { textOf } from '../../src/runtime/types.ts'

test('低于阈值与非 tool 消息原样返回', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'x'.repeat(9_000) },
    { role: 'tool', content: 'short', toolCallId: 'c1' },
  ]
  assert.deepEqual(pruneToolResults(messages), messages)
})

test('超阈值 tool 结果保留头尾并插入固定标记，源数组不被改写', () => {
  const content = `${'头'.repeat(5_000)}${'中'.repeat(2_000)}${'尾'.repeat(1_500)}`
  const messages: ChatMessage[] = [{ role: 'tool', content, toolCallId: 'c1' }]
  const pruned = pruneToolResults(messages)
  assert.notEqual(pruned[0], messages[0])
  assert.equal(messages[0]?.content, content)
  const prunedBody = textOf(pruned[0]?.content)
  assert.ok(prunedBody.includes(PRUNE_MARKER))
  assert.ok(prunedBody.length < content.length)
  assert.ok(prunedBody.startsWith('头'))
  assert.ok(prunedBody.endsWith('尾'))
})

test('takeStart/takeEnd 按码点切片，不劈开代理对', () => {
  const text = 'a😀b😀c'
  assert.equal(takeStart(text, 2), 'a😀')
  assert.equal(takeEnd(text, 2), '😀c')
  assert.equal(takeStart(text, 0), '')
  assert.equal(takeEnd(text, 0), '')
})
