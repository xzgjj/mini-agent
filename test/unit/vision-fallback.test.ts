// 视觉代看桥的选择逻辑：只信「该厂商自己的 key」，且永不选回当前路由。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { needsVisionBridge, pickVisionRoute, pickVisionRoutes } from '../../src/cli/vision-fallback.ts'
import { BUILTIN_PROVIDERS } from '../../src/settings/providers.ts'

const providers = BUILTIN_PROVIDERS

test('纯文本主路由：优先选同厂商的视觉模型', async () => {
  const chosen = await pickVisionRoute(
    { providers, model: { provider: 'openai', model: 'gpt-4.1-mini', baseUrl: '' } },
    async () => 'k',
  )
  assert.equal(chosen?.route.provider, 'openai')
  assert.notEqual(chosen?.route.model, 'gpt-4.1-mini')
  assert.match(chosen?.route.model ?? '', /gpt-4o|gpt-4\.1/u)
})

test('同厂商无视觉模型时跨厂商选，且必须有自己的凭据', async () => {
  const asked: string[] = []
  const chosen = await pickVisionRoute(
    { providers, model: { provider: 'deepseek', model: 'DeepSeek-V4.1-Flash', baseUrl: '' } },
    async provider => {
      asked.push(provider)
      return provider === 'xiaomi' ? 'xiaomi-key' : ''
    },
  )
  assert.equal(chosen?.route.provider, 'xiaomi')
  assert.equal(chosen?.apiKey, 'xiaomi-key')
  assert.equal(asked.includes('deepseek'), false, '当前路由不该被当作代看目标')
})

test('没有任何带凭据的视觉路由时返回 null，主流程退回占位', async () => {
  const chosen = await pickVisionRoute(
    { providers, model: { provider: 'deepseek', model: 'DeepSeek-V4.1-Flash', baseUrl: '' } },
    async () => '',
  )
  assert.equal(chosen, null)
})

test('模型页隐藏但仍有 key 的厂商：排在所有可见路由之后，仍可代看', async () => {
  const hiddenOnly = await pickVisionRoute(
    {
      providers: { ...providers, xiaomi: { ...providers['xiaomi']!, disabled: true } },
      model: { provider: 'deepseek', model: 'DeepSeek-V4.1-Flash', baseUrl: '' },
    },
    async provider => (provider === 'xiaomi' ? 'k' : ''),
  )
  assert.equal(hiddenOnly?.route.provider, 'xiaomi')
  assert.equal(hiddenOnly?.route.hidden, true)

  const visibleWins = await pickVisionRoute(
    {
      providers: {
        ...providers,
        xiaomi: { ...providers['xiaomi']!, disabled: true },
        sight: { id: 'sight', label: 'Sight', api: 'openai-completions', apiKeyEnv: 'SIGHT_API_KEY', baseURL: 'https://sight.test', defaultModel: 'v1', custom: true, models: [{ id: 'v1', label: 'v1', contextWindow: 1_000_000, maxTokens: 1000, inputModalities: ['text', 'image'] }] },
      },
      model: { provider: 'deepseek', model: 'DeepSeek-V4.1-Flash', baseUrl: '' },
    },
    async provider => (provider === 'xiaomi' || provider === 'sight' ? 'k' : ''),
  )
  assert.equal(visibleWins?.route.provider, 'sight', '可见路由优先于隐藏路由')
})

test('同一厂商的多个视觉模型全部入列，供失败时逐条换', async () => {
  const choices = await pickVisionRoutes(
    { providers, model: { provider: 'deepseek', model: 'DeepSeek-V4.1-Flash', baseUrl: '' } },
    async provider => (provider === 'xiaomi' ? 'k' : ''),
  )
  assert.ok(choices.length >= 2, '小米的三款模型都应成为候选')
  assert.deepEqual(choices.map(choice => choice.route.model), ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'])
})

test('needsVisionBridge 只在明确 no 时触发', () => {
  assert.equal(needsVisionBridge('no'), true)
  assert.equal(needsVisionBridge('unknown'), false)
  assert.equal(needsVisionBridge('yes'), false)
})

