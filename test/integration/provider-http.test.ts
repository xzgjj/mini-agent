// Provider HTTP 集成：真实 socket + SSE，覆盖成功、鉴权失败、坏块、空闲超时。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

import { RuntimeError } from '../../src/runtime/errors.ts'
import { OpenAIProvider } from '../../src/runtime/provider.ts'

const servers: ReturnType<typeof createServer>[] = []

/** Start a server whose handler owns the response; returns its base URL. */
async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return `http://127.0.0.1:${String(address.port)}`
}

after(() => {
  for (const server of servers) server.close()
})

function provider(baseUrl: string, idleTimeoutMs = 3000): OpenAIProvider {
  return new OpenAIProvider({ baseUrl, apiKey: 'test-key', model: 'test-model' }, { idleTimeoutMs })
}

test('SSE 文本 + usage → ProviderResult', async () => {
  const baseUrl = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '你' } }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })}\n\n`)
    res.end('data: [DONE]\n\n')
  })
  const events: string[] = []
  const result = await provider(baseUrl).stream([{ role: 'user', content: 'hi' }], [], { onEvent: event => events.push(event.type) })
  assert.equal(result.content, '你好')
  assert.equal(result.usage.totalTokens, 6)
  assert.deepEqual(events, ['text-delta', 'text-delta'])
})

test('历史里 toolCalls: null 不炸请求构造，也不发 tool_calls', async () => {
  let body = ''
  const baseUrl = await serve((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += String(chunk) })
    req.on('end', () => {
      body = raw
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: [DONE]\n\n')
    })
  })
  const messages = [
    { role: 'assistant', content: 'plan', toolCalls: null },
    { role: 'user', content: 'go' },
  ] as unknown as Parameters<OpenAIProvider['stream']>[0]
  await provider(baseUrl).stream(messages, [])
  const sent = JSON.parse(body) as { messages: Record<string, unknown>[] }
  assert.equal(sent.messages[0]?.['tool_calls'], undefined)
  assert.equal(sent.messages[1]?.['content'], 'go')
})

test('401 → AUTH', async () => {
  const baseUrl = await serve((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end('{"error":{"message":"bad key"}}')
  })
  await assert.rejects(provider(baseUrl).stream([{ role: 'user', content: 'hi' }], []), (error: unknown) => error instanceof RuntimeError && error.code === 'AUTH')
})

test('400 且提到 context → CONTEXT', async () => {
  const baseUrl = await serve((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end('maximum context length exceeded')
  })
  await assert.rejects(provider(baseUrl).stream([{ role: 'user', content: 'hi' }], []), (error: unknown) => error instanceof RuntimeError && error.code === 'CONTEXT')
})

test('坏 JSON 块 → PROVIDER', async () => {
  const baseUrl = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {not json}\n\n')
  })
  await assert.rejects(provider(baseUrl).stream([{ role: 'user', content: 'hi' }], []), (error: unknown) => error instanceof RuntimeError && error.code === 'PROVIDER')
})

test('长时间无字节 → TIMEOUT（空闲看门狗）', async () => {
  const baseUrl = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(': open\n\n') // 只有一个注释，不算数据
    // 故意不结束
  })
  await assert.rejects(provider(baseUrl, 60).stream([{ role: 'user', content: 'hi' }], []), (error: unknown) => error instanceof RuntimeError && error.code === 'TIMEOUT')
})
