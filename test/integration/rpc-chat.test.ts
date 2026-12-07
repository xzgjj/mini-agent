// RPC chat 协议集成：真实子进程 + 假 OpenAI SSE，覆盖流式、会话持久化、工具审批。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
  // Windows 上被杀进程可能仍短暂占用 cwd，rm 的 EBUSY 需要重试而不是让收尾失败。
  for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

interface RpcFrame { id?: number; result?: unknown; error?: { code: string; message: string }; method?: string; params?: Record<string, unknown> }

class Client {
  private next = 1
  private pending = new Map<number, (frame: RpcFrame) => void>()
  readonly events: Record<string, unknown>[] = []
  private waiters: { match: (event: Record<string, unknown>) => boolean; resolve: (event: Record<string, unknown>) => void }[] = []
  private readonly child: ChildProcessWithoutNullStreams

  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child
    const reader = createInterface({ input: child.stderr })
    reader.on('line', line => { if (line.trim() !== '') process.stderr.write(`[rpc] ${line}\n`) })
    const out = createInterface({ input: child.stdout, crlfDelay: Infinity })
    out.on('line', line => this.receive(line))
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

  waitEvent(match: (event: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    const existing = this.events.find(match)
    if (existing !== undefined) return Promise.resolve(existing)
    return new Promise(resolve => {
      const waiter = { match, resolve }
      this.waiters.push(waiter)
      setTimeout(() => {
        const index = this.waiters.indexOf(waiter)
        if (index !== -1) this.waiters.splice(index, 1)
        resolve({ type: 'timeout' })
      }, 10_000).unref?.()
    })
  }

  private receive(line: string): void {
    if (line.trim() === '') return
    const frame = JSON.parse(line) as RpcFrame
    if (frame.method === 'event') {
      const event = frame.params ?? {}
      this.events.push(event)
      const index = this.waiters.findIndex(waiter => waiter.match(event))
      if (index !== -1) {
        const waiter = this.waiters.splice(index, 1)[0]!
        waiter.resolve(event)
      }
      return
    }
    if (frame.id === undefined) return
    const resolve = this.pending.get(frame.id)
    if (resolve === undefined) return
    this.pending.delete(frame.id)
    resolve(frame)
  }
}

async function serve(handler: (request: number, res: ServerResponse, req: IncomingMessage) => void): Promise<string> {
  let count = 0
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    count += 1
    handler(count, res, req)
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

/** 慢回合：先发一个增量，保持连接 800ms，用来观察 prompt 进行中的并发请求。 */
function slowSse(res: ServerResponse, text: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
  setTimeout(() => {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '' }, finish_reason: 'stop' }] })}\n\n`)
    res.end('data: [DONE]\n\n')
  }, 800)
}

test('context.set 持久化手动上限，context.set reset 删除它', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-context-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-context-cwd-'))
  dirs.push(home, workspace)
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'dsh-min.mjs'), '--mode', 'rpc', '--cwd', workspace], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_MIN_HOME: home,
      DSH_HOME: home,
      USERPROFILE: home,
      HOME: home,
      DSH_MIN_API_KEY: 'test-key',
      DSH_MIN_PROVIDER: 'deepseek',
      DSH_MIN_MODEL: 'test-model',
      DSH_MIN_BASE_URL: 'http://127.0.0.1:9',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const client = new Client(child)
  await client.request('initialize', { permission: 'ask', newSession: true })

  const set = await client.request('context.set', { value: 64_000 })
  assert.equal(set.contextWindow, 64_000)
  assert.equal(set.contextWindowLimit, 64_000)
  const frame = await client.waitEvent(event => event.type === 'config')
  assert.equal(frame.maxTokens, 256_000)

  const raw = JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as Record<string, unknown>
  assert.equal(raw['contextWindow'], 64_000)

  const reset = await client.request('context.set', { reset: true })
  assert.equal(reset.contextWindow, 1_000_000)
  assert.equal((JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as Record<string, unknown>)['contextWindow'], undefined)
})

test('流式回复 → 会话落盘 → 工具审批 → 工具执行', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-home-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-cwd-'))
  dirs.push(home, workspace)

  const baseUrl = await serve((request, res) => {
    if (request === 1) { sse(res, textTurn('你好')); return }
    if (request === 2) {
      sse(res, [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: '' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"note.txt","content":"hello"}' } }] }, finish_reason: 'tool_calls' }] },
      ])
      return
    }
    sse(res, textTurn('已写入'))
  })

  const child = spawn(process.execPath, [join(ROOT, 'bin', 'dsh-min.mjs'), '--mode', 'rpc', '--cwd', workspace], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_MIN_HOME: home,
      DSH_HOME: home,
      USERPROFILE: home,
      HOME: home,
      DSH_MIN_API_KEY: 'test-key',
      DSH_MIN_PROVIDER: 'deepseek',
      DSH_MIN_MODEL: 'test-model',
      DSH_MIN_BASE_URL: baseUrl,
      DSH_MIN_PERMISSION: 'ask',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const client = new Client(child)

  const init = await client.request('initialize', { permission: 'ask', newSession: true })
  assert.equal(init.session, null)
  assert.equal(init.permission, 'ask')
  assert.ok(Array.isArray(init.messages))

  const first = client.request('prompt', { message: '打个招呼' })
  const deltas = await client.waitEvent(event => event.type === 'text-delta')
  assert.equal(deltas.text, '你好')
  const firstReply = await first
  assert.equal(firstReply.text, '你好')
  assert.equal((firstReply.usage as Record<string, number>).totalTokens, 5)
  const sessionEvent = await client.waitEvent(event => event.type === 'session' && event.session !== null)
  const sessionId = String(sessionEvent.session)
  assert.equal(sessionId.length, 8)

  const list = await client.request('session.list')
  assert.equal((list as unknown as unknown[]).length, 1)
  const stored = await readFile(join(home, 'sessions', `${sessionId}.jsonl`), 'utf8')
  assert.match(stored, /打个招呼/)
  assert.match(stored, /你好/)

  const second = client.request('prompt', { message: '写个文件' })
  const permission = await client.waitEvent(event => event.type === 'permission-request')
  assert.equal(permission.tool, 'write')
  assert.equal(typeof permission.requestId, 'string')
  await client.request('permission', { requestId: permission.requestId, allow: true })
  const secondReply = await second
  assert.equal(secondReply.toolCalls, 1)
  assert.equal((await readFile(join(workspace, 'note.txt'), 'utf8')).trim(), 'hello')

  const compact = await client.request('compact', { focus: '保留结论' })
  assert.equal(compact.ok, true)
  assert.equal(typeof compact.summary, 'string')

  const trace = await client.request('session.trace', { session: sessionId })
  assert.ok(Array.isArray(trace.messages))
  assert.equal((trace.checkpoint as Record<string, unknown>).focus, '保留结论')
  await client.request('shutdown')
})

test('审批卡片等待中 cancel：关闭卡片，下一 prompt 不被 BUSY 拒绝', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-approval-cancel-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-approval-cancel-cwd-'))
  dirs.push(home, workspace)

  const baseUrl = await serve((request, res) => {
    if (request === 1) {
      sse(res, [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_wait', type: 'function', function: { name: 'write', arguments: '' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"blocked.txt","content":"x"}' } }] }, finish_reason: 'tool_calls' }] },
      ])
      return
    }
    sse(res, textTurn('恢复'))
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
      DSH_MIN_PERMISSION: 'ask',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const client = new Client(child)
  await client.request('initialize', { permission: 'ask', newSession: true })

  const first = client.request('prompt', { message: '写文件' })
  const firstSettled = first.then(() => undefined, (error: unknown) => error)
  const permission = await client.waitEvent(event => event.type === 'permission-request')
  assert.equal(permission.tool, 'write')
  await client.request('cancel')
  const firstError = await firstSettled
  assert.match(String(firstError), /CANCELED|取消|canceled/i)
  const canceled = await client.waitEvent(event => event.type === 'permission-canceled')
  assert.equal(canceled.requestId, permission.requestId)
  await client.waitEvent(event => event.type === 'turn-error')

  const second = await client.request('prompt', { message: '继续' })
  assert.equal(second.text, '恢复')
  await assert.rejects(readFile(join(workspace, 'blocked.txt'), 'utf8'))
  await client.request('shutdown')
})

test('plan 模式 → exit_plan_mode 审批 → 同回合的写入真的落盘', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-plan-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-plan-cwd-'))
  dirs.push(home, workspace)

  const baseUrl = await serve((request, res) => {
    if (request === 1) {
      sse(res, [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_plan', type: 'function', function: { name: 'exit_plan_mode', arguments: '{"plan":"1. 读代码\\n2. 改一处"}' } }] }, finish_reason: 'tool_calls' }] }
      ])
      return
    }
    if (request === 2) {
      // 批准之后的同一下一步：写工具必须已经可用，且执行时读到 acceptEdits。
      sse(res, [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_write', type: 'function', function: { name: 'write', arguments: '{"path":"plan.txt","content":"approved"}' } }] }, finish_reason: 'tool_calls' }] }
      ])
      return
    }
    sse(res, textTurn('计划已批准'))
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
      DSH_MIN_PERMISSION: 'plan'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  children.push(child)
  const client = new Client(child)

  const init = await client.request('initialize', { permission: 'plan', newSession: true })
  assert.equal(init.permission, 'plan')
  assert.deepEqual(init.tools, ['read', 'read_image', 'exit_plan_mode', 'web_search', 'web_fetch', 'reference_session'])

  const turn = client.request('prompt', { message: '给个计划' })
  const plan = await client.waitEvent(event => event.type === 'plan-request')
  assert.match(String(plan.plan), /改一处/)
  await client.request('permission', { requestId: plan.requestId, allow: true })
  const changed = await client.waitEvent(event => event.type === 'permission-changed')
  assert.equal(changed.permission, 'acceptEdits')
  const reply = await turn
  assert.equal(reply.text, '计划已批准')
  assert.equal(reply.toolCalls, 2)
  // P0 回归：权限上下文被冻结时，这一步会以 PERMISSION 失败、文件不存在。
  assert.equal((await readFile(join(workspace, 'plan.txt'), 'utf8')).trim(), 'approved')
  await client.request('shutdown')
})

test('prompt 进行中拒绝会话改写与压缩，结束后恢复', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-busy-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-busy-cwd-'))
  dirs.push(home, workspace)

  const baseUrl = await serve((_request, res) => slowSse(res, '慢回复'))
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
      DSH_MIN_PERMISSION: 'ask'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  children.push(child)
  const client = new Client(child)

  await client.request('initialize', { permission: 'ask', newSession: true })
  const turn = client.request('prompt', { message: '慢慢说' })
  await client.waitEvent(event => event.type === 'text-delta' && event.text === '慢回复')

  await assert.rejects(client.request('session.new'), (error: Error) => /BUSY/.test(error.message))
  await assert.rejects(client.request('initialize', { permission: 'ask' }), (error: Error) => /BUSY/.test(error.message))
  await assert.rejects(client.request('compact'), (error: Error) => /BUSY/.test(error.message))

  await client.waitEvent(event => event.type === 'turn-end')
  assert.equal((await turn).text, '慢回复')
  const after = await client.request('session.new')
  assert.equal(after.session, null)
  await client.request('shutdown')
})

test('cancel 中止进行中的回合，会话仍可继续下一轮', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-cancel-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-cancel-cwd-'))
  dirs.push(home, workspace)
  const baseUrl = await serve((request, res) => {
    if (request === 1) slowSse(res, '慢回复')
    else sse(res, textTurn('恢复'))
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
      DSH_MIN_PERMISSION: 'ask'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  children.push(child)
  const client = new Client(child)
  await client.request('initialize', { permission: 'ask', newSession: true })

  const turn = client.request('prompt', { message: '慢慢说' })
  await client.waitEvent(event => event.type === 'text-delta' && event.text === '慢回复')
  const stopped = await client.request('cancel')
  assert.equal(stopped.canceled, true)
  const failure = await client.waitEvent(event => event.type === 'turn-error')
  assert.equal(failure.code, 'CANCELED')
  await assert.rejects(turn, /CANCELED|canceled/i)

  const next = await client.request('prompt', { message: '继续' })
  assert.equal(next.text, '恢复')
  await client.request('shutdown')
})

test('回合中途失败：留痕落盘、转录补齐、下一轮可继续；权限写入配置', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-fail-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-fail-cwd-'))
  dirs.push(home, workspace)
  await writeFile(join(workspace, 'note.txt'), 'hello', 'utf8')

  const bodies: { messages: Record<string, unknown>[] }[] = []
  const baseUrl = await serve((request, res, req) => {
    let raw = ''
    req.on('data', chunk => { raw += String(chunk) })
    req.on('end', () => {
      if (raw !== '') bodies.push(JSON.parse(raw) as { messages: Record<string, unknown>[] })
    })
    if (request === 2) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"boom"}}')
      return
    }
    if (request === 1) {
      sse(res, [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"note.txt"}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '' } }] }, finish_reason: 'tool_calls' }] },
      ])
      return
    }
    sse(res, textTurn('恢复'))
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
      DSH_MIN_PERMISSION: 'ask',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const client = new Client(child)
  await client.request('initialize', { permission: 'ask', newSession: true })

  await assert.rejects(client.request('prompt', { message: '读 note.txt' }), /PROVIDER/)
  await client.waitEvent(event => event.type === 'turn-error')
  const sessionEvent = await client.waitEvent(event => event.type === 'session' && event.session !== null)
  const sessionId = String(sessionEvent.session)
  const raw = await readFile(join(home, 'sessions', `${sessionId}.jsonl`), 'utf8')
  assert.match(raw, /"type":"turn-error"/)
  assert.match(raw, /note\.txt/)

  const next = await client.request('prompt', { message: '你好吗' })
  assert.equal(next.text, '恢复')
  // 失败回合之后，服务端收到的历史里每个 tool_call 都有对应 tool 消息。
  const last = bodies.at(-1)?.messages ?? []
  const answered = new Set(last.filter(message => message['role'] === 'tool').map(message => message['tool_call_id']))
  for (const message of last) {
    if (message['role'] !== 'assistant' || !Array.isArray(message['tool_calls'])) continue
    for (const call of message['tool_calls'] as { id: string }[]) assert.equal(answered.has(call.id), true)
  }

  await client.request('permission.set', { mode: 'allow' })
  const config = JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as Record<string, unknown>
  assert.equal(config['permission'], 'allow')
  await client.request('shutdown')
})

test('回合前自动压缩：摘要只进检查点，不重复写进转录', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-autocompact-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-autocompact-cwd-'))
  dirs.push(home, workspace)

  const baseUrl = await serve((request, res) => {
    if (request === 1) { sse(res, textTurn('第一轮回复')); return }
    if (request === 2) { sse(res, textTurn('压缩摘要正文')); return }
    sse(res, textTurn('第二轮回复'))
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
      DSH_MIN_PERMISSION: 'ask',
      DSH_MIN_CONTEXT_WINDOW: '8000'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  children.push(child)
  const client = new Client(child)

  const init = await client.request('initialize', { permission: 'ask', newSession: true })
  assert.equal(init.contextWindow, 8000)
  await client.request('prompt', { message: `第一轮${'长'.repeat(8000)}` })
  const sessionEvent = await client.waitEvent(event => event.type === 'session' && event.session !== null)
  const sessionId = String(sessionEvent.session)

  // 第二回合开始前已超过 8000 token 的 80%，自动压缩一次。
  await client.request('prompt', { message: '第二轮' })
  const compacting = await client.waitEvent(event => event.type === 'compacting')
  assert.match(String(compacting.reason), /自动压缩/)

  const raw = await readFile(join(home, 'sessions', `${sessionId}.jsonl`), 'utf8')
  assert.equal((raw.match(/会话摘要/g) ?? []).length, 0)
  const trace = await client.request('session.trace', { session: sessionId })
  assert.match(String((trace.checkpoint as Record<string, unknown>).summary), /压缩摘要正文/)
  await client.request('shutdown')
})

test('turn-stats：步级用量入账、落盘并随 session.trace 恢复，续聊不复用 turn-1', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-stats-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-stats-cwd-'))
  dirs.push(home, workspace)
  const baseUrl = await serve((_request, res) => {
    sse(res, [
      { choices: [{ delta: { content: '统' } }] },
      { choices: [{ delta: { content: '计' }, finish_reason: 'stop' }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          prompt_cache_hit_tokens: 80,
          completion_tokens_details: { reasoning_tokens: 4 }
        }
      }
    ])
  })
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'dsh-min.mjs'), '--mode', 'rpc', '--cwd', workspace], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_MIN_HOME: home,
      DSH_HOME: home,
      USERPROFILE: home,
      HOME: home,
      DSH_MIN_API_KEY: 'test-key',
      DSH_MIN_PROVIDER: 'deepseek',
      DSH_MIN_MODEL: 'test-model',
      DSH_MIN_BASE_URL: baseUrl,
      DSH_MIN_PERMISSION: 'ask'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  children.push(child)
  const client = new Client(child)
  await client.request('initialize', { permission: 'ask', newSession: true })

  await client.request('prompt', { message: '统计一下' })
  const sessionEvent = await client.waitEvent(event => event.type === 'session' && event.session !== null)
  const sessionId = String(sessionEvent.session)
  const turnEnd = await client.waitEvent(event => event.type === 'turn-end')
  const statsEvent = client.events.filter(event => event.type === 'turn-stats' && event.stats !== undefined).at(-1)!
  const stats = statsEvent.stats as Record<string, unknown>
  const steps = stats.steps as Record<string, unknown>[]
  assert.equal(stats.turnId, turnEnd.turnId)
  assert.equal(stats.turnIndex, 1)
  assert.equal(stats.final, true)
  assert.equal(steps.length, 1)
  const stepUsage = steps[0]!.usage as Record<string, number>
  assert.equal(stepUsage.promptTokens, 100)
  assert.equal(stepUsage.cacheReadTokens, 80)
  assert.equal(stepUsage.reasoningTokens, 4)
  assert.equal(typeof steps[0]!.startedAt, 'number')
  assert.ok((steps[0]!.endedAt as number) >= (steps[0]!.startedAt as number))

  const trace = await client.request('session.trace', { session: sessionId })
  const turns = trace.turns as Record<string, unknown>[]
  assert.equal(turns.length, 1)
  assert.equal(turns[0]!.turnId, stats.turnId)
  const raw = await readFile(join(home, 'sessions', `${sessionId}.jsonl`), 'utf8')
  assert.match(raw, /"type":"turn-stats"/)

  // A second turn must not reuse turn-1: ids are what the desktop pairs stats
  // with, so restarting the counter would overwrite the first ledger row.
  await client.request('prompt', { message: '再来一次' })
  const second = await client.waitEvent(event => event.type === 'turn-stats' && (event.stats as Record<string, unknown>).turnIndex === 2)
  assert.equal((second.stats as Record<string, unknown>).turnId, 'turn-2')
  const both = await client.request('session.trace', { session: sessionId })
  assert.deepEqual((both.turns as Record<string, unknown>[]).map(turn => turn.turnId), ['turn-1', 'turn-2'])
  await client.request('shutdown')

  // Reloading the session keeps the ledger and continues numbering at 3.
  const reloadedChild = spawn(process.execPath, [join(ROOT, 'bin', 'dsh-min.mjs'), '--mode', 'rpc', '--cwd', workspace], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_MIN_HOME: home,
      DSH_HOME: home,
      USERPROFILE: home,
      HOME: home,
      DSH_MIN_API_KEY: 'test-key',
      DSH_MIN_PROVIDER: 'deepseek',
      DSH_MIN_MODEL: 'test-model',
      DSH_MIN_BASE_URL: baseUrl,
      DSH_MIN_PERMISSION: 'ask'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  children.push(reloadedChild)
  const reloaded = new Client(reloadedChild)
  const init = await reloaded.request('initialize', { session: sessionId, permission: 'ask' })
  assert.equal((init.turns as Record<string, unknown>[]).length, 2)
  await reloaded.request('prompt', { message: '第三轮' })
  const third = await reloaded.waitEvent(event => event.type === 'turn-stats' && (event.stats as Record<string, unknown>).turnIndex === 3)
  assert.equal((third.stats as Record<string, unknown>).turnId, 'turn-3')
  await reloaded.request('shutdown')
})

test('图片读取失败：报 CONFIG，闸门释放，下一条 prompt 不被 BUSY 拒绝', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-image-home-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-image-cwd-'))
  dirs.push(home, workspace)

  // 预处理在模型请求之前失败，所以这里不需要可用的 provider。
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'dsh-min.mjs'), '--mode', 'rpc', '--cwd', workspace], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_MIN_HOME: home,
      DSH_HOME: home,
      USERPROFILE: home,
      HOME: home,
      DSH_MIN_API_KEY: 'test-key',
      DSH_MIN_PROVIDER: 'deepseek',
      DSH_MIN_MODEL: 'test-model',
      DSH_MIN_BASE_URL: 'http://127.0.0.1:9',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const client = new Client(child)
  await client.request('initialize', { permission: 'ask', newSession: true })

  await assert.rejects(
    client.request('prompt', { message: '看一眼', images: [join(workspace, 'missing.png')] }),
    (error: Error) => /CONFIG/.test(error.message) && /missing\.png/.test(error.message),
  )

  // 同一进程的下一条：闸门若泄漏，这里会是 BUSY。真实失败（连不上 provider）才是预期。
  await assert.rejects(
    client.request('prompt', { message: '接着来' }),
    (error: Error) => {
      assert.doesNotMatch(error.message, /BUSY/)
      return true
    },
  )

  const startedAt = Date.now()
  await client.request('shutdown')
  assert.ok(Date.now() - startedAt < 10_000, 'shutdown 不应等满 30 s 的 waitIdle 兜底')
})

test('图片附件走完 RPC：provider 收到 image_url data URL，回合正常结束', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-image-ok-home-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-image-ok-cwd-'))
  dirs.push(home, workspace)

  // 1x1 PNG：只需可被识别为 png，内容不做解码。
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex')
  const imagePath = join(workspace, 'shot.png')
  await writeFile(imagePath, png)
  // 路由声明自己收图，图片才会进请求体（否则退化成文本句柄）。
  await writeFile(join(home, 'config.json'), JSON.stringify({ model: { inputModalities: ['text', 'image'] } }), 'utf8')

  let body = ''
  const baseUrl = await serve((_request, res, req) => {
    let raw = ''
    req.on('data', chunk => { raw += String(chunk) })
    req.on('end', () => {
      body = raw
      sse(res, textTurn('看到了'))
    })
  })

  const child = spawn(process.execPath, [join(ROOT, 'bin', 'dsh-min.mjs'), '--mode', 'rpc', '--cwd', workspace], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_MIN_HOME: home,
      DSH_HOME: home,
      USERPROFILE: home,
      HOME: home,
      DSH_MIN_API_KEY: 'test-key',
      DSH_MIN_PROVIDER: 'deepseek',
      DSH_MIN_MODEL: 'test-model',
      DSH_MIN_BASE_URL: baseUrl,
      DSH_MIN_PERMISSION: 'ask',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const client = new Client(child)
  await client.request('initialize', { permission: 'ask', newSession: true })

  const reply = await client.request('prompt', { message: '看图', images: [imagePath] })
  assert.equal(reply.text, '看到了')

  const sent = JSON.parse(body) as { messages: { role: string; content: unknown }[] }
  const last = sent.messages.at(-1)
  assert.equal(last?.role, 'user')
  const blocks = last?.content as { type: string; text?: string; image_url?: { url: string } }[]
  assert.equal(blocks[0]?.type, 'text', '文字块在前')
  assert.equal(blocks[0]?.text, '看图')
  const image = blocks.find(block => block.type === 'image_url')
  assert.ok(image?.image_url !== undefined, '请求体里应有图片块')
  assert.match(image.image_url.url, /^data:image\/png;base64,/u)

  await client.request('shutdown')
})

test('声明纯文本的路由：不发像素，但占位里给出可读副本', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-text-only-home-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-text-only-cwd-'))
  dirs.push(home, workspace)
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex')
  const imagePath = join(workspace, 'shot.png')
  await writeFile(imagePath, png)
  await writeFile(join(home, 'config.json'), JSON.stringify({ model: { inputModalities: ['text'] } }), 'utf8')

  let body = ''
  const baseUrl = await serve((_request, res, req) => {
    let raw = ''
    req.on('data', chunk => { raw += String(chunk) })
    req.on('end', () => {
      body = raw
      sse(res, textTurn('只有文字'))
    })
  })
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'dsh-min.mjs'), '--mode', 'rpc', '--cwd', workspace], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_MIN_HOME: home,
      DSH_HOME: home,
      USERPROFILE: home,
      HOME: home,
      DSH_MIN_API_KEY: 'test-key',
      DSH_MIN_PROVIDER: 'deepseek',
      DSH_MIN_MODEL: 'test-model',
      DSH_MIN_BASE_URL: baseUrl,
      DSH_MIN_PERMISSION: 'ask',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const client = new Client(child)
  await client.request('initialize', { permission: 'ask', newSession: true })

  const reply = await client.request('prompt', { message: '看图', images: [imagePath] })
  assert.equal(reply.text, '只有文字')
  assert.doesNotMatch(body, /"image_url"/u, '声明的纯文本路由不得收到像素')

  const sent = JSON.parse(body) as { messages: { role: string; content: unknown }[] }
  const blocks = sent.messages.at(-1)?.content as { type: string; text?: string }[]
  const placeholder = blocks.find(block => block.type === 'text' && block.text?.includes('text-only input'))?.text ?? ''
  assert.notEqual(placeholder, '', '占位要说明为什么没有像素')
  const stored = placeholder.match(/Stored at "([^"]+)"/u)?.[1] ?? ''
  assert.notEqual(stored, '', '占位必须给出可读副本路径')
  assert.equal(existsSync(stored), true, `降级后副本应真的存在：${stored}`)
  assert.equal((await readFile(stored)).equals(png), true)

  await client.request('shutdown')
})

test('纯文本主路由 + 已配置视觉路由：视觉模型代看，主请求收到描述', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-bridge-home-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-bridge-cwd-'))
  dirs.push(home, workspace)
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex')
  const imagePath = join(workspace, 'shot.png')
  await writeFile(imagePath, png)

  const visionBodies: string[] = []
  const visionUrl = await serve((_request, res, req) => {
    let raw = ''
    req.on('data', chunk => { raw += String(chunk) })
    req.on('end', () => {
      visionBodies.push(raw)
      sse(res, textTurn('画面是一張分镜截图，主角穿红蓝衣。'))
    })
  })
  await writeFile(join(home, 'config.json'), JSON.stringify({
    model: { inputModalities: ['text'] },
    providers: {
      bridgevision: {
        label: 'Bridge Vision',
        baseURL: visionUrl,
        models: [{ id: 'v1', label: '视觉代看', inputModalities: ['text', 'image'] }],
      },
    },
  }), 'utf8')

  let body = ''
  const baseUrl = await serve((_request, res, req) => {
    let raw = ''
    req.on('data', chunk => { raw += String(chunk) })
    req.on('end', () => {
      body = raw
      sse(res, textTurn('收到描述'))
    })
  })
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/_API_KEY$/u.test(key)))
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'dsh-min.mjs'), '--mode', 'rpc', '--cwd', workspace], {
    cwd: workspace,
    env: {
      ...baseEnv,
      DSH_MIN_HOME: home,
      DSH_HOME: home,
      USERPROFILE: home,
      HOME: home,
      DSH_MIN_API_KEY: 'test-key',
      DSH_MIN_PROVIDER: 'deepseek',
      DSH_MIN_MODEL: 'test-model',
      DSH_MIN_BASE_URL: baseUrl,
      DSH_MIN_PERMISSION: 'ask',
      BRIDGEVISION_API_KEY: 'bridge-key',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const client = new Client(child)
  await client.request('initialize', { permission: 'ask', newSession: true })

  const reply = await client.request('prompt', { message: '看图', images: [imagePath] })
  assert.equal(reply.text, '收到描述')

  assert.equal(visionBodies.length, 1, '每次附图应有一次代看请求')
  assert.match(visionBodies[0]!, /"image_url"/u, '代看请求必须真的带像素')
  assert.doesNotMatch(body, /"image_url"/u, '纯文本主路由仍然不得收到像素')
  assert.match(body, /代看/u, '主请求要说明描述来自哪条视觉路由')
  assert.match(body, /红蓝衣/u, '主请求要带上代看得到的画面描述')

  await client.request('shutdown')
})

test('能力未知的路由：先按支持图片发送，不静默降级', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-unknown-home-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-unknown-cwd-'))
  dirs.push(home, workspace)
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex')
  const imagePath = join(workspace, 'shot.png')
  await writeFile(imagePath, png)
  await writeFile(join(home, 'config.json'), JSON.stringify({
    model: { provider: 'moonshot', model: 'kimi-k2' },
    providers: { moonshot: { baseURL: 'http://127.0.0.1:9', models: [{ id: 'kimi-k2' }] } },
  }), 'utf8')

  let body = ''
  const baseUrl = await serve((_request, res, req) => {
    let raw = ''
    req.on('data', chunk => { raw += String(chunk) })
    req.on('end', () => {
      body = raw
      sse(res, textTurn('试过了'))
    })
  })
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'dsh-min.mjs'), '--mode', 'rpc', '--cwd', workspace], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_MIN_HOME: home,
      DSH_HOME: home,
      USERPROFILE: home,
      HOME: home,
      DSH_MIN_API_KEY: 'test-key',
      DSH_MIN_PROVIDER: 'moonshot',
      DSH_MIN_MODEL: 'kimi-k2',
      DSH_MIN_BASE_URL: baseUrl,
      DSH_MIN_PERMISSION: 'ask',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const client = new Client(child)
  await client.request('initialize', { permission: 'ask', newSession: true })

  await client.request('prompt', { message: '看图', images: [imagePath] })
  assert.match(body, /"image_url"/u, '未知能力按支持图片处理')

  await client.request('shutdown')
})

test('goal：显式创建 → 三轮无进展 blocked(stalled) → clear 墓碑', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-goal-'))
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-min-rpc-goal-cwd-'))
  dirs.push(home, workspace)
  let requests = 0
  const baseUrl = await serve((_request, res) => {
    requests += 1
    sse(res, textTurn(`round ${String(requests)}`))
  })
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'dsh-min.mjs'), '--mode', 'rpc', '--cwd', workspace], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_MIN_HOME: home,
      DSH_HOME: home,
      USERPROFILE: home,
      HOME: home,
      DSH_MIN_API_KEY: 'test-key',
      DSH_MIN_PROVIDER: 'deepseek',
      DSH_MIN_MODEL: 'test-model',
      DSH_MIN_BASE_URL: baseUrl,
      DSH_MIN_PERMISSION: 'ask',
      DSH_MIN_GOAL_STALLED_ROUNDS: '3',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const client = new Client(child)
  const init = await client.request('initialize', { permission: 'ask', newSession: true })
  assert.equal(init.goal, null)
  await client.request('session.new')

  const created = await client.request('goal', { command: '完成集成测试目标' })
  assert.match(String(created.text), /active/u)
  const start = await client.waitEvent(event => event.type === 'goal-start')
  assert.equal((start.goal as Record<string, unknown>).maxRounds, 200)

  const end = await client.waitEvent(event => event.type === 'goal-end')
  assert.equal((end.goal as Record<string, unknown>).phase, 'blocked')
  assert.equal(((end.goal as Record<string, unknown>).blocker as Record<string, unknown>).code, 'stalled')
  assert.equal(requests, 3)

  const cleared = await client.request('goal', { command: 'clear' })
  assert.match(String(cleared.text), /没有目标/u)
  const nullState = await client.waitEvent(event => event.type === 'goal-state' && event.goal === null)
  assert.equal(nullState.goal, null)
  await client.request('shutdown')
})
