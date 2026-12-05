// 工具装配边界：内核只收端口，配置类型与端口结构必须双向兼容。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CliToolSource, type CliToolSpec } from '../../src/runtime/cli-source.ts'
import { createToolRuntime } from '../../src/runtime/tool-runtime.ts'
import type { CliToolConfig } from '../../src/settings/config.ts'

test('CliToolSpec 与 settings.CliToolConfig 互为子类型（字段漂移会在这里编译失败）', () => {
  const toConfig = (spec: CliToolSpec): CliToolConfig => spec
  const toSpec = (config: CliToolConfig): CliToolSpec => config
  const sample: CliToolConfig = { command: 'node', args: [], description: 'd', readOnly: true }
  assert.deepEqual(toSpec(toConfig(sample)), sample)
})

test('外部源由调用方装配：内核 createToolRuntime 不需要配置类型', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-min-wiring-'))
  const source = new CliToolSource({
    say: {
      command: process.execPath,
      args: ['-e', "process.stdout.write('hi-from-cli')"],
      description: 'prints a word',
      readOnly: true,
    },
  })
  const runtime = await createToolRuntime({ sources: [source] })
  try {
    const names = runtime.schemas('allow').map(tool => tool.function.name)
    assert.equal(names.includes('cli__say'), true)
    assert.equal(names.includes('read'), true)
    const result = await runtime.execute({ id: 'c1', name: 'cli__say', arguments: '{}' }, { cwd, permission: 'allow' })
    assert.match(result.content, /hi-from-cli/u)
    assert.equal(result.isError, false)
  } finally {
    await runtime.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('内核不读配置：未传 sources 时只有 builtin 源', async () => {
  const runtime = await createToolRuntime({})
  try {
    assert.deepEqual(runtime.describe().map(item => item.id), ['builtin'])
  } finally {
    await runtime.dispose()
  }
})
