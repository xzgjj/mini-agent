// Web config: DSH defaults, validation bounds and merge rules.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveWebConfig, WEB_DEFAULTS } from '../../src/settings/web.ts'

test('缺省即 DSH 默认：服务端搜索 + 本地抓取 + 8/4/30s/200k', () => {
  const config = resolveWebConfig(undefined)
  assert.equal(config.searchProvider, WEB_DEFAULTS.searchProvider)
  assert.equal(config.fetchProvider, WEB_DEFAULTS.fetchProvider)
  assert.equal(config.searchMaxResults, 8)
  assert.equal(config.searchMaxQueries, 4)
  assert.equal(config.searchTimeoutMs, 30_000)
  assert.equal(config.fetchTimeoutMs, 30_000)
  assert.equal(config.fetchMaxOutputChars, 200_000)
  assert.equal(config.deepseekApi.baseURL, 'https://api.deepseek.com/v1/tools')
  assert.equal(config.deepseekApi.apiKeyEnv, 'DEEPSEEK_API_KEY')
  assert.equal(config.deepseekApi.count, 10)
})

test('非法值直接失败，不半生效', () => {
  assert.throws(() => resolveWebConfig({ searchProvider: 'Bad Name' }), /provider name/)
  assert.throws(() => resolveWebConfig({ searchMaxResults: 0 }), /searchMaxResults/)
  assert.throws(() => resolveWebConfig({ deepseekApi: { count: 51 } }), /count/)
  assert.throws(() => resolveWebConfig({ deepseekApi: { apiKeyEnv: 'lowercase' } }), /env var name/)
  assert.throws(() => resolveWebConfig({ fetchProvider: 'http', deepseekApi: { baseURL: 'not a url' } }), /absolute URL/)
})

test('baseURL 去掉尾部斜杠，官方端点可覆盖', () => {
  const config = resolveWebConfig({
    deepseekApi: { baseURL: 'https://proxy.test/v1/tools/' },
    official: { baseURL: 'https://proxy.test/anthropic/v1/', model: 'deepseek-v4-pro', maxUses: 3 },
  })
  assert.equal(config.deepseekApi.baseURL, 'https://proxy.test/v1/tools')
  assert.equal(config.official.baseURL, 'https://proxy.test/anthropic/v1')
  assert.equal(config.official.model, 'deepseek-v4-pro')
  assert.equal(config.official.maxUses, 3)
})
