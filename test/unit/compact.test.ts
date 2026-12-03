// 上下文压缩（compact）纯函数：token 估算、阈值、摘要请求、压缩后历史、单位格式化。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  COMPACT_RATIO,
  buildCompactionMessages,
  compactedMessages,
  estimateMessagesTokens,
  estimateTokens,
  formatTokens,
  shouldCompact,
} from '../../src/runtime/compact.ts'
import type { ChatMessage } from '../../src/runtime/types.ts'

const system: ChatMessage = { role: 'system', content: 'you are dsh-min' }

test('token 估算：CJK 按字，ASCII 按 4 字符', () => {
  assert.equal(estimateTokens('你好'), 2)
  assert.equal(estimateTokens('hello'), 2)
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('a你b好'), 3)
})

test('整段历史估算包含 tool 调用参数', () => {
  const messages: ChatMessage[] = [
    system,
    { role: 'user', content: '改 README' },
    { role: 'assistant', content: null, toolCalls: [{ id: 'c1', name: 'edit', arguments: '{"path":"README.md","old_string":"a","new_string":"b"}' }] },
  ]
  const total = estimateMessagesTokens(messages)
  assert.ok(total >= estimateTokens('改 README') + 12)
})

test('阈值：90% 才触发，窗口为 0 不触发', () => {
  assert.equal(shouldCompact(89_999, 100_000), false)
  assert.equal(shouldCompact(90_000, 100_000), true)
  assert.equal(shouldCompact(1, 0), false)
  assert.equal(COMPACT_RATIO, 0.9)
})

test('摘要请求带指令、转录和关注点，且跳过 system', () => {
  const messages: ChatMessage[] = [
    system,
    { role: 'user', content: '把构建改成 pnpm' },
    { role: 'assistant', content: '先看 CI' },
    { role: 'tool', content: 'exit 0\npnpm ok', toolCallId: 'c1' },
  ]
  const request = buildCompactionMessages(messages, 800, '重点保留端口')
  const body = request[1]?.content ?? ''
  assert.match(body, /handoff summary/)
  assert.match(body, /把构建改成 pnpm/)
  assert.match(body, /tool\(c1\)/)
  assert.match(body, /重点保留端口/)
  assert.doesNotMatch(body, /you are dsh-min/)
})

test('超长转录被截断而不是无限增长', () => {
  const messages: ChatMessage[] = Array.from({ length: 300 }, (_, index) => ({
    role: 'user' as const,
    content: `第 ${String(index)} 段 ` + 'x'.repeat(2000),
  }))
  const body = buildCompactionMessages(messages, 800)[1]?.content ?? ''
  assert.match(body, /transcript truncated/)
  assert.ok(body.length < 450_000)
})

test('压缩后历史 = system + 一条摘要', () => {
  const kept = compactedMessages(system, '  目标：收敛 CI；下一步：跑 pnpm test  ')
  assert.equal(kept.length, 2)
  assert.equal(kept[0]?.role, 'system')
  assert.match(kept[1]?.content ?? '', /会话摘要/)
  assert.match(kept[1]?.content ?? '', /pnpm test/)
  assert.ok(!(kept[1]?.content ?? '').includes('  '))
})

test('单位格式化：K / M / 原值', () => {
  assert.equal(formatTokens(128_000), '128K')
  assert.equal(formatTokens(1_000_000), '1.0M')
  assert.equal(formatTokens(999), '999')
})
