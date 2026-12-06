/**
 * CLI surface: exit codes and the machine-readable contract.
 *
 * These cases pin the parts a script depends on — `contract --json`, usage
 * errors mapping to 2, and a happy path through a caller-supplied host.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { it } from 'node:test'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
/** The only entry: every mode is routed by `src/cli/main.ts` behind this launcher. */
const MAIN = resolve(ROOT, 'bin/dsh-min.mjs')

/** Run the real `dsh-min` entry, which routes the typed CLI commands. */
function dsh(args: string[], env: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string; stderr: string } {
  return run(MAIN, args, env)
}

function run(entry: string, args: string[], env: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', entry, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

it('contract --json exposes the closed vocabularies', () => {
  const run = dsh(['contract', '--json'])
  assert.equal(run.status, 0)
  const payload = JSON.parse(run.stdout) as {
    errorCodes: string[]
    events: string[]
    requiredEvents: string[]
    limits: { maxTokens: number; turnTimeoutMs: number }
    retry: { maxRetries: number }
  }
  assert.equal(payload.errorCodes.length, 8)
  assert.equal(payload.events.length, 11)
  assert.deepEqual(payload.requiredEvents, ['turn/end', 'assistant/message', 'assistant/chunk'])
  assert.equal(payload.limits.turnTimeoutMs, 1_200_000)
  assert.equal(payload.limits.maxTokens, 4_096)
  assert.equal(payload.retry.maxRetries, 2)
})

it('an unknown command exits 2', () => {
  const run = dsh(['nope'])
  assert.equal(run.status, 2)
  assert.match(run.stderr, /unknown command: nope/)
})

it('a malformed numeric flag exits 2 instead of being ignored', () => {
  const run = dsh(['run', '--message', 'hi', '--host', './src/demo.ts', '--timeout', 'abc'])
  assert.equal(run.status, 2)
  assert.match(run.stderr, /--timeout needs an integer >= 1/)
})

it('a missing host module exits 3', () => {
  const run = dsh(['run', '--message', 'hi', '--host', './no-such-host.ts'])
  assert.equal(run.status, 3)
  assert.match(run.stderr, /does not export an agent factory/)
})

it('run --json returns the projected turn', () => {
  const run = dsh(['run', '--message', 'hi', '--host', './src/demo.ts', '--json'])
  assert.equal(run.status, 0)
  const output = JSON.parse(run.stdout) as {
    reply: string
    completion: string
    usage: { totalTokens: number; contextWindow: number }
    questionsAsked: number
  }
  assert.equal(output.completion, 'turn-end')
  assert.equal(output.usage.totalTokens, 138)
  assert.equal(output.usage.contextWindow, 128_000)
  assert.equal(output.questionsAsked, 0)
  assert.match(output.reply, /已连通/)
})

it('context set/show/reset round-trips through config.json', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-e2e-context-'))
  const env = { DSH_MIN_HOME: home, DSH_MIN_API_KEY: 'test-key' }
  try {
    const set = dsh(['context', 'set', '64000'], env)
    assert.equal(set.status, 0, set.stderr)
    const show = dsh(['context', 'show', '--json'], env)
    assert.equal(show.status, 0, show.stderr)
    const payload = JSON.parse(show.stdout) as { contextWindowLimit: number; contextWindow: number }
    assert.equal(payload.contextWindowLimit, 64_000)
    assert.equal(payload.contextWindow, 64_000)
    const reset = dsh(['context', 'reset'], env)
    assert.equal(reset.status, 0, reset.stderr)
    const after = JSON.parse(dsh(['context', 'show', '--json'], env).stdout) as { contextWindowLimit: number }
    assert.equal(after.contextWindowLimit, 1_000_000)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('tools --json lists builtin/web sources and permission projection', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-e2e-tools-'))
  const env = { DSH_MIN_HOME: home, DSH_MIN_API_KEY: 'test-key' }
  try {
    await writeFile(join(home, 'config.json'), JSON.stringify({
      cliTools: { echo: { command: process.execPath, args: ['-e', 'console.log("echo")'], description: 'Echo', readOnly: true } },
    }), 'utf8')
    const run = dsh(['tools', '--json'], env)
    assert.equal(run.status, 0, run.stderr)
    const payload = JSON.parse(run.stdout) as {
      sources: { id: string; state: string }[]
      visible: { plan: string[]; ask: string[]; deny: string[] }
    }
    assert.deepEqual(payload.sources.map(source => source.id), ['builtin', 'web', 'cli'])
    assert.equal(payload.sources[1]?.state, 'ready')
    assert.deepEqual(payload.visible.plan, ['read', 'read_image', 'exit_plan_mode', 'web_search', 'web_fetch', 'cli__echo'])
    assert.equal(payload.visible.ask.includes('write'), true)
    assert.deepEqual(payload.visible.deny, ['read', 'read_image', 'web_search', 'web_fetch', 'cli__echo'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('deny 模式照常工作，弃用提示只走 stderr', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-e2e-deny-'))
  // 连不上的端点：只为让回合快速失败，弃用提示在装配上下文的阶段就已经写出。
  const env = { DSH_MIN_HOME: home, DSH_MIN_API_KEY: 'test-key', DSH_MIN_BASE_URL: 'http://127.0.0.1:9' }
  try {
    const run = dsh(['-p', 'hi', '--permission', 'deny'], env)
    assert.equal(run.status, 9, run.stderr)
    assert.match(run.stderr, /deny 模式已弃用/u)
    assert.doesNotMatch(run.stdout, /弃用/u)

    const tools = dsh(['tools', '--json'], { DSH_MIN_HOME: home, DSH_MIN_API_KEY: 'test-key' })
    const payload = JSON.parse(tools.stdout) as { visible: { plan: string[]; deny: string[] } }
    // deny 与 plan 的差别仍在：不给 exit_plan_mode。
    assert.equal(payload.visible.deny.includes('exit_plan_mode'), false)
    assert.equal(payload.visible.plan.includes('exit_plan_mode'), true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

/** `ask --request` fixture: two questions, one skipping. */
const ASK_REQUEST = JSON.stringify({
  questions: [
    { id: 'scene', question: '你想用哪个场景？', header: '选择演示场景', options: [{ label: '当前对话本身 (Recommended)' }, { label: '交付物规格不清' }] },
    { id: 'note', question: '还有什么要补充？' },
  ],
})

it('ask --json resolves a mocked answer batch through the broker', () => {
  const run = dsh([
    'ask', '--json', '--request', ASK_REQUEST,
    '--mock-answer', JSON.stringify({ answers: [{ id: 'scene', selected: ['当前对话本身 (Recommended)'] }, { id: 'note', selected: [], custom: '无' }] }),
  ])
  assert.equal(run.status, 0)
  assert.deepEqual(JSON.parse(run.stdout), {
    answers: [{ id: 'scene', selected: ['当前对话本身 (Recommended)'] }, { id: 'note', selected: [], custom: '无' }],
  })
})

it('ask without --request is a usage error', () => {
  const run = dsh(['ask'])
  assert.equal(run.status, 2)
  assert.match(run.stderr, /ask requires --request/)
})

it('ask rejects a batch that does not match the frame and never hangs', () => {
  const run = dsh([
    'ask', '--json', '--request', ASK_REQUEST,
    '--mock-answer', JSON.stringify({ answers: [{ id: 'scene', selected: ['不存在'] }, { id: 'note', selected: [] }] }),
  ])
  assert.equal(run.status, 10)
  assert.match(run.stderr, /bad-response/)
  assert.match(run.stdout, /ASK_CANCELLED/)
})

it('ask surfaces malformed arguments as INVALID_ARGUMENTS', () => {
  const run = dsh(['ask', '--json', '--request', JSON.stringify({ questions: [{ id: '', question: 'q' }] })])
  assert.equal(run.status, 10)
  assert.match(run.stderr, /INVALID_ARGUMENTS/)
})

it('web status --json 暴露提供方、选择与上限', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-web-'))
  try {
    const run = dsh(['web', 'status', '--json'], { DSH_MIN_HOME: home, DEEPSEEK_API_KEY: '' })
    assert.equal(run.status, 0)
    const payload = JSON.parse(run.stdout) as {
      selection: { searchProvider: string; fetchProvider: string }
      providers: { search: { id: string }[]; fetch: { id: string }[] }
      limits: { searchMaxResults: number; searchMaxQueries: number }
    }
    assert.deepEqual(payload.selection, { searchProvider: 'deepseek-official', fetchProvider: 'http' })
    assert.deepEqual(payload.providers.search.map(row => row.id), ['deepseek-official', 'deepseek-search-api'])
    assert.deepEqual(payload.providers.fetch.map(row => row.id), ['deepseek-fetch-api', 'http'])
    assert.equal(payload.limits.searchMaxResults, 8)
    assert.equal(payload.limits.searchMaxQueries, 4)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('web set 落盘并可被 status 读回；坏值退出 2', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-web-'))
  try {
    const set = dsh(['web', 'set', '--search-provider', 'deepseek-search-api', '--search-max-results', '5'], { DSH_MIN_HOME: home })
    assert.equal(set.status, 0)
    const status = dsh(['web', 'status', '--json'], { DSH_MIN_HOME: home })
    const payload = JSON.parse(status.stdout) as { selection: { searchProvider: string }; limits: { searchMaxResults: number } }
    assert.equal(payload.selection.searchProvider, 'deepseek-search-api')
    assert.equal(payload.limits.searchMaxResults, 5)

    const bad = dsh(['web', 'set', '--search-max-results', 'zero'], { DSH_MIN_HOME: home })
    assert.equal(bad.status, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('web fetch 缺 url 是用法错误，web 未知动作退出 2', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-web-'))
  try {
    const missing = dsh(['web', 'fetch'], { DSH_MIN_HOME: home })
    assert.equal(missing.status, 2)
    const unknown = dsh(['web', 'wat'], { DSH_MIN_HOME: home })
    assert.equal(unknown.status, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('model list --json 暴露检测状态；自定义 provider 可增删', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-model-'))
  try {
    const first = dsh(['model', 'list', '--json'], { DSH_MIN_HOME: home, DEEPSEEK_API_KEY: '' })
    assert.equal(first.status, 0)
    const payload = JSON.parse(first.stdout) as {
      current: { provider: string; model: string }
      providers: { id: string; custom: boolean; apiKeyEnv: string; models: { id: string }[] }[]
    }
    assert.ok(payload.providers.length >= 20, `内置目录应含 DSH 的主要厂商：${String(payload.providers.length)}`)
    assert.deepEqual(payload.providers.slice(0, 2).map(provider => provider.id), ['deepseek', 'openai'])
    assert.equal(payload.providers[0]?.apiKeyEnv, 'DEEPSEEK_API_KEY')
    assert.equal(payload.current.provider, 'deepseek')

    const added = dsh(['model', 'provider', 'set', '--id', 'moonshot', '--base-url', 'https://api.moonshot.cn/v1', '--model', 'kimi-k2'], { DSH_MIN_HOME: home })
    assert.equal(added.status, 0)
    const second = dsh(['model', 'list', '--json'], { DSH_MIN_HOME: home })
    const after = JSON.parse(second.stdout) as { providers: { id: string; custom: boolean }[] }
    assert.deepEqual(after.providers.find(provider => provider.id === 'moonshot'), {
      id: 'moonshot', label: 'moonshot', apiKeyEnv: 'MOONSHOT_API_KEY', api: 'openai-completions',
      baseURL: 'https://api.moonshot.cn/v1',
      configured: false, source: 'missing', writable: true, custom: true, current: false, disabled: false,
      models: [{ id: 'kimi-k2', label: 'kimi-k2', contextWindow: 1_000_000, maxTokens: 256_000, current: false }],
    })

    const removed = dsh(['model', 'provider', 'rm', '--id', 'moonshot'], { DSH_MIN_HOME: home })
    assert.equal(removed.status, 0)
    const third = dsh(['model', 'list', '--json'], { DSH_MIN_HOME: home })
    const thirdIds = (JSON.parse(third.stdout) as { providers: { id: string }[] }).providers.map(provider => provider.id)
    assert.ok(!thirdIds.includes('moonshot'), '自定义 provider 删除后不该再出现')
    assert.deepEqual(thirdIds.slice(0, 2), ['deepseek', 'openai'])

    const builtinRm = dsh(['model', 'provider', 'rm', '--id', 'deepseek'], { DSH_MIN_HOME: home })
    assert.equal(builtinRm.status, 2)

    // 非置顶的内置厂商可删：写 disabled、离开 model list，但仍在目录里能加回。
    const openaiRm = dsh(['model', 'provider', 'rm', '--id', 'openai'], { DSH_MIN_HOME: home })
    assert.equal(openaiRm.status, 0)
    const hidden = JSON.parse(dsh(['model', 'list', '--json'], { DSH_MIN_HOME: home }).stdout) as { providers: { id: string; disabled?: boolean }[] }
    assert.equal(hidden.providers.find(provider => provider.id === 'openai')?.disabled, true)
    const openaiEnable = dsh(['model', 'provider', 'enable', '--id', 'openai'], { DSH_MIN_HOME: home })
    assert.equal(openaiEnable.status, 0)
    const back = JSON.parse(dsh(['model', 'list', '--json'], { DSH_MIN_HOME: home }).stdout) as { providers: { id: string; disabled?: boolean }[] }
    assert.notEqual(back.providers.find(provider => provider.id === 'openai')?.disabled, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
