// 上下文窗口解析：默认 1M 由模型上限收窄，自定义模型保持设置值。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_CONTEXT_WINDOW,
  effectiveContextWindow,
  modelChoices,
  modelWindow,
} from '../../src/settings/config.ts'

test('默认上限是 1M', () => {
  assert.equal(DEFAULT_CONTEXT_WINDOW, 1_000_000)
})

test('有效窗口 = min(设置, 模型上限)', () => {
  assert.equal(effectiveContextWindow(1_000_000, 128_000), 128_000)
  assert.equal(effectiveContextWindow(64_000, 128_000), 64_000)
  assert.equal(effectiveContextWindow(1_000_000, null), 1_000_000)
})

test('预设模型带上限；未知模型返回 null', () => {
  assert.equal(modelWindow('deepseek', 'deepseek-chat'), 128_000)
  assert.equal(modelWindow('openai', 'gpt-4o'), 128_000)
  assert.equal(modelWindow('deepseek', 'my-custom-model'), null)
  assert.equal(modelWindow('nope', 'x'), null)
})

test('选择器条目携带窗口，供切换时重算', () => {
  const rows = modelChoices()
  assert.ok(rows.every(row => row.label.includes('/')))
  assert.ok(rows.every(row => row.contextWindow === null || row.contextWindow > 0))
  assert.equal(rows.find(row => row.label === 'deepseek/deepseek-reasoner')?.contextWindow, 128_000)
})
