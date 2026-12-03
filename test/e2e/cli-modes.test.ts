// CLI 端到端：真实子进程 + 本地假 SSE 服务，锁住四模式与退出码。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const homes: string[] = []
const servers: ReturnType<typeof createServer>[] = []

after(async () => {
  for (const server of servers) server.close()
  await Promise.all(homes.map(home => rm(home, { recursive: true, force: true })))
})

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-min-e2e-'))
  homes.push(dir)
  return dir
}

async function sseServer(): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'pong' } }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } })}\n\n`)
    res.end('data: [DONE]\n\n')
  })
  servers.push(server)
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return `http://127.0.0.1:${String(address.port)}`
}

interface RunResult {
  code: number | null
  stdout: string
  stderr: string
}

/** Spawn `bin/dsh-min.mjs` with an isolated home and an API key. */
function runCli(args: string[], options: { home: string; baseUrl?: string; key?: string; stdin?: string }): Promise<RunResult> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['bin/dsh-min.mjs', ...args], {
      cwd: ROOT,
      env: {
        ...process.env,
        DSH_MIN_HOME: options.home,
        DSH_HOME: join(options.home, 'dsh'),
        DSH_MIN_API_KEY: options.key ?? 'test-key',
        NO_COLOR: '1',
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('error', fail)
    child.on('close', code => done({ code, stdout, stderr }))
    if (options.stdin !== undefined) child.stdin.end(options.stdin)
  })
}

test('print + json：NDJSON 事件与 result，退出 0', async () => {
  const baseUrl = await sseServer()
  const result = await runCli(['-p', 'hi', '--mode', 'json', '--base-url', baseUrl], { home: await home() })
  assert.equal(result.code, 0, result.stderr)
  const lines = result.stdout.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  assert.ok(lines.some(line => line['type'] === 'text'))
  const final = lines.find(line => line['type'] === 'result')
  assert.equal(final?.['text'], 'pong')
  assert.equal((final?.['usage'] as { totalTokens: number }).totalTokens, 3)
})

test('rpc：initialize → prompt → shutdown', async () => {
  const input = [
    '{"id":1,"method":"initialize","params":{}}',
    '{"id":2,"method":"prompt","params":{"message":"hi"}}',
    '{"id":3,"method":"shutdown","params":{}}',
    '',
  ].join('\n')
  const result = await runCli(['--mode', 'rpc', '--base-url', await sseServer()], { home: await home(), stdin: input })
  assert.equal(result.code, 0, result.stderr)
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  assert.equal((replies.find(reply => reply['id'] === 1)?.['result'] as Record<string, unknown>)['name'], 'dsh-min')
  assert.ok(replies.some(reply => reply['method'] === 'event'))
  const prompt = replies.find(reply => reply['id'] === 2)
  assert.equal((prompt?.['result'] as Record<string, unknown>)['text'], 'pong')
})

test('缺少 prompt → 用法错误 2', async () => {
  const result = await runCli(['-p'], { home: await home() })
  assert.equal(result.code, 2)
  assert.match(result.stderr, /needs a value|needs a prompt/)
})

test('没有 API key → AUTH 退出 9', async () => {
  const result = await runCli(['-p', 'hi'], { home: await home(), key: '' })
  assert.equal(result.code, 9)
  assert.match(result.stderr, /no API key/)
})

test('doctor --json 能在无 key 时给出结构化报告', async () => {
  const result = await runCli(['doctor', '--json'], { home: await home(), key: '' })
  assert.equal(result.code, 0, result.stderr)
  const report = JSON.parse(result.stdout) as Record<string, string>
  assert.equal(report['apiKey'], 'missing')
})

test('复用 DSH 凭据文件：不设 DSH_MIN_API_KEY 也能跑', async () => {
  const dir = await home()
  await mkdir(join(dir, 'dsh'), { recursive: true })
  await writeFile(join(dir, 'dsh', '.credentials.yaml'), 'DEEPSEEK_API_KEY: from-dsh\n', { encoding: 'utf8', mode: 0o600 })
  const result = await runCli(['-p', 'hi', '--mode', 'json', '--base-url', await sseServer()], { home: dir, key: '' })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /"text":"pong"/)
})

test('login --key 写入共享凭据文件（0600 由实现保证）', async () => {
  const dir = await home()
  const result = await runCli(['login', '--key', 'sk-test-login'], { home: dir, key: '' })
  assert.equal(result.code, 0, result.stderr)
  const text = await readFile(join(dir, 'dsh', '.credentials.yaml'), 'utf8')
  assert.match(text, /DEEPSEEK_API_KEY: sk-test-login/)
})
