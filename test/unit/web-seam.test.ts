// Web seam: provider selection rules, DeepSeek Search/Fetch API mapping and errors.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DeepSeekFetchApiProvider,
  DeepSeekSearchApiProvider,
  mapFetchResponse,
  mapSearchResponse,
} from '../../src/web/deepseek-api.ts'
import { DeepSeekOfficialProvider, mapSearchResponse as mapOfficialResponse } from '../../src/web/search.ts'
import { capSources, WebError, WebRuntime } from '../../src/web/seam.ts'
import type { WebSearchProvider } from '../../src/web/seam.ts'

const provider = (id: string, available = true): WebSearchProvider => ({
  id,
  available: () => available,
  unavailableReason: () => (available ? '' : 'no key'),
  search: async () => ({ sources: [{ url: `https://${id}.test` }] }),
})

test('选择表：配置命中、未注册、不可用、唯一可用、多候选', async () => {
  const runtime = new WebRuntime(() => ({ searchProvider: 'a' }))
  runtime.registerSearch(provider('a'))
  assert.deepEqual((await runtime.search('q', { maxResults: 8 })).sources, [{ url: 'https://a.test' }])

  const missing = new WebRuntime(() => ({ searchProvider: 'ghost' }))
  missing.registerSearch(provider('a'))
  await assert.rejects(missing.search('q', { maxResults: 8 }), (error: unknown) => {
    assert.equal((error as WebError).webCode, 'WEB_PROVIDER_CONFIGURED_MISSING')
    return true
  })

  const unavailable = new WebRuntime(() => ({ searchProvider: 'a' }))
  unavailable.registerSearch(provider('a', false))
  await assert.rejects(unavailable.search('q', { maxResults: 8 }), /is not available: no key/)

  const automatic = new WebRuntime()
  automatic.registerSearch(provider('a'))
  automatic.registerSearch(provider('b', false))
  assert.equal((await automatic.search('q', { maxResults: 8 })).sources.length, 1)

  const ambiguous = new WebRuntime()
  ambiguous.registerSearch(provider('a'))
  ambiguous.registerSearch(provider('b'))
  await assert.rejects(ambiguous.search('q', { maxResults: 8 }), /multiple web search providers/)

  const none = new WebRuntime()
  none.registerSearch(provider('a', false))
  await assert.rejects(none.search('q', { maxResults: 8 }), /no web search provider is available/)
})

test('capSources 截断并标记，且不改动来源数组', () => {
  const sources = [1, 2, 3].map(index => ({ url: `https://${String(index)}.test` }))
  const capped = capSources(sources, 2)
  assert.equal(capped.sources.length, 2)
  assert.equal(capped.truncated, true)
  assert.equal(sources.length, 3)
})

test('默认搜索用 deepseek-official；API 提供方未选中时不会冒领', () => {
  const runtime = new WebRuntime(() => ({ searchProvider: 'deepseek-official' }))
  runtime.registerSearch(new DeepSeekOfficialProvider({ apiKey: '' }))
  runtime.registerSearch(new DeepSeekSearchApiProvider({ apiKeyEnv: 'MINI_AGENT_TEST_KEY', baseURL: 'https://api.deepseek.com/v1/tools', count: 10 }))
  const described = runtime.describe()
  assert.deepEqual(described.search.map(row => [row.id, row.available]), [['deepseek-official', false], ['deepseek-search-api', true]])
})

test('Search API：请求体、Bearer 头与结果映射', async () => {
  let seen: { url: string; body: Record<string, unknown>; auth: string } | undefined
  const fetcher = (async (url: string, init?: RequestInit) => {
    seen = {
      url: String(url),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      auth: String((init?.headers as Record<string, string>)['authorization']),
    }
    return new Response(JSON.stringify({
      results: [
        { url: 'https://a.test', title: 'A', snippet: 'snippet A', datePublished: '2026-01-01' },
        { url: '', title: 'bad', snippet: 'x' },
        { url: 'https://b.test', title: 'B', snippet: 'snippet B', datePublished: '' },
      ],
    }), { status: 200 })
  }) as typeof fetch
  const api = new DeepSeekSearchApiProvider({ apiKey: 'sk-test', apiKeyEnv: 'X', baseURL: 'https://api.deepseek.com/v1/tools', count: 5 })
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try {
    const result = await api.search({ query: '最新模型' })
    assert.equal(seen?.url, 'https://api.deepseek.com/v1/tools/search')
    assert.deepEqual(seen?.body, { query: '最新模型', count: 5, need_content: false })
    assert.equal(seen?.auth, 'Bearer sk-test')
    assert.deepEqual(result.sources, [
      { url: 'https://a.test', title: 'A', snippet: 'snippet A', publishedAt: '2026-01-01' },
      { url: 'https://b.test', title: 'B', snippet: 'snippet B' },
    ])
  } finally {
    globalThis.fetch = original
  }
})

