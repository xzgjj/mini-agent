// 命名 CLI 工具：无 shell、argv 原样、只读/审批门与超时错误出口。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CliToolSource } from '../../src/runtime/cli-source.ts'
import type { CliToolConfig } from '../../src/settings/config.ts'

const config = (readOnly: boolean): Record<string, CliToolConfig> => ({
  echo: {
    command: process.execPath,
    args: ['-e', 'process.stdout.write(process.argv[1] ?? "")'],
    description: 'Echo one argv item',
    readOnly,
  },
})

test('schema 暴露 cli__ 名称与 args 数组；只读工具不审批', async () => {
  const source = new CliToolSource(config(true))
  const list = await source.list()
  assert.equal(list[0]?.schema.function.name, 'cli__echo')
  assert.equal(list[0]?.readOnly, true)
  const result = await source.execute('cli__echo', JSON.stringify({ args: ['hello world'] }), { cwd: process.cwd(), permission: 'ask' })
  assert.equal(result.isError, false)
  assert.match(result.content, /hello world/)
})

test('参数按 argv 原样传递，shell 元字符不被解释', async () => {
  const source = new CliToolSource(config(true))
  const result = await source.execute('cli__echo', JSON.stringify({ args: ['$(echo hacked)'] }), { cwd: process.cwd(), permission: 'ask' })
  assert.match(result.content, /\$\(echo hacked\)/)
})

test('已取消的信号在启动子进程前就返回 CANCELED', async () => {
  const source = new CliToolSource(config(true))
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    source.execute('cli__echo', '{}', { cwd: process.cwd(), permission: 'allow', signal: controller.signal }),
    /canceled before start/,
  )
})

test('变更型 CLI 工具在 ask 下需要审批，无 hook 或拒绝都明确失败', async () => {
  const source = new CliToolSource(config(false))
  await assert.rejects(source.execute('cli__echo', '{}', { cwd: process.cwd(), permission: 'ask' }), /not approved/)
  await assert.rejects(
    source.execute('cli__echo', '{}', { cwd: process.cwd(), permission: 'ask', confirm: async () => false }),
    /not approved/,
  )
  await assert.rejects(source.execute('cli__echo', '{}', { cwd: process.cwd(), permission: 'plan' }), /unavailable/)
})
