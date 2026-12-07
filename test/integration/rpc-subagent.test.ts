// RPC 委派集成：子会话真的落盘、列表可读、结果回到父回合。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const ROOT = process.cwd()
const servers: ReturnType<typeof createServer>[] = []
const children: ChildProcessWithoutNullStreams[] = []
const dirs: string[] = []

after(async () => {
  await Promise.all(children.map(child => new Promise<void>(resolve => {
    if (child.exitCode !== null) { resolve(); return }
    child.once('exit', () => resolve())
    try { child.kill() } catch { resolve() }
    setTimeout(resolve, 2000).unref()
  })))
  for (const server of servers) server.close()
  for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

interface RpcFrame { id?: number; result?: unknown; error?: { code: string; message: string }; method?: string; params?: Record<string, unknown> }

class Client {
  private next = 1
  private pending = new Map<number, (frame: RpcFrame) => void>()
  private readonly child: ChildProcessWithoutNullStreams

  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child
    const reader = createInterface({ input: child.stderr })
    reader.on('line', line => { if (line.trim() !== '') process.stderr.write(`[rpc] ${line}\n`) })
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => this.receive(line))
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.next++
    return new Promise((resolve, reject) => {
      this.pending.set(id, frame => {
        if (frame.error !== undefined) reject(new Error(`${frame.error.code}: ${frame.error.message}`))
        else resolve((frame.result ?? {}) as Record<string, unknown>)
      })
      this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  }

  private receive(line: string): void {
    if (line.trim() === '') return
    const frame = JSON.parse(line) as RpcFrame
    if (frame.id === undefined) return
    const resolve = this.pending.get(frame.id)
    if (resolve === undefined) return
    this.pending.delete(frame.id)
    resolve(frame)
  }
}

async function serve(handler: (request: number, res: ServerResponse) => void): Promise<string> {
  let count = 0
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    count += 1
    handler(count, res)
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return `http://127.0.0.1:${String(address.port)}`
}

function sse(res: ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  res.end('data: [DONE]\n\n')
}

function textTurn(text: string): unknown[] {
  return [
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: { content: '' }, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
  ]
}

function toolTurn(id: string, name: string, args: unknown): unknown[] {
  return [
    { choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
  ]
}

test('委派子代理：子会话写入 transcript，父回合拿到报告，列表可见', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-sub-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-sub-cwd-'))
  dirs.push(home, workspace)
  await writeFile(join(home, 'config.json'), JSON.stringify({
    subagent: { enabled: true, maxDepth: 2, maxConcurrent: 1, permission: 'ask' },
  }), 'utf8')

  const baseUrl = await serve((request, res) => {
    if (request === 1) {
      sse(res, toolTurn('call_sub', 'subagent', { label: '探查', prompt: '只读检查' }))
      return
    }
    if (request === 2) {
      sse(res, textTurn('child report'))
      return
    }
    sse(res, textTurn('done'))
  })

  const child = spawn(process.execPath, [join(ROOT, 'bin', 'dsh-min.mjs'), '--mode', 'rpc', '--cwd', workspace], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_MIN_HOME: home,
      DSH_HOME: home,
      DSH_MIN_API_KEY: 'test-key',
      DSH_MIN_PROVIDER: 'deepseek',
      DSH_MIN_MODEL: 'test-model',
      DSH_MIN_BASE_URL: baseUrl,
      DSH_MIN_PERMISSION: 'allow',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const client = new Client(child)

  const init = await client.request('initialize', { permission: 'allow', newSession: true })
  const parentSession = String(init.session)
  const reply = await client.request('prompt', { message: '委派一个检查任务' })
  assert.equal(reply.text, 'done')
  assert.equal(reply.toolCalls, 1)

  const list = await client.request('subagent.list')
  const rows = (Array.isArray(list) ? list : []) as { id: string; status: string; sessionId: string | null; stopReason: string }[]
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.status, 'settled')
  assert.equal(rows[0]?.stopReason, 'completed')
  const childSession = String(rows[0]?.sessionId)
  assert.notEqual(childSession, parentSession)

  // 回归点：旧实现只给子会话写 header，transcript 一行都没有。
  const raw = await readFile(join(home, 'sessions', `${childSession}.jsonl`), 'utf8')
  assert.match(raw, /child report/u)
  assert.match(raw, /"role":"user"/u)
  const files = (await readdir(join(home, 'sessions'))).filter(name => name.endsWith('.jsonl'))
  assert.equal(files.length, 2)
  await client.request('shutdown')
})