test('Search API：401 提示创建 key，坏 JSON 与坏 payload 都是 PROVIDER_ERROR', async () => {
  const api = new DeepSeekSearchApiProvider({ apiKey: 'sk-test', apiKeyEnv: 'X', baseURL: 'https://api.deepseek.com/v1/tools', count: 5 })
  const original = globalThis.fetch
  try {
    globalThis.fetch = (async () => new Response('{"error":{"message":"Authentication Fails"}}', { status: 401 })) as typeof fetch
    await assert.rejects(api.search({ query: 'q' }), /HTTP 401.*Create or check a DeepSeek API key/)

    globalThis.fetch = (async () => new Response('<html>', { status: 200 })) as typeof fetch
    await assert.rejects(api.search({ query: 'q' }), /non-JSON/)

    globalThis.fetch = (async () => new Response('{"results":"nope"}', { status: 200 })) as typeof fetch
    await assert.rejects(api.search({ query: 'q' }), /"results" must be an array/)
  } finally {
    globalThis.fetch = original
  }
})

test('Search API：缺 key 是 CREDENTIAL_MISSING，不发请求', async () => {
  const api = new DeepSeekSearchApiProvider({ apiKeyEnv: 'MINI_AGENT_TEST_MISSING_KEY', baseURL: 'https://api.deepseek.com/v1/tools', count: 5 })
  await assert.rejects(api.search({ query: 'q' }), (error: unknown) => {
    assert.equal((error as WebError).webCode, 'WEB_PROVIDER_CREDENTIAL_MISSING')
    return true
  })
})

test('Fetch API：content 与 statusCode 映射，非 200 报错', async () => {
  const original = globalThis.fetch
  try {
    let body: Record<string, unknown> | undefined
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(JSON.stringify({ url: 'https://a.test', statusCode: 200, content: '# Title\n\ntext' }), { status: 200 })
    }) as typeof fetch
    const api = new DeepSeekFetchApiProvider({ apiKey: 'sk-test', apiKeyEnv: 'X', baseURL: 'https://api.deepseek.com/v1/tools', count: 5 })
    const page = await api.fetch({ url: 'https://a.test' })
    assert.deepEqual(body, { url: 'https://a.test' })
    assert.deepEqual(page.body, { kind: 'html', content: '# Title\n\ntext' })
    assert.equal(page.statusCode, 200)

    assert.throws(() => mapFetchResponse({ statusCode: 404, content: 'not found' }), /HTTP 404/)
    assert.throws(() => mapFetchResponse({ statusCode: 200 }), /"content" must be a string/)
  } finally {
    globalThis.fetch = original
  }
})

test('mapSearchResponse 丢弃缺 url 或缺 snippet 的条目', () => {
  const result = mapSearchResponse({ results: [{ url: 'https://a.test' }, { title: 'no url', snippet: 's' }] }, 10)
  assert.deepEqual(result.sources, [])
})

test('服务端搜索映射：结果块 + 引用片段按 URL 去重', () => {
  const result = mapOfficialResponse({
    content: [
      { type: 'web_search_tool_result', content: [
        { type: 'web_search_result', url: 'https://a.test', title: 'A', page_age: '2026-01-01' },
        { type: 'web_search_result', url: 'https://a.test', title: 'A duplicate' },
        { type: 'web_search_result', url: 'https://b.test' },
      ] },
      { type: 'text', text: 'summary', citations: [{ url: 'https://a.test', cited_text: 'snippet A' }] },
    ],
  })
  assert.deepEqual(result.sources, [
    { url: 'https://a.test', title: 'A', snippet: 'snippet A', publishedAt: '2026-01-01' },
    { url: 'https://b.test' },
  ])
  assert.throws(() => mapOfficialResponse({ content: [{ type: 'text', text: 'see https://a.test' }] }), /no web_search_tool_result/)
})

test('服务端搜索映射：字段为 null 时按缺失处理，不把异常抛给循环', () => {
  // 真实 API 会返回 null 字段，类型声明却是 string：用 unknown 构造现场。
  const payload = {
    content: [{
      type: 'web_search_tool_result',
      content: [
        { type: 'web_search_result', url: 'https://a.test', title: null, page_age: null },
        { type: 'web_search_result', url: null, title: 'no url' },
      ],
    }, { type: 'text', text: 'x', citations: [{ url: 'https://a.test', cited_text: null }] }],
  } as unknown as Parameters<typeof mapOfficialResponse>[0]
  const result = mapOfficialResponse(payload)
  assert.deepEqual(result.sources, [{ url: 'https://a.test' }])
})

test('capSources 拒绝非数组，搜索边界统一成 WEB_PROVIDER_ERROR', async () => {
  assert.throws(() => capSources(null as never, 8), /no source list/)
  const runtime = new WebRuntime(() => ({ searchProvider: 'bad' }))
  runtime.registerSearch({
    id: 'bad',
    available: () => true,
    search: async () => ({ sources: null }) as never,
  })
  await assert.rejects(runtime.search('q', { maxResults: 8 }), (error: unknown) => error instanceof WebError && error.webCode === 'WEB_PROVIDER_ERROR')
})
