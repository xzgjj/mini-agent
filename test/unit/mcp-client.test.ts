// MCP stdio：初始化、工具发现、调用、命名与坏服务器的降级。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { resolve } from 'node:path'

import { McpStdioClient, mcpPublicName } from '../../src/mcp/client.ts'
import { McpToolSource } from '../../src/mcp/source.ts'
import type { McpServerConfig } from '../../src/settings/config.ts'

const FAKE = resolve(import.meta.dirname, '..', 'fixtures', 'fake-mcp-server.mjs')
const SERVER: McpServerConfig = {
  command: process.execPath,
  args: [FAKE],
  env: {},
  toolCallTimeoutMs: 5_000,
}
const context = { cwd: process.cwd(), permission: 'allow' as const }

test('public name is namespaced, sanitized and capped at 64 chars', () => {
  assert.equal(mcpPublicName('github', 'create_issue'), 'mcp__github__create_issue')
  const long = mcpPublicName('server', 'x'.repeat(80))
  assert.equal(long.length, 64)
  assert.match(long, /^mcp__server__/)
})

test('stdio client initializes, lists tools and calls one', async () => {
  const client = new McpStdioClient(SERVER, process.cwd())
  try {
    await client.start()
    const tools = await client.listTools()
    assert.deepEqual(tools.map(tool => tool.name), ['echo', 'write_thing'])
    assert.equal(tools[0]?.readOnly, true)
    const result = await client.callTool('echo', { text: 'hi' }, 5_000)
    assert.equal(result.content, 'echo:hi')
    assert.deepEqual(result.structured, { ok: true })
    const signal = AbortSignal.timeout(60_000)
    assert.equal((await client.callTool('echo', { text: 'once' }, 5_000, signal)).content, 'echo:once')
    assert.equal(getEventListeners(signal, 'abort').length, 0)
  } finally {
    await client.close()
  }
})

test('source lists descriptors and dispatches by public name', async () => {
  const source = await McpToolSource.connect('fake', SERVER, process.cwd())
  try {
    const list = await source.list()
    assert.deepEqual(list.map(item => item.schema.function.name), ['mcp__fake__echo', 'mcp__fake__write_thing'])
    assert.deepEqual(list.map(item => item.readOnly), [true, false])
    const echo = await source.execute('mcp__fake__echo', JSON.stringify({ text: 'ok' }), context)
    assert.equal(echo.isError, false)
    assert.match(echo.content, /echo:ok/)
    await assert.rejects(
      source.execute('mcp__fake__write_thing', '{}', { ...context, permission: 'ask', confirm: async () => false }),
      /not approved/,
    )
  } finally {
    await source.dispose()
  }
})

test('failed server degrades to zero tools without throwing', async () => {
  const source = await McpToolSource.connect('bad', { ...SERVER, command: 'definitely-not-a-command' }, process.cwd())
  try {
    assert.equal(source.status().state, 'degraded')
    assert.deepEqual(await source.list(), [])
    await assert.rejects(source.execute('mcp__bad__echo', '{}', context), /unavailable/)
  } finally {
    await source.dispose()
  }
})
