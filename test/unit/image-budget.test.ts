// 三档图像预算（image-budget）：单图 / 张数 / 累积 base64，永远先丢最旧。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { IMAGE_LIMITS, planOffload } from '../../src/runtime/image-budget.ts'

const limits = { ...IMAGE_LIMITS, maxImagesPerRequest: 3, maxTotalBase64Bytes: 300, maxImageBytes: 120 }

test('默认预算按编码后长度算：2.5 MB 截图（≈3.4M base64）不再被单图丢弃', () => {
  const encoded = Math.ceil(2_647_982 * 4 / 3)
  const plan = planOffload([{ id: 'shot', base64Bytes: encoded, at: 1 }])
  assert.deepEqual(plan.keep, ['shot'])
  assert.deepEqual(plan.drop, [])
})

test('全部合规时不丢图', () => {
  const plan = planOffload([
    { id: 'a', base64Bytes: 100, at: 1 },
    { id: 'b', base64Bytes: 100, at: 2 },
  ], limits)
  assert.deepEqual(plan.keep, ['a', 'b'])
  assert.deepEqual(plan.drop, [])
})

test('单图超限直接丢，原因是 per-image', () => {
  const plan = planOffload([
    { id: 'big', base64Bytes: 121, at: 1 },
    { id: 'ok', base64Bytes: 100, at: 2 },
  ], limits)
  assert.deepEqual(plan.keep, ['ok'])
  assert.deepEqual(plan.drop, [{ id: 'big', reason: 'per-image' }])
})

test('张数超限从最旧开始丢', () => {
  const plan = planOffload([
    { id: 'old', base64Bytes: 10, at: 1 },
    { id: 'mid', base64Bytes: 10, at: 2 },
    { id: 'new', base64Bytes: 10, at: 3 },
    { id: 'newest', base64Bytes: 10, at: 4 },
  ], limits)
  assert.deepEqual(plan.keep, ['mid', 'new', 'newest'])
  assert.deepEqual(plan.drop, [{ id: 'old', reason: 'count' }])
})

test('累积 base64 超限继续从最旧丢，直到总量达标', () => {
  const plan = planOffload([
    { id: 'a', base64Bytes: 120, at: 1 },
    { id: 'b', base64Bytes: 120, at: 2 },
    { id: 'c', base64Bytes: 120, at: 3 },
  ], limits)
  assert.deepEqual(plan.keep, ['b', 'c'])
  assert.deepEqual(plan.drop, [
    { id: 'a', reason: 'total' },
  ])
})

test('同一时间戳按输入顺序稳定裁决', () => {
  const plan = planOffload([
    { id: 'first', base64Bytes: 10, at: 1 },
    { id: 'second', base64Bytes: 10, at: 1 },
    { id: 'third', base64Bytes: 10, at: 1 },
    { id: 'fourth', base64Bytes: 10, at: 1 },
  ], limits)
  assert.deepEqual(plan.keep, ['second', 'third', 'fourth'])
})
