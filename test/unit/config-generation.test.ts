// config.json 写回：手动上下文、输出上限与推理档位必须原子落盘且互不覆盖。
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  clearContextWindow,
  configPath,
  loadConfig,
  saveContextWindow,
  saveGeneration,
  saveModel,
} from '../../src/settings/config.ts'

let home = ''
const previous = { home: process.env['DSH_MIN_HOME'], key: process.env['DSH_MIN_API_KEY'] }

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsh-min-config-'))
  process.env['DSH_MIN_HOME'] = home
  process.env['DSH_MIN_API_KEY'] = 'test-key'
})

after(async () => {
  restore('DSH_MIN_HOME', previous.home)
  restore('DSH_MIN_API_KEY', previous.key)
  await rm(home, { recursive: true, force: true })
})

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

test('写回上下文与生成参数后 loadConfig 能读回，并保留模型选择', async () => {
  await saveModel({ provider: 'deepseek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' })
  await saveContextWindow(120_000)
  await saveGeneration({ maxTokens: 64_000, reasoningEffort: 'off' })
  const config = await loadConfig()
  assert.equal(config.model.model, 'deepseek-flash')
  assert.equal(config.contextWindowLimit, 120_000)
  assert.equal(config.contextWindow, 120_000)
  assert.equal(config.maxTokensLimit, 64_000)
  assert.equal(config.maxTokens, 64_000)
  assert.equal(config.reasoningEffort, 'off')
  const raw = JSON.parse(await readFile(configPath(home), 'utf8')) as Record<string, unknown>
  assert.equal(raw['contextWindow'], 120_000)
  assert.equal(raw['maxTokens'], 64_000)
})

test('clearContextWindow 删除手动上限并回到 1M', async () => {
  await clearContextWindow()
  const config = await loadConfig()
  assert.equal(config.contextWindowLimit, 1_000_000)
  assert.equal(config.contextWindow, 1_000_000)
  const raw = JSON.parse(await readFile(configPath(home), 'utf8')) as Record<string, unknown>
  assert.equal('contextWindow' in raw, false)
})

test('mcpServers 与 cliTools 解析为规范化配置', async () => {
  await writeFile(configPath(home), JSON.stringify({
    mcpServers: { fake: { command: process.execPath, args: ['srv.mjs'], env: { A: '1' }, toolCallTimeoutMs: 5_000 } },
    cliTools: { echo: { command: process.execPath, description: 'Echo', readOnly: true, args: [] } },
  }), 'utf8')
  const config = await loadConfig()
  assert.equal(config.mcpServers['fake']?.command, process.execPath)
  assert.deepEqual(config.mcpServers['fake']?.args, ['srv.mjs'])
  assert.equal(config.mcpServers['fake']?.toolCallTimeoutMs, 5_000)
  assert.equal(config.cliTools['echo']?.readOnly, true)
  assert.equal(config.cliTools['echo']?.description, 'Echo')
})

test('非法 MCP 名称、命令与 args 都以 CONFIG 失败', async () => {
  await writeFile(configPath(home), JSON.stringify({ mcpServers: { 'bad name': { command: 'x' } } }), 'utf8')
  await assert.rejects(loadConfig(), /invalid MCP server name/)
  await writeFile(configPath(home), JSON.stringify({ mcpServers: { ok: { command: '' } } }), 'utf8')
  await assert.rejects(loadConfig(), /command must be a non-empty string/)
  await writeFile(configPath(home), JSON.stringify({ cliTools: { ok: { command: 'x', args: 'not-array' } } }), 'utf8')
  await assert.rejects(loadConfig(), /args must be an array of strings/)
})
