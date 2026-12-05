// 余额查询：端点映射、四家解析、HTTP/超时/协议错误码与脱敏输出。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  balanceRoute,
  collectBalances,
  formatBalanceText,
  queryProviderBalance,
} from '../../src/settings/balance.ts'
import type { BalanceSnapshot, ProviderBalance } from '../../src/settings/balance.ts'
import type { ProviderPreset } from '../../src/settings/catalog.ts'
import type { ResolvedConfig } from '../../src/settings/config.ts'
import { RuntimeError } from '../../src/runtime/errors.ts'

function preset(id: string, baseURL: string): ProviderPreset {
  return {
    id,
    label: id,
    api: 'openai-completions',
    apiKeyEnv: 'X_API_KEY',
    baseURL,
    defaultModel: 'm',
    models: [],
    custom: false,
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function captureFetch(body: unknown, status = 200) {
  const calls: { url: string; authorization: string | null }[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers)
    calls.push({ url: String(input), authorization: headers.get('Authorization') })
    return json(body, status)
  }
  return { calls, fetchImpl }
}

test('DeepSeek：GET /user/balance，Bearer 只在请求头，输出不含 key', async () => {
  const { calls, fetchImpl } = captureFetch({
    is_available: true,
    balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }],
  })
  const row = await queryProviderBalance(preset('deepseek', 'https://api.deepseek.com'), 'sk-test', {
    fetchImpl,
    now: () => new Date('2026-12-05T00:00:00.000Z'),
  })
  assert.equal(calls[0]?.url, 'https://api.deepseek.com/user/balance')
  assert.equal(calls[0]?.authorization, 'Bearer sk-test')
  assert.equal(row.status, 'ok')
  assert.equal(row.kind, 'wallet')
  assert.deepEqual(row.items, [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }])
  assert.equal(row.isAvailable, true)
  assert.equal(row.checkedAt, '2026-12-05T00:00:00.000Z')
  assert.ok(!JSON.stringify(row).includes('sk-test'))
})

test('OpenRouter：credits 换算剩余额度', async () => {
  const { calls, fetchImpl } = captureFetch({ data: { total_credits: 100.5, total_usage: 25.75 } })
  const row = await queryProviderBalance(preset('openrouter', 'https://openrouter.ai/api/v1'), 'sk-or', { fetchImpl })
  assert.equal(calls[0]?.url, 'https://openrouter.ai/api/v1/credits')
  assert.equal(row.kind, 'credits')
  assert.deepEqual(row.credits, { total: 100.5, used: 25.75, remaining: 74.75 })
  assert.deepEqual(row.items, [{ currency: 'USD', total: 74.75, granted: null, toppedUp: null }])
})

test('Kimi：CN 端点用 CNY，拆出赠金与现金', async () => {
  const { fetchImpl } = captureFetch({
    code: 0,
    data: { available_balance: 49.58894, voucher_balance: 46.58893, cash_balance: 3.00001 },
  })
  const row = await queryProviderBalance(preset('moonshotai-cn', 'https://api.moonshot.cn/v1'), 'sk-ms', { fetchImpl })
  assert.deepEqual(row.items, [{
    currency: 'CNY',
    total: 49.58894,
    granted: 46.58893,
    toppedUp: 3.00001,
  }])
})

test('SiliconFlow：自定义端点也能识别 totalBalance', async () => {
  const { fetchImpl } = captureFetch({ code: 20000, data: { balance: 1.5, chargeBalance: 8.5, totalBalance: 10 } })
  const row = await queryProviderBalance(preset('siliconflow', 'https://api.siliconflow.cn/v1'), 'sk-sf', { fetchImpl })
  assert.deepEqual(row.items, [{ currency: 'CNY', total: 10, granted: 1.5, toppedUp: 8.5 }])
})

test('未配置凭据：不发请求，状态 missing', async () => {
  let called = false
  const fetchImpl: typeof fetch = async () => {
    called = true
    return json({})
  }
  const row = await queryProviderBalance(preset('deepseek', 'https://api.deepseek.com'), '', { fetchImpl })
  assert.equal(row.status, 'missing')
  assert.equal(row.configured, false)
  assert.equal(called, false)
})

test('未知端点：不支持且不发请求，不伪造 0 余额', async () => {
  let called = false
  const fetchImpl: typeof fetch = async () => {
    called = true
    return json({})
  }
  const row = await queryProviderBalance(preset('openai', 'https://api.openai.com'), 'sk-openai', { fetchImpl })
  assert.equal(row.status, 'unsupported')
  assert.equal(row.supported, false)
  assert.deepEqual(row.items, [])
  assert.equal(called, false)
})

test('HTTP 状态逐码映射：401/403/404/429/500', async () => {
  const cases = [[401, 'AUTH'], [403, 'FORBIDDEN'], [404, 'NOT_FOUND'], [429, 'RATE_LIMIT'], [500, 'HTTP']] as const
  for (const [status, code] of cases) {
    const { fetchImpl } = captureFetch({ error: { message: 'sk-test must not leak' } }, status)
    const row = await queryProviderBalance(preset('deepseek', 'https://api.deepseek.com'), 'sk-test', { fetchImpl })
    assert.equal(row.status, 'error')
    assert.equal(row.error, code)
    assert.ok(!JSON.stringify(row).includes('sk-test'))
  }
})

