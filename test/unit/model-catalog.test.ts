// Provider catalogue and detection state: built-ins, custom providers, credential status.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BUILTIN_PROVIDERS, mergeProviders } from '../../src/settings/catalog.ts'
import { loadConfig } from '../../src/settings/config.ts'
import { describeModelState } from '../../src/settings/model-state.ts'

test('目录：内置两个 provider，字段与 DSH 一致', () => {
  assert.deepEqual(Object.keys(BUILTIN_PROVIDERS), ['deepseek', 'openai'])
  assert.equal(BUILTIN_PROVIDERS['deepseek']?.apiKeyEnv, 'DEEPSEEK_API_KEY')
  assert.equal(BUILTIN_PROVIDERS['deepseek']?.baseURL, 'https://api.deepseek.com')
  assert.equal(BUILTIN_PROVIDERS['deepseek']?.models[0]?.contextWindow, 1_000_000)
  assert.equal(BUILTIN_PROVIDERS['openai']?.models[0]?.maxTokens, 16_384)
})

test('目录：自定义 provider 合并，内置不可重定义', () => {
  const merged = mergeProviders({
    moonshot: { baseURL: 'https://api.moonshot.cn/v1', models: [{ id: 'kimi-k2' }] },
  })
  assert.equal(merged['moonshot']?.label, 'moonshot')
  assert.equal(merged['moonshot']?.apiKeyEnv, 'MOONSHOT_API_KEY')
  assert.equal(merged['moonshot']?.defaultModel, 'kimi-k2')
  assert.equal(merged['moonshot']?.custom, true)
  assert.equal(merged['moonshot']?.models[0]?.contextWindow, 1_000_000)

  assert.throws(() => mergeProviders({ deepseek: { baseURL: 'https://x.test' } }), /built in/)
  assert.throws(() => mergeProviders({ Bad: { baseURL: 'https://x.test' } }), /invalid provider id/)
  assert.throws(() => mergeProviders({ xc: { baseURL: 'nope' } }), /absolute URL/)
  assert.throws(() => mergeProviders({ xc: { baseURL: 'https://x.test' } }), /models\[\]/)
  assert.throws(() => mergeProviders({ xc: { baseURL: 'https://x.test', models: [{ id: 'a' }], defaultModel: 'b' } }), /defaultModel/)
})

test('loadConfig：自定义 provider 决定默认模型与 baseUrl', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-catalog-'))
  const original = process.env['DSH_MIN_HOME']
  process.env['DSH_MIN_HOME'] = home
  try {
    await writeFile(join(home, 'config.json'), JSON.stringify({
      model: { provider: 'moonshot', model: 'kimi-k2' },
      providers: { moonshot: { baseURL: 'https://api.moonshot.cn/v1', models: [{ id: 'kimi-k2' }] } },
    }), 'utf8')
    const config = await loadConfig()
    assert.equal(config.model.baseUrl, 'https://api.moonshot.cn/v1')
    assert.equal(config.modelLabel, 'kimi-k2')
    assert.equal(config.contextWindow, 1_000_000)
    assert.equal(config.providers['moonshot']?.custom, true)
  } finally {
    if (original === undefined) delete process.env['DSH_MIN_HOME']
    else process.env['DSH_MIN_HOME'] = original
    await rm(home, { recursive: true, force: true })
  }
})

test('检测状态：按凭据层报告 configured，并在当前 provider/模型上打标', async () => {
  const original = process.env['DEEPSEEK_API_KEY']
  process.env['DEEPSEEK_API_KEY'] = 'sk-test'
  try {
    const config = await loadConfig({ provider: 'deepseek', model: 'deepseek-v4-pro' })
    const state = await describeModelState(config)
    const deepseek = state.providers.find(provider => provider.id === 'deepseek')
    const openai = state.providers.find(provider => provider.id === 'openai')
    assert.equal(deepseek?.configured, true)
    assert.equal(deepseek?.source, 'env')
    assert.equal(deepseek?.current, true)
    assert.equal(deepseek?.models.find(model => model.id === 'deepseek-v4-pro')?.current, true)
    assert.equal(deepseek?.models.filter(model => model.current).length, 1)
    assert.equal(openai?.configured, false)
    assert.equal(state.current.model, 'deepseek-v4-pro')
    assert.equal(state.current.modelLabel, 'DeepSeek-V4-Pro')
  } finally {
    if (original === undefined) delete process.env['DEEPSEEK_API_KEY']
    else process.env['DEEPSEEK_API_KEY'] = original
  }
})

