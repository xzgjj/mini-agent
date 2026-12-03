// 原生 Web 搜索映射、SSRF/重定向、HTML 文本化与工具结果格式。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { WebToolSource } from '../../src/runtime/tool-runtime.ts'
import {
  assertPublicUrl,
  fetchPage,
  htmlToText,
  isPrivateAddress,
} from '../../src/web/fetch.ts'
import { mapSearchResponse, type WebSearchProvider } from '../../src/web/search.ts'

test('搜索映射：结果块 + 引用片段按 URL 去重', () => {
  const result = mapSearchResponse({
    content: [
      { type: 'web_search_tool_result', content: [
        { type: 'web_search_result', url: 'https://a.test', title: 'A', page_age: '2026-01-01' },
        { type: 'web_search_result', url: 'https://a.test', title: 'A duplicate' },
        { type: 'web_search_result', url: 'https://b.test' },
      ] },
      { type: 'text', text: 'summary', citations: [{ url: 'https://a.test', cited_text: 'snippet A' }] },
    ],
  })
  assert.equal(result.sources.length, 2)
  assert.deepEqual(result.sources[0], { url: 'https://a.test', title: 'A', snippet: 'snippet A', publishedAt: '2026-01-01' })
  assert.equal(result.sources[1]?.url, 'https://b.test')
})

test('搜索响应没有结构化结果块是硬错误，不抓正文冒充来源', () => {
  assert.throws(() => mapSearchResponse({ content: [{ type: 'text', text: 'see https://a.test' }] }), /no web_search_tool_result/)
})

test('SSRF：私网、回环、链路本地、IPv4-mapped IPv6 全部拒绝', () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.1.1', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
    assert.equal(isPrivateAddress(address), true, address)
  }
  assert.equal(isPrivateAddress('93.184.216.34'), false)
  assert.equal(isPrivateAddress('2606:4700::1111'), false)
})

test('公开 URL 放行，localhost、回环和带凭据的 URL 拒绝', async () => {
  assert.equal((await assertPublicUrl('http://93.184.216.34/')).hostname, '93.184.216.34')
  await assert.rejects(assertPublicUrl('http://127.0.0.1/'), /private/)
  await assert.rejects(assertPublicUrl('http://localhost/'), /localhost/)
  await assert.rejects(assertPublicUrl('https://user:pass@example.com/'), /credentials/)
  await assert.rejects(assertPublicUrl('file:///etc/passwd'), /http\/https/)
})

test('重定向逐跳校验：跳到回环地址在发请求前失败', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } })) as typeof fetch
  try {
    await assert.rejects(fetchPage('http://93.184.216.34/'), /private/)
  } finally {
    globalThis.fetch = original
  }
})

test('HTML 文本化去除脚本与标签并保留段落', () => {
  const text = htmlToText('<html><script>alert(1)</script><style>x{}</style><body><h1>T</h1><p>A &amp; B</p></body></html>')
  assert.equal(text, 'T\n\nA & B')
})

test('fetchPage 读取 HTML 正文并返回来源 URL 与截断标记', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async () => new Response('<p>hello <b>world</b></p>', {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })) as typeof fetch
  try {
    const page = await fetchPage('http://93.184.216.34/page')
    assert.equal(page.status, 200)
    assert.equal(page.url, 'http://93.184.216.34/page')
    assert.equal(page.text, 'hello world')
    assert.equal(page.truncated, false)
  } finally {
    globalThis.fetch = original
  }
})

test('fetchPage 已取消的信号在发请求前失败', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(fetchPage('http://93.184.216.34/x', controller.signal), /canceled before start/)
})

test('web_search 结果包含 URL 与验证提示；无 key 返回 AUTH', async () => {
  const search: WebSearchProvider = { search: async () => ({ sources: [{ url: 'https://a.test', title: 'A', snippet: 'S' }] }) }
  const source = new WebToolSource(search)
  const ok = await source.execute('web_search', JSON.stringify({ query: 'q' }), { cwd: process.cwd(), permission: 'allow' })
  assert.equal(ok.isError, false)
  assert.match(ok.content, /https:\/\/a\.test/)
  assert.match(ok.content, /verify/)
  const missing = new WebToolSource(undefined)
  await assert.rejects(missing.execute('web_search', JSON.stringify({ query: 'q' }), { cwd: process.cwd(), permission: 'allow' }), /DEEPSEEK_API_KEY/)
})