test('超时：AbortSignal 到点后映射 TIMEOUT', async () => {
  const fetchImpl: typeof fetch = (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(new DOMException('Aborted', 'AbortError'))
    })
  })
  const row = await queryProviderBalance(preset('deepseek', 'https://api.deepseek.com'), 'sk-test', {
    fetchImpl,
    timeoutMs: 5,
  })
  assert.equal(row.status, 'error')
  assert.equal(row.error, 'TIMEOUT')
})

test('网络失败：映射 NETWORK', async () => {
  const fetchImpl: typeof fetch = async () => {
    throw new TypeError('fetch failed')
  }
  const row = await queryProviderBalance(preset('deepseek', 'https://api.deepseek.com'), 'sk-test', { fetchImpl })
  assert.equal(row.error, 'NETWORK')
})

test('格式异常：缺 balance_infos 映射 PROTOCOL', async () => {
  const { fetchImpl } = captureFetch({ balance_infos: [] })
  const row = await queryProviderBalance(preset('deepseek', 'https://api.deepseek.com'), 'sk-test', { fetchImpl })
  assert.equal(row.status, 'error')
  assert.equal(row.error, 'PROTOCOL')
})

test('端点映射：官方 host 决定路径，未知 host 返回 null', () => {
  assert.equal(balanceRoute(preset('deepseek', 'https://api.deepseek.com'))?.url, 'https://api.deepseek.com/user/balance')
  assert.equal(balanceRoute(preset('moonshotai', 'https://api.moonshot.ai/v1'))?.url, 'https://api.moonshot.ai/v1/users/me/balance')
  assert.equal(balanceRoute(preset('openrouter', 'https://openrouter.ai/api/v1'))?.url, 'https://openrouter.ai/api/v1/credits')
  assert.equal(balanceRoute(preset('local', 'http://127.0.0.1:8080/v1')), null)
})

test('collectBalances：未知 provider 直接 CONFIG 失败', async () => {
  const config = {
    model: { provider: 'deepseek' },
    providers: { deepseek: preset('deepseek', 'https://api.deepseek.com') },
  } as unknown as ResolvedConfig
  await assert.rejects(
    collectBalances(config, { providerId: 'nope' }),
    (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG',
  )
})

test('文本输出：钱包、credits、未配置、不支持、失败各一行', () => {
  const providers: ProviderBalance[] = [
    {
      id: 'deepseek',
      label: 'DeepSeek',
      configured: true,
      supported: true,
      status: 'ok',
      kind: 'wallet',
      items: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }],
      credits: null,
      isAvailable: true,
      error: null,
      hint: null,
      checkedAt: '2026-12-05T00:00:00.000Z',
    },
    {
      id: 'openrouter',
      label: 'OpenRouter',
      configured: true,
      supported: true,
      status: 'ok',
      kind: 'credits',
      items: [{ currency: 'USD', total: 74.75, granted: null, toppedUp: null }],
      credits: { total: 100.5, used: 25.75, remaining: 74.75 },
      isAvailable: true,
      error: null,
      hint: null,
      checkedAt: '2026-12-05T00:00:00.000Z',
    },
    {
      id: 'moonshotai',
      label: 'Moonshot AI',
      configured: false,
      supported: false,
      status: 'missing',
      kind: null,
      items: [],
      credits: null,
      isAvailable: null,
      error: null,
      hint: null,
      checkedAt: null,
    },
    {
      id: 'openai',
      label: 'OpenAI',
      configured: true,
      supported: false,
      status: 'unsupported',
      kind: null,
      items: [],
      credits: null,
      isAvailable: null,
      error: null,
      hint: '该厂商未提供 API 余额接口',
      checkedAt: null,
    },
    {
      id: 'xai',
      label: 'xAI',
      configured: true,
      supported: true,
      status: 'error',
      kind: null,
      items: [],
      credits: null,
      isAvailable: null,
      error: 'AUTH',
      hint: 'API 凭据无效或已过期',
      checkedAt: null,
    },
  ]
  const snapshot: BalanceSnapshot = {
    checkedAt: '2026-12-05T00:00:00.000Z',
    currentProvider: 'deepseek',
    providers,
  }
  const text = formatBalanceText(snapshot)
  assert.match(text, /DeepSeek\s+CNY 110\.00（赠金 10\.00 · 充值 100\.00）/)
  assert.match(text, /OpenRouter\s+USD 74\.75（已用 25\.75 \/ 总额 100\.50）/)
  assert.match(text, /Moonshot AI\s+未配置凭据/)
  assert.match(text, /OpenAI\s+不支持/)
  assert.match(text, /xAI\s+查询失败（AUTH）/)
})
