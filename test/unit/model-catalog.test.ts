// Provider catalogue and detection state: built-ins, custom providers, credential status.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BUILTIN_PROVIDERS, mergeProviders } from '../../src/settings/catalog.ts'
import { enableProvider, loadConfig, modelChoices, removeProvider } from '../../src/settings/config.ts'
import { describeModelState } from '../../src/settings/model-state.ts'
import { chatEndpoint } from '../../src/runtime/provider.ts'

test('目录：内置厂商对齐 DSH 目录，字段自洽', () => {
  const ids = Object.keys(BUILTIN_PROVIDERS)
  assert.ok(ids.length >= 20, `厂商数应覆盖 DSH 目录的主要厂商：${String(ids.length)}`)
  for (const id of ['deepseek', 'openai', 'anthropic', 'google', 'moonshotai', 'moonshotai-cn', 'zai', 'minimax', 'xai', 'groq', 'mistral', 'together', 'openrouter', 'nvidia', 'cerebras', 'huggingface', 'fireworks', 'xiaomi']) {
    assert.ok(ids.includes(id), `缺厂商 ${id}`)
  }
  for (const [id, preset] of Object.entries(BUILTIN_PROVIDERS)) {
    assert.equal(preset.id, id)
    assert.ok(preset.api === 'openai-completions' || preset.api === 'anthropic-messages', `${id} 协议非法`)
    assert.ok(URL.canParse(preset.baseURL), `${id} baseURL 非法`)
    assert.match(preset.apiKeyEnv, /^[A-Z0-9_]+$/u, `${id} 环境变量名不合规`)
    assert.ok(preset.models.some(model => model.id === preset.defaultModel), `${id} 默认模型不在清单里`)
    for (const model of preset.models) assert.ok(model.contextWindow > 0 && model.maxTokens > 0, `${id}/${model.id} 上限非法`)
    assert.equal(preset.custom, false)
  }
  assert.equal(BUILTIN_PROVIDERS['deepseek']?.models[0]?.contextWindow, 1_000_000)
  assert.equal(BUILTIN_PROVIDERS['openai']?.models[0]?.maxTokens, 16_384)
  assert.equal(BUILTIN_PROVIDERS['huggingface']?.apiKeyEnv, 'HF_TOKEN')
  assert.equal(BUILTIN_PROVIDERS['anthropic']?.api, 'anthropic-messages')
  assert.equal(BUILTIN_PROVIDERS['minimax']?.api, 'anthropic-messages')
})

test('目录：聊天端点不重复拼版本段', () => {
  // 裸域名补 /v1；预设里已带版本段（v1/v4/openai）就只接 chat/completions。
  assert.equal(chatEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(chatEndpoint('https://api.z.ai/api/coding/paas/v4'), 'https://api.z.ai/api/coding/paas/v4/chat/completions')
  assert.equal(chatEndpoint('https://generativelanguage.googleapis.com/v1beta/openai'), 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
  assert.equal(chatEndpoint('https://api.openai.com/v1/'), 'https://api.openai.com/v1/chat/completions')
  for (const [id, preset] of Object.entries(BUILTIN_PROVIDERS)) {
    if (preset.api !== 'openai-completions') continue
    assert.doesNotMatch(chatEndpoint(preset.baseURL), /\/v\d+\/v\d+\//u, `${id} 端点重复拼版本段`)
  }
})

test('目录：自定义 provider 合并，内置不可重定义', () => {
  const merged = mergeProviders({
    moonshot: { baseURL: 'https://api.moonshot.cn/v1', models: [{ id: 'kimi-k2' }] },
  })
  assert.equal(merged['moonshot']?.label, 'moonshot')
  assert.equal(merged['moonshot']?.apiKeyEnv, 'MOONSHOT_API_KEY')
  assert.equal(merged['moonshot']?.defaultModel, 'kimi-k2')
  assert.equal(merged['moonshot']?.custom, true)
  assert.equal(merged['moonshot']?.api, 'openai-completions')
  assert.equal(merged['moonshot']?.models[0]?.contextWindow, 1_000_000)
  assert.equal(merged['moonshot']?.models[0]?.inputModalities, undefined, '没声明就不猜能力')

  const visionRoute = mergeProviders({
    sight: { baseURL: 'https://sight.test', models: [{ id: 'v1', inputModalities: ['text', 'image'] }] },
  })
  assert.deepEqual(visionRoute['sight']?.models[0]?.inputModalities, ['text', 'image'], '自定义路由也能声明视觉能力')
  assert.throws(
    () => mergeProviders({ sight: { baseURL: 'https://sight.test', models: [{ id: 'v1', inputModalities: ['audio'] as unknown as ['text'] }] } }),
    /inputModalities must be a non-empty subset/,
  )

  const anthropicRoute = mergeProviders({
    proxy: { baseURL: 'https://proxy.test', api: 'anthropic-messages', models: [{ id: 'claude-sonnet-4-5' }] },
  })
  assert.equal(anthropicRoute['proxy']?.api, 'anthropic-messages')
  assert.throws(() => mergeProviders({ proxy: { baseURL: 'https://proxy.test', api: 'grpc', models: [{ id: 'a' }] } }), /api must be one of/)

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


test('移除：非置顶内置写 disabled 并从模型页消失，加回即恢复', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-remove-'))
  const original = process.env['DSH_MIN_HOME']
  process.env['DSH_MIN_HOME'] = home
  try {
    await writeFile(join(home, 'config.json'), JSON.stringify({ model: { provider: 'openai', model: 'gpt-5.2-chat-latest' } }), 'utf8')
    await removeProvider('openai')
    const removed = await loadConfig()
    assert.equal(removed.providers['openai']?.disabled, true)
    assert.equal(removed.model.provider, 'deepseek', '删掉当前厂商要回落到置顶 deepseek')
    assert.ok(modelChoices(removed.providers).every(choice => choice.provider !== 'openai'))
    const state = await describeModelState(removed)
    assert.equal(state.providers.find(provider => provider.id === 'openai')?.disabled, true)

    await enableProvider('openai')
    const restored = await loadConfig()
    assert.notEqual(restored.providers['openai']?.disabled, true)
    assert.ok(modelChoices(restored.providers).some(choice => choice.provider === 'openai'))
  } finally {
    if (original === undefined) delete process.env['DSH_MIN_HOME']
    else process.env['DSH_MIN_HOME'] = original
    await rm(home, { recursive: true, force: true })
  }
})

test('移除：置顶 deepseek 拒绝删除，自定义厂商直接删条目', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-pinned-'))
  const original = process.env['DSH_MIN_HOME']
  process.env['DSH_MIN_HOME'] = home
  try {
    await writeFile(join(home, 'config.json'), JSON.stringify({
      providers: { proxy: { baseURL: 'https://proxy.test', models: [{ id: 'a' }] } },
    }), 'utf8')
    await assert.rejects(removeProvider('deepseek'), /pinned/u)
    await removeProvider('proxy')
    const config = await loadConfig()
    assert.equal(config.providers['proxy'], undefined)
    await assert.rejects(removeProvider('proxy'), /not configured/u)
  } finally {
    if (original === undefined) delete process.env['DSH_MIN_HOME']
    else process.env['DSH_MIN_HOME'] = original
    await rm(home, { recursive: true, force: true })
  }
})
