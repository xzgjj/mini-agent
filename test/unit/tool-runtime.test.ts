// 工具运行时：权限投影、来源合并、按名分发与未知工具错误。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createToolRuntime, ToolRuntime, type ToolSource } from '../../src/runtime/tool-runtime.ts'
import { createWebToolSource } from '../../src/web/runtime.ts'
import { resolveWebConfig } from '../../src/settings/web.ts'
import type { ToolSchema } from '../../src/runtime/types.ts'

const schema = (name: string): ToolSchema => ({
  type: 'function',
  function: { name, description: name, parameters: { type: 'object' } },
})

test('plan 只暴露只读与 exit_plan_mode；allow 隐藏 exit_plan_mode', async () => {
  const runtime = await createToolRuntime({ web: createWebToolSource(resolveWebConfig(undefined), { chatApiKey: '' }) })
  const plan = runtime.schemas('plan').map(tool => tool.function.name)
  assert.deepEqual(plan, ['read', 'read_image', 'exit_plan_mode', 'web_search', 'web_fetch'])
  const allow = runtime.schemas('allow').map(tool => tool.function.name)
  assert.equal(allow.includes('write'), true)
  assert.equal(allow.includes('exit_plan_mode'), false)
  assert.deepEqual(runtime.describe().map(row => row.id), ['builtin', 'web'])
  assert.equal(runtime.describe()[1]?.state, 'degraded')
})

test('权限 deny 只保留只读工具', async () => {
  const runtime = await createToolRuntime({ web: createWebToolSource(resolveWebConfig(undefined), { chatApiKey: '' }) })
  assert.deepEqual(runtime.schemas('deny').map(tool => tool.function.name), ['read', 'read_image', 'web_search', 'web_fetch'])
})

test('重复工具名在 refresh 时失败，不静默覆盖', async () => {
  const source = (id: string): ToolSource => ({
    id,
    kind: 'cli',
    list: async () => [{ schema: schema('same'), source: id, readOnly: true }],
    execute: async () => ({ content: '', isError: false }),
    dispose: async () => {},
  })
  const runtime = new ToolRuntime([source('a'), source('b')])
  await assert.rejects(runtime.refresh(), /duplicate tool "same"/)
})

test('未知工具按名分发失败，已注册工具正常执行', async () => {
  const source: ToolSource = {
    id: 'cli',
    kind: 'cli',
    list: async () => [{ schema: schema('echo'), source: 'cli', readOnly: true }],
    execute: async (name, args) => ({ content: `${name}:${args}`, isError: false }),
    dispose: async () => {},
  }
  const runtime = new ToolRuntime([source])
  await runtime.refresh()
  const call = { id: 'c1', name: 'echo', arguments: '{"x":1}' }
  const result = await runtime.execute(call, { cwd: process.cwd(), permission: 'allow' })
  assert.equal(result.content, 'echo:{"x":1}')
  await assert.rejects(runtime.execute({ ...call, name: 'missing' }, { cwd: process.cwd(), permission: 'allow' }), /unknown tool/)
})

