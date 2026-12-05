// Usage 四桶：互斥、可累加、缓存命中率只按输入侧算。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { addUsage, cacheHitPercent, emptyUsage, usageBuckets } from '../../src/runtime/usage.ts'

test('DeepSeek 口径：prompt 已包含缓存命中', () => {
  const buckets = usageBuckets({ promptTokens: 100, completionTokens: 50, totalTokens: 150, cacheReadTokens: 90 })
  assert.deepEqual(buckets, { uncachedInput: 10, cacheRead: 90, cacheWrite: 0, output: 50, total: 150 })
})

test('缓存读/写大于 prompt 时按 0 截断，不出现负桶', () => {
  const buckets = usageBuckets({ promptTokens: 50, completionTokens: 5, totalTokens: 55, cacheReadTokens: 60 })
  assert.equal(buckets.uncachedInput, 0)
  assert.equal(buckets.total, 65)
})

test('addUsage 累加可选桶，缺省时保持缺省', () => {
  const first = addUsage(emptyUsage(), { promptTokens: 10, completionTokens: 2, totalTokens: 12 })
  assert.equal(first.cacheReadTokens, undefined)
  const second = addUsage(first, {
    promptTokens: 10,
    completionTokens: 3,
    totalTokens: 13,
    cacheReadTokens: 6,
    reasoningTokens: 1,
  })
  assert.equal(second.promptTokens, 20)
  assert.equal(second.completionTokens, 5)
  assert.equal(second.cacheReadTokens, 6)
  assert.equal(second.reasoningTokens, 1)
})

test('缓存命中率只算输入侧，无输入时为 null', () => {
  assert.equal(cacheHitPercent(usageBuckets({ promptTokens: 0, completionTokens: 0, totalTokens: 0 })), null)
  const percent = cacheHitPercent(usageBuckets({ promptTokens: 200, completionTokens: 9, totalTokens: 209, cacheReadTokens: 150 }))
  assert.equal(percent, 75)
})
