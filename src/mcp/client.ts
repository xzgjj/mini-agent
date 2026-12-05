/**
 * Minimal MCP stdio client (JSON-RPC 2.0, newline-delimited).
 *
 * One child process per server; requests are id-matched with a per-call
 * timeout and abort support. Public tool names are namespaced as
 * `mcp__<server>__<tool>` so two servers can publish the same raw name.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'

import { RuntimeError } from '../runtime/errors.ts'
import { VERSION } from '../runtime/version.ts'
import type { McpServerConfig } from '../settings/config.ts'

const PROTOCOL_VERSION = '2024-11-05'
const STARTUP_TIMEOUT_MS = 10_000

export interface McpTool {
  name: string
  description?: string
  inputSchema?: unknown
  readOnly?: boolean
}

interface McpCallResult {
  content: string
  isError: boolean
  structured?: unknown
}

interface JsonRpcResponse {
  jsonrpc?: string
  id?: number
  result?: unknown
  error?: { code?: number; message?: string }
}

export class McpStdioClient {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: NodeJS.Timeout
    cleanup: () => void
  }>()
  private nextId = 1
  private closed = false
  private stderrTail = ''

  constructor(config: McpServerConfig, cwd: string) {
    this.child = spawn(config.command, config.args, {
      cwd: config.cwd ?? cwd,
      env: { ...process.env, ...config.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child.on('error', error => { this.failAll(new RuntimeError('PROVIDER', `MCP process failed: ${error.message}`)) })
    this.child.stdin.on('error', error => { this.failAll(new RuntimeError('PROVIDER', `MCP stdin failed: ${error.message}`)) })
    this.child.stdout.on('error', error => { this.failAll(new RuntimeError('PROVIDER', `MCP stdout failed: ${error.message}`)) })
    this.child.on('exit', (code, signal) => {
      this.failAll(new RuntimeError('PROVIDER', `MCP process exited (${code ?? 'signal'} ${signal ?? ''})${this.stderrTail === '' ? '' : `: ${this.stderrTail}`}`))
    })
    const lines = createInterface({ input: this.child.stdout })
    lines.on('line', line => { this.onLine(line) })
    this.child.stderr.on('error', error => { this.failAll(new RuntimeError('PROVIDER', `MCP stderr failed: ${error.message}`)) })
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-400)
    })
  }

  async start(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'mini-agent', version: VERSION },
    }, STARTUP_TIMEOUT_MS)
    this.notify('notifications/initialized', {})
  }

  async listTools(): Promise<McpTool[]> {
    const result = await this.request('tools/list', {}, STARTUP_TIMEOUT_MS) as { tools?: unknown }
    if (!Array.isArray(result.tools)) throw new RuntimeError('PROVIDER', 'MCP tools/list returned no tools array')
    return result.tools.flatMap((item): McpTool[] => {
      if (item === null || typeof item !== 'object') return []
      const record = item as Record<string, unknown>
      if (typeof record['name'] !== 'string' || record['name'] === '') return []
      const annotations = record['annotations'] !== null && typeof record['annotations'] === 'object'
        ? record['annotations'] as Record<string, unknown>
        : undefined
      return [{
        name: record['name'],
        ...(typeof record['description'] === 'string' ? { description: record['description'] } : {}),
        ...(record['inputSchema'] === undefined ? {} : { inputSchema: record['inputSchema'] }),
        ...(annotations?.['readOnlyHint'] === true ? { readOnly: true } : {}),
      }]
    })
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<McpCallResult> {
    const result = await this.request('tools/call', { name, arguments: args }, timeoutMs, signal) as {
      content?: unknown
      isError?: unknown
      structuredContent?: unknown
    }
    const blocks = Array.isArray(result.content) ? result.content : []
    const text = blocks.map(renderBlock).filter(part => part !== '').join('\n')
    return {
      content: text === '' ? '(MCP tool returned no text content)' : text,
      isError: result.isError === true,
      ...(result.structuredContent === undefined ? {} : { structured: result.structuredContent }),
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.failAll(new RuntimeError('CANCELED', 'MCP client closed'))
    this.child.stdin.end()
    this.child.kill()
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (this.closed) return
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new RuntimeError('PROVIDER', 'MCP client is closed'))
    if (signal?.aborted === true) return Promise.reject(new RuntimeError('CANCELED', `MCP ${method} canceled`))
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const cleanup = (): void => { signal?.removeEventListener('abort', onAbort) }
      const take = (): { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; cleanup: () => void } | undefined => {
        const entry = this.pending.get(id)
        if (entry === undefined) return undefined
        this.pending.delete(id)
        clearTimeout(entry.timer)
        entry.cleanup()
        return entry
      }
      const onAbort = (): void => { take()?.reject(new RuntimeError('CANCELED', `MCP ${method} canceled`)) }
      const timer = setTimeout(() => {
        take()?.reject(new RuntimeError('TIMEOUT', `MCP ${method} timed out after ${String(timeoutMs)}ms`))
      }, timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, { resolve, reject, timer, cleanup })
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, error => {
          if (error === null || error === undefined) return
          take()?.reject(new RuntimeError('PROVIDER', `MCP write failed: ${error.message}`))
        })
      } catch (error) {
        take()?.reject(new RuntimeError('PROVIDER', `MCP write failed: ${error instanceof Error ? error.message : String(error)}`))
      }
    })
  }

  private onLine(line: string): void {
    let parsed: JsonRpcResponse
    try {
      parsed = JSON.parse(line) as JsonRpcResponse
    } catch {
      return
    }
    if (typeof parsed.id !== 'number') return
    const entry = this.pending.get(parsed.id)
    if (entry === undefined) return
    this.pending.delete(parsed.id)
    clearTimeout(entry.timer)
    entry.cleanup()
    if (parsed.error !== undefined) {
      entry.reject(new RuntimeError('PROVIDER', `MCP error${parsed.error.code === undefined ? '' : ` ${String(parsed.error.code)}`}: ${parsed.error.message ?? 'unknown'}`))
      return
    }
    entry.resolve(parsed.result)
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.cleanup()
      entry.reject(error)
    }
  }
}

function renderBlock(block: unknown): string {
  if (block === null || typeof block !== 'object') return ''
  const record = block as Record<string, unknown>
  if (record['type'] === 'text' && typeof record['text'] === 'string') return record['text']
  if (record['type'] === 'image') return `[image ${String(record['mimeType'] ?? '')}]`
  if (record['type'] === 'audio') return `[audio ${String(record['mimeType'] ?? '')}]`
  if (record['type'] === 'resource' && typeof record['resource'] === 'object' && record['resource'] !== null) {
    const uri = (record['resource'] as Record<string, unknown>)['uri']
    return `[resource ${typeof uri === 'string' ? uri : ''}]`
  }
  return `[${String(record['type'] ?? 'unknown')} block]`
}

/** Stable public name: `mcp__server__tool`, constrained to the model's 64-char function-name contract. */
export function mcpPublicName(server: string, rawName: string): string {
  const base = `mcp__${server}__${rawName}`.replace(/[^A-Za-z0-9_-]/gu, '_')
  if (base.length <= 64) return base
  const hash = createHash('sha256').update(`${server}\0${rawName}`).digest('hex').slice(0, 12)
  return `${base.slice(0, 51)}_${hash}`
}
