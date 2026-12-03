// Minimal stdio MCP server used by tests: initialize, list two tools, call echo.
import { createInterface } from 'node:readline'

const lines = createInterface({ input: process.stdin })
for await (const line of lines) {
  if (line.trim() === '') continue
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } })}\n`)
  } else if (message.method === 'tools/list') {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [
      { name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, annotations: { readOnlyHint: true } },
      { name: 'write_thing', description: 'Mutate', inputSchema: { type: 'object', properties: {} } },
    ] } })}\n`)
  } else if (message.method === 'tools/call') {
    const args = message.params?.arguments ?? {}
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: `echo:${args.text ?? ''}` }], structuredContent: { ok: true } } })}\n`)
  } else if (message.method === 'notifications/initialized') {
    // no reply
  } else if (typeof message.id === 'number') {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not found' } })}\n`)
  }
}
