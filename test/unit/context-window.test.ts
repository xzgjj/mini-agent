// 上下文窗口与输出上限：默认 1M 由模型上限收窄；V4.1 目录不再包含 deepseek-chat。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  effectiveContextWindow,
  effectiveMaxTokens,
  modelChoices,
  modelLabel,
  modelMaxTokens,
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
  assert.equal(modelWindow('deepseek', 'deepseek-flash'), 1_000_000)
  assert.equal(modelWindow('deepseek', 'deepseek-v4-pro'), 1_000_000)
  assert.equal(modelWindow('openai', 'gpt-4o'), 128_000)
  assert.equal(modelWindow('deepseek', 'deepseek-chat'), null)
  assert.equal(modelWindow('deepseek', 'my-custom-model'), null)
  assert.equal(modelWindow('nope', 'x'), null)
})

test('选择器条目携带窗口与输出上限，供切换时重算', () => {
  const rows = modelChoices()
  assert.ok(rows.every(row => row.label.includes('/')))
  assert.ok(rows.every(row => row.contextWindow === null || row.contextWindow > 0))
  assert.equal(rows.find(row => row.label === 'deepseek/deepseek-flash')?.contextWindow, 1_000_000)
  assert.equal(rows.find(row => row.label === 'deepseek/deepseek-flash')?.maxTokens, 256_000)
  assert.equal(rows.find(row => row.label === 'deepseek/deepseek-flash')?.modelLabel, 'DeepSeek-V4.1-Flash')
  assert.equal(rows.some(row => row.model === 'deepseek-chat'), false)
})

test('输出上限默认 256K，按下限与上限收窄', () => {
  assert.equal(DEFAULT_MAX_TOKENS, 256_000)
  assert.equal(modelMaxTokens('deepseek', 'deepseek-flash'), 256_000)
  assert.equal(modelMaxTokens('deepseek', 'unknown'), null)
  assert.equal(effectiveMaxTokens(DEFAULT_MAX_TOKENS, 256_000), 256_000)
  assert.equal(effectiveMaxTokens(DEFAULT_MAX_TOKENS, 64_000), 64_000)
  assert.equal(effectiveMaxTokens(DEFAULT_MAX_TOKENS, null), DEFAULT_MAX_TOKENS)
})

test('未知名回退到 model id，不冒充官方显示名', () => {
  assert.equal(modelLabel('deepseek', 'deepseek-flash'), 'DeepSeek-V4.1-Flash')
  assert.equal(modelLabel('deepseek', 'custom'), 'custom')
})
